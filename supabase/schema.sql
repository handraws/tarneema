-- Tarneema accounts schema (Phase 1+2 scaffold, 27 Dec 2026)
-- Paste the whole file into Supabase Dashboard -> SQL Editor -> Run.
-- Idempotent: safe to re-run. Creates tables, RLS policies, triggers.
--
-- Roles: viewer (default) | contributor (add songs) | editor (add+edit)
--        | admin (Andrew only: delete, duplicates, roles, database).
-- Contributor publishing is DIRECT (decided 27 Dec 2026) — song_submissions
-- exists only as a future optional approval queue and is unused for now.
-- The song library itself stays as data/library.json on GitHub; song_id
-- columns below reference ids in that file (no FK possible, by design).
--
-- AFTER Andrew has signed in once in the app, make him admin by running
-- the UPDATE at the very bottom of this file with his email filled in.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table if not exists public.profiles (
  id           uuid primary key references auth.users (id) on delete cascade,
  email        text,
  display_name text,
  role         text not null default 'viewer'
               check (role in ('viewer', 'contributor', 'editor', 'admin')),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create table if not exists public.playlists (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null references public.profiles (id) on delete cascade,
  name       text not null check (char_length(btrim(name)) > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table if not exists public.playlist_items (
  id               uuid primary key default gen_random_uuid(),
  playlist_id      uuid not null references public.playlists (id) on delete cascade,
  -- Order within the playlist (0, 1, 2, ...).
  position         integer not null default 0,
  kind             text not null default 'song' check (kind in ('song', 'note')),
  song_id          text,
  transpose_offset integer not null default 0
                   check (transpose_offset between -11 and 11),
  note             text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  deleted_at       timestamptz,
  check (
    (kind = 'song' and song_id is not null)
    or (kind = 'note' and note is not null)
  )
);

create table if not exists public.favourites (
  owner_id   uuid not null references public.profiles (id) on delete cascade,
  song_id    text not null,
  created_at timestamptz not null default now(),
  primary key (owner_id, song_id)
);

-- Written only by Edge Functions (service role) in later phases.
create table if not exists public.audit_log (
  id           uuid primary key default gen_random_uuid(),
  actor_id     uuid references public.profiles (id) on delete set null,
  role_at_time text,
  action       text not null,
  song_id      text,
  song_title   text,
  before       jsonb,
  after        jsonb,
  created_at   timestamptz not null default now()
);

-- Future optional approval queue; unused while contributors publish directly.
create table if not exists public.song_submissions (
  id             uuid primary key default gen_random_uuid(),
  contributor_id uuid not null references public.profiles (id) on delete cascade,
  song           jsonb not null,
  status         text not null default 'pending'
                 check (status in ('pending', 'approved', 'rejected')),
  reviewer_id    uuid references public.profiles (id) on delete set null,
  review_note    text,
  created_at     timestamptz not null default now(),
  reviewed_at    timestamptz
);

create index if not exists playlists_owner_idx
  on public.playlists (owner_id) where deleted_at is null;
create index if not exists playlist_items_playlist_idx
  on public.playlist_items (playlist_id, position) where deleted_at is null;
create index if not exists audit_log_created_idx
  on public.audit_log (created_at desc);
create index if not exists song_submissions_status_idx
  on public.song_submissions (status, created_at);

-- ---------------------------------------------------------------------------
-- Helpers (security definer so RLS policies can check roles without
-- recursing into profiles' own policies)
-- ---------------------------------------------------------------------------

create or replace function public.current_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select role from public.profiles where id = auth.uid()),
    'viewer'
  );
$$;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.current_role() = 'admin';
$$;

create or replace function public.is_editor_or_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.current_role() in ('editor', 'admin');
$$;

-- ---------------------------------------------------------------------------
-- Triggers: updated_at, auto-profile on signup, role protection
-- ---------------------------------------------------------------------------

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists profiles_touch on public.profiles;
create trigger profiles_touch
  before update on public.profiles
  for each row execute function public.touch_updated_at();

drop trigger if exists playlists_touch on public.playlists;
create trigger playlists_touch
  before update on public.playlists
  for each row execute function public.touch_updated_at();

drop trigger if exists playlist_items_touch on public.playlist_items;
create trigger playlist_items_touch
  before update on public.playlist_items
  for each row execute function public.touch_updated_at();

-- Every new auth user gets a viewer profile automatically.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, display_name, role)
  values (
    new.id,
    new.email,
    coalesce(
      new.raw_user_meta_data ->> 'full_name',
      new.raw_user_meta_data ->> 'name'
    ),
    'viewer'
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Role/email are never user-writable: only an admin (or the service role /
-- SQL editor, where auth.uid() is null) may change it. This holds even
-- if a client crafts its own REST request.
create or replace function public.protect_profile_role()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.role is distinct from old.role and auth.uid() is not null then
    if not public.is_admin() then
      raise exception 'Only an admin can change roles';
    end if;
    if old.id = auth.uid() or old.role = 'admin' or new.role = 'admin' then
      raise exception 'That role change is not allowed';
    end if;
  end if;
  if new.email is distinct from old.email and auth.uid() is not null then
    raise exception 'Email cannot be changed here';
  end if;
  if new.created_at is distinct from old.created_at and auth.uid() is not null then
    raise exception 'Join date cannot be changed here';
  end if;
  -- Avatar must be the person's own uploaded object (or null):
  -- an arbitrary https URL would make every member's browser load
  -- an attacker-chosen host in presence/member lists.
  if new.avatar_url is distinct from old.avatar_url
     and auth.uid() is not null
     and new.avatar_url is not null
     and new.avatar_url !~ ('/storage/v1/object/public/avatars/'
       || old.id::text || '/avatar\.jpg(\?v=[0-9]+)?$') then
    raise exception 'Avatar must be your uploaded photo';
  end if;
  if new.display_name is distinct from old.display_name and auth.uid() is not null then
    if btrim(coalesce(new.display_name, '')) = ''
       or char_length(btrim(new.display_name)) > 100 then
      raise exception 'Name must be 1-100 characters';
    end if;
    -- Direct-PATCH parity with set_display_name: only the admin
    -- themself may rename an admin account.
    if old.role = 'admin' and old.id <> auth.uid() then
      raise exception 'Admin accounts are protected';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_protect_role on public.profiles;
create trigger profiles_protect_role
  before update on public.profiles
  for each row execute function public.protect_profile_role();

-- ---------------------------------------------------------------------------
-- Row Level Security: default deny, own-row access, admin reads all
-- ---------------------------------------------------------------------------

alter table public.profiles         enable row level security;
alter table public.playlists        enable row level security;
alter table public.playlist_items   enable row level security;
alter table public.favourites       enable row level security;
alter table public.audit_log        enable row level security;
alter table public.song_submissions enable row level security;

-- profiles: read/update own row; admin reads/updates all (People screen).
-- No insert/delete policies: rows are created by the signup trigger and
-- removed by auth-user cascade only.
drop policy if exists profiles_select_own on public.profiles;
create policy profiles_select_own on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.is_admin());

drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own on public.profiles
  for update to authenticated
  using (id = auth.uid() or public.is_admin())
  with check (id = auth.uid() or public.is_admin());

-- playlists: full CRUD on own rows only.
drop policy if exists playlists_own on public.playlists;
create policy playlists_own on public.playlists
  for all to authenticated
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid());

