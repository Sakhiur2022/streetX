// One-time script: owner's manual PDF -> page-bound chunks -> English translation -> embeddings -> Supabase.
//
//   cd scripts
//   cp .env.example .env        # fill in the three keys
//   npm install
//   node --env-file=.env ingest-manual.mjs ../manual/fielder.pdf --dry-run   # check the extraction first, no API calls
//   node --env-file=.env ingest-manual.mjs ../manual/fielder.pdf             # the real run (safe to re-run: it resumes)
//
// Options: --dry-run (extract + chunk only), --no-translate (skip the English step), --no-figures (skip pictures),
//          --fresh (ignore the resume cache).
//
// Pictures: every page is rendered, Gemini (vision) finds the figures on it and writes an English caption for each, the
// figures are cropped out and uploaded to the private Storage bucket "manual" (run supabase/manual-figures.sql first).
// Captions are also added to the page's chunks before embedding, so a search can find a page by what its diagram shows.
// Several PDFs may be given in one go. Re-ingesting a PDF replaces that PDF's rows only.
//
// Design notes
//  - A chunk never crosses a page, so every answer can cite an exact PDF page.
//  - Text is NFKC-normalised, so full-width digits (１２３) become 123 and numbers can be compared reliably.
//  - The English translation is checked the same way the app checks AI answers: every number in it must also be
//    in the Japanese source. A translation that fails twice is stored as null and the app falls back to the Japanese.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const BASE = process.env.GEMINI_BASE ?? 'https://generativelanguage.googleapis.com/v1beta';
const GEN_MODEL = process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite';
const EMBED_MODEL = process.env.GEMINI_EMBED_MODEL ?? 'gemini-embedding-001';
const EMBED_DIM = 768; // must match vector(768) in supabase/manual.sql
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, GEMINI_API_KEY } = process.env;

const CHUNK_TARGET = 650;  // characters of Japanese per chunk (about 600-900 tokens with its translation: well inside the embedder's limit)
const CHUNK_MAX = 800;
const MIN_PAGE_CHARS = 60; // pages with less text than this are treated as blank / figure-only
const TRANSLATE_BATCH = 6;
const EMBED_BATCH = 40;
const UPLOAD_BATCH = 40;

// Figures
const RENDER_WIDTH = 1500;   // px: the page is rendered this wide, figures are cropped from that
const FIG_MAX_PER_PAGE = 6;
const FIG_MIN_SIDE = 0.07;   // fraction of the page; anything smaller is an icon, logo or rule line
const FIG_MIN_AREA = 0.02;
const FIG_PAD = 0.012;       // breathing room around each crop
const FIG_MAX_WIDTH = 1100;  // wider crops are scaled down (keeps the bucket small)
const FIG_CONCURRENCY = 3;
const VISION_MODEL = process.env.GEMINI_VISION_MODEL ?? GEN_MODEL;

const args = process.argv.slice(2);
const flags = new Set(args.filter(a => a.startsWith('--')));
const files = args.filter(a => !a.startsWith('--'));
const DRY = flags.has('--dry-run');
const TRANSLATE = !flags.has('--no-translate');
const FIGURES = !flags.has('--no-figures');
const FRESH = flags.has('--fresh');

