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
  needsDisplayName, validateProfileInput, splitDisplayName, joinDisplayName,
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
  assert.match(app, /Email me a sign-in code/);
  assert.match(read('sw.js'), /js\/account\.js/);
});

test('email code: OTP request + verify payloads, session adopted', async () => {
  const calls = [];
  const storage = fakeStorage();
  const client = createAccountClient(config, {
    fetchFn: async (url, opts = {}) => {
      calls.push({ url, body: opts.body ? JSON.parse(opts.body) : null });
      if (url.endsWith('/auth/v1/otp')) return { ok: true, json: async () => ({}) };
      if (url.endsWith('/auth/v1/verify')) return { ok: true, json: async () => ({
        access_token: 'at', refresh_token: 'rt', expires_in: 3600,
        user: { id: 'u1', email: 'a@example.com' } }) };
      return { ok: true, json: async () => [{ id: 'u1', email: 'a@example.com', display_name: 'Andrew', role: 'admin' }] };
    },
    storage, locationLike: loc,
  });
  assert.deepEqual(await client.sendEmailCode(' a@example.com '), { ok: true });
  assert.match(calls[0].url, /\/auth\/v1\/otp$/);
  assert.deepEqual(calls[0].body, { email: 'a@example.com', create_user: true });
  assert.deepEqual(await client.verifyEmailCode('a@example.com', '12 3456'), { ok: true });
  assert.match(calls[1].url, /\/auth\/v1\/verify$/);
  assert.deepEqual(calls[1].body, { type: 'email', email: 'a@example.com', token: '123456' });
  assert.equal(client.state.status, 'signed-in');
  assert.equal(client.role, 'admin');
  assert.ok(storage.map.has('tarneema.account.session'));
});

test('email code: wrong/expired + bad input friendly, no session', async () => {
  const client = createAccountClient(config, {
    fetchFn: async () => ({ ok: false, status: 403,
      json: async () => ({ error_code: 'otp_expired', msg: 'Token has expired or is invalid' }) }),
    storage: fakeStorage(), locationLike: loc,
  });
  assert.equal((await client.verifyEmailCode('a@example.com', '123')).ok, false);
  const res = await client.verifyEmailCode('a@example.com', '000000');
  assert.equal(res.ok, false);
  assert.match(res.message, /wrong or has expired/);
  assert.equal(client.state.status, 'guest');
  const app = read('js/app.js');
  assert.match(app, /autocomplete: 'one-time-code'/);
  assert.match(app, /Resend code/);
});

// ---------------------------------------------------------------------------
// Profile: required name prompt policy + form validation + wiring
// ---------------------------------------------------------------------------

test('needsDisplayName: signed-in profile missing first or last name', () => {
  const signedIn = (profile) => ({ status: 'signed-in', user: { id: 'u1' }, profile });
  // The prompt cases: profile loaded, name missing/blank/one-word.
  assert.equal(needsDisplayName(signedIn({ id: 'u1', display_name: null })), true);
  assert.equal(needsDisplayName(signedIn({ id: 'u1', display_name: '' })), true);
  assert.equal(needsDisplayName(signedIn({ id: 'u1', display_name: '   ' })), true);
  assert.equal(needsDisplayName(signedIn({ id: 'u1' })), true);
  // Legacy one-word name: prompted to add a last name.
  assert.equal(needsDisplayName(signedIn({ id: 'u1', display_name: 'Andrew' })), true);
  assert.equal(needsDisplayName(signedIn({ id: 'u1', display_name: ' Andrew ' })), true);
  // Full name present: never prompted.
  assert.equal(needsDisplayName(signedIn({ id: 'u1', display_name: 'Andrew Thomas' })), false);
  assert.equal(needsDisplayName(signedIn({ id: 'u1', display_name: 'Mary Jane Watson' })), false);
  // Guests/disabled never; unavailable or missing profile = unknown,
  // never prompt (a save might not be able to land).
  assert.equal(needsDisplayName({ status: 'guest', user: null, profile: null }), false);
  assert.equal(needsDisplayName({ status: 'disabled', user: null, profile: null }), false);
  assert.equal(needsDisplayName({ status: 'unavailable', user: { id: 'u1' }, profile: null }), false);
  assert.equal(needsDisplayName(signedIn(null)), false);
  assert.equal(needsDisplayName(null), false);
  assert.equal(needsDisplayName(undefined), false);
});

