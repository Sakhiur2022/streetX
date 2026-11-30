-- Car manual RAG: run once in Supabase -> SQL Editor (safe to run again).
-- The manual is the same for every user, so it is one shared table. Signed-in users can read it;
-- nobody can write it from the app. Only scripts/ingest-manual.mjs (service role key) fills it.

create extension if not exists vector with schema extensions;

create table if not exists public.manual_chunks (
  id          bigint generated always as identity primary key,
  source      text    not null,            -- PDF file name
  page        int     not null,            -- PDF page number, 1-based (not the number printed on the page)
  chunk       int     not null,            -- 0, 1, 2 ... within the page
  section     text,                        -- chapter / heading from the PDF outline, when it has one
  content_ja  text    not null,            -- original Japanese text
  content_en  text,                        -- machine translation made at ingest (null if it failed the number check)
  embedding   extensions.vector(768) not null,
  created_at  timestamptz not null default now(),
  unique (source, page, chunk)
);

alter table public.manual_chunks enable row level security;

drop policy if exists "signed-in users read the manual" on public.manual_chunks;
create policy "signed-in users read the manual" on public.manual_chunks
  for select to authenticated using (true);

create index if not exists manual_chunks_embedding_idx
  on public.manual_chunks using hnsw (embedding extensions.vector_cosine_ops);

-- Nearest passages to a query embedding. security invoker: runs as the caller, so the policy above applies.
create or replace function public.match_manual(
  query_embedding extensions.vector(768),
  match_count     int   default 6,
  min_similarity  float default 0
)
returns table (id bigint, source text, page int, chunk int, section text, content_ja text, content_en text, similarity float)
language sql stable security invoker
set search_path = public, extensions
as $$
  select m.id, m.source, m.page, m.chunk, m.section, m.content_ja, m.content_en,
         1 - (m.embedding <=> query_embedding) as similarity
  from public.manual_chunks m
  where 1 - (m.embedding <=> query_embedding) >= min_similarity
  order by m.embedding <=> query_embedding
  limit least(greatest(match_count, 1), 20);
$$;