if (!files.length) { console.error('Usage: node --env-file=.env ingest-manual.mjs <manual.pdf> [more.pdf] [--dry-run] [--no-translate] [--fresh]'); process.exit(1); }
if (!DRY) {
  for (const [k, v] of Object.entries({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, GEMINI_API_KEY })) if (!v) { console.error(`Missing ${k}. See scripts/.env.example`); process.exit(1); }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = s => s.normalize('NFKC');

// ---------- numbers (same rule as the Edge Function) ----------
const SMALL = /^(?:\d|1[0-2]|100)$/;
const numbersIn = t => new Set((norm(t).match(/\d[\d,]*(?:\.\d+)?/g) ?? [])
  .map(n => n.replace(/,/g, '')).map(n => (n.includes('.') ? n.replace(/0+$/, '').replace(/\.$/, '') : n)));
const unknownNumbers = (translation, source) => {
  const ok = numbersIn(source);
  return [...numbersIn(translation)].filter(n => !ok.has(n) && !SMALL.test(n));
};

// ---------- 1. PDF -> pages of text ----------
// pdf.js insists these folder paths end in "/". On Windows fileURLToPath gives backslashes, so convert them
// (Node accepts forward slashes on Windows too).
const pkg = p => fileURLToPath(new URL(`./node_modules/pdfjs-dist/${p}`, import.meta.url)).replaceAll('\\', '/');

async function outlineSections(doc) {
  const byPage = new Map(); // 0-based page -> "Chapter > Section"
  const walk = async (items, trail) => {
    for (const it of items ?? []) {
      const path = [...trail, norm(String(it.title ?? '')).trim()].filter(Boolean);
      try {
        let dest = it.dest;
        if (typeof dest === 'string') dest = await doc.getDestination(dest);
        if (Array.isArray(dest) && dest[0] != null) {
          const idx = typeof dest[0] === 'object' ? await doc.getPageIndex(dest[0]) : dest[0];
          byPage.set(idx, path.join(' > ').slice(0, 140));
        }
      } catch { /* an unresolvable bookmark is not worth failing for */ }
      await walk(it.items, path);
    }
  };
  try { await walk((await doc.getOutline()) ?? [], []); } catch { /* no outline */ }
  return byPage;
}

async function readPdf(path) {
  const data = new Uint8Array(await readFile(path));
  const doc = await pdfjs.getDocument({
    data, useSystemFonts: true, verbosity: 0,
    cMapUrl: pkg('cmaps/'), cMapPacked: true, standardFontDataUrl: pkg('standard_fonts/'),
  }).promise;
  const sections = await outlineSections(doc);
  const pages = [];
  let section = null;
  for (let n = 1; n <= doc.numPages; n++) {
    const tc = await (await doc.getPage(n)).getTextContent();
    let text = '';
    for (const it of tc.items) { text += it.str; if (it.hasEOL) text += '\n'; }
    if (sections.has(n - 1)) section = sections.get(n - 1);
    pages.push({ page: n, section, text: clean(text) });
    if (n % 50 === 0) console.log(`  read ${n}/${doc.numPages} pages`);
  }
  return { doc, pages };
}

function clean(raw) {
  return norm(raw).replace(/[ \t\u3000]+/g, ' ').split('\n').map(l => l.trim()).filter(Boolean).join('\n');
}

// ---------- 2. page text -> chunks (never across a page) ----------
function chunkPage(text) {
  const lines = text.split('\n').flatMap(l => (l.length <= CHUNK_MAX ? [l] : l.match(new RegExp(`.{1,${CHUNK_MAX}}`, 'g'))));
  const out = [];
  let cur = [], len = 0;
  const flush = () => { if (cur.length) { out.push(cur.join('\n')); const tail = cur.at(-1); cur = tail.length < 120 ? [tail] : []; len = cur.join('\n').length; } };
  for (const l of lines) {
    if (len + l.length > CHUNK_MAX && cur.length) flush();
    cur.push(l); len += l.length + 1;
    if (len >= CHUNK_TARGET) flush();
  }
  // the last flush leaves one overlap line behind; keep it only if it adds something
  const rest = cur.join('\n');
  if (rest && (!out.length || !out.at(-1).endsWith(rest))) out.push(rest);
  return out.filter(c => c.length >= 30);
}

// ---------- Gemini ----------
async function geminiFetch(path, body, tries = 6) {
  for (let i = 0; i < tries; i++) {
    const res = await fetch(`${BASE}/${path}`, { method: 'POST', headers: { 'x-goog-api-key': GEMINI_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (res.ok) return res.json();
    const detail = (await res.text()).slice(0, 300);
    if ((res.status === 429 || res.status >= 500) && i < tries - 1) { await sleep(2000 * 2 ** i); continue; }
    throw new Error(`Gemini ${res.status}: ${detail}`);
  }
}

const TRANSLATE_PROMPT =
  'You translate passages from the Japanese owner\'s manual of a 2017 Toyota Corolla Fielder Hybrid into plain English. ' +
  'The input is a JSON array of {"i": id, "ja": text}. Return a JSON array of {"i": id, "en": translation}, one per input, same ids. ' +
  'Rules: translate faithfully and completely; do not summarise, explain or add anything. Keep every number, unit and symbol exactly as written ' +
  '(use digits 0-9). Keep warning levels clear (警告 = WARNING, 注意 = CAUTION or NOTICE). Use the names Toyota uses for buttons, lights and ' +
  'parts. If a passage is a table of contents, an index or just page references, translate it literally. Never invent a number.';

async function translateBatch(items) {
  const j = await geminiFetch(`models/${GEN_MODEL}:generateContent`, {
    systemInstruction: { parts: [{ text: TRANSLATE_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: JSON.stringify(items.map(c => ({ i: c.key, ja: c.ja }))) }] }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0.1 },
  });
  const text = (j.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? '').join('');
  const arr = JSON.parse(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ''));
  return new Map((Array.isArray(arr) ? arr : []).map(r => [String(r?.i), typeof r?.en === 'string' ? norm(r.en).trim() : '']));
}

const unit = v => { const m = Math.hypot(...v) || 1; return v.map(x => x / m); };

async function embedBatch(texts) {
  const j = await geminiFetch(`models/${EMBED_MODEL}:batchEmbedContents`, {
    requests: texts.map(t => ({ model: `models/${EMBED_MODEL}`, content: { parts: [{ text: t }] }, taskType: 'RETRIEVAL_DOCUMENT', outputDimensionality: EMBED_DIM })),
  });
  const vs = (j.embeddings ?? []).map(e => e.values ?? []);
  if (vs.length !== texts.length || vs.some(v => v.length !== EMBED_DIM)) throw new Error(`Embedding model returned an unexpected shape (wanted ${EMBED_DIM} dimensions). Check GEMINI_EMBED_MODEL.`);
  return vs.map(unit);
}

// ---------- Supabase ----------
async function rest(method, path, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`Supabase ${res.status}: ${t.slice(0, 300)}${/relation .* does not exist|schema cache/.test(t) ? '\n  -> Did you run supabase/manual.sql in the SQL Editor?' : ''}`);
  }
}