test('split/join display name: first word + rest, round-trips', () => {
  assert.deepEqual(splitDisplayName('Andrew Thomas'),
    { firstName: 'Andrew', lastName: 'Thomas' });
  assert.deepEqual(splitDisplayName('Mary Jane Watson'),
    { firstName: 'Mary', lastName: 'Jane Watson' });
  assert.deepEqual(splitDisplayName('  Sara   Jane  Doe '),
    { firstName: 'Sara', lastName: 'Jane Doe' });
  assert.deepEqual(splitDisplayName('Andrew'),
    { firstName: 'Andrew', lastName: '' });
  assert.deepEqual(splitDisplayName(''), { firstName: '', lastName: '' });
  assert.deepEqual(splitDisplayName(null), { firstName: '', lastName: '' });
  assert.equal(joinDisplayName(' Mary ', ' Jane  Watson '), 'Mary Jane Watson');
  assert.equal(joinDisplayName('Andrew', ''), 'Andrew');
  // Hyphenated / Arabic names survive intact.
  assert.deepEqual(splitDisplayName('Mary-Jane Al-Sayed'),
    { firstName: 'Mary-Jane', lastName: 'Al-Sayed' });
  assert.equal(joinDisplayName('مريم', 'حداد'), 'مريم حداد');
});

test('validateProfileInput: first + last compulsory, photo optional http(s)', () => {
  assert.deepEqual(
    validateProfileInput({ firstName: ' Andrew ', lastName: ' Thomas ', avatarUrl: '' }),
    { ok: true, firstName: 'Andrew', lastName: 'Thomas',
      displayName: 'Andrew Thomas', avatarUrl: '' });
  assert.deepEqual(
    validateProfileInput({ firstName: 'Sara', lastName: 'Jane Doe', avatarUrl: ' https://x/y.png ' }),
    { ok: true, firstName: 'Sara', lastName: 'Jane Doe',
      displayName: 'Sara Jane Doe', avatarUrl: 'https://x/y.png' });
  // Legacy displayName input splits first/rest.
  assert.equal(validateProfileInput({ displayName: 'Andrew Thomas' }).displayName,
    'Andrew Thomas');
  // Either part missing fails, tagged with the field to focus.
  const noFirst = validateProfileInput({ firstName: '', lastName: 'Thomas' });
  assert.equal(noFirst.ok, false);
  assert.equal(noFirst.field, 'firstName');
  assert.match(noFirst.message, /first name/);
  const noLast = validateProfileInput({ firstName: 'Andrew', lastName: '  ' });
  assert.equal(noLast.ok, false);
  assert.equal(noLast.field, 'lastName');
  assert.match(noLast.message, /last name/);
  assert.equal(validateProfileInput({ displayName: 'Andrew' }).field, 'lastName');
  assert.equal(validateProfileInput({}).ok, false);
  assert.equal(validateProfileInput().ok, false);
  // Bidi/zero-width junk cannot smuggle a fake name past validation.
  assert.equal(validateProfileInput({ firstName: '\u202E', lastName: 'Thomas' }).ok, false);
  assert.equal(
    validateProfileInput({ firstName: 'An\u200Bdrew', lastName: 'Thomas' }).displayName,
    'Andrew Thomas');
  // Joined length cap (existing display_name constraint).
  assert.equal(validateProfileInput(
    { firstName: 'x'.repeat(60), lastName: 'y'.repeat(60) }).ok, false);
  assert.equal(validateProfileInput(
    { firstName: 'x'.repeat(49), lastName: 'y'.repeat(50) }).ok, true);
  for (const bad of ['javascript:alert(1)', 'data:image/png;base64,x',
    'ftp://x/y.png', 'example.com/y.png', 'https://x/y z.png']) {
    const res = validateProfileInput(
      { firstName: 'Sara', lastName: 'Doe', avatarUrl: bad });
    assert.equal(res.ok, false, bad);
    assert.match(res.message, /photo/);
  }
});

