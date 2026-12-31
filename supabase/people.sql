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