// ---------- 3. figures: render page -> Gemini finds figures -> crop ----------
let canvasLib = null;
async function loadCanvas() {
  if (canvasLib) return canvasLib;
  try { canvasLib = await import('@napi-rs/canvas'); } catch { throw new Error('Pictures need the @napi-rs/canvas package. Run npm install in scripts/ (or use --no-figures).'); }
  return canvasLib;
}

async function renderPage(doc, n) {
  const { createCanvas } = await loadCanvas();
  const page = await doc.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: RENDER_WIDTH / base.width });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height); // the PDF is transparent; figures need white paper
  await page.render({ canvasContext: ctx, canvas, viewport }).promise;
  return canvas;
}

const FIG_PROMPT =
  'This is one page of the Japanese owner\'s manual of a 2017 Toyota Corolla Fielder Hybrid. Find every figure a car owner would want to look at: ' +
  'illustrations, diagrams, photos, warning-light or switch charts, dashboards, engine-bay or interior views. Do NOT include paragraphs of text, ' +
  'headers, footers, page numbers, tiny icons, logos, borders or decorative bars. If several small pictures belong to one numbered figure or one ' +
  'labelled illustration, return ONE box around all of them. Return a JSON array (empty if there is nothing) of {"box_2d": [ymin, xmin, ymax, xmax], "caption": "..."} ' +
  'with coordinates normalised to 0-1000. caption: one plain English sentence (at most 25 words) saying what the figure shows, translating any labels you can read. ' +
  'Copy numbers exactly as printed; never invent one.';

const area = b => (b[2] - b[0]) * (b[3] - b[1]);
const overlap = (a, b) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));

