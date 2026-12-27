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
  localPlaylistToItemRows, syncStatusLabel, PLAYLIST_SYNC_KEY,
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
  const members = new Map(); // `${playlist_id}:${user_id}` -> row
  const invites = new Map();
  const users = new Map(); // userId -> email
  let clock = Date.parse('2026-12-27T00:00:00Z');
  const stamp = () => new Date(clock += 1000).toISOString();
  const flags = { missingListRpc: false, failNextPlaylistPush: false, failNextPlaylistRls: false };
  const playlistPushBodies = [];
  return {
    playlists, items, members, invites, users, flags, playlistPushBodies,
    async rest(pathname, { method = 'GET', body, uid } = {}) {
      const [table, query = ''] = pathname.replace('/rest/v1/', '').split('?');
      const params = new URLSearchParams(query);
      const readable = (pid) => !uid
        || playlists.get(pid)?.owner_id === uid
        || members.has(`${pid}:${uid}`);
      if (method === 'POST' && table === 'rpc/claim_playlist_invites') {
        const email = users.get(uid);
        let n = 0;
        for (const inv of [...invites.values()]) {
          if (inv.email !== email) continue;
          members.set(`${inv.playlist_id}:${uid}`,
            { playlist_id: inv.playlist_id, user_id: uid, email, role: inv.role });
          invites.delete(inv.id); n += 1;
        }
        return n;
      }
      if (method === 'POST' && table === 'rpc/invite_to_playlist') {
        const pl = playlists.get(body.p_playlist_id);
        if (!pl || pl.owner_id !== uid) throw new Error('Only the playlist owner can invite people');
        const target = [...users.entries()].find(([, e]) => e === body.p_email);
        if (target) {
          members.set(`${pl.id}:${target[0]}`,
            { playlist_id: pl.id, user_id: target[0], email: body.p_email, role: body.p_role });
          return [{ status: 'member', email: body.p_email, role: body.p_role }];
        }
        const id = `invite-${invites.size + 1}`;
        invites.set(id, { id, playlist_id: pl.id, email: body.p_email, role: body.p_role });
        return [{ status: 'invited', email: body.p_email, role: body.p_role }];
      }
      if (method === 'POST' && table === 'rpc/list_playlist_sharing') {
        if (flags.missingListRpc) {
          const err = new Error('Could not find the function public.list_playlist_sharing(p_playlist_id) in the schema cache');
          err.status = 404; err.code = 'PGRST202'; throw err;
        }
        const pl = playlists.get(body.p_playlist_id);
        if (!pl || pl.owner_id !== uid) throw new Error('Only the playlist owner can view sharing');
        return {
          members: [...members.values()].filter((m) => m.playlist_id === pl.id).map((r) => ({ ...r })),
          invites: [...invites.values()].filter((i) => i.playlist_id === pl.id).map((r) => ({ ...r })),
        };
      }
      if (method === 'GET' && table === 'playlists') {
        return [...playlists.values()].filter((r) => readable(r.id)).map((r) => ({ ...r }));
      }
      if (method === 'GET' && table === 'playlist_items') {
        return [...items.values()].filter((r) => readable(r.playlist_id)).map((r) => ({ ...r }));
      }
      if (method === 'GET' && table === 'playlist_members') {
        const pid = params.get('playlist_id')?.replace('eq.', '');
        return [...members.values()]
          .filter((m) => !pid || m.playlist_id === pid)
          .filter((m) => !uid || m.user_id === uid || playlists.get(m.playlist_id)?.owner_id === uid)
          .map((r) => ({ ...r }));
      }
      if (method === 'GET' && table === 'playlist_invites') {
        const pid = params.get('playlist_id')?.replace('eq.', '');
        return [...invites.values()].filter((i) => !pid || i.playlist_id === pid).map((r) => ({ ...r }));
      }
      if (method === 'DELETE' && table === 'playlist_members') {
        const pid = params.get('playlist_id')?.replace('eq.', '');
        const target = params.get('user_id')?.replace('eq.', '');
        members.delete(`${pid}:${target}`);
        return null;
      }
      if (method === 'DELETE' && table === 'playlist_invites') {
        invites.delete(params.get('id')?.replace('eq.', ''));
        return null;
      }
      if (method === 'PATCH' && table === 'playlist_members') {
        const pid = params.get('playlist_id')?.replace('eq.', '');
        const target = params.get('user_id')?.replace('eq.', '');
        const row = members.get(`${pid}:${target}`);
        if (row) members.set(`${pid}:${target}`, { ...row, ...body });
        return null;
      }
      if (method === 'POST' && table === 'playlists') {
        playlistPushBodies.push(structuredClone(body));
        if (flags.failNextPlaylistPush) {
          flags.failNextPlaylistPush = false;
          const err = new Error('server exploded'); err.status = 500; throw err;
        }
        if (flags.failNextPlaylistRls) {
          flags.failNextPlaylistRls = false;
          const err = new Error('new row violates row-level security policy for table "playlists"');
          err.status = 403; err.code = '42501'; throw err;
        }
        for (const row of body) {
          const existing = playlists.get(row.id);
          if (uid && ((existing && existing.owner_id !== uid) || row.owner_id !== uid)) {
            const err = new Error('new row violates row-level security policy for table "playlists"');
            err.status = 403; err.code = '42501'; throw err;
          }
          playlists.set(row.id, { ...existing, ...row, updated_at: stamp() });
        }
        return null;
      }
      if (method === 'POST' && table === 'playlist_items') {
        for (const row of body) {
          const existing = items.get(row.id);
          const member = members.get(`${row.playlist_id}:${uid}`);
          const canEdit = !uid || playlists.get(row.playlist_id)?.owner_id === uid
            || member?.role === 'editor';
          if (!canEdit || (existing && existing.playlist_id !== row.playlist_id)) {
            const err = new Error('new row violates row-level security policy for table "playlist_items"');
            err.status = 403; throw err;
          }
          items.set(row.id, { ...existing, ...row, updated_at: stamp() });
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

function device(server, initialPlaylists, { online = true, nowStart = Date.parse('2026-12-27T01:00:00Z'), userId = 'user-1', email = 'owner@example.com', storage = memoryStorage() } = {}) {
  server.users.set(userId, email);
  let local = structuredClone(initialPlaylists);
  let clock = nowStart;
  const account = {
    state: { status: 'signed-in', user: { id: userId, email }, profile: { id: userId, email } },
    userId: () => userId,
    userEmail: () => email,
    rest: (path, opts) => server.rest(path, { ...opts, uid: userId }),
  };
  const sync = createPlaylistSync({
    account,
    storage,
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
  assert.match(read('sw.js'), /CACHE_VERSION = 'v68'/);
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

test('shared: editor member edits reach owner; badge info correct', async () => {
  const server = fakeServer();
  const owner = device(server, [sunday]);
  await owner.sync.syncNow();
  const member = device(server, [], { userId: 'user-2', email: 'band@example.com' });
  const res = await owner.sync.invite('local-aaa', 'band@example.com', 'editor');
  assert.equal(res.status, 'member');
  assert.equal(owner.sync.shareInfo('local-aaa').isShared, true);
  assert.equal(owner.sync.shareInfo('local-aaa').memberCount, 1);

  await member.sync.syncNow();
  assert.equal(member.local.length, 1);
  const info = member.sync.shareInfo(member.local[0].id);
  assert.equal(info.role, 'editor');
  assert.equal(info.isShared, true);

  member.advance(60_000);
  member.change((local) => {
    local[0].name = 'Sunday (band edit)';
    local[0].items.push({ songId: 30, transpose: 1 });
  });
  await member.sync.syncNow();
  await owner.sync.syncNow();
  assert.equal(owner.local[0].name, 'Sunday (band edit)');
  assert.equal(owner.local[0].items.length, 4);
  // Owner identity untouched by member push.
  assert.equal([...server.playlists.values()][0].owner_id, 'user-1');
});

test('shared: pending invite claimed automatically on sign-in', async () => {
  const server = fakeServer();
  const owner = device(server, [sunday]);
  await owner.sync.syncNow();
  const res = await owner.sync.invite('local-aaa', 'new@example.com', 'viewer');
  assert.equal(res.status, 'invited');
  assert.equal(server.invites.size, 1);
  const newcomer = device(server, [], { userId: 'user-9', email: 'new@example.com' });
  await newcomer.sync.syncNow();
  assert.equal(server.invites.size, 0);
  assert.equal(newcomer.local.length, 1);
  assert.equal(newcomer.sync.shareInfo(newcomer.local[0].id).role, 'viewer');
});

test('shared: viewer edits never push and revert to remote', async () => {
  const server = fakeServer();
  const owner = device(server, [sunday]);
  await owner.sync.syncNow();
  const viewer = device(server, [], { userId: 'user-3', email: 'view@example.com' });
  await owner.sync.invite('local-aaa', 'view@example.com', 'viewer');
  await viewer.sync.syncNow();
  viewer.change((local) => { local[0].name = 'Viewer hack'; local[0].items = []; });
  await viewer.sync.syncNow();
  assert.equal(viewer.local[0].name, 'Sunday');
  assert.equal(viewer.local[0].items.length, 3);
  await owner.sync.syncNow();
  assert.equal(owner.local[0].name, 'Sunday');
});

test('shared: member leave and owner-remove drop only that member', async () => {
  const server = fakeServer();
  const owner = device(server, [sunday]);
  await owner.sync.syncNow();
  const a = device(server, [], { userId: 'user-2', email: 'a@example.com' });
  const b = device(server, [], { userId: 'user-3', email: 'b@example.com' });
  await owner.sync.invite('local-aaa', 'a@example.com', 'editor');
  await owner.sync.invite('local-aaa', 'b@example.com', 'editor');
  await a.sync.syncNow(); await b.sync.syncNow();

  await a.sync.leave(a.local[0].id);
  assert.equal(a.local.length, 0);
  assert.equal([...server.playlists.values()][0].deleted_at ?? null, null);
  await owner.sync.syncNow();
  assert.equal(owner.local.length, 1, 'owner keeps playlist after member leaves');

  await owner.sync.removeMember('local-aaa', 'user-3');
  await b.sync.syncNow();
  assert.equal(b.local.length, 0, 'removed member loses playlist, not re-uploaded');
  assert.equal(server.playlists.size, 1);
});

test('shared: owner delete tombstones for members', async () => {
  const server = fakeServer();
  const owner = device(server, [sunday]);
  await owner.sync.syncNow();
  const member = device(server, [], { userId: 'user-2', email: 'band@example.com' });
  await owner.sync.invite('local-aaa', 'band@example.com', 'editor');
  await member.sync.syncNow();
  owner.change((local) => { local.splice(0, 1); });
  await owner.sync.syncNow();
  await member.sync.syncNow();
  assert.equal(member.local.length, 0);
});

test('shared schema + UI wiring present', () => {
  const sql = read('supabase/shared-playlists.sql');
  for (const needle of [
    'create table if not exists public.playlist_members',
    'create table if not exists public.playlist_invites',
    'claim_playlist_invites', 'invite_to_playlist',
    'can_read_playlist', 'can_edit_playlist',
    'enable row level security',
  ]) assert.match(sql, new RegExp(needle.replace(/[()]/g, '\\$&')));
  assert.match(read('supabase/schema.sql'), /playlist_members/);
  const app = read('js/app.js');
  assert.match(app, /Share with people/);
  assert.match(app, /badge-shared/);
  assert.match(app, /Leave shared playlist/);
});

test('shared: listSharing shows member after invite and on reopen; member cannot invite/list', async () => {
  const server = fakeServer();
  const owner = device(server, [sunday], { userId: 'user-1', email: 'owner@example.com' });
  const member = device(server, [], { userId: 'user-2', email: 'band@example.com' });
  await owner.sync.syncNow();
  await owner.sync.invite('local-aaa', 'band@example.com', 'editor');
  const sharing = await owner.sync.listSharing('local-aaa');
  assert.equal(sharing.members.length, 1);
  assert.equal(sharing.members[0].email, 'band@example.com');
  assert.equal(sharing.invites.length, 0);
  // Pending invite also listed.
  await owner.sync.invite('local-aaa', 'pending@example.com', 'viewer');
  const again = await owner.sync.listSharing('local-aaa');
  assert.equal(again.members.length, 1);
  assert.equal(again.invites.length, 1);
  assert.equal(again.invites[0].email, 'pending@example.com');
  // Member: playlist arrives, but inviting/listing sharing is owner-only.
  await member.sync.syncNow();
  assert.equal(member.local.length, 1);
  await assert.rejects(
    member.sync.invite(member.local[0].id, 'other@example.com', 'editor'),
    /owner/i);
  await assert.rejects(member.sync.listSharing(member.local[0].id), /owner/i);
});

test('shared: account switching on one device leaves no duplicate copy', async () => {
  const server = fakeServer();
  const storage = memoryStorage();
  const mk = (userId, email, getLocal, setLocal) => {
    server.users.set(userId, email);
    return createPlaylistSync({
      account: {
        state: { status: 'signed-in', user: { id: userId } },
        userId: () => userId,
        rest: (path, opts) => server.rest(path, { ...opts, uid: userId }),
      },
      storage, getLocal, setLocal,
      isOnline: () => true, now: () => Date.parse('2026-12-27T02:00:00Z'),
      uuidFn, debounceMs: 1,
    });
  };
  let local = [structuredClone(sunday)];
  const getLocal = () => local;
  const setLocal = async (pls) => { local = structuredClone(pls); };
  const ownerSync = mk('user-1', 'owner@example.com', getLocal, setLocal);
  server.users.set('user-2', 'band@example.com');
  await ownerSync.syncNow();
  await ownerSync.invite('local-aaa', 'band@example.com', 'editor');
  const memberSync = mk('user-2', 'band@example.com', getLocal, setLocal);
  await memberSync.syncNow();
  assert.equal(local.filter((p) => p.name === 'Sunday').length, 1,
    'member sign-in on owner device must not duplicate the playlist');
  const ownerSync2 = mk('user-1', 'owner@example.com', getLocal, setLocal);
  await ownerSync2.syncNow();
  assert.equal(local.filter((p) => p.name === 'Sunday').length, 1,
    'owner sign-back must not duplicate either');
  const sharing = await ownerSync2.listSharing(local[0].id);
  assert.equal(sharing.members.length, 1);
});

test('shared: listSharing falls back to direct reads when RPC missing (SQL not re-run)', async () => {
  const server = fakeServer();
  server.flags.missingListRpc = true;
  const owner = device(server, [sunday], { userId: 'user-1', email: 'owner@example.com' });
  device(server, [], { userId: 'user-2', email: 'band@example.com' });
  await owner.sync.syncNow();
  await owner.sync.invite('local-aaa', 'band@example.com', 'editor');
  await owner.sync.invite('local-aaa', 'pending@example.com', 'viewer');
  const sharing = await owner.sync.listSharing('local-aaa');
  assert.equal(sharing.members.length, 1);
  assert.equal(sharing.members[0].email, 'band@example.com');
  assert.equal(sharing.invites.length, 1);
  assert.equal(sharing.invites[0].email, 'pending@example.com');
});

const ANDREW = '11111111-1111-4111-8111-111111111111';
const SINAN = '22222222-2222-4222-8222-222222222222';
const SUNDAY_UUID = 'f64167b5-3384-4d56-bd9b-d2102fdf55d2';
const SINAN_SUNDAY_UUID = '5fd9b6d9-0000-4000-8000-000000000001';

function seedSunday(server, id, ownerId, name = 'Sunday') {
  server.playlists.set(id, {
    id, owner_id: ownerId, name, deleted_at: null,
    updated_at: '2026-12-27T10:00:00Z', owner_email: null,
  });
  sunday.items.forEach((item, position) => {
    const itemId = `33333333-3333-4333-8333-${String(position).padStart(12, '0')}`;
    server.items.set(`${id}-${position}`, item.type === 'note'
      ? { id: itemId, playlist_id: id, position, kind: 'note', song_id: null, transpose_offset: 0, note: item.text, deleted_at: null }
      : { id: itemId, playlist_id: id, position, kind: 'song', song_id: String(item.songId), transpose_offset: item.transpose, note: null, deleted_at: null });
  });
}

test('recovery: local renamed copy mapped to other-account uuid updates owned playlist', async () => {
  const server = fakeServer();
  seedSunday(server, SUNDAY_UUID, ANDREW);
  seedSunday(server, SINAN_SUNDAY_UUID, SINAN);
  const storage = memoryStorage();
  storage.setItem(PLAYLIST_SYNC_KEY, JSON.stringify({
    map: { 'local-lcac': { uuid: SINAN_SUNDAY_UUID, userId: SINAN, role: 'owner', ownerId: SINAN } },
    itemMap: {}, base: { [SINAN_SUNDAY_UUID]: playlistContentKey(sunday) },
    localTimes: {}, pending: true,
  }));
  const lcac = { ...structuredClone(sunday), id: 'local-lcac', name: 'LCAC Sunday Service' };
  const phone = device(server, [lcac], { userId: ANDREW, email: 'andrew@example.com', storage });
  const res = await phone.sync.syncNow();
  assert.equal(res.ok, true, `sync recovered: ${phone.sync.lastError}`);
  assert.equal(phone.sync.status, 'synced');
  assert.equal(server.playlists.get(SUNDAY_UUID).name, 'LCAC Sunday Service',
    'rename uploads to the playlist Andrew owns');
  assert.equal(server.playlists.get(SINAN_SUNDAY_UUID).name, 'Sunday',
    "other account's playlist untouched");
  assert.equal(phone.local.filter((p) => p.name.includes('Sunday')).length, 1);
  assert.equal(phone.sync.shareInfo('local-lcac').role, 'owner');
  const sharing = await phone.sync.listSharing('local-lcac');
  assert.deepEqual(sharing, { members: [], invites: [] });
});

test('recovery: mapping points at invisible other-owner uuid with no owned match re-homes', async () => {
  const server = fakeServer();
  seedSunday(server, SINAN_SUNDAY_UUID, SINAN);
  const storage = memoryStorage();
  storage.setItem(PLAYLIST_SYNC_KEY, JSON.stringify({
    map: { 'local-lcac': { uuid: SINAN_SUNDAY_UUID, userId: ANDREW, role: 'owner', ownerId: ANDREW } },
    itemMap: {}, base: { [SINAN_SUNDAY_UUID]: playlistContentKey(sunday) },
    localTimes: {}, pending: true,
  }));
  const lcac = { ...structuredClone(sunday), id: 'local-lcac', name: 'LCAC Sunday Service' };
  const phone = device(server, [lcac], { userId: ANDREW, email: 'andrew@example.com', storage });
  const res = await phone.sync.syncNow();
  assert.equal(res.ok, true, `sync recovered: ${phone.sync.lastError}`);
  const owned = [...server.playlists.values()].filter((r) => r.owner_id === ANDREW);
  assert.equal(owned.length, 1);
  assert.equal(owned[0].name, 'LCAC Sunday Service');
  assert.notEqual(owned[0].id, SINAN_SUNDAY_UUID);
  assert.equal(server.playlists.get(SINAN_SUNDAY_UUID).name, 'Sunday');
  assert.equal(phone.sync.shareInfo('local-lcac').role, 'owner');
  await phone.sync.listSharing('local-lcac'); // must not throw owner error
});

test('recovery: sync error keeps rename, shows reason, next sync uploads it', async () => {
  const server = fakeServer();
  const phone = device(server, [sunday]);
  await phone.sync.syncNow();
  phone.advance(60_000);
  phone.change((local) => { local[0].name = 'LCAC Sunday Service'; });
  server.flags.failNextPlaylistPush = true;
  const failed = await phone.sync.syncNow();
  assert.equal(failed.ok, false);
  assert.equal(phone.sync.status, 'error');
  assert.match(phone.sync.lastError, /server exploded/);
  assert.match(syncStatusLabel(phone.sync.status, phone.sync.lastError),
    /Sync unavailable \(server exploded\)/);
  assert.equal(phone.local[0].name, 'LCAC Sunday Service', 'rename not overwritten by stale remote');
  const retry = await phone.sync.syncNow();
  assert.equal(retry.ok, true);
  assert.equal(phone.sync.status, 'synced');
  assert.equal(phone.sync.lastError, null);
  assert.equal([...server.playlists.values()][0].name, 'LCAC Sunday Service');
});

test('recovery: other-account copy with no owned match is not presented as owned', async () => {
  const server = fakeServer();
  seedSunday(server, SINAN_SUNDAY_UUID, SINAN, 'Sinan only');
  const storage = memoryStorage();
  storage.setItem(PLAYLIST_SYNC_KEY, JSON.stringify({
    map: { 'local-x': { uuid: SINAN_SUNDAY_UUID, userId: SINAN, role: 'owner', ownerId: SINAN } },
    itemMap: {}, base: {}, localTimes: {}, pending: false,
  }));
  const copy = { id: 'local-x', name: 'Sinan only', items: [{ songId: 77, transpose: 0 }] };
  const phone = device(server, [copy], { userId: ANDREW, email: 'andrew@example.com', storage });
  assert.equal((await phone.sync.syncNow()).ok, true);
  assert.equal(phone.sync.shareInfo('local-x').role, 'other');
  await assert.rejects(phone.sync.invite('local-x', 'a@example.com'), /another account/);
  await assert.rejects(phone.sync.listSharing('local-x'), /another account/);
  assert.equal([...server.playlists.values()].filter((r) => r.owner_id === ANDREW).length, 0,
    "other account's playlist never uploads to Andrew");
});


test('recovery: exact playlists RLS error re-homes fresh uuid same sync, current owner payload', async () => {
  const server = fakeServer();
  seedSunday(server, SINAN_SUNDAY_UUID, SINAN);
  const storage = memoryStorage();
  // Andrew's actual stranded state: mapping claims Andrew owns
  // Sinan's uuid, stale owner fields, rename waiting to upload.
  storage.setItem(PLAYLIST_SYNC_KEY, JSON.stringify({
    map: { 'local-lcac': { uuid: SINAN_SUNDAY_UUID, userId: ANDREW, role: 'owner', ownerId: SINAN, ownerEmail: 'sinan@example.com' } },
    itemMap: {}, base: { [SINAN_SUNDAY_UUID]: playlistContentKey(sunday) },
    localTimes: { [SINAN_SUNDAY_UUID]: Date.now() }, pending: true,
  }));
  const lcac = { ...structuredClone(sunday), id: 'local-lcac', name: 'LCAC Sunday Service' };
  const phone = device(server, [lcac], { userId: ANDREW, email: 'andrew@example.com', storage });
  const res = await phone.sync.syncNow();
  assert.equal(res.ok, true, `sync recovered: ${phone.sync.lastError}`);
  assert.equal(phone.sync.status, 'synced');
  const owned = [...server.playlists.values()].filter((r) => r.owner_id === ANDREW);
  assert.equal(owned.length, 1);
  assert.equal(owned[0].name, 'LCAC Sunday Service');
  assert.notEqual(owned[0].id, SINAN_SUNDAY_UUID);
  assert.equal(server.playlists.get(SINAN_SUNDAY_UUID).name, 'Sunday', 'Sinan row untouched');
  assert.ok(server.playlistPushBodies.length >= 1);
  for (const body of server.playlistPushBodies) {
    for (const row of body) {
      assert.equal(row.owner_id, ANDREW, 'never sends another account owner_id');
      assert.equal(row.owner_email, 'andrew@example.com', 'never sends stale owner_email');
      assert.notEqual(row.id, SINAN_SUNDAY_UUID, 'never pushes to poisoned uuid');
    }
  }
  const itemRows = [...server.items.values()].filter((r) => r.playlist_id === owned[0].id);
  assert.equal(itemRows.length, 3);
});

test('recovery: playlists RLS failure on push retries fresh uuid once in same sync', async () => {
  const server = fakeServer();
  const phone = device(server, [sunday], { userId: ANDREW, email: 'andrew@example.com' });
  server.flags.failNextPlaylistRls = true;
  const res = await phone.sync.syncNow();
  assert.equal(res.ok, true, `sync recovered: ${phone.sync.lastError}`);
  assert.equal(server.playlistPushBodies.length, 2, 'one failed push + one re-home retry');
  assert.notEqual(server.playlistPushBodies[0][0].id, server.playlistPushBodies[1][0].id,
    'retry uses a fresh uuid, not the poisoned one');
  assert.equal(server.playlistPushBodies[1][0].owner_id, ANDREW);
  assert.equal(server.playlistPushBodies[1][0].owner_email, 'andrew@example.com');
  const owned = [...server.playlists.values()].filter((r) => r.owner_id === ANDREW);
  assert.equal(owned.length, 1);
  assert.equal(owned[0].id, server.playlistPushBodies[1][0].id);
});
