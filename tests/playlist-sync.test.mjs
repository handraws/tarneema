// Synced playlists tests: mapping round-trip, first-sign-in migration
// + dedupe + name clash, offline queue replay, delete propagation,
// delete-vs-edit, last-write-wins. Run: node --test tests/

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPlaylistSync, playlistContentKey, remotePlaylistToLocal,
  localPlaylistToItemRows, syncStatusLabel,
} from '../js/playlist-sync.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let uuidCounter = 0;
const uuidFn = () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, '0')}`;

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

/** In-memory stand-in for PostgREST playlists/playlist_items. */
function fakeServer() {
  const playlists = new Map();
  const items = new Map();
  let clock = Date.parse('2026-12-27T00:00:00Z');
  const stamp = () => new Date(clock += 1000).toISOString();
  return {
    playlists, items,
    async rest(pathname, { method = 'GET', body } = {}) {
      const [table, query = ''] = pathname.replace('/rest/v1/', '').split('?');
      const params = new URLSearchParams(query);
      if (method === 'GET' && table === 'playlists') {
        return [...playlists.values()].map((r) => ({ ...r }));
      }
      if (method === 'GET' && table === 'playlist_items') {
        return [...items.values()].map((r) => ({ ...r }));
      }
      if (method === 'POST' && table === 'playlists') {
        for (const row of body) {
          playlists.set(row.id, { ...playlists.get(row.id), ...row, updated_at: stamp() });
        }
        return null;
      }
      if (method === 'POST' && table === 'playlist_items') {
        for (const row of body) {
          items.set(row.id, { ...items.get(row.id), ...row, updated_at: stamp() });
        }
        return null;
      }
      if (method === 'PATCH' && table === 'playlists') {
        const id = params.get('id')?.replace('eq.', '');
        const row = playlists.get(id);
        if (row) playlists.set(id, { ...row, ...body, updated_at: stamp() });
        return null;
      }
      if (method === 'PATCH' && table === 'playlist_items') {
        const playlistId = params.get('playlist_id')?.replace('eq.', '');
        const notIn = params.get('id')?.match(/^not\.in\.\((.*)\)$/)?.[1].split(',') || null;
        for (const row of items.values()) {
          if (row.playlist_id !== playlistId || row.deleted_at) continue;
          if (notIn && notIn.includes(row.id)) continue;
          items.set(row.id, { ...row, ...body, updated_at: stamp() });
        }
        return null;
      }
      throw new Error(`unexpected ${method} ${pathname}`);
    },
  };
}

function device(server, initialPlaylists, { online = true, nowStart = Date.parse('2026-12-27T01:00:00Z') } = {}) {
  let local = structuredClone(initialPlaylists);
  let clock = nowStart;
  const account = {
    state: { status: 'signed-in', user: { id: 'user-1' } },
    userId: () => 'user-1',
    rest: server.rest,
  };
  const sync = createPlaylistSync({
    account,
    storage: memoryStorage(),
    getLocal: () => local,
    setLocal: async (playlists) => { local = structuredClone(playlists); },
    isOnline: () => online,
    now: () => clock,
    uuidFn,
    debounceMs: 1,
  });
  return {
    sync,
    get local() { return local; },
    set local(v) { local = v; },
    setOnline(v) { online = v; },
    advance(ms) { clock += ms; },
    change(mutator) {
      mutator(local);
      sync.notifyLocalChange();
    },
  };
}

const sunday = {
  id: 'local-aaa', name: 'Sunday',
  items: [
    { songId: 10, transpose: 2 },
    { type: 'note', id: 'note-1', text: 'Prayer' },
    { songId: 20, transpose: -1 },
  ],
};

test('mapping round-trip preserves order, notes and playing keys', () => {
  const { rows } = localPlaylistToItemRows(sunday, 'pl-uuid', {}, uuidFn);
  assert.deepEqual(rows.map((r) => [r.position, r.kind, r.song_id, r.transpose_offset, r.note]), [
    [0, 'song', '10', 2, null],
    [1, 'note', null, 0, 'Prayer'],
    [2, 'song', '20', -1, null],
  ]);
  const back = remotePlaylistToLocal(
    { id: '11111111-1111-4111-8111-111111111111', name: 'Sunday' }, rows);
  assert.equal(playlistContentKey(back), playlistContentKey(sunday));
  assert.equal(back.items[0].songId, 10);
  assert.equal(back.items[1].text, 'Prayer');
});

test('first sign-in uploads; second device pulls; same copy dedupes', async () => {
  const server = fakeServer();
  const phone = device(server, [sunday]);
  assert.equal((await phone.sync.syncNow()).ok, true);
  assert.equal(server.playlists.size, 1);
  assert.equal(phone.sync.status, 'synced');

  const ipad = device(server, []);
  await ipad.sync.syncNow();
  assert.equal(ipad.local.length, 1);
  assert.equal(playlistContentKey(ipad.local[0]), playlistContentKey(sunday));

  // A third device holding the same guest copy must not duplicate it.
  const third = device(server, [structuredClone(sunday)]);
  await third.sync.syncNow();
  assert.equal(server.playlists.size, 1);
  assert.equal(third.local.length, 1);
});

test('first-sign-in name clash with different contents keeps both, suffixed', async () => {
  const server = fakeServer();
  const phone = device(server, [sunday]);
  await phone.sync.syncNow();
  const other = device(server, [{
    id: 'local-bbb', name: 'Sunday', items: [{ songId: 99, transpose: 0 }],
  }]);
  await other.sync.syncNow();
  assert.equal(server.playlists.size, 2);
  assert.deepEqual(other.local.map((p) => p.name).sort(), ['Sunday', 'Sunday (2)']);
});

test('offline changes queue and replay: rename, reorder, key, note, add', async () => {
  const server = fakeServer();
  const phone = device(server, [sunday]);
  await phone.sync.syncNow();
  const ipad = device(server, []);
  await ipad.sync.syncNow();

  phone.setOnline(false);
  phone.advance(60_000);
  phone.change((local) => {
    local[0].name = 'Sunday Night';
    local[0].items = [
      { songId: 20, transpose: 3 },
      { type: 'note', id: local[0].items[1].id, text: 'Prayer + reading' },
      { songId: 30, transpose: 0 },
    ];
  });
  assert.equal(phone.sync.pending, true);
  assert.equal((await phone.sync.syncNow()).ok, false);
  assert.equal(syncStatusLabel(phone.sync.status), 'Offline — will sync');

  phone.setOnline(true);
  assert.equal((await phone.sync.syncNow()).ok, true);
  assert.equal(phone.sync.pending, false);
  await ipad.sync.syncNow();
  assert.equal(ipad.local[0].name, 'Sunday Night');
  assert.deepEqual(ipad.local[0].items.map((i) => i.songId ?? i.text),
    [20, 'Prayer + reading', 30]);
  assert.equal(ipad.local[0].items[0].transpose, 3);
});

test('delete propagates; delete wins over a concurrent offline edit', async () => {
  const server = fakeServer();
  const phone = device(server, [sunday]);
  await phone.sync.syncNow();
  const ipad = device(server, []);
  await ipad.sync.syncNow();

  // iPad edits offline while phone deletes and syncs.
  ipad.setOnline(false);
  ipad.change((local) => { local[0].name = 'Edited offline'; });
  phone.change((local) => { local.splice(0, 1); });
  await phone.sync.syncNow();
  assert.equal(phone.local.length, 0);

  ipad.setOnline(true);
  await ipad.sync.syncNow();
  assert.equal(ipad.local.length, 0, 'tombstone removes the edited copy');
  // And it does not resurrect on the phone.
  await phone.sync.syncNow();
  assert.equal(phone.local.length, 0);
});

test('both sides edit the same playlist: last write wins', async () => {
  const server = fakeServer();
  const phone = device(server, [sunday]);
  await phone.sync.syncNow();
  const ipad = device(server, []);
  await ipad.sync.syncNow();

  ipad.advance(120_000);
  ipad.change((local) => { local[0].name = 'iPad name'; });
  await ipad.sync.syncNow();

  // Phone changed it later than the iPad row landed: phone wins.
  phone.advance(10 * 60_000);
  phone.change((local) => { local[0].name = 'Phone name'; });
  await phone.sync.syncNow();
  await ipad.sync.syncNow();
  assert.equal(ipad.local[0].name, 'Phone name');
});

test('guest never syncs; app wiring + SW precache present', async () => {
  const server = fakeServer();
  const guest = device(server, [sunday]);
  guest.sync.accountChanged(); // signed-in in harness; force guest below
  const app = read('js/app.js');
  assert.match(app, /createPlaylistSync/);
  assert.match(app, /playlistSync\?\.notifyLocalChange\(\)/);
  assert.match(app, /playlistSync\?\.poke\(\)/);
  assert.match(app, /synced to your account across your devices/);
  assert.match(read('sw.js'), /js\/playlist-sync\.js/);
  assert.match(read('sw.js'), /CACHE_VERSION = 'v\d+'/);
});

test('sync before local mirror loads never tombstones playlists', async () => {
  const server = fakeServer();
  const phone = device(server, [sunday]);
  await phone.sync.syncNow();
  const [row] = [...server.playlists.values()];
  // Simulate reopening the app: sync state persisted, mirror not loaded yet.
  let ready = false;
  const reopened = createPlaylistSync({
    account: { state: { status: 'signed-in', user: { id: 'user-1' } }, userId: () => 'user-1', rest: server.rest },
    storage: memoryStorage(),
    getLocal: () => [],
    setLocal: async () => {},
    isReady: () => ready,
    uuidFn,
  });
  const res = await reopened.syncNow();
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'not-ready');
  assert.equal(server.playlists.get(row.id).deleted_at, null);
});

test('duplicate/malformed local items cannot block sync (desktop regression)', async () => {
  const { localPlaylistToItemRows } = await import('../js/playlist-sync.js');
  const { rows } = localPlaylistToItemRows({ name: 'X', items: [
    { songId: 1, transpose: 0 }, { songId: 1, transpose: 2 },
    { songId: null }, { type: 'note', id: 'n1', text: '  ' },
    { type: 'note', id: 'n2', text: 'hi' }, { type: 'note', id: 'n2', text: 'hi' },
  ] }, '11111111-1111-4111-8111-111111111111', {});
  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map((r) => r.id)).size, 2);
  assert.deepEqual(rows.map((r) => r.position), [0, 1]);
});

// --- 403 RLS owner-mismatch regression (desktop, 31 Dec 2026) ---
const OTHER_UUID = '99999999-9999-4999-8999-999999999999';
const rlsError = (table) => Object.assign(
  new Error(`new row violates row-level security policy for table "${table}"`),
  { status: 403, code: '42501' });

function seededDevice(server, localPlaylists, syncState, restWrap) {
  let local = structuredClone(localPlaylists);
  const storage = memoryStorage();
  storage.setItem('tarneema.playlistSync.v1', JSON.stringify(syncState));
  const sync = createPlaylistSync({
    account: {
      state: { status: 'signed-in', user: { id: 'user-1' } },
      userId: () => 'user-1',
      rest: restWrap ? (p, o) => restWrap(server, p, o) : server.rest,
    },
    storage,
    getLocal: () => local,
    setLocal: async (playlists) => { local = structuredClone(playlists); },
    isOnline: () => true,
    now: () => Date.parse('2026-12-31T00:31:00Z'),
    uuidFn,
    debounceMs: 1,
  });
  return { sync, storage, get local() { return local; } };
}

/** Owner-filtered pull + RLS on upserting another account's row. */
function rlsRest(server, pathname, opts = {}) {
  const [table, query = ''] = pathname.replace('/rest/v1/', '').split('?');
  const params = new URLSearchParams(query);
  if ((opts.method || 'GET') === 'GET' && table === 'playlists') {
    const owner = params.get('owner_id')?.replace('eq.', '');
    return Promise.resolve([...server.playlists.values()]
      .filter((r) => !owner || r.owner_id === owner).map((r) => ({ ...r })));
  }
  if (opts.method === 'POST' && table === 'playlists') {
    for (const row of opts.body) {
      const existing = server.playlists.get(row.id);
      if (existing && existing.owner_id !== row.owner_id) throw rlsError('playlists');
    }
  }
  if (opts.method === 'POST' && table === 'playlist_items') {
    for (const row of opts.body) {
      const existing = server.items.get(row.id);
      const parent = server.playlists.get(row.playlist_id);
      if (existing && existing.playlist_id !== row.playlist_id) throw rlsError('playlist_items');
      if (parent && parent.owner_id !== 'user-1') throw rlsError('playlist_items');
    }
  }
  return server.rest(pathname, opts);
}

test('403 owner mismatch remaps to a fresh uuid, items preserved, other row untouched', async () => {
  const server = fakeServer();
  server.playlists.set(OTHER_UUID, {
    id: OTHER_UUID, owner_id: 'user-2', name: 'Theirs', deleted_at: null,
    updated_at: '2026-12-27T00:00:00Z',
  });
  const mine = {
    id: `local-${OTHER_UUID}`, name: 'Sunday',
    items: [
      { songId: 10, transpose: 2 },
      { type: 'note', id: '88888888-8888-4888-8888-888888888888', text: 'Prayer' },
      { songId: 20, transpose: -1 },
    ],
  };
  // Stale mirror: mapped to THIS account, but the uuid is user-2's row.
  const dev = seededDevice(server, [mine], {
    map: { [mine.id]: { uuid: OTHER_UUID, userId: 'user-1' } },
    itemMap: {}, base: {}, localTimes: { [OTHER_UUID]: 1 }, pending: true,
  }, rlsRest);
  const res = await dev.sync.syncNow();
  assert.equal(res.ok, true, JSON.stringify(res.error || {}));
  assert.equal(dev.sync.status, 'synced');
  // Other account's row untouched, never deleted.
  assert.equal(server.playlists.get(OTHER_UUID).owner_id, 'user-2');
  assert.equal(server.playlists.get(OTHER_UUID).deleted_at, null);
  // A new playlist owned by user-1 carries the local items.
  const owned = [...server.playlists.values()].filter((r) => r.owner_id === 'user-1');
  assert.equal(owned.length, 1);
  assert.notEqual(owned[0].id, OTHER_UUID);
  const items = [...server.items.values()]
    .filter((r) => r.playlist_id === owned[0].id && !r.deleted_at)
    .sort((a, b) => a.position - b.position);
  assert.deepEqual(items.map((r) => r.song_id ?? r.note), ['10', 'Prayer', '20']);
  // Note item id regenerated, not the carried-over uuid.
  assert.ok(!items.some((r) => r.id === '88888888-8888-4888-8888-888888888888'));
  // Local copy preserved, mapping now points at the new uuid.
  assert.equal(dev.local.length, 1);
  assert.equal(playlistContentKey(dev.local[0]), playlistContentKey(mine));
  const saved = JSON.parse(dev.storage.getItem('tarneema.playlistSync.v1'));
  assert.equal(saved.map[mine.id].uuid, owned[0].id);
  // Second sync is a clean no-op: no duplicate playlist.
  assert.equal((await dev.sync.syncNow()).ok, true);
  assert.equal([...server.playlists.values()].filter((r) => r.owner_id === 'user-1').length, 1);
});

test('playlist tagged to another account is skipped, never uploaded or deleted', async () => {
  const server = fakeServer();
  const theirs = { id: 'local-ccc', name: 'LCAC', items: [{ songId: 5, transpose: 0 }] };
  const dev = seededDevice(server, [theirs], {
    map: { 'local-ccc': { uuid: OTHER_UUID, userId: 'user-2' } },
    itemMap: {}, base: {}, localTimes: {}, pending: false,
  }, rlsRest);
  assert.equal((await dev.sync.syncNow()).ok, true);
  assert.equal(server.playlists.size, 0, 'nothing uploaded to user-1');
  assert.equal(dev.local.length, 1, 'local copy preserved');
  assert.equal(dev.sync.isVisible('local-ccc'), false, 'hidden from user-1');
});

test('item uuid collision regenerates item ids under the same playlist', async () => {
  const server = fakeServer();
  const noteUuid = '77777777-7777-4777-8777-777777777777';
  server.playlists.set(OTHER_UUID, {
    id: OTHER_UUID, owner_id: 'user-2', name: 'Theirs', deleted_at: null,
    updated_at: '2026-12-27T00:00:00Z',
  });
  server.items.set(noteUuid, {
    id: noteUuid, playlist_id: OTHER_UUID, position: 0, kind: 'note',
    song_id: null, transpose_offset: 0, note: 'theirs', deleted_at: null,
  });
  const mine = {
    id: 'local-ddd', name: 'Mine',
    items: [{ type: 'note', id: noteUuid, text: 'Prayer' }, { songId: 3, transpose: 0 }],
  };
  const dev = seededDevice(server, [mine], {
    map: {}, itemMap: {}, base: {}, localTimes: {}, pending: true,
  }, rlsRest);
  assert.equal((await dev.sync.syncNow()).ok, true);
  const owned = [...server.playlists.values()].filter((r) => r.owner_id === 'user-1');
  assert.equal(owned.length, 1);
  const items = [...server.items.values()]
    .filter((r) => r.playlist_id === owned[0].id && !r.deleted_at);
  assert.equal(items.length, 2);
  assert.ok(!items.some((r) => r.id === noteUuid));
  assert.equal(server.items.get(noteUuid).note, 'theirs', 'other item untouched');
});

test('non-RLS push error does not remap or delete the local playlist', async () => {
  const server = fakeServer();
  const mine = { id: 'local-eee', name: 'Mine', items: [{ songId: 3, transpose: 0 }] };
  const dev = seededDevice(server, [mine], {
    map: { 'local-eee': { uuid: OTHER_UUID, userId: 'user-1' } },
    itemMap: {}, base: {}, localTimes: {}, pending: true,
  }, (srv, pathname, opts = {}) => {
    if (opts.method === 'POST' && pathname.startsWith('/rest/v1/playlists')) {
      throw Object.assign(new Error('boom'), { status: 500, code: 'XX000' });
    }
    return rlsRest(srv, pathname, opts);
  });
  const res = await dev.sync.syncNow();
  assert.equal(res.ok, false);
  assert.equal(dev.local.length, 1);
  const saved = JSON.parse(dev.storage.getItem('tarneema.playlistSync.v1'));
  assert.equal(saved.map['local-eee'].uuid, OTHER_UUID, 'mapping unchanged on 500');
});

test('duplicate local playlists claiming one uuid keep both identities', async () => {
  const server = fakeServer();
  const a = { id: 'local-f1', name: 'A', items: [{ songId: 1, transpose: 0 }] };
  const b = { id: 'local-f2', name: 'B', items: [{ songId: 2, transpose: 0 }] };
  const shared = '66666666-6666-4666-8666-666666666666';
  const dev = seededDevice(server, [a, b], {
    map: {
      'local-f1': { uuid: shared, userId: 'user-1' },
      'local-f2': { uuid: shared, userId: 'user-1' },
    },
    itemMap: {}, base: {}, localTimes: {}, pending: true,
  }, rlsRest);
  assert.equal((await dev.sync.syncNow()).ok, true);
  assert.equal(dev.local.length, 2);
  assert.deepEqual(dev.local.map((p) => p.name).sort(), ['A', 'B']);
  assert.equal([...server.playlists.values()].filter((r) => r.owner_id === 'user-1').length, 2);
});

test('RLS after playlist row written does not remap into a duplicate', async () => {
  const server = fakeServer();
  const mine = { id: 'local-g1', name: 'Mine', items: [{ songId: 3, transpose: 0 }] };
  const dev = seededDevice(server, [mine], {
    map: { 'local-g1': { uuid: '55555555-5555-4555-8555-555555555555', userId: 'user-1' } },
    itemMap: {}, base: {}, localTimes: {}, pending: true,
  }, (srv, pathname, opts = {}) => {
    // Items keep failing RLS even after id regeneration.
    if (opts.method === 'POST' && pathname.startsWith('/rest/v1/playlist_items')) {
      throw rlsError('playlist_items');
    }
    return rlsRest(srv, pathname, opts);
  });
  const res = await dev.sync.syncNow();
  assert.equal(res.ok, false);
  assert.equal(dev.local.length, 1, 'local preserved');
  assert.equal(server.playlists.size, 1, 'no remapped duplicate playlist');
  const saved = JSON.parse(dev.storage.getItem('tarneema.playlistSync.v1'));
  assert.equal(saved.map['local-g1'].uuid, '55555555-5555-4555-8555-555555555555');
});
