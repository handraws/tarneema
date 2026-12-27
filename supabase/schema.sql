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
  if new.role is distinct from old.role
     and auth.uid() is not null
     and not public.is_admin() then
    raise exception 'Only an admin can change roles';
  end if;
  -- Email belongs to the auth account; nobody edits it via the API.
  if new.email is distinct from old.email and auth.uid() is not null then
    raise exception 'Email cannot be changed here';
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
grant select, update on public.profiles to authenticated;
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


-- ===========================================================================
-- Shared playlists (folded in from shared-playlists.sql, 27 Dec 2026).
-- Existing projects: run supabase/shared-playlists.sql instead of this
-- whole file. Fresh installs get everything in one run.
-- ===========================================================================


-- Owner email denormalised onto the playlist so members can see who
-- shared it (profiles are own-row-only under RLS).
alter table public.playlists add column if not exists owner_email text;
update public.playlists p
set owner_email = pr.email
from public.profiles pr
where pr.id = p.owner_id and p.owner_email is null;

create or replace function public.set_playlist_owner_email()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.owner_email is null then
    select email into new.owner_email
    from public.profiles where id = new.owner_id;
  end if;
  return new;
end;
$$;

drop trigger if exists playlists_owner_email on public.playlists;
create trigger playlists_owner_email
  before insert on public.playlists
  for each row execute function public.set_playlist_owner_email();

-- Ownership can never be transferred via the API (editor members may
-- rename a shared playlist, but owner_id must not move).
create or replace function public.protect_playlist_owner()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.owner_id is distinct from old.owner_id and auth.uid() is not null then
    raise exception 'Playlist owner cannot be changed';
  end if;
  return new;
end;
$$;

drop trigger if exists playlists_protect_owner on public.playlists;
create trigger playlists_protect_owner
  before update on public.playlists
  for each row execute function public.protect_playlist_owner();

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table if not exists public.playlist_members (
  playlist_id uuid not null references public.playlists (id) on delete cascade,
  user_id     uuid not null references public.profiles (id) on delete cascade,
  -- Denormalised so the owner can see who they shared with.
  email       text,
  role        text not null default 'editor' check (role in ('editor', 'viewer')),
  created_at  timestamptz not null default now(),
  primary key (playlist_id, user_id)
);

create table if not exists public.playlist_invites (
  id          uuid primary key default gen_random_uuid(),
  playlist_id uuid not null references public.playlists (id) on delete cascade,
  email       text not null check (position('@' in email) > 1),
  role        text not null default 'editor' check (role in ('editor', 'viewer')),
  invited_by  uuid references public.profiles (id) on delete set null,
  created_at  timestamptz not null default now()
);

create unique index if not exists playlist_invites_unique_email
  on public.playlist_invites (playlist_id, lower(email));
create index if not exists playlist_members_user_idx
  on public.playlist_members (user_id);
create index if not exists playlist_invites_email_idx
  on public.playlist_invites (lower(email));

-- ---------------------------------------------------------------------------
-- Helpers (security definer: no RLS recursion between playlists,
-- playlist_items and playlist_members policies)
-- ---------------------------------------------------------------------------

create or replace function public.is_playlist_owner(p_playlist_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.playlists
    where id = p_playlist_id and owner_id = auth.uid()
  );
$$;

