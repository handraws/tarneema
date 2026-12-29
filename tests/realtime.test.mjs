import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Shared playlists + Supabase Realtime were rolled back 2026-12-27.
// Instant updates are polling-only (v70): every 10s while visible,
// poke playlist sync + refresh library. Guard against resurrection.
const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');

test('instant updates: 10s polling, no realtime wiring', () => {
  assert.match(app, /setInterval\(/);
  assert.match(app, /\}, 10000\);/);
  assert.match(app, /playlistSync\?\.poke\(\)/);
  assert.match(app, /refreshLibraryIfChanged\(\)/);
  assert.doesNotMatch(app, /createRealtime|realtime\.js|playlist_members|playlist_invites/);
  assert.doesNotMatch(sw, /realtime\.js/);
});
