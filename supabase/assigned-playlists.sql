-- Admin-assigned locked (view-only) playlists.
-- Run once in Supabase SQL Editor. Idempotent.
-- Access is ONLY via the library-ops Edge Function (service role):
-- RLS is enabled with no policies, so anon/authenticated direct
-- PostgREST access is denied. Admin assigns; member reads via function.
create table if not exists public.assigned_playlists (
  playlist_id uuid not null references public.playlists (id) on delete cascade,
  user_id     uuid not null references public.profiles (id) on delete cascade,
  assigned_by uuid references public.profiles (id) on delete set null,
  created_at  timestamptz not null default now(),
  primary key (playlist_id, user_id)
);
create index if not exists assigned_playlists_user_idx
  on public.assigned_playlists (user_id);
alter table public.assigned_playlists enable row level security;
revoke all on public.assigned_playlists from anon, authenticated;
grant all on public.assigned_playlists to service_role;
-- Verification (expect 1 row, rowsecurity = true):
-- select tablename, rowsecurity from pg_tables
--  where schemaname = 'public' and tablename = 'assigned_playlists';
