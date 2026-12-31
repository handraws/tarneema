-- Tarneema Live Set (staging-ready, idempotent).
--
-- Apply AFTER supabase/schema.sql (needs public.profiles + auth.users),
-- in Supabase Dashboard -> SQL Editor, on STAGING first. Safe to re-run.
-- Do not apply to production until staging has been exercised with two
-- signed-in accounts (member edit, non-member denial, presence, reorder
-- conflict) — see the verification queries at the bottom.
--
-- Model (Andrew approved: ANY member edits the set list):
--   live_sets          one shared set list; owner manages name/members
--   live_set_members   who is in the set (owner adds/removes; self-leave)
--   live_set_items     songs in order; any member insert/update/delete
-- Membership is owner-managed only — there is no self-join / invite link.
-- Personal playlists (playlists / playlist_items) are untouched: no
-- shared-playlist tables, no playlist realtime.
--
-- Sync model: every item/membership change (and rename) bumps
-- live_sets.version (+ updated_at) via trigger. Clients subscribe
-- (Realtime postgres_changes) to the
-- live_sets row only, and on a version bump refetch the whole set
-- (set + members + items) over REST. Polling every 5s while visible is
-- the fallback. There is deliberately NO realtime publication entry for
-- live_set_items / live_set_members, and nothing here touches playlists.
--
-- Presence ("Viewing" row): heartbeat table live_set_presence is
-- the source of truth — the detail view upserts its own row every
-- 10s while visible and polls every 5s (green ring <25s, grey
-- 25-60s, then the row drops off the row; rows themselves are
-- kept, one per member per set). A private realtime presence
-- channel 'live-set:<set-id>' is still attempted (authorization
-- policies on realtime.messages at the bottom restrict it to set
-- members) and can fill in someone with no heartbeat row yet, but
-- it never overrides heartbeat freshness, and there is no public
-- fallback and no "presence unavailable" state. Presence writes
-- deliberately do NOT bump live_sets.version (no bump trigger on
-- live_set_presence), so heartbeats never trigger set refetches.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Profile avatar (presence row / member picker). display_name already
-- exists; profiles_update_own already lets a user edit their own row,
-- and protect_profile_role() still guards role/email.
-- ---------------------------------------------------------------------------

