// Rendering for the owner's manual (Manual tab, Advice links, passage sheet). Pure string building, no network.
// The manual is Japanese. The English is a machine translation made when the manual was loaded, so it is always
// labelled as such, and the Japanese original is one tap away.
import { esc } from './util.js';

// A fact only gets a manual link when the passage is this close. Tune it after you have seen real matches
// (the Manual tab shows nothing about scores on purpose; raise this if links look random, lower it if they are rare).
export const LINK_MIN_SIMILARITY = 0.55;
// Advice items of these kinds are about the car itself; money and paperwork items have nothing in the manual.
export const TAB_MIN_SIMILARITY = 0.4; // the Manual tab is more forgiving than the Advice links
export const LINK_KINDS = ['service', 'economy'];

export const pageLabel = h => `PDF p.${h.page}`;
const where = h => [pageLabel(h), h.section].filter(Boolean).join(' · ');

const paras = t => String(t ?? '').split(/\n+/).filter(Boolean).map(l => `<p>${esc(l)}</p>`).join('');
const NOTE = 'English is a machine translation. Check the Japanese original for numbers and warnings.';

// A picture cropped from the manual. The <img> has no src yet: app.js swaps in a signed link (data-figpath) after painting.
// Same inked frame and dashed rule as the Ask charts; see .fig in style.css for the paper / dark-mode treatment.
export const figureHtml = f => {
  const cap = f.caption || `Figure from the manual, PDF page ${f.page}`;
  const w = Number(f.width) || 800, h = Number(f.height) || 600;
  return `<figure class="vis fig">
    <button type="button" class="figbtn" data-fig="${esc(f.path)}" data-cap="${esc(f.caption ?? '')}" data-page="${esc(f.page)}" aria-label="Enlarge: ${esc(cap)}">
      <span class="figpaper"><img data-figpath="${esc(f.path)}" alt="${esc(cap)}" width="${w}" height="${h}" style="aspect-ratio:${w}/${h}" loading="lazy" decoding="async"></span>
    </button>
    <figcaption>${f.caption ? `${esc(f.caption)} ` : ''}<span class="fnote">Manual, PDF p.${esc(f.page)}</span></figcaption>
  </figure>`;
};
export const figuresBlock = list => (list?.length ? `<div class="figs">${list.map(figureHtml).join('')}</div>` : '');

// One search result on the Manual tab.
export function passageCard(h) {
  return `<li class="mpass">
    <div class="mhead"><h3>${esc(pageLabel(h))}</h3>${h.section ? `<span class="msec">${esc(h.section)}</span>` : ''}</div>
    ${h.english ? `<div class="mtext">${paras(h.english)}</div><p class="fnote">${NOTE}</p>` : `<p class="fnote">Not translated. Original Japanese:</p><div class="mtext" lang="ja">${paras(h.japanese)}</div>`}
    ${figuresBlock(h.figures)}
    ${h.english ? `<details class="mja"><summary>Japanese original</summary><div class="mtext" lang="ja">${paras(h.japanese)}</div></details>` : ''}
  </li>`;
}

// Bottom sheet for one passage (opened from an Ask answer or an Advice item).
export function passageSheet(p) {
  if (!p) return '<p class="err">That manual passage no longer exists.</p>';
  return `<h2 class="mh">Owner's manual</h2>
    <p class="mut small">${esc(where(p))}${p.source ? ` · ${esc(p.source)}` : ''}</p>
    ${p.content_en ? `<div class="mtext">${paras(p.content_en)}</div><p class="fnote">${NOTE}</p>` : '<p class="fnote">Not translated.</p>'}
    <details class="mja" ${p.content_en ? '' : 'open'}><summary>Japanese original</summary><div class="mtext" lang="ja">${paras(p.content_ja)}</div></details>`;
}

// The "Manual" chip shown on an Advice card.
export const manualChip = link => link
  ? `<div class="evid"><span>Manual</span><button type="button" class="chip ev" data-man="${esc(link.id)}">${esc(pageLabel(link))}${link.section ? ` · ${esc(link.section.split(' > ').pop())}` : ''}</button></div>`
  : '';