test('profile wiring: sidebar Profile, required prompt, no modal loops', () => {
  const app = read('js/app.js');
  const ui = read('js/ui.js');
  const liveSet = read('js/live-set.js');
  // Sidebar Account section (signed-in branch) offers Profile with a
  // photo-or-initials avatar; guests get Sign in instead.
  const section = app.slice(app.indexOf('function accountSection()'),
    app.indexOf('function renderSaveBar()'));
  assert.match(section, /avatarEl\(\{ display_name: name, email, avatar_url: profile\?\.avatar_url \}\)/);
  assert.match(section, /void profileDialog\(\);/);
  assert.match(section, /\}, 'Profile'\),/);
  assert.match(section, /\}, 'Sign out'\),/);
  assert.doesNotMatch(liveSet, /profileSection/);
  // Required variant: non-dismissible, Save or Sign out only.
  const dialog = app.slice(app.indexOf('async function profileDialog'),
    app.indexOf('function accountSection()'));
  assert.match(dialog, /dismissible: !required,/);
  assert.match(dialog, /\{ label: 'Sign out', kind: 'ghost', onClick: signOut \}/);
  assert.match(dialog, /\{ label: 'Cancel', kind: 'ghost'/);
  assert.match(dialog, /validateProfileInput\(\{/);
  assert.match(dialog, /field\('First name \(required\)', firstNameInput\)/);
  assert.match(dialog, /field\('Last name \(required\)', lastNameInput\)/);
  assert.match(dialog, /autocomplete: 'given-name'/);
  assert.match(dialog, /autocomplete: 'family-name'/);
  assert.match(dialog, /splitDisplayName\(/);
  assert.match(dialog, /Upload \/ take picture/);
  assert.doesNotMatch(dialog, /Photo URL/);
  // Save patches only the opener's own profile row, re-checks the
  // account after the PATCH, and merges locally so the prompt
  // cannot reappear.
  assert.match(dialog, /\/rest\/v1\/profiles\?id=eq\.\$\{encodeURIComponent\(userId\)\}/);
  assert.match(dialog, /method: 'PATCH'/);
  assert.match(dialog, /if \(!accountStillMine\(\)\) return false; \/\/ switched mid-save/);
  assert.match(dialog, /account\.setProfileLocal\(\{ id: userId, email, \.\.\.patch \}\);/);
  // One dialog at a time; account change closes it; only an
  // account-changed close may re-prompt (for the new account).
  assert.match(dialog, /if \(!account\?\.enabled \|\| profileDialogState\) return null;/);
  assert.match(dialog, /if \(result === 'account-changed'\) maybePromptForProfileName\(\);/);
  const handler = app.slice(app.indexOf('account.onChange'), app.indexOf('account.init'));
  assert.match(handler, /profileDialogState\.userId !== nextUserId/);
  assert.match(handler, /profileDialogState\.close\?\.\('account-changed'\);/);
  // Prompt gate runs on every account change (sign-in + restore),
  // defers while another modal (sign-in) is open, re-checks fresh.
  assert.match(handler, /maybePromptForProfileName\(\);/);
  const gate = app.slice(app.indexOf('function maybePromptForProfileName()'),
    app.indexOf('function accountSection()'));
  assert.match(gate, /if \(!needsDisplayName\(account\.state\)\) return;/);
  assert.match(gate, /if \(isModalOpen\(\)\) \{/);
  assert.match(gate, /profilePromptTimer = setTimeout/);
  assert.match(gate, /void profileDialog\(\{ required: true \}\);/);
  // Non-dismissible really means it: Escape is gated too, not just
  // the backdrop.
  assert.match(ui, /if \(dismissible\) close\(null\);/);
  assert.match(ui, /if \(dismissible && e\.target === backdrop\) close\(null\);/);
});

test('setProfileLocal: merges, adopts own saved profile, ignores others', async () => {
  const session = {
    access_token: 'a', refresh_token: 'r',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: { id: 'u1', email: 'a@example.com' },
  };
  // Profile fetch fails -> unavailable, profile null.
  const client = createAccountClient(config, {
    fetchFn: async () => { throw new TypeError('fetch failed'); },
    storage: fakeStorage({ 'tarneema.account.session': JSON.stringify(session) }),
    locationLike: loc,
  });
  await client.init();
  assert.equal(client.state.profile, null);
  // Another account's patch never lands locally.
  client.setProfileLocal({ id: 'someone-else', display_name: 'Nope' });
  assert.equal(client.state.profile, null);
  // Own saved fields adopt (name shows without a reload).
  client.setProfileLocal({ id: 'u1', email: 'a@example.com', display_name: 'Andrew' });
  assert.equal(client.state.profile.display_name, 'Andrew');
  assert.equal(client.role, 'viewer'); // no role invented
  // Subsequent edits merge over it.
  client.setProfileLocal({ display_name: 'Andrew T' });
  assert.equal(client.state.profile.display_name, 'Andrew T');
  assert.equal(client.state.profile.email, 'a@example.com');
});

test('save/queue status hidden from viewer and guest, shown contributor+', async () => {
  const { canSeeSaveStatus, isTransientSaveStatus } = await import('../js/account.js');
  assert.equal(canSeeSaveStatus(null), false);
  assert.equal(canSeeSaveStatus('viewer'), false);
  for (const r of ['contributor', 'editor', 'admin']) assert.equal(canSeeSaveStatus(r), true);
  assert.equal(isTransientSaveStatus('Queued changes discarded'), true);
  assert.equal(isTransientSaveStatus('Saved ✓ 3:04 pm'), true);
  assert.equal(isTransientSaveStatus('Offline — edits queued, will sync when the connection returns'), false);
  assert.equal(isTransientSaveStatus(''), false);
});
