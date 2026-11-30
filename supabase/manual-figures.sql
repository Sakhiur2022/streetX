-- Pictures from the owner's manual. Run once in Supabase -> SQL Editor (safe to run again), after manual.sql.
-- Figures are cropped from the PDF by scripts/ingest-manual.mjs and kept in a PRIVATE Storage bucket called "manual".
-- Signed-in users can read them (the app asks for short-lived signed links); only the ingest script can write.

create table if not exists public.manual_figures (
  id          bigint generated always as identity primary key,
  source      text not null,        -- PDF file name (same as manual_chunks.source)
  page        int  not null,        -- PDF page number, 1-based
  idx         int  not null,        -- order of the figure on its page
  caption_en  text,                 -- English caption (null if it failed the number check)
  width       int  not null,        -- pixels, so the page doesn't jump while images load
  height      int  not null,
  path        text not null,        -- object path inside the "manual" bucket
  created_at  timestamptz not null default now(),
  unique (source, page, idx)
);

create index if not exists manual_figures_page_idx on public.manual_figures (source, page);

alter table public.manual_figures enable row level security;
drop policy if exists "signed-in users read manual figures" on public.manual_figures;
create policy "signed-in users read manual figures" on public.manual_figures
  for select to authenticated using (true);

insert into storage.buckets (id, name, public)
values ('manual', 'manual', false)
on conflict (id) do nothing;

-- If this statement is refused ("must be owner of table objects"), create the same policy in the dashboard instead:
-- Storage -> Policies -> bucket "manual" -> New policy -> SELECT, role authenticated, expression: bucket_id = 'manual'
drop policy if exists "signed-in users read manual images" on storage.objects;
create policy "signed-in users read manual images" on storage.objects
  for select to authenticated using (bucket_id = 'manual');
