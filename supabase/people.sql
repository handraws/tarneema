-- People/Activity direct-PostgREST support (30 Dec 2026).
-- Idempotent. Apply to staging now; apply to production with the
-- live-set merge. People/Activity no longer need the library-ops
-- Edge Function: profiles/audit_log RLS already allows admin-read-all
-- and editor-own-audit (schema.sql). This adds:
--   1. set_role RPC (security definer, admin-checked, audit-logged)
--   2. live-set audit triggers (create/add/remove/key-change)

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

-- Tighten direct-PATCH parity with set_role (team review): even an
-- admin PATCH cannot self-change, touch an admin, or promote to admin.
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
  return new;
end;
$$;
