import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Shared playlists + playlist Realtime were rolled back 2026-12-27 and
// stay rolled back. Instant updates for playlists/library are
// polling-only: conditional library poll every 2.5s while visible
// (ETag/304, js/library-live.js), playlist sync poke every ~10s.
//
// Narrow exception (Live Set): js/live-set.js may use Supabase
// Realtime for the live_sets table only (version bump -> full
// refetch) plus a private presence channel, with 5s polling as the
// fallback. Nothing playlist-shaped may ever join realtime.
const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const liveSet = readFileSync(new URL('../js/live-set.js', import.meta.url), 'utf8');
const playlistSync = readFileSync(
  new URL('../js/playlist-sync.js', import.meta.url), 'utf8');

test('instant updates: 2.5s conditional polling, no playlist realtime wiring', () => {
  assert.match(app, /setInterval\(/);
  assert.match(app, /\}, LIBRARY_POLL_MS\);/);
  assert.match(app, /playlistSync\?\.poke\(\)/);
  assert.match(app, /refreshLibraryIfChanged\(\)/);
  assert.match(app, /fetchLibraryConditional\(/);
  // No shared-playlist resurrection anywhere in the shell.
  for (const src of [app, sw, liveSet, playlistSync]) {
    assert.doesNotMatch(src, /createRealtime|realtime\.js|playlist_members|playlist_invites/);
  }
  assert.doesNotMatch(sw, /realtime\.js/);
  // Playlist sync itself stays realtime-free and polling-based.
  assert.doesNotMatch(playlistSync, /WebSocket|postgres_changes|presence/);
  // Live Set never reads/writes playlist tables.
  assert.doesNotMatch(liveSet, /playlist_items|\/rest\/v1\/playlists/);
  assert.doesNotMatch(liveSet, /from '\.\/playlist-sync\.js'/);
});

test('live set realtime is narrow: live_sets row + private presence + poll', () => {
  assert.match(liveSet, /postgres_changes/);
  assert.match(liveSet, /table: 'live_sets'/);
  assert.match(liveSet, /filter: `id=eq\.\$\{setId\}`/);
  assert.doesNotMatch(liveSet, /table: 'live_set_items'|table: 'live_set_members'|table: 'playlists'/);
  // Presence is private (member-only via realtime.messages policies);
  // there is no public-presence fallback.
  assert.match(liveSet, /private: true/);
  assert.match(liveSet, /realtime:live-set:\$\{setId\}/);
  // Polling fallback every 5s while visible.
  assert.match(liveSet, /\}, 5000\);/);
  assert.match(liveSet, /visibilityState !== 'visible'/);
  // Precached shell module.
  assert.match(sw, /js\/live-set\.js/);
});
