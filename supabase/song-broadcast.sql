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
