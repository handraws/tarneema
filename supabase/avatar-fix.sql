-- Tarneema avatar upload fix (idempotent, safe to re-run).
--
-- Apply in Supabase Dashboard -> SQL Editor, STAGING first, then
-- production. This is the avatar-storage slice of live-set.sql,
-- standalone so it can be reapplied without re-running that file.
--
-- The bug: profile photo upload POSTs with x-upsert: true, which
-- Supabase runs as INSERT ... ON CONFLICT ... RETURNING *. That
-- additionally requires a SELECT RLS policy covering the object
-- (and UPDATE when overwriting). The bucket had insert/update/
-- delete own-object policies but deliberately no SELECT (anti-
-- listing), so every avatar upload failed RLS even though the
-- write policies were correct. The client also now falls back to
-- insert-only POST / PUT update and surfaces the server message,
-- but this policy is the real fix — apply it.
--
-- Security: SELECT is own-object only (exact name match, signed-in
-- users only). It does not enable listing or reading anyone else's
-- avatar; a list call only ever sees your own avatar.jpg row.
-- There is still no public/anon select policy, so the bucket
-- cannot be enumerated. Public URLs keep working as before (the
-- bucket is public; a known URL needs no policy).

begin;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', true, 1048576,
        array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
  set public = true, file_size_limit = 1048576,
      allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];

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

commit;

-- Verify (expect 4 rows: SELECT/INSERT/UPDATE/DELETE, all
-- authenticated, all scoped to the exact own avatar.jpg path):
-- select policyname, cmd, roles, qual, with_check
--   from pg_policies
--  where schemaname = 'storage' and tablename = 'objects'
--    and policyname like 'avatars%'
--  order by cmd;