// Gemini's answer -> clean boxes as fractions of the page: [x0, y0, x1, y1]. Never trusts the model's numbers.
function parseBoxes(raw) {
  const found = [];
  for (const f of Array.isArray(raw) ? raw : []) {
    const b = f?.box_2d;
    if (!Array.isArray(b) || b.length !== 4 || b.some(v => !Number.isFinite(Number(v)))) continue;
    const [y0, x0, y1, x1] = b.map(v => Math.min(1000, Math.max(0, Number(v))) / 1000);
    if (y1 <= y0 || x1 <= x0 || x1 - x0 < FIG_MIN_SIDE || y1 - y0 < FIG_MIN_SIDE || (x1 - x0) * (y1 - y0) < FIG_MIN_AREA) continue;
    found.push({ box: [Math.max(0, x0 - FIG_PAD), Math.max(0, y0 - FIG_PAD), Math.min(1, x1 + FIG_PAD), Math.min(1, y1 + FIG_PAD)],
      caption: typeof f.caption === 'string' ? norm(f.caption).replace(/\s+/g, ' ').trim().slice(0, 240) : '' });
  }
  found.sort((a, b) => area(b.box) - area(a.box));
  const kept = [];
  for (const f of found) if (!kept.some(k => overlap(f.box, k.box) / area(f.box) > 0.8)) kept.push(f); // drop a box that sits inside a bigger one
  kept.sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);                                       // reading order
  return kept.slice(0, FIG_MAX_PER_PAGE);
}

async function findFigures(jpeg) {
  const j = await geminiFetch(`models/${VISION_MODEL}:generateContent`, {
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: jpeg.toString('base64') } }, { text: FIG_PROMPT }] }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0.1 },
  });
  const text = (j.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? '').join('');
  return parseBoxes(JSON.parse(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, '')));
}

const slug = source => `m-${createHash('sha1').update(source).digest('hex').slice(0, 8)}`;

async function figureStage(doc, pages, source) {
  const { createCanvas } = await loadCanvas();
  const dir = fileURLToPath(new URL(`./out/figs/${slug(source)}/`, import.meta.url));
  await mkdir(dir, { recursive: true });
  const cacheFile = fileURLToPath(new URL(`./out/${source}.figures.json`, import.meta.url));
  let cache = {};
  if (!FRESH && existsSync(cacheFile)) try { cache = JSON.parse(await readFile(cacheFile, 'utf8')); } catch { cache = {}; }
  const todo = pages.filter(p => !cache[p.page]);
  console.log(`  finding figures on ${todo.length} pages with ${VISION_MODEL} (${pages.length - todo.length} cached) ...`);
  let next = 0, doneCount = 0, badCaptions = 0;

  async function worker() {
    while (next < todo.length) {
      const p = todo[next++];
      try {
        const canvas = await renderPage(doc, p.page);
        const boxes = await findFigures(await canvas.encode('jpeg', 72));
        const figs = [];
        for (const [i, f] of boxes.entries()) {
          const sx = Math.round(f.box[0] * canvas.width), sy = Math.round(f.box[1] * canvas.height);
          const sw = Math.round((f.box[2] - f.box[0]) * canvas.width), sh = Math.round((f.box[3] - f.box[1]) * canvas.height);
          const k = Math.min(1, FIG_MAX_WIDTH / sw), w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k));
          const crop = createCanvas(w, h);
          crop.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, w, h);
          const file = `p${String(p.page).padStart(4, '0')}-${i + 1}.webp`;
          await writeFile(join(dir, file), await crop.encode('webp', 85));
          // a caption may only contain numbers that are printed on that page (same rule as the translations)
          const ok = f.caption && !unknownNumbers(f.caption, p.text).length;
          if (f.caption && !ok) badCaptions++;
          figs.push({ idx: i + 1, caption: ok ? f.caption : null, width: w, height: h, file });
        }
        cache[p.page] = { figs };
        await writeFile(cacheFile, JSON.stringify(cache));
      } catch (e) {
        console.warn(`  page ${p.page}: figure step failed (${e.message.slice(0, 140)}); will retry on the next run`);
      }
      if (++doneCount % 25 === 0) console.log(`  figures: ${doneCount}/${todo.length} pages`);
    }
  }
  await Promise.all(Array.from({ length: FIG_CONCURRENCY }, worker));

  const out = [];
  for (const p of pages) for (const f of cache[p.page]?.figs ?? []) out.push({ page: p.page, ...f, dir });
  console.log(`  ${out.length} figures on ${new Set(out.map(f => f.page)).size} pages${badCaptions ? `; ${badCaptions} captions dropped (they contained numbers not printed on the page)` : ''}`);
  return out;
}

