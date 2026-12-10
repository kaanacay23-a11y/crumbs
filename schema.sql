-- Crumbs v2 schema. Paste into Supabase > SQL Editor and run once.

-- 1) Every tab that went idle becomes a memory row
create table if not exists public.tabs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  chrome_tab_id int,
  url text not null,
  title text,
  domain text,
  category text default 'other',      -- shopping | video | learning | research | todo | other
  intent text,                        -- why the user opened it (search query that led here, or stated)
  summary text,
  why_it_matters text,
  open_question text,                 -- what an agent should ask: "Did you buy this, or should I close it?"
  suggested_action text,
  storage_path text,                  -- memory/{user}/{category}/{domain}/{date}-{slug}.md
  status text not null default 'open' check (status in ('open','done','kept','close_requested','closed')),
  idle_minutes int,
  captured_at timestamptz not null default now()
);
alter table public.tabs enable row level security;
drop policy if exists "own tabs" on public.tabs;
create policy "own tabs" on public.tabs for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
alter publication supabase_realtime add table public.tabs;

-- 2) The markdown memory tree that agents read: bucket "memory", one folder per user
insert into storage.buckets (id, name, public) values ('memory','memory', false)
  on conflict (id) do nothing;
drop policy if exists "own memory read" on storage.objects;
create policy "own memory read" on storage.objects for select
  using (bucket_id = 'memory' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "own memory write" on storage.objects;
create policy "own memory write" on storage.objects for insert
  with check (bucket_id = 'memory' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "own memory update" on storage.objects;
create policy "own memory update" on storage.objects for update
  using (bucket_id = 'memory' and (storage.foldername(name))[1] = auth.uid()::text);