create or replace function public.playlist_member_role(p_playlist_id uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select role from public.playlist_members
  where playlist_id = p_playlist_id and user_id = auth.uid();
$$;

create or replace function public.can_read_playlist(p_playlist_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_playlist_owner(p_playlist_id)
      or public.playlist_member_role(p_playlist_id) is not null;
$$;

create or replace function public.can_edit_playlist(p_playlist_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_playlist_owner(p_playlist_id)
      or public.playlist_member_role(p_playlist_id) = 'editor';
$$;

-- ---------------------------------------------------------------------------
-- Invite + claim RPCs
-- ---------------------------------------------------------------------------

-- Owner invites by email. Returns one row: status 'member' when the
-- email already has an account (added/updated immediately), or
-- 'invited' for a pending invite claimed on their first sign-in.
create or replace function public.invite_to_playlist(
  p_playlist_id uuid, p_email text, p_role text default 'editor'
)
returns table (status text, email text, role text)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_email text := lower(btrim(p_email));
  v_role text := case when p_role = 'viewer' then 'viewer' else 'editor' end;
  v_user uuid;
begin
  if auth.uid() is null or not public.is_playlist_owner(p_playlist_id) then
    raise exception 'Only the playlist owner can invite people';
  end if;
  if v_email is null or position('@' in v_email) <= 1 then
    raise exception 'Enter a valid email address';
  end if;
  if exists (select 1 from public.playlists
             where id = p_playlist_id and deleted_at is not null) then
    raise exception 'This playlist has been deleted';
  end if;
  select id into v_user from public.profiles where lower(email) = v_email;
  if v_user is not null then
    if v_user = auth.uid() then
      raise exception 'You already own this playlist';
    end if;
    insert into public.playlist_members (playlist_id, user_id, email, role)
    values (p_playlist_id, v_user, v_email, v_role)
    on conflict (playlist_id, user_id)
      do update set role = excluded.role, email = excluded.email;
    delete from public.playlist_invites
    where playlist_id = p_playlist_id and lower(email) = v_email;
    return query select 'member'::text, v_email, v_role;
  else
    insert into public.playlist_invites (playlist_id, email, role, invited_by)
    values (p_playlist_id, v_email, v_role, auth.uid())
    on conflict (playlist_id, lower(email))
      do update set role = excluded.role, invited_by = excluded.invited_by;
    return query select 'invited'::text, v_email, v_role;
  end if;
end;
$$;

-- Called by the app on every sync: turn pending invites for my email
-- into memberships. Returns how many were claimed.
create or replace function public.claim_playlist_invites()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text;
  v_count integer;
begin
  if auth.uid() is null then return 0; end if;
  select lower(email) into v_email from public.profiles where id = auth.uid();
  if v_email is null then return 0; end if;
  insert into public.playlist_members (playlist_id, user_id, email, role)
  select i.playlist_id, auth.uid(), v_email, i.role
  from public.playlist_invites i
  join public.playlists p on p.id = i.playlist_id and p.deleted_at is null
  where lower(i.email) = v_email
    and p.owner_id <> auth.uid()
  on conflict (playlist_id, user_id) do update set role = excluded.role;
  get diagnostics v_count = row_count;
  delete from public.playlist_invites where lower(email) = v_email;
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------------
-- RLS: replace owner-only playlist policies with owner + member access
-- ---------------------------------------------------------------------------

alter table public.playlist_members enable row level security;
alter table public.playlist_invites enable row level security;

drop policy if exists playlists_own on public.playlists;
drop policy if exists playlists_select on public.playlists;
create policy playlists_select on public.playlists
  for select to authenticated
  using (public.can_read_playlist(id));

drop policy if exists playlists_insert_own on public.playlists;
create policy playlists_insert_own on public.playlists
  for insert to authenticated
  with check (owner_id = auth.uid());

-- Owner full update (incl. tombstone delete); editor members may
-- update (rename) but the protect trigger stops owner transfer, and
-- only the owner can tombstone: enforced by requiring deleted_at to
-- stay null for non-owners in the check below via a second policy.
drop policy if exists playlists_update_owner on public.playlists;
create policy playlists_update_owner on public.playlists
  for update to authenticated
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid());

drop policy if exists playlists_update_editor on public.playlists;
create policy playlists_update_editor on public.playlists
  for update to authenticated
  using (public.playlist_member_role(id) = 'editor' and deleted_at is null)
  with check (public.playlist_member_role(id) = 'editor' and deleted_at is null);

drop policy if exists playlists_delete_owner on public.playlists;
create policy playlists_delete_owner on public.playlists
  for delete to authenticated
  using (owner_id = auth.uid());

drop policy if exists playlist_items_own on public.playlist_items;
drop policy if exists playlist_items_select on public.playlist_items;
create policy playlist_items_select on public.playlist_items
  for select to authenticated
  using (public.can_read_playlist(playlist_id));

drop policy if exists playlist_items_write on public.playlist_items;
create policy playlist_items_write on public.playlist_items
  for insert to authenticated
  with check (public.can_edit_playlist(playlist_id));

drop policy if exists playlist_items_update on public.playlist_items;
create policy playlist_items_update on public.playlist_items
  for update to authenticated
  using (public.can_edit_playlist(playlist_id))
  with check (public.can_edit_playlist(playlist_id));

drop policy if exists playlist_items_delete on public.playlist_items;
create policy playlist_items_delete on public.playlist_items
  for delete to authenticated
  using (public.can_edit_playlist(playlist_id));

-- Members: I see my own memberships; the owner sees/manages all
-- members of their playlists; a member can delete their own row
-- (leave). Direct inserts are owner-only (invites go via the RPC).
drop policy if exists playlist_members_select on public.playlist_members;
create policy playlist_members_select on public.playlist_members
  for select to authenticated
  using (user_id = auth.uid() or public.is_playlist_owner(playlist_id));

drop policy if exists playlist_members_insert_owner on public.playlist_members;
create policy playlist_members_insert_owner on public.playlist_members
  for insert to authenticated
  with check (public.is_playlist_owner(playlist_id));

drop policy if exists playlist_members_update_owner on public.playlist_members;
create policy playlist_members_update_owner on public.playlist_members
  for update to authenticated
  using (public.is_playlist_owner(playlist_id))
  with check (public.is_playlist_owner(playlist_id));

drop policy if exists playlist_members_delete on public.playlist_members;
create policy playlist_members_delete on public.playlist_members
  for delete to authenticated
  using (user_id = auth.uid() or public.is_playlist_owner(playlist_id));

-- Invites: owner manages; invitees never read them directly (the
-- claim RPC is security definer).
drop policy if exists playlist_invites_owner on public.playlist_invites;
create policy playlist_invites_owner on public.playlist_invites
  for all to authenticated
  using (public.is_playlist_owner(playlist_id))
  with check (public.is_playlist_owner(playlist_id));

-- ---------------------------------------------------------------------------
-- Grants (PostgREST checks these before RLS; see schema.sql note)
-- ---------------------------------------------------------------------------

grant all on public.playlist_members, public.playlist_invites to service_role;
grant select, insert, update, delete
  on public.playlist_members, public.playlist_invites to authenticated;
revoke all on public.playlist_members, public.playlist_invites from anon;

revoke all on function public.is_playlist_owner(uuid) from public, anon;
revoke all on function public.playlist_member_role(uuid) from public, anon;
revoke all on function public.can_read_playlist(uuid) from public, anon;
revoke all on function public.can_edit_playlist(uuid) from public, anon;
revoke all on function public.invite_to_playlist(uuid, text, text) from public, anon;
revoke all on function public.claim_playlist_invites() from public, anon;
grant execute on function public.is_playlist_owner(uuid) to authenticated, service_role;
grant execute on function public.playlist_member_role(uuid) to authenticated, service_role;
grant execute on function public.can_read_playlist(uuid) to authenticated, service_role;
grant execute on function public.can_edit_playlist(uuid) to authenticated, service_role;
grant execute on function public.invite_to_playlist(uuid, text, text) to authenticated, service_role;
grant execute on function public.claim_playlist_invites() to authenticated, service_role;

-- Verification: expect both tables rowsecurity = true.
-- select tablename, rowsecurity from pg_tables
-- where schemaname = 'public'
--   and tablename in ('playlist_members', 'playlist_invites')
-- order by tablename;

-- ---------------------------------------------------------------------------
-- Owner-only sharing list + Realtime (added 27 Dec 2026, re-run safe)
-- Only the playlist owner can add/remove people or change roles:
-- invite_to_playlist checks ownership, playlist_members insert/update
-- policies are owner-only, delete is owner-or-self (leave), invites
-- are owner-only. Members never see Share with people in the app.
-- ---------------------------------------------------------------------------

create or replace function public.list_playlist_sharing(p_playlist_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.uid() is null or not public.is_playlist_owner(p_playlist_id) then
    raise exception 'Only the playlist owner can view sharing';
  end if;
  return jsonb_build_object(
    'members', coalesce((
      select jsonb_agg(jsonb_build_object(
        'playlist_id', m.playlist_id, 'user_id', m.user_id,
        'email', m.email, 'role', m.role, 'created_at', m.created_at)
        order by m.created_at)
      from public.playlist_members m where m.playlist_id = p_playlist_id
    ), '[]'::jsonb),
    'invites', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', i.id, 'playlist_id', i.playlist_id,
        'email', i.email, 'role', i.role, 'created_at', i.created_at)
        order by i.created_at)
      from public.playlist_invites i where i.playlist_id = p_playlist_id
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.list_playlist_sharing(uuid) from public, anon;
grant execute on function public.list_playlist_sharing(uuid)
  to authenticated, service_role;

-- Instant updates: publish playlist tables to Realtime (RLS still
-- scopes delivery per user) and send full old rows so DELETE events
-- can be RLS-filtered too.
alter table public.playlists replica identity full;
alter table public.playlist_items replica identity full;
alter table public.playlist_members replica identity full;
alter table public.playlist_invites replica identity full;

do $$
declare t text;
begin
  foreach t in array array[
    'playlists', 'playlist_items', 'playlist_members', 'playlist_invites']
  loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
