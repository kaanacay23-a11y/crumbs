-- Crumbs schema. Safe to run more than once (every statement is idempotent).
-- Apply as a migration, or paste into Supabase > SQL Editor.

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

alter table public.tabs
  add column if not exists url_key text,                                  -- url without tracking params / hash, for dedup
  add column if not exists content text,                                  -- page text or transcript excerpt, for search
  add column if not exists tab_open boolean not null default true,        -- is the real browser tab still open?
  add column if not exists capture_count int not null default 1,          -- how many times you drifted back to it
  add column if not exists last_seen_at timestamptz not null default now(),
  add column if not exists resolved_at timestamptz;

alter table public.tabs add column if not exists fts tsvector generated always as (
  setweight(to_tsvector('english'::regconfig, coalesce(title, '') || ' ' || coalesce(intent, '')), 'A') ||
  setweight(to_tsvector('english'::regconfig, coalesce(summary, '') || ' ' || coalesce(domain, '')), 'B') ||
  setweight(to_tsvector('english'::regconfig, coalesce(content, '')), 'C')
) stored;

create index if not exists tabs_user_status_idx on public.tabs (user_id, status, captured_at desc);
create index if not exists tabs_user_urlkey_idx on public.tabs (user_id, url_key);
create index if not exists tabs_fts_idx on public.tabs using gin (fts);

-- resolved_at: when a loop stopped being open
create or replace function public.tabs_touch() returns trigger language plpgsql as $$
begin
  if new.status is distinct from old.status then
    new.resolved_at := case when new.status = 'open' then null else now() end;
  end if;
  return new;
end $$;
drop trigger if exists tabs_touch on public.tabs;
create trigger tabs_touch before update on public.tabs for each row execute function public.tabs_touch();

alter table public.tabs enable row level security;
drop policy if exists "own tabs" on public.tabs;
create policy "own tabs" on public.tabs for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

do $$ begin
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'tabs') then
    alter publication supabase_realtime add table public.tabs;
  end if;
end $$;

-- 2) Agent keys: long-lived personal keys so Claude / Cursor / any MCP client can read your memory.
--    Only the sha256 of the key is stored; the dashboard shows the key once.
create table if not exists public.agent_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  name text not null default 'agent',
  key_hash text not null unique,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
alter table public.agent_keys enable row level security;
drop policy if exists "own keys" on public.agent_keys;
create policy "own keys" on public.agent_keys for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- 3) The markdown memory tree that agents read: bucket "memory", one folder per user
insert into storage.buckets (id, name, public) values ('memory', 'memory', false)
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
drop policy if exists "own memory delete" on storage.objects;
create policy "own memory delete" on storage.objects for delete
  using (bucket_id = 'memory' and (storage.foldername(name))[1] = auth.uid()::text);
