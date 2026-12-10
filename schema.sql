-- Crumbs schema: paste into Supabase SQL editor and run.
create table if not exists public.crumbs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  url text not null,
  title text,
  domain text,
  why text,               -- "why did I open this?"
  thread text,            -- research thread it belongs to
  status text not null default 'open' check (status in ('open','done','dropped')),
  created_at timestamptz not null default now()
);
alter table public.crumbs enable row level security;
create policy "own crumbs" on public.crumbs for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
alter publication supabase_realtime add table public.crumbs;