// --dry-run: prove the page renderer works (saves one page as a PNG you can open), without calling any API.
async function renderSample(doc, pages, source) {
  try {
    const n = pages[Math.floor(pages.length / 2)].page;
    const canvas = await renderPage(doc, n);
    const file = fileURLToPath(new URL(`./out/${slug(source)}-sample-page-${n}.png`, import.meta.url));
    await writeFile(file, await canvas.encode('png'));
    console.log(`  rendered PDF page ${n} for a look: scripts/out/${basename(file)} (${canvas.width}x${canvas.height})`);
  } catch (e) { console.warn(`  could not render pages (${e.message}). Pictures will not work until this is fixed.`); }
}

async function uploadFile(path, buf) {
  const res = await fetch(`${SUPABASE_URL}/storage/v1/object/manual/${path}`, {
    method: 'POST',
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'image/webp', 'x-upsert': 'true', 'cache-control': '31536000' },
    body: buf,
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`Storage ${res.status}: ${t.slice(0, 200)}${/not found|Bucket/i.test(t) ? '\n  -> Did you run supabase/manual-figures.sql?' : ''}`);
  }
}

// ---------- main ----------
async function ingest(path) {
  const source = basename(path);
  console.log(`\n== ${source}`);
  const { doc, pages } = await readPdf(path);
  const thin = pages.filter(p => p.text.length < MIN_PAGE_CHARS);
  const chunks = [];
  for (const p of pages) chunkPage(p.text).forEach((ja, i) => chunks.push({ key: `${p.page}:${i}`, page: p.page, chunk: i, section: p.section, ja, en: null, emb: null }));

  const chars = chunks.reduce((a, c) => a + c.ja.length, 0);
  console.log(`  ${pages.length} pages, ${chunks.length} chunks, ${chars.toLocaleString()} characters`);
  console.log(`  ${thin.length} pages with almost no text${thin.length ? ` (e.g. PDF pages ${thin.slice(0, 12).map(p => p.page).join(', ')})` : ''}`);
  if (chars / Math.max(pages.length, 1) < 150) {
    console.warn('  WARNING: very little text per page. This PDF may be scanned images (no text layer). OCR it first (for example with ocrmypdf -l jpn) and run again.');
  }
  const garbled = chunks.filter(c => /[\uFFFD]/.test(c.ja)).length;
  if (garbled) console.warn(`  WARNING: ${garbled} chunks contain broken characters (\uFFFD). The PDF's fonts may not map to Unicode; check the sample below.`);

  await mkdir(new URL('./out/', import.meta.url), { recursive: true });
  const cacheFile = fileURLToPath(new URL(`./out/${source}.chunks.json`, import.meta.url));
  if (!FRESH && existsSync(cacheFile)) {
    const old = new Map(JSON.parse(await readFile(cacheFile, 'utf8')).map(c => [c.key, c]));
    let reused = 0;
    for (const c of chunks) { const o = old.get(c.key); if (o && o.ja === c.ja) { c.en = o.en; c.emb = o.emb; c.embKey = o.embKey; c.translated = o.translated; reused++; } }
    if (reused) console.log(`  resuming: ${reused} chunks already translated/embedded`);
  }
  const save = () => writeFile(cacheFile, JSON.stringify(chunks));
  await save();

  if (DRY) {
    if (FIGURES) await renderSample(doc, pages, source);
    const mid = chunks[Math.floor(chunks.length / 2)];
    console.log(`  sample (PDF page ${mid?.page}, section: ${mid?.section ?? 'none'}):\n${(mid?.ja ?? '').split('\n').map(l => '    | ' + l).join('\n')}`);
    console.log(`  Dry run: nothing sent anywhere. Extracted text is in scripts/out/${source}.chunks.json`);
    return;
  }

  if (TRANSLATE) {
    const todo = chunks.filter(c => !c.translated);
    console.log(`  translating ${todo.length} chunks with ${GEN_MODEL} ...`);
    let failed = 0;
    for (let i = 0; i < todo.length; i += TRANSLATE_BATCH) {
      const batch = todo.slice(i, i + TRANSLATE_BATCH);
      let got = new Map();
      try { got = await translateBatch(batch); } catch (e) { console.warn(`  batch failed (${e.message.slice(0, 120)}); retrying one by one`); }
      for (const c of batch) {
        let en = got.get(c.key) ?? '';
        if (!en || unknownNumbers(en, c.ja).length) {
          try { en = (await translateBatch([c])).get(c.key) ?? ''; } catch { en = ''; }
        }
        if (en && !unknownNumbers(en, c.ja).length) c.en = en; else { c.en = null; failed++; }
        c.translated = true;
      }
      await save();
      if ((i / TRANSLATE_BATCH) % 10 === 0) console.log(`  translated ${Math.min(i + TRANSLATE_BATCH, todo.length)}/${todo.length}`);
      await sleep(250);
    }
    console.log(`  translation done; ${failed} chunks kept Japanese-only (translation failed the number check)`);
  }

  const figures = FIGURES ? await figureStage(doc, pages, source) : [];
  const captionsOn = page => figures.filter(f => f.page === page && f.caption).map(f => f.caption);
  // What gets embedded: heading + English + Japanese + what the page's pictures show.
  const embedText = c => [c.section, c.en, c.ja, captionsOn(c.page).length ? `Figures: ${captionsOn(c.page).join(' | ')}` : ''].filter(Boolean).join('\n').slice(0, 6000);
  const keyOf = c => createHash('sha1').update(embedText(c)).digest('hex');

  const need = chunks.filter(c => !c.emb || c.embKey !== keyOf(c));
  console.log(`  embedding ${need.length} chunks with ${EMBED_MODEL} (${EMBED_DIM} dims) ...`);
  for (let i = 0; i < need.length; i += EMBED_BATCH) {
    const batch = need.slice(i, i + EMBED_BATCH);
    const vs = await embedBatch(batch.map(embedText));
    batch.forEach((c, k) => { c.emb = vs[k]; c.embKey = keyOf(c); });
    await save();
    await sleep(250);
  }

  console.log('  uploading ...');
  await rest('DELETE', `manual_chunks?source=eq.${encodeURIComponent(source)}`);
  for (let i = 0; i < chunks.length; i += UPLOAD_BATCH) {
    await rest('POST', 'manual_chunks', chunks.slice(i, i + UPLOAD_BATCH).map(c => ({
      source, page: c.page, chunk: c.chunk, section: c.section, content_ja: c.ja, content_en: c.en, embedding: `[${c.emb.join(',')}]`,
    })));
  }
  if (FIGURES) {
    console.log(`  uploading ${figures.length} pictures ...`);
    const rows = [];
    for (let i = 0; i < figures.length; i += 4) {
      await Promise.all(figures.slice(i, i + 4).map(async f => {
        const path = `${slug(source)}/${f.file}`;
        await uploadFile(path, await readFile(join(f.dir, f.file)));
        rows.push({ source, page: f.page, idx: f.idx, caption_en: f.caption, width: f.width, height: f.height, path });
      }));
    }
    await rest('DELETE', `manual_figures?source=eq.${encodeURIComponent(source)}`);
    for (let i = 0; i < rows.length; i += UPLOAD_BATCH) await rest('POST', 'manual_figures', rows.slice(i, i + UPLOAD_BATCH));
  }
  console.log(`  done: ${chunks.length} chunks${FIGURES ? ` and ${figures.length} pictures` : ''} stored for ${source}`);
}

for (const f of files) await ingest(f);
