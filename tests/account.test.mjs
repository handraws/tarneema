// Accounts Phase 1 tests: config, role helpers, guest/disabled path,
// magic-link validation, session restore + backend-unavailable degrade,
// and static schema guarantees. Run: node --test tests/

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  accountsEnabled, can, canAdd, canEdit, isAdminRole, normalizeRole,
  roleLabel, sessionFresh, parseStoredSession, createAccountClient,
} from '../js/account.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const config = JSON.parse(read('config.json'));

test('config carries the public Supabase URL + publishable key', () => {
  assert.equal(config.supabaseUrl, 'https://fpicqkwaqrnwgzsqtuhg.supabase.co');
  assert.match(config.supabaseAnonKey, /^sb_publishable_/);
  assert.equal(accountsEnabled(config), true);
  assert.equal(accountsEnabled({}), false);
  assert.equal(accountsEnabled({ supabaseUrl: 'x', supabaseAnonKey: ' ' }), false);
  assert.equal(accountsEnabled(null), false);
});

test('role matrix: viewer < contributor < editor < admin', () => {
  for (const role of [null, 'viewer', 'contributor', 'editor', 'admin']) {
    assert.equal(can(role, 'view'), true);
    assert.equal(can(role, 'ownPlaylists'), true);
  }
  assert.equal(canAdd('viewer'), false);
  assert.equal(canAdd('contributor'), true);
  assert.equal(canAdd('editor'), true);
  assert.equal(canEdit('contributor'), false);
  assert.equal(canEdit('editor'), true);
  assert.equal(can('editor', 'deleteSong'), false);
  assert.equal(can('editor', 'manageRoles'), false);
  assert.equal(isAdminRole('admin'), true);
  assert.equal(isAdminRole('editor'), false);
  assert.equal(can('admin', 'nonsense'), false);
  assert.equal(normalizeRole('bogus'), 'viewer');
  assert.equal(roleLabel('contributor'), 'Contributor');
});

test('session helpers', () => {
  const s = { access_token: 'a', refresh_token: 'r', expires_at: 2000 };
  assert.equal(sessionFresh(s, 1000), true);
  assert.equal(sessionFresh(s, 1990), false);
  assert.equal(sessionFresh(null), false);
  assert.deepEqual(parseStoredSession(JSON.stringify(s)), s);
  assert.equal(parseStoredSession('not json'), null);
  assert.equal(parseStoredSession('{"access_token":"a"}'), null);
});

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    map,
  };
}
const loc = { origin: 'https://handraws.github.io', pathname: '/tarneema/', search: '', hash: '#/' };

test('disabled client: guest path makes no network calls', async () => {
  let calls = 0;
  const client = createAccountClient({}, {
    fetchFn: async () => { calls += 1; throw new Error('no'); },
    storage: fakeStorage(), locationLike: loc,
  });
  assert.equal(client.enabled, false);
  const state = await client.init();
  assert.equal(state.status, 'disabled');
  assert.equal(calls, 0);
  assert.equal(client.canAdd(), false);
});

test('enabled, no session: guest; bad email rejected without network', async () => {
  let calls = 0;
  const client = createAccountClient(config, {
    fetchFn: async () => { calls += 1; throw new Error('down'); },
    storage: fakeStorage(), locationLike: loc,
  });
  assert.equal((await client.init()).status, 'guest');
  const res = await client.sendMagicLink('not-an-email');
  assert.equal(res.ok, false);
  assert.equal(calls, 0);
  const res2 = await client.sendMagicLink('band@example.com');
  assert.equal(res2.ok, false); // backend down -> friendly message
  assert.match(res2.message, /Couldn't send/);
});

test('stored session + profile fetch signs in with role', async () => {
  const session = {
    access_token: 'a', refresh_token: 'r',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: { id: 'u1', email: 'a@example.com' },
  };
  const client = createAccountClient(config, {
    fetchFn: async (url) => ({
      ok: true,
      json: async () => [{ id: 'u1', email: 'a@example.com', display_name: 'Andrew', role: 'admin' }],
    }),
    storage: fakeStorage({ 'tarneema.account.session': JSON.stringify(session) }),
    locationLike: loc,
  });
  const state = await client.init();
  assert.equal(state.status, 'signed-in');
  assert.equal(client.role, 'admin');
  assert.equal(client.isAdmin(), true);
  assert.equal(client.canEdit(), true);
});

test('backend paused: stored session degrades to unavailable, never throws', async () => {
  const session = {
    access_token: 'a', refresh_token: 'r',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: { id: 'u1', email: 'a@example.com' },
  };
  const client = createAccountClient(config, {
    fetchFn: async () => { throw new TypeError('fetch failed'); },
    storage: fakeStorage({ 'tarneema.account.session': JSON.stringify(session) }),
    locationLike: loc,
  });
  const state = await client.init();
  assert.equal(state.status, 'unavailable');
  assert.equal(state.user.email, 'a@example.com');
  await client.signOut();
  assert.equal(client.state.status, 'guest');
});

test('schema: RLS everywhere, role guard, anon revoked, admin bootstrap', () => {
  const sql = read('supabase/schema.sql');
  for (const table of ['profiles', 'playlists', 'playlist_items', 'favourites', 'audit_log', 'song_submissions']) {
    assert.match(sql, new RegExp(`create table if not exists public\\.${table}`));
    assert.match(sql, new RegExp(`alter table public\\.${table}\\s+enable row level security`));
  }
  assert.match(sql, /check \(role in \('viewer', 'contributor', 'editor', 'admin'\)\)/);
  assert.match(sql, /security definer/);
  assert.match(sql, /Only an admin can change roles/);
  assert.match(sql, /revoke all on public\.profiles/);
  assert.match(sql, /on_auth_user_created/);
  assert.match(sql, /set role = 'admin'/);
  assert.match(sql, /grant all on public\.profiles[\s\S]*?to service_role/);
  assert.doesNotMatch(sql, /sb_secret_[A-Za-z0-9_-]{8,}/);
});

test('app wires account section; sw precaches account.js', () => {
  const app = read('js/app.js');
  assert.match(app, /function accountSection\(\)/);
  assert.match(app, /Continue with Google/);
  assert.match(app, /Email me a sign-in link/);
  assert.match(read('sw.js'), /js\/account\.js/);
});