-- playlist_items: access via owning playlist.
drop policy if exists playlist_items_own on public.playlist_items;
create policy playlist_items_own on public.playlist_items
  for all to authenticated
  using (exists (
    select 1 from public.playlists p
    where p.id = playlist_id and p.owner_id = auth.uid()
  ))
  with check (exists (
    select 1 from public.playlists p
    where p.id = playlist_id and p.owner_id = auth.uid()
  ));

-- favourites: own rows only.
drop policy if exists favourites_own on public.favourites;
create policy favourites_own on public.favourites
  for all to authenticated
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid());

-- audit_log: admin reads all, users read their own entries, nobody
-- writes directly (Edge Functions use the service role, bypassing RLS).
drop policy if exists audit_log_select on public.audit_log;
create policy audit_log_select on public.audit_log
  for select to authenticated
  using (actor_id = auth.uid() or public.is_admin());

-- song_submissions (future queue): contributor inserts/reads own;
-- editor/admin read all and review.
drop policy if exists song_submissions_insert_own on public.song_submissions;
create policy song_submissions_insert_own on public.song_submissions
  for insert to authenticated
  with check (contributor_id = auth.uid());

drop policy if exists song_submissions_select on public.song_submissions;
create policy song_submissions_select on public.song_submissions
  for select to authenticated
  using (contributor_id = auth.uid() or public.is_editor_or_admin());

drop policy if exists song_submissions_review on public.song_submissions;
create policy song_submissions_review on public.song_submissions
  for update to authenticated
  using (public.is_editor_or_admin())
  with check (public.is_editor_or_admin());

-- Table privileges. RLS policies are not enough on their own: PostgREST
-- checks GRANTs first, and projects created with "Grant API access to
-- new tables automatically" unticked start with NO privileges for any
-- API role — including service_role, which bypasses RLS but still needs
-- grants (missing grants = 403 "permission denied for table ...", which
-- broke People/Activity and role-based saves on 27 Dec 2026). Grant
-- explicitly so this schema works either way. anon gets nothing.
grant all on public.profiles, public.playlists, public.playlist_items,
  public.favourites, public.audit_log, public.song_submissions
  to service_role;
grant select, insert, update, delete
  on public.playlists, public.playlist_items, public.favourites
  to authenticated;
grant select on public.profiles to authenticated;
revoke update on public.profiles from authenticated;
grant update (display_name, avatar_url) on public.profiles to authenticated;
grant select on public.audit_log to authenticated;
grant select, insert, update on public.song_submissions to authenticated;
revoke all on public.profiles, public.playlists, public.playlist_items,
  public.favourites, public.audit_log, public.song_submissions from anon;
grant usage, select on all sequences in schema public
  to service_role, authenticated;
revoke all on function public.current_role() from public, anon;
revoke all on function public.is_admin() from public, anon;
revoke all on function public.is_editor_or_admin() from public, anon;
grant execute on function public.current_role() to authenticated, service_role;
grant execute on function public.is_admin() to authenticated, service_role;
grant execute on function public.is_editor_or_admin() to authenticated, service_role;
-- Future tables get service_role access automatically.
alter default privileges in schema public
  grant all on tables to service_role;
alter default privileges in schema public
  grant usage, select on sequences to service_role, authenticated;

-- ---------------------------------------------------------------------------
-- Andrew becomes admin: sign in once in the app first (creates the
-- profile), then replace the email below and run just this statement.
-- ---------------------------------------------------------------------------
-- update public.profiles set role = 'admin'
-- where email = 'ANDREW_EMAIL_HERE';

-- ---------------------------------------------------------------------------
-- Verification (run after the schema, and again after signing in):
-- expect 6 tables with rowsecurity = true, then your profile row.
-- ---------------------------------------------------------------------------
-- select tablename, rowsecurity from pg_tables
-- where schemaname = 'public'
--   and tablename in ('profiles','playlists','playlist_items',
--                     'favourites','audit_log','song_submissions')
-- order by tablename;
-- select email, display_name, role, created_at from public.profiles
-- order by created_at;
