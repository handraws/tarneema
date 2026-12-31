// Instant song-edit broadcast: validation, provisional overlay,
// canonical reconciliation, stale guards, server-only publish wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validateSongBroadcast, overlaySongEvent, reconcileProvisionals,
  isStaleSongEvent, SONG_BROADCAST_TOPIC,
} from '../js/song-broadcast.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const song = (title = 'New') => ({
  id: 7, title, originalKey: 'Am', status: 'ready', reviewReasons: [],
  sections: [{ label: 'قرار', lines: [[{ text: 'يا', chords: ['Am'] }]] }],
});
const evt = (over = {}) => ({
  v: 1, op: 'edit', songId: 7, song: song(),
  commitSha: 'a'.repeat(40),
  libraryUpdatedAt: '2026-12-30T10:00:00.000Z',
  issuedAt: '2026-12-30T10:00:00.000Z',
  eventId: '123e4567-e89b-12d3-a456-426614174000',
  ...over,
});
const lib = (title = 'Old', updatedAt = '2026-12-30T09:00:00.000Z') => ({
  version: 1, updatedAt, songs: [{ ...song(title) }], playlists: [],
});

test('validate: good edit/delete/refresh; spoof shapes rejected', () => {
  assert.equal(validateSongBroadcast(evt()).song.title, 'New');
  assert.equal(validateSongBroadcast(evt({ op: 'delete', song: undefined })).deleted, true);
  assert.equal(validateSongBroadcast(evt({ op: 'refresh', songId: undefined, song: undefined })).op, 'refresh');
  assert.equal(validateSongBroadcast(evt({ v: 2 })), null);
  assert.equal(validateSongBroadcast(evt({ commitSha: 'nope' })), null);
  assert.equal(validateSongBroadcast(evt({ song: song('X') && { ...song(), id: 8 } })), null);
  assert.equal(validateSongBroadcast(evt({ op: 'delete' })), null); // song present
  assert.equal(validateSongBroadcast(JSON.parse(
    JSON.stringify(evt()).replace('"title":"New"', '"title":"New","__proto__":{}'))), null);
  assert.equal(validateSongBroadcast(evt({ song: { ...song(), sections: 'x' } })), null);
  assert.equal(validateSongBroadcast(null), null);
});

test('overlay: upsert/delete/add without mutating canonical', () => {
  const before = lib();
  const after = overlaySongEvent(before, validateSongBroadcast(evt()));
  assert.equal(after.songs[0].title, 'New');
  assert.equal(before.songs[0].title, 'Old');
  assert.equal(after.updatedAt, '2026-12-30T10:00:00.000Z');
  const gone = overlaySongEvent(after,
    validateSongBroadcast(evt({ op: 'delete', song: undefined })));
  assert.equal(gone.songs.length, 0);
});

test('reconcile: canonical confirms, stale deploy keeps overlay', () => {
  const event = validateSongBroadcast(evt());
  const entries = new Map([['7', { event, canonicalSong: song('Old') }]]);
  // Pages still serving pre-edit library: overlay survives.
  const stale = reconcileProvisionals(lib('Old'), entries);
  assert.equal(stale.library.songs[0].title, 'New');
  assert.deepEqual(stale.remaining, ['7']);
  // Canonical catches up (or supersedes): confirmed + dropped.
  const fresh = lib('New', '2026-12-30T10:00:00.000Z');
  const done = reconcileProvisionals(fresh, entries);
  assert.deepEqual(done.confirmed, ['7']);
  assert.equal(entries.size, 0);
  assert.equal(done.library.songs[0].title, 'New');
});

test('stale guard: duplicate, canonical-old, per-song-old dropped', () => {
  const event = validateSongBroadcast(evt());
  const ms = event.libraryUpdatedAtMs;
  assert.equal(isStaleSongEvent(event, { canonicalMs: ms }), true);
  assert.equal(isStaleSongEvent(event, { canonicalMs: ms - 1 }), false);
  assert.equal(isStaleSongEvent(event, {
    seenEventIds: new Set([event.eventId]),
  }), true);
  assert.equal(isStaleSongEvent(event, {
    lastBySongMs: new Map([['7', ms]]),
  }), true);
});

test('wiring: server-only publish, private receive, poll reconcile', () => {
  const app = read('js/app.js');
  const client = read('js/song-broadcast.js');
  const fn = read('supabase/functions/library-ops/index.ts');
  const sql = read('supabase/song-broadcast.sql');
  const sw = read('sw.js');
  assert.equal(SONG_BROADCAST_TOPIC, 'library:songs');
  assert.match(client, /private: true/);
  assert.match(app, /connectSongBroadcast\(account/);
  assert.match(app, /applyProvisionalSongEvent/);
  assert.match(app, /reconcileWithProvisionals\(normalizeLibrary/);
  assert.match(app, /PROVISIONAL_TIMEOUT_MS/);
  assert.match(app, /clearSongBroadcastState\(\{ revert: Boolean\(prevUserId\) \}\)/);
  // Edge Function broadcasts only after commit, best-effort.
  assert.match(fn, /realtime\/v1\/api\/broadcast/);
  assert.match(fn, /private: true/);
  assert.ok(fn.indexOf('commitLibrary(library, sha, message)') <
    fn.indexOf('broadcastSongUpdate(broadcastPayload)'));
  assert.match(fn, /Math\.max\(Date\.now\(\), prevMs \+ 1\)/);
  // SQL: receive-only for authenticated, no client insert policy.
  assert.match(sql, /library_songs_broadcast_select/);
  assert.match(sql, /for select to authenticated/);
  assert.doesNotMatch(sql, /for insert/i);
  assert.match(sw, /'js\/song-broadcast\.js'/);
  assert.match(sw, /CACHE_VERSION = 'v99'/);
});
