import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  normalizeAssignedPlaylists, assignedContentKey, isAssignedPlaylistId,
} from '../js/assigned.js';

test('normalize: locked shape, notes, transpose, junk dropped', () => {
  const out = normalizeAssignedPlaylists({ playlists: [
    { id: 'abc', name: 'LCAC', items: [
      { kind: 'song', songId: '15', transpose: 2 },
      { kind: 'note', text: ' Prayer ' },
      { kind: 'song', songId: null },
      null,
    ] },
    { name: 'no id', items: [] },
  ] });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'assigned-abc');
  assert.equal(out[0].locked, true);
  assert.deepEqual(out[0].items[0], { songId: 15, transpose: 2 });
  assert.equal(out[0].items[1].type, 'note');
  assert.equal(out[0].items[1].text, 'Prayer');
  assert.equal(out[0].items.length, 2);
  assert.ok(isAssignedPlaylistId(out[0].id));
  assert.ok(!isAssignedPlaylistId('local-abc'));
});

test('normalize: empty/garbage payloads', () => {
  assert.deepEqual(normalizeAssignedPlaylists(null), []);
  assert.deepEqual(normalizeAssignedPlaylists({}), []);
  assert.deepEqual(normalizeAssignedPlaylists({ playlists: 'x' }), []);
});

test('content key changes with owner edits only', () => {
  const a = normalizeAssignedPlaylists({ playlists: [{ id: '1', name: 'A', items: [{ kind: 'song', songId: 1, transpose: 0 }] }] });
  const b = normalizeAssignedPlaylists({ playlists: [{ id: '1', name: 'A', items: [{ kind: 'song', songId: 1, transpose: 1 }] }] });
  assert.notEqual(assignedContentKey(a), assignedContentKey(b));
  assert.equal(assignedContentKey(a), assignedContentKey(structuredClone(a)));
});

test('safety: assigned never touches sync/storage; locked UI has no edit controls', () => {
  const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  const sync = readFileSync(new URL('../js/playlist-sync.js', import.meta.url), 'utf8');
  assert.ok(!sync.includes('assigned'), 'playlist-sync must stay untouched by assignments');
  assert.ok(!app.includes('saveLocalPlaylists(assigned'), 'never persisted to local mirror');
  const locked = app.slice(app.indexOf('function lockedPlaylistView'), app.indexOf('function playlistView'));
  for (const banned of ['playlistRemoveButton', 'playlistDragHandle', 'playlistKeyPill',
    'playlistMenu', 'playlistBar', 'persistLocalPlaylists']) {
    assert.ok(!locked.includes(banned), `locked view must not use ${banned}`);
  }
  assert.ok(app.includes('!playlist.locked'), 'save-key hidden for locked');
});

test('server: ops gated admin/viewer, member reads own only', () => {
  const fn = readFileSync(new URL('../supabase/functions/library-ops/index.ts', import.meta.url), 'utf8');
  assert.ok(fn.includes('"list-my-assigned": "viewer"'));
  assert.ok(fn.includes('"assign-playlist": "admin"'));
  assert.ok(fn.includes('"unassign-playlist": "admin"'));
  assert.ok(fn.includes('assigned_playlists?user_id=eq.${caller.id}'));
  assert.ok(fn.includes('owner_id=eq.${caller.id}'), 'admin assigns only own playlists');
  const sql = readFileSync(new URL('../supabase/assigned-playlists.sql', import.meta.url), 'utf8');
  assert.ok(sql.includes('enable row level security'));
  assert.ok(sql.includes('revoke all on public.assigned_playlists from anon, authenticated'));
});
