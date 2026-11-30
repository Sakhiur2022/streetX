# Owner's manual search (RAG) with pictures: setup

The Japanese manual PDF is split into page-bound chunks, translated to English once, embedded with Gemini and stored in
Supabase (pgvector). Every page is also rendered; Gemini finds the figures, which are cropped, captioned in English and kept
in a private Storage bucket. The app uses all of it in three places:

- **Ask**: Gemini gets a `search_manual` tool. Answers cite the PDF page, and the model can show a manual picture by citing
  it (it sees only the caption, never pixels; max 3 per answer). Numbers in answers must appear in the retrieved passages.
- **Manual** (under *More*): search box. Each result shows the English translation, the page's pictures, and the Japanese
  original one tap away. Tap a picture to enlarge it.
- **Advice**: car-related items get a `Manual · PDF p.N` chip when a close match exists. (No pictures here, by choice.)

## One-time setup

1. **Database**: Supabase -> SQL Editor. Run `supabase/manual.sql`, then `supabase/manual-figures.sql`.
   If the last statement of the second file is refused, create the policy in the dashboard as its comment says.
2. **Function** (you deploy from the dashboard): Edge Functions -> `gemini` -> paste the whole of `supabase/functions/gemini/index.ts`
   -> Deploy. It is one self-contained file. Make sure *Verify JWT* is off in the function's settings (the code checks the
   signed-in user itself) and that the `GEMINI_API_KEY` secret exists.
3. **Load the manual** (your laptop, **Node 22.13 or newer**):
   ```
   cd scripts
   cp .env.example .env        # add SUPABASE_SERVICE_ROLE_KEY and GEMINI_API_KEY
   npm install
   node --env-file=.env ingest-manual.mjs path/to/fielder.pdf --dry-run   # no API calls
   node --env-file=.env ingest-manual.mjs path/to/fielder.pdf             # the real run
   ```
   The dry run prints what it extracted and saves one rendered page as a PNG in `scripts/out/`. Open it: if it looks like the
   PDF page, pictures will work. The real run translates, finds figures, embeds and uploads. If it stops (rate limit, network),
   run the same command again: finished work is cached in `scripts/out/` and not repeated or paid for twice.
   The service role key bypasses all security. It lives only in `scripts/.env` (git-ignored); never put it in the app.
4. Reload the app (the service worker cache is now v3).

## Options

`--no-figures` skip pictures, `--no-translate` skip English, `--fresh` ignore the cache, `--dry-run` extract only.
Env: `GEMINI_MODEL` (translation), `GEMINI_VISION_MODEL` (finding figures; defaults to `GEMINI_MODEL`). A stronger model for
the one-time run gives better translations and tighter crops.

## Tuning

| Setting | Where | Default | Raise it when... |
|---|---|---|---|
| `LINK_MIN_SIMILARITY` | `js/manual.js` | 0.55 | Advice chips point at unrelated pages. Lower it if no chips appear. |
| `TAB_MIN_SIMILARITY` | `js/manual.js` | 0.4 | The Manual tab shows junk for nonsense queries. |
| `MANUAL_MIN_SIMILARITY` | Supabase secret | 0.5 | Ask quotes irrelevant passages. |
| `FIG_*` constants | `scripts/ingest-manual.mjs` | | Crops include tiny icons (raise `FIG_MIN_SIDE`) or miss small diagrams (lower it). |

## Things to know

- Page numbers are **PDF page numbers**, not the numbers printed on the page.
- Captions follow the same rule as translations: a caption containing a number that is not printed on that page is dropped
  (the picture is still shown, without a caption). Figure captions are also fed into the page's embeddings, so a search can
  find a page by what its diagram shows.
- Scanned PDF (no text layer): the script warns. OCR it first (`ocrmypdf -l jpn in.pdf out.pdf`).
- If rendered Japanese shows as empty boxes in the sample PNG, the PDF does not embed its fonts; install a Japanese font on
  the laptop (e.g. Noto Sans CJK JP) and run again with `--fresh`.
- Cost: roughly one vision call per page plus one translation call per ~6 chunks, once. Re-running costs nothing for
  finished pages.
- Pictures are cropped by a model, so a crop is occasionally a little loose or splits a diagram. Tapping a picture shows it larger.
- Changing `GEMINI_EMBED_MODEL` later means re-running with `--fresh` (vectors from different models can't be mixed).
- The manual and its pictures are shared by every signed-in user. Anyone signed in can read them; nobody can change them from the app.