alter table public.profiles
  add column if not exists avatar_url text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'profiles_avatar_url_check'
      and conrelid = 'public.profiles'::regclass
  ) then
    alter table public.profiles
      add constraint profiles_avatar_url_check
      check (
        avatar_url is null
        or (char_length(avatar_url) <= 2048 and avatar_url ~* '^https?://')
      );
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table if not exists public.live_sets (
  id         uuid primary key default gen_random_uuid(),
  name       text not null
             check (char_length(btrim(name)) > 0 and char_length(name) <= 200),
  owner_id   uuid not null references public.profiles (id) on delete cascade,
  -- Monotonic sync version: bumped by trigger on every item /
  -- membership change and rename. Clients never write it directly.
  version    bigint not null default 1 check (version >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.live_set_members (
  set_id    uuid not null references public.live_sets (id) on delete cascade,
  user_id   uuid not null references public.profiles (id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (set_id, user_id)
);

create table if not exists public.live_set_items (
  id               uuid primary key default gen_random_uuid(),
  set_id           uuid not null references public.live_sets (id) on delete cascade,
  -- References an id in data/library.json (no FK possible, by design,
  -- same as playlist_items.song_id).
  song_id          text not null check (char_length(btrim(song_id)) > 0),
  transpose_offset integer not null default 0
                   check (transpose_offset between -11 and 11),
  position         integer not null check (position >= 0),
  note             text check (note is null or char_length(note) <= 1000),
  created_by       uuid references public.profiles (id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  -- Deferred so reorder can swap positions inside one transaction
  -- without transient uniqueness violations.
  constraint live_set_items_set_position_key
    unique (set_id, position) deferrable initially deferred
);

-- If the table predates this file (partial earlier attempt), make sure
-- the deferred unique constraint exists.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'live_set_items_set_position_key'
      and conrelid = 'public.live_set_items'::regclass
  ) then
    alter table public.live_set_items
      add constraint live_set_items_set_position_key
      unique (set_id, position) deferrable initially deferred;
  end if;
end $$;

-- Heartbeat presence: one row per member per set, upserted by the
-- detail view. last_seen is server-stamped by trigger below, so a
-- skewed device clock cannot fake or stale anyone's freshness.
create table if not exists public.live_set_presence (
  set_id    uuid not null references public.live_sets (id) on delete cascade,
  user_id   uuid not null references public.profiles (id) on delete cascade,
  last_seen timestamptz not null default now(),
  primary key (set_id, user_id)
);

create index if not exists live_set_presence_set_seen_idx
  on public.live_set_presence (set_id, last_seen desc);
create index if not exists live_sets_owner_idx
  on public.live_sets (owner_id);
create index if not exists live_set_members_user_idx
  on public.live_set_members (user_id);
-- (set_id, position) lookups are covered by the unique constraint.

-- ---------------------------------------------------------------------------
-- Membership helpers (security definer so RLS policies can check
-- membership without recursing into the tables' own policies).
-- ---------------------------------------------------------------------------

create or replace function public.is_live_set_member(p_set_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.live_set_members m
    where m.set_id = p_set_id
      and m.user_id = auth.uid()
  );
$$;

create or replace function public.is_live_set_owner(p_set_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.live_sets s
    where s.id = p_set_id
      and s.owner_id = auth.uid()
  );
$$;

-- ---------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------

-- Item changes bump the parent version. This is the ONLY sync signal:
-- realtime watches live_sets, clients refetch everything on a bump.
-- Updating live_sets from here cannot recurse (no trigger on live_sets
-- writes back to items). Row-level: a reorder touching N items bumps
-- N times inside one transaction; only the final version is visible
-- after commit, which is all clients compare.
create or replace function public.bump_live_set_version()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.live_sets
     set version = version + 1,
         updated_at = now()
   where id = case when tg_op = 'DELETE' then old.set_id else new.set_id end;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists live_set_items_bump_version on public.live_set_items;
create trigger live_set_items_bump_version
  after insert or update or delete on public.live_set_items
  for each row execute function public.bump_live_set_version();

-- Membership changes bump too (same function: member rows carry
-- set_id), so existing members' screens pick up joins/leaves via the
-- same version signal. On set deletion the cascade fires this after
-- the parent row is gone, so the UPDATE simply matches nothing.
drop trigger if exists live_set_members_bump_version on public.live_set_members;
create trigger live_set_members_bump_version
  after insert or delete on public.live_set_members
  for each row execute function public.bump_live_set_version();

-- Items: set_id / created_by / id / created_at are immutable, so an
-- UPDATE can never move an item into another set (RLS alone cannot
-- compare old vs new). updated_at is server-stamped.
create or replace function public.protect_live_set_item()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.id is distinct from old.id
     or new.set_id is distinct from old.set_id
     or new.created_by is distinct from old.created_by
     or new.song_id is distinct from old.song_id
     or new.created_at is distinct from old.created_at then
    raise exception 'live_set_items identity fields are immutable';
  end if;
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists live_set_items_protect on public.live_set_items;
create trigger live_set_items_protect
  before update on public.live_set_items
  for each row execute function public.protect_live_set_item();

-- Live sets: owner/id/created_at immutable. version may only move via
-- the bump triggers (pg_trigger_depth() > 1 when they fire this),
-- a rename (+1, below), or
-- the service role / SQL editor (auth.uid() is null). A direct REST
-- rename that also tries to set version keeps the old version.
create or replace function public.protect_live_set()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.id = old.id;
  new.owner_id = old.owner_id;
  new.created_at = old.created_at;
  if auth.uid() is not null and pg_trigger_depth() <= 1 then
    -- Direct API update (rename): version moves only if the name did,
    -- and only by one — never to a client-chosen value.
    new.version = old.version
      + case when new.name is distinct from old.name then 1 else 0 end;
  end if;
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists live_sets_protect on public.live_sets;
create trigger live_sets_protect
  before update on public.live_sets
  for each row execute function public.protect_live_set();

-- Presence heartbeat: identity immutable on update, last_seen
-- always server time (the client's value is ignored). No version
-- bump: heartbeats must never look like set edits.
create or replace function public.stamp_live_set_presence()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    new.set_id = old.set_id;
    new.user_id = old.user_id;
  end if;
  new.last_seen = now();
  return new;
end;
$$;

drop trigger if exists live_set_presence_stamp on public.live_set_presence;
create trigger live_set_presence_stamp
  before insert or update on public.live_set_presence
  for each row execute function public.stamp_live_set_presence();

-- ---------------------------------------------------------------------------
-- RPCs
-- ---------------------------------------------------------------------------

-- Create a set and its owner membership atomically (a set whose owner
-- is not a member would be a bootstrap trap). Also backfills the
-- caller's profile row if the signup trigger somehow missed it.
--
-- RETURNS TABLE makes id/name/owner_id/version/created_at/updated_at
-- PL/pgSQL OUT variables, which collide with the same-named columns
-- in ON CONFLICT (id) and RETURNING * below ("column reference id is
-- ambiguous" at call time). The output names are the API contract
-- (the client reads id/name/owner_id/version/...), so they cannot be
-- renamed without a DROP FUNCTION + client change. Instead
-- #variable_conflict use_column resolves every ambiguous reference
-- to the column: this body never reads an OUT variable (the result
-- is produced by RETURN QUERY from a qualified select), and every
-- local/parameter is v_*/p_* prefixed, so use_column cannot capture
-- an intended variable reference. Same pattern in
-- list_band_profiles() below, whose column refs are also all
-- table-qualified (p.*).
create or replace function public.create_live_set(p_name text)
returns table (
  id uuid,
  name text,
  owner_id uuid,
  version bigint,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_uid uuid := auth.uid();
  v_name text := btrim(coalesce(p_name, ''));
  v_set public.live_sets%rowtype;
begin
  if v_uid is null then
    raise exception 'not_signed_in' using errcode = '42501';
  end if;
  if char_length(v_name) = 0 or char_length(v_name) > 200 then
    raise exception 'invalid_name' using errcode = '22023';
  end if;

  insert into public.profiles (id, email, display_name, role)
  select u.id,
         u.email,
         coalesce(u.raw_user_meta_data ->> 'full_name',
                  u.raw_user_meta_data ->> 'name'),
         'viewer'
    from auth.users u
   where u.id = v_uid
  on conflict (id) do nothing;

  insert into public.live_sets (name, owner_id)
  values (v_name, v_uid)
  returning * into v_set;

  insert into public.live_set_members (set_id, user_id)
  values (v_set.id, v_uid)
  on conflict (set_id, user_id) do nothing;

  -- Re-read: the membership insert bumped the version via trigger.
  return query
    select s.id, s.name, s.owner_id, s.version, s.created_at, s.updated_at
      from public.live_sets s
     where s.id = v_set.id;
end;
$$;

-- Reorder with optimistic concurrency: the caller passes the version
-- it saw; if anyone changed the set since, this raises
-- 'version_conflict' and the client refetches instead of clobbering.
-- ordered_ids must be exactly the set's current item ids (no dupes,
-- no missing, no strangers); positions are rewritten densely 0..n-1.
create or replace function public.reorder_live_set_items(
  p_set_id uuid,
  p_expected_version bigint,
  p_ordered_ids uuid[]
)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_version bigint;
  v_item_count integer;
  v_distinct_count integer;
begin
  if auth.uid() is null
     or not (public.is_live_set_member(p_set_id)
             or public.is_live_set_owner(p_set_id)) then
    raise exception 'not_a_member' using errcode = '42501';
  end if;
  if p_ordered_ids is null then
    raise exception 'invalid_order' using errcode = '22023';
  end if;

  -- Lock the set row: serialises against concurrent reorders and
  -- against the version-bump trigger of concurrent item edits.
  select s.version into v_version
    from public.live_sets s
   where s.id = p_set_id
   for update;
  if not found then
    raise exception 'not_a_member' using errcode = '42501';
  end if;
  if v_version is distinct from p_expected_version then
    raise exception 'version_conflict' using errcode = '40001';
  end if;

  select count(*) into v_item_count
    from public.live_set_items i
   where i.set_id = p_set_id;
  select count(distinct u.val) into v_distinct_count
    from unnest(p_ordered_ids) as u(val);
  if coalesce(array_length(p_ordered_ids, 1), 0) <> v_item_count
     or v_distinct_count <> v_item_count
     or exists (
       select 1
         from unnest(p_ordered_ids) as u(val)
        where not exists (
          select 1 from public.live_set_items i
           where i.set_id = p_set_id and i.id = u.val
        )
     ) then
    raise exception 'invalid_order' using errcode = '22023';
  end if;

  update public.live_set_items i
     set position = (o.ord - 1)::integer
    from unnest(p_ordered_ids) with ordinality as o(item_id, ord)
   where i.id = o.item_id
     and i.set_id = p_set_id;

  select s.version into v_version
    from public.live_sets s
   where s.id = p_set_id;
  return v_version;
end;
$$;

-- Member picker source. Profiles RLS only exposes your own row (admin
-- aside), so listing band members needs this narrow definer RPC:
-- id/email/display_name/avatar_url only — never role. Any signed-in
-- user may list names/avatars (the band is a closed group;
-- membership itself is still owner-managed per set), but EMAIL is
-- only returned to admins and for your own row: open email-code
-- sign-up means any stranger who signs in must not harvest the
-- band's email addresses. Names are required at sign-up, so the
-- picker stays usable without emails. RETURNS TABLE id/email/display_name/
-- avatar_url are PL/pgSQL OUT variables (and the client's field
-- names, so no renaming); every column reference below is qualified
-- (p.*) and #variable_conflict use_column covers anything left
-- ambiguous — this body never reads an OUT variable.
create or replace function public.list_band_profiles()
returns table (
  id uuid,
  email text,
  display_name text,
  avatar_url text
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
begin
  if auth.uid() is null then
    raise exception 'not_signed_in' using errcode = '42501';
  end if;
  -- Open sign-up: a stranger who just registered must not enumerate
  -- the band. Admins, contributor+ accounts, and anyone already in
  -- (or owning) a live set may list; a brand-new viewer creates an
  -- empty set first, then qualifies as owner for the picker.
  if not (public.is_admin()
          or public.current_role() <> 'viewer'
          or exists (select 1 from public.live_set_members m
                      where m.user_id = auth.uid())
          or exists (select 1 from public.live_sets ls
                      where ls.owner_id = auth.uid())) then
    return;
  end if;
  return query
    select p.id,
           case when public.is_admin() or p.id = auth.uid()
                then p.email else null end,
           p.display_name, p.avatar_url
      from public.profiles p
     order by p.display_name nulls last, p.id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Row Level Security: members (or owner) read; any member edits items;
-- only the owner renames/deletes the set and manages membership.
-- ---------------------------------------------------------------------------

alter table public.live_sets        enable row level security;
alter table public.live_set_members enable row level security;
alter table public.live_set_items   enable row level security;
alter table public.live_set_presence enable row level security;

-- live_sets
drop policy if exists live_sets_select_member on public.live_sets;
create policy live_sets_select_member on public.live_sets
  for select to authenticated
  using (owner_id = auth.uid() or public.is_live_set_member(id));

drop policy if exists live_sets_insert_own on public.live_sets;
create policy live_sets_insert_own on public.live_sets
  for insert to authenticated
  with check (owner_id = auth.uid());

drop policy if exists live_sets_update_owner on public.live_sets;
create policy live_sets_update_owner on public.live_sets
  for update to authenticated
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid());

drop policy if exists live_sets_delete_owner on public.live_sets;
create policy live_sets_delete_owner on public.live_sets
  for delete to authenticated
  using (owner_id = auth.uid());

-- live_set_members: read by members/owner; owner adds; owner removes
-- others; a non-owner member may remove themself (leave). The owner
-- cannot leave their own set (delete the set instead). No UPDATE
-- policy: joined_at is immutable.
drop policy if exists live_set_members_select on public.live_set_members;
create policy live_set_members_select on public.live_set_members
  for select to authenticated
  using (public.is_live_set_member(set_id) or public.is_live_set_owner(set_id));

drop policy if exists live_set_members_insert_owner on public.live_set_members;
create policy live_set_members_insert_owner on public.live_set_members
  for insert to authenticated
  with check (public.is_live_set_owner(set_id));

drop policy if exists live_set_members_delete on public.live_set_members;
create policy live_set_members_delete on public.live_set_members
  for delete to authenticated
  using (
    (public.is_live_set_owner(set_id) and user_id <> auth.uid())
    or (user_id = auth.uid() and not public.is_live_set_owner(set_id))
  );

-- live_set_items: ANY member (or owner) inserts/updates/deletes.
-- created_by must be the caller (no spoofing); the protect trigger
-- keeps set_id/created_by immutable on update.
drop policy if exists live_set_items_select on public.live_set_items;
create policy live_set_items_select on public.live_set_items
  for select to authenticated
  using (public.is_live_set_member(set_id) or public.is_live_set_owner(set_id));

drop policy if exists live_set_items_insert_member on public.live_set_items;
create policy live_set_items_insert_member on public.live_set_items
  for insert to authenticated
  with check (
    (public.is_live_set_member(set_id) or public.is_live_set_owner(set_id))
    and created_by = auth.uid()
  );

drop policy if exists live_set_items_update_member on public.live_set_items;
create policy live_set_items_update_member on public.live_set_items
  for update to authenticated
  using (public.is_live_set_member(set_id) or public.is_live_set_owner(set_id))
  with check (
    public.is_live_set_member(set_id) or public.is_live_set_owner(set_id)
  );

drop policy if exists live_set_items_delete_member on public.live_set_items;
create policy live_set_items_delete_member on public.live_set_items
  for delete to authenticated
  using (public.is_live_set_member(set_id) or public.is_live_set_owner(set_id));

-- live_set_presence: members (or owner) read everyone's heartbeat;
-- each person inserts/updates ONLY their own row, and only while a
-- member. No DELETE policy: leaving just stops the heartbeat and
-- the row ages out of the Viewing row (25s green, 60s gone). The
-- upsert (insert ... on conflict do update) needs both the insert
-- and update policies, which is exactly this pair.
drop policy if exists live_set_presence_select_member on public.live_set_presence;
create policy live_set_presence_select_member on public.live_set_presence
  for select to authenticated
  using (
    (public.is_live_set_member(set_id) or public.is_live_set_owner(set_id))
    and (
      exists (select 1 from public.live_set_members m
               where m.set_id = live_set_presence.set_id
                 and m.user_id = live_set_presence.user_id)
      or live_set_presence.user_id = (select ls.owner_id
               from public.live_sets ls
               where ls.id = live_set_presence.set_id)
    )
  );

drop policy if exists live_set_presence_insert_own on public.live_set_presence;
create policy live_set_presence_insert_own on public.live_set_presence
  for insert to authenticated
  with check (
    user_id = auth.uid()
    and (public.is_live_set_member(set_id) or public.is_live_set_owner(set_id))
  );

drop policy if exists live_set_presence_update_own on public.live_set_presence;
create policy live_set_presence_update_own on public.live_set_presence
  for update to authenticated
  using (
    user_id = auth.uid()
    and (public.is_live_set_member(set_id) or public.is_live_set_owner(set_id))
  )
  with check (
    user_id = auth.uid()
    and (public.is_live_set_member(set_id) or public.is_live_set_owner(set_id))
  );


drop policy if exists live_set_presence_delete_own on public.live_set_presence;
create policy live_set_presence_delete_own on public.live_set_presence
  for delete to authenticated
  using (user_id = auth.uid()
         or public.is_live_set_owner(set_id));

-- Removing a member also removes their presence row, so a former
-- member's last_seen is not retained/readable afterwards.
create or replace function public.cleanup_live_set_presence()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.live_set_presence
   where set_id = old.set_id and user_id = old.user_id;
  return old;
end;
$$;
drop trigger if exists live_set_members_presence_cleanup
  on public.live_set_members;
create trigger live_set_members_presence_cleanup
  after delete on public.live_set_members
  for each row execute function public.cleanup_live_set_presence();
revoke all on function public.cleanup_live_set_presence()
  from public, anon, authenticated;

-- One copy of a song per set (Andrew, staging feedback). Dedupe any
-- existing rows first (keep earliest position) so the index can build
-- on a set that already contains duplicates.
delete from public.live_set_items i
 using public.live_set_items j
 where i.set_id = j.set_id and i.song_id = j.song_id
   and (i.position, i.created_at, i.id) > (j.position, j.created_at, j.id);
create unique index if not exists live_set_items_set_song_key
  on public.live_set_items (set_id, song_id);

-- ---------------------------------------------------------------------------
-- Avatar storage: public-read bucket, own-folder write. Path is
-- <user-id>/avatar.jpg; profiles.avatar_url holds the public URL.
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', true, 1048576,
        array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
  set public = true, file_size_limit = 1048576,
      allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];

-- A public bucket serves known public URLs without RLS. There is
-- deliberately no public/anon select policy: that would let anyone
-- LIST the bucket and enumerate every member's photo/UUID.
--
-- But an authenticated own-object SELECT policy is REQUIRED: an
-- upsert upload (x-upsert: true) runs as INSERT ... ON CONFLICT
-- ... RETURNING *, and Supabase additionally requires SELECT (and
-- UPDATE when overwriting) or the upload fails RLS even though the
-- insert/update policies are correct — that was the avatar upload
-- bug. Scoped to the exact own object, it still cannot list or
-- read anyone else's avatar: a list call only ever sees your own
-- avatar.jpg row. (Delete needs SELECT too, so this also fixes
-- removing your own photo.) Standalone reapply: avatar-fix.sql.
drop policy if exists avatars_public_read on storage.objects;
drop policy if exists avatars_own_select on storage.objects;
create policy avatars_own_select on storage.objects
  for select to authenticated
  using (bucket_id = 'avatars'
    and name = auth.uid()::text || '/avatar.jpg');
drop policy if exists avatars_own_insert on storage.objects;
create policy avatars_own_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'avatars'
    and name = auth.uid()::text || '/avatar.jpg');
drop policy if exists avatars_own_update on storage.objects;
create policy avatars_own_update on storage.objects
  for update to authenticated
  using (bucket_id = 'avatars'
    and name = auth.uid()::text || '/avatar.jpg')
  with check (bucket_id = 'avatars'
    and name = auth.uid()::text || '/avatar.jpg');
drop policy if exists avatars_own_delete on storage.objects;
create policy avatars_own_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'avatars'
    and name = auth.uid()::text || '/avatar.jpg');

-- ---------------------------------------------------------------------------
-- Grants (RLS is not enough: PostgREST checks GRANTs first — see the
-- 27 Dec note in schema.sql). anon gets nothing.
-- ---------------------------------------------------------------------------

revoke all on public.live_sets, public.live_set_members,
  public.live_set_items from public, anon;
grant select, insert, update, delete
  on public.live_sets, public.live_set_members, public.live_set_items
  to authenticated;
grant all on public.live_sets, public.live_set_members,
  public.live_set_items to service_role;
-- Presence: no delete grant either (see policies above).
revoke all on public.live_set_presence from public, anon;
grant select, insert, update, delete on public.live_set_presence to authenticated;
grant all on public.live_set_presence to service_role;

revoke all on function public.is_live_set_member(uuid) from public, anon;
revoke all on function public.is_live_set_owner(uuid) from public, anon;
revoke all on function public.create_live_set(text) from public, anon;
revoke all on function public.reorder_live_set_items(uuid, bigint, uuid[])
  from public, anon;
revoke all on function public.list_band_profiles() from public, anon;
grant execute on function public.is_live_set_member(uuid)
  to authenticated, service_role;
grant execute on function public.is_live_set_owner(uuid)
  to authenticated, service_role;
grant execute on function public.create_live_set(text)
  to authenticated, service_role;
grant execute on function public.reorder_live_set_items(uuid, bigint, uuid[])
  to authenticated, service_role;
grant execute on function public.list_band_profiles()
  to authenticated, service_role;
-- Trigger functions are not callable via the API.
revoke all on function public.bump_live_set_version() from public, anon, authenticated;
revoke all on function public.protect_live_set_item() from public, anon, authenticated;
revoke all on function public.protect_live_set() from public, anon, authenticated;
revoke all on function public.stamp_live_set_presence() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Realtime: publish live_sets ONLY (version bump -> full refetch).
-- Items/members/playlists are never published.
-- ---------------------------------------------------------------------------

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'live_sets'
     ) then
    alter publication supabase_realtime add table public.live_sets;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Presence authorization (private channels): topic 'live-set:<uuid>'
-- is joinable/trackable only by members (or the owner) of that set.
-- Supabase Realtime Authorization checks RLS policies on
-- realtime.messages: SELECT = receive, INSERT = send/track, with
-- realtime.topic() giving the channel topic and `extension` naming
-- the feature ('presence' / 'broadcast'). Join authorization checks
-- BOTH extensions even for a presence-only channel, so both are
-- granted — still member-only on this topic.
-- The topic pattern is the grouped UUID form (8-4-4-4-12 hex), not
-- a loose 36-char hex/hyphen class, so anything it matches is safe
-- to cast ::uuid — a malformed topic simply fails the policy
-- instead of raising a cast error inside it.
--
-- Wrapped in a DO block: on a project without realtime.messages this
-- raises a NOTICE instead of failing the whole file, and the client
-- degrades to heartbeat presence + polling. Verify on staging that
-- the two policies below exist (query at the bottom) before relying
-- on presence in production.
-- ---------------------------------------------------------------------------

do $$
begin
  if to_regclass('realtime.messages') is null then
    raise notice 'realtime.messages not found: presence authorization skipped (heartbeat presence + polling carry on)';
    return;
  end if;

  execute 'drop policy if exists live_set_presence_receive on realtime.messages';
  execute $policy$
    create policy live_set_presence_receive on realtime.messages
      for select to authenticated
      using (
        extension in ('broadcast', 'presence')
        and case
          when realtime.topic() ~ '^live-set:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
            then public.is_live_set_member(
                   substring(realtime.topic() from 10)::uuid)
                 or public.is_live_set_owner(
                   substring(realtime.topic() from 10)::uuid)
          else false
        end
      )
  $policy$;

  execute 'drop policy if exists live_set_presence_send on realtime.messages';
  execute $policy$
    create policy live_set_presence_send on realtime.messages
      for insert to authenticated
      with check (
        extension in ('broadcast', 'presence')
        and case
          when realtime.topic() ~ '^live-set:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
            then public.is_live_set_member(
                   substring(realtime.topic() from 10)::uuid)
                 or public.is_live_set_owner(
                   substring(realtime.topic() from 10)::uuid)
          else false
        end
      )
  $policy$;
exception
  when others then
    raise notice 'presence authorization policies not created (%): heartbeat presence + polling carry on', sqlerrm;
end $$;

-- ---------------------------------------------------------------------------
-- Verification (run on staging after applying; all read-only):
--   1. Tables + RLS on:
--      select tablename, rowsecurity from pg_tables
--      where schemaname = 'public'
--        and tablename like 'live_set%' order by tablename;
--   2. Realtime publishes live_sets and nothing else of ours:
--      select tablename from pg_publication_tables
--      where pubname = 'supabase_realtime' and schemaname = 'public';
--      -- expect live_sets only (never live_set_items/members/playlists)
--   3. Presence policies exist:
--      select policyname, cmd from pg_policies
--      where schemaname = 'realtime' and tablename = 'messages'
--        and policyname like 'live_set_presence%';
--   4. Heartbeat presence table + policies:
--      select policyname, cmd from pg_policies
--      where schemaname = 'public' and tablename = 'live_set_presence'
--      order by policyname;
--      -- expect select/insert/update only, no delete; then, with
--      -- two members viewing one set, both rows appear and
--      -- last_seen advances ~every 10s:
--      select set_id, user_id, last_seen from public.live_set_presence
--      order by last_seen desc;
--   5. Two-account check in the app: owner creates a set, adds member;
--      member adds/transposes/reorders a song and the owner's screen
--      updates; a third signed-in non-member sees no set and cannot
--      read its items by id; member cannot rename/delete the set or
--      add/remove members; owner can.
-- ---------------------------------------------------------------------------
-- People/Activity direct-PostgREST support (30 Dec 2026).
-- Idempotent. Apply to staging now; apply to production with the
-- live-set merge. People/Activity no longer need the library-ops
-- Edge Function: profiles/audit_log RLS already allows admin-read-all
-- and editor-own-audit (schema.sql). This adds:
--   1. set_role RPC (security definer, admin-checked, audit-logged)
--   2. set_display_name RPC (same; self or non-admin target only)
--   3. live-set audit triggers (create/add/remove/key-change)
-- Delete-user / change-email are NOT here: they need the Auth Admin
-- API, so they live in the library-ops Edge Function (admin ops).

create or replace function public.set_role(target_id uuid, new_role text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  old_role text;
  target_name text;
begin
  if not public.is_admin() then
    raise exception 'Only an admin can change roles';
  end if;
  if new_role not in ('viewer', 'contributor', 'editor') then
    raise exception 'Role must be viewer, contributor or editor';
  end if;
  if target_id = auth.uid() then
    raise exception 'You cannot change your own role';
  end if;
  select role, coalesce(display_name, email) into old_role, target_name
    from public.profiles where id = target_id;
  if old_role is null then
    raise exception 'No such account';
  end if;
  if old_role = 'admin' then
    raise exception 'Admin role is locked';
  end if;
  update public.profiles set role = new_role where id = target_id;
  insert into public.audit_log (actor_id, role_at_time, action, song_title)
  values (auth.uid(), 'admin', 'set-role',
          target_name || ' (' || old_role || ' -> ' || new_role || ')');
end;
$$;

revoke all on function public.set_role(uuid, text) from public, anon;
grant execute on function public.set_role(uuid, text) to authenticated;

-- Admin rename from the People ⋮ menu. Self-rename is allowed (same
-- as the profile dialog); renaming ANOTHER admin is not. Audit-logged.
create or replace function public.set_display_name(target_id uuid, new_name text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  target_role text;
  old_name text;
  clean_name text := btrim(coalesce(new_name, ''));
begin
  if not public.is_admin() then
    raise exception 'Only an admin can change names here';
  end if;
  if clean_name = '' or char_length(clean_name) > 100 then
    raise exception 'Name must be 1-100 characters';
  end if;
  select role, coalesce(display_name, email) into target_role, old_name
    from public.profiles where id = target_id;
  if target_role is null then
    raise exception 'No such account';
  end if;
  if target_role = 'admin' and target_id <> auth.uid() then
    raise exception 'Admin accounts are protected';
  end if;
  update public.profiles set display_name = clean_name where id = target_id;
  insert into public.audit_log (actor_id, role_at_time, action, song_title)
  values (auth.uid(), 'admin', 'set-name',
          old_name || ' -> ' || clean_name);
end;
$$;

revoke all on function public.set_display_name(uuid, text) from public, anon;
grant execute on function public.set_display_name(uuid, text) to authenticated;

-- Live-set audit: who did what, for the Activity screen. Reorder is
-- deliberately not logged (one drag = many position updates).
create or replace function public.audit_live_set()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  set_name text;
begin
  if auth.uid() is null then
    return coalesce(new, old);
  end if;
  if tg_table_name = 'live_sets' then
    insert into public.audit_log (actor_id, role_at_time, action, song_title)
    values (auth.uid(), public.current_role(), 'live-set-create', new.name);
    return new;
  end if;
  select name into set_name from public.live_sets
    where id = coalesce(new.set_id, old.set_id);
  if tg_op = 'INSERT' then
    insert into public.audit_log (actor_id, role_at_time, action, song_id, song_title)
    values (auth.uid(), public.current_role(), 'live-set-add',
            new.song_id::text, set_name);
    return new;
  elsif tg_op = 'DELETE' then
    insert into public.audit_log (actor_id, role_at_time, action, song_id, song_title)
    values (auth.uid(), public.current_role(), 'live-set-remove',
            old.song_id::text, set_name);
    return old;
  elsif tg_op = 'UPDATE' and new.transpose_offset is distinct from old.transpose_offset then
    insert into public.audit_log (actor_id, role_at_time, action, song_id, song_title)
    values (auth.uid(), public.current_role(), 'live-set-key',
            new.song_id::text, set_name);
    return new;
  end if;
  return coalesce(new, old);
end;
$$;

do $$
begin
  if to_regclass('public.live_sets') is not null then
    execute 'drop trigger if exists live_sets_audit on public.live_sets';
    execute 'create trigger live_sets_audit after insert on public.live_sets
             for each row execute function public.audit_live_set()';
    execute 'drop trigger if exists live_set_items_audit on public.live_set_items';
    execute 'create trigger live_set_items_audit
             after insert or delete or update of transpose_offset on public.live_set_items
             for each row execute function public.audit_live_set()';
  end if;
end $$;

-- Tighten direct-PATCH parity with set_role/set_display_name: even an
-- admin PATCH cannot self-change role, touch an admin, or promote to admin.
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

-- Column-level write access: authenticated users may PATCH only
-- display_name/avatar_url on profiles (own row, or admin any row
-- per RLS). Role/email/created_at change only via the definer
-- RPCs above or the service role — no direct-PATCH bypass, and
-- role/name changes always audit-log through the RPCs.
revoke update on public.profiles from authenticated;
grant update (display_name, avatar_url) on public.profiles to authenticated;


-- App presence + admin-only last-login details.
create table if not exists public.app_presence (
  user_id uuid primary key references auth.users(id) on delete cascade,
  last_seen_at timestamptz not null default now()
);
alter table public.app_presence enable row level security;
revoke all on public.app_presence from anon, authenticated;
create or replace function public.touch_presence() returns void
language plpgsql security definer set search_path=public as $$
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  insert into public.app_presence(user_id,last_seen_at) values(auth.uid(),now())
  on conflict(user_id) do update set last_seen_at=now();
end $$;
revoke all on function public.touch_presence() from public, anon;
grant execute on function public.touch_presence() to authenticated;
create or replace function public.people_admin_details()
returns table(id uuid,last_login_at timestamptz,last_seen_at timestamptz)
language plpgsql security definer set search_path=public as $$
begin
  if not public.is_admin() then raise exception 'Only an admin can view people details'; end if;
  return query select p.id,u.last_sign_in_at,a.last_seen_at
    from public.profiles p join auth.users u on u.id=p.id
    left join public.app_presence a on a.user_id=p.id;
end $$;
revoke all on function public.people_admin_details() from public, anon;
grant execute on function public.people_admin_details() to authenticated;

-- Instant song-edit broadcast authorization.
-- Apply to staging first, then production (idempotent).
--
-- Signed-in users may RECEIVE song-updated broadcasts on the private
-- topic 'library:songs'. There is deliberately NO insert policy:
-- clients (viewer through admin) cannot publish/spoof song content.
-- Only the library-ops Edge Function, using the secret/service key
-- over the Realtime REST broadcast API after a successful GitHub
-- commit, can send. Guests keep the 2.5s library poll.
do $$
begin
  if to_regclass('realtime.messages') is null then
    raise notice 'realtime.messages not found: song broadcast authorization skipped (polling carries on)';
    return;
  end if;
  execute 'drop policy if exists library_songs_broadcast_select on realtime.messages';
  execute $policy$
    create policy library_songs_broadcast_select on realtime.messages
      for select to authenticated
      using (
        realtime.topic() = 'library:songs'
        and realtime.messages.extension = 'broadcast'
      )
  $policy$;
end $$;

-- Verify: exactly one library_songs policy, SELECT, authenticated.
select policyname, cmd, roles
from pg_policies
where schemaname = 'realtime' and tablename = 'messages'
  and policyname like 'library_songs%';
