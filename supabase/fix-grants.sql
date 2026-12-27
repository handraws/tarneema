-- Tarneema fix: table privileges for the Edge Function (27 Dec 2026)
-- Paste into Supabase Dashboard -> SQL Editor -> Run. Idempotent.
--
-- Why: the project was created with "Grant API access to new tables
-- automatically" UNticked, so the tables got no privileges for the
-- service_role the library-ops Edge Function runs as. RLS policies
-- existed, but PostgREST checks table GRANTs first and returned
-- 403 "permission denied for table ..." (People/Activity failed and
-- role-based saves never reached GitHub). service_role bypasses RLS
-- but still needs these grants. anon stays locked out entirely.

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

-- Role helpers used inside RLS policies.
revoke all on function public.current_role() from public, anon;
revoke all on function public.is_admin() from public, anon;
revoke all on function public.is_editor_or_admin() from public, anon;
grant execute on function public.current_role() to authenticated, service_role;
grant execute on function public.is_admin() to authenticated, service_role;
grant execute on function public.is_editor_or_admin() to authenticated, service_role;

-- Future tables created by the SQL editor get service_role access
-- automatically, so this cannot silently recur.
alter default privileges in schema public
  grant all on tables to service_role;
alter default privileges in schema public
  grant usage, select on sequences to service_role, authenticated;

-- Verification (optional): expect service_role rows for all 6 tables.
-- select table_name, privilege_type from information_schema.role_table_grants
-- where table_schema = 'public' and grantee = 'service_role'
-- order by table_name, privilege_type;
