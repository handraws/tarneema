import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPeople, loadActivity, setPersonRole } from '../js/people.js';

const fake = (handler) => ({ rest: async (path, opts) => handler(path, opts) });

test('people: direct profiles + audit counts', async () => {
  const account = fake((path) => path.includes('profiles')
    ? [{ id: '1', email: 'a@x', display_name: 'Andrew', role: 'admin', created_at: '2026-01-01', updated_at: '2026-01-02' }]
    : [{ actor_id: '1', action: 'add-song', created_at: '2026-01-03' }]);
  const people = await loadPeople(account);
  assert.equal(people[0].displayName, 'Andrew');
  assert.equal(people[0].songsAdded, 1);
});

test('activity: direct audit with actor names, empty ok', async () => {
  const account = fake((path) => path.includes('audit_log') ? [] : []);
  assert.deepEqual(await loadActivity(account), []);
});

test('set role: RPC only, no PATCH fallback', async () => {
  const calls = [];
  const account = fake((path) => { calls.push(path); return null; });
  await setPersonRole(account, '2', 'editor');
  assert.deepEqual(calls, ['/rest/v1/rpc/set_role']);
  const missing = fake(() => { const e = new Error('no'); e.status = 404; throw e; });
  await assert.rejects(setPersonRole(missing, '2', 'editor'), /no/);
});

import fs from 'node:fs';
import {
  validatePersonEmail, personMenuState, setPersonName,
  deletePerson, changePersonEmail, peopleOpError,
} from '../js/people.js';

test('people menu: non-admin gets all, self name-only, other admin locked', () => {
  const member = { id: '2', role: 'editor' };
  assert.deepEqual(personMenuState(member, '1'), {
    isSelf: false, isAdmin: false, canChangeAccess: true,
    canChangeName: true, canChangeEmail: true, canDelete: true,
  });
  const self = personMenuState({ id: '1', role: 'admin' }, '1');
  assert.equal(self.canChangeName, true);
  assert.equal(self.canDelete, false);
  assert.equal(self.canChangeEmail, false);
  assert.equal(self.canChangeAccess, false);
  const otherAdmin = personMenuState({ id: '3', role: 'admin' }, '1');
  assert.deepEqual(
    [otherAdmin.canChangeAccess, otherAdmin.canChangeName,
     otherAdmin.canChangeEmail, otherAdmin.canDelete],
    [false, false, false, false]);
});

test('email validation normalises and rejects junk', () => {
  assert.deepEqual(validatePersonEmail('  New@Example.COM '),
    { ok: true, email: 'new@example.com' });
  for (const bad of ['', 'nope', 'a@b', 'a b@c.d', '@x.y', 'a@.y']) {
    assert.equal(validatePersonEmail(bad).ok, false, bad);
  }
});

test('set name: RPC only, first + last both compulsory', async () => {
  const calls = [];
  const account = fake((path, opts) => { calls.push([path, opts]); return null; });
  assert.equal(await setPersonName(account, '2',
    { firstName: ' Mary ', lastName: ' Jane Watson ' }), 'Mary Jane Watson');
  assert.match(calls[0][0], /rpc\/set_display_name/);
  assert.deepEqual(calls[0][1].body, { target_id: '2', new_name: 'Mary Jane Watson' });
  assert.equal(calls.length, 1);
  // Full-name string splits first/rest; one word is rejected.
  assert.equal(await setPersonName(account, '2', '  Mary Watson '), 'Mary Watson');
  await assert.rejects(setPersonName(account, '2', 'Mary'), /last name/);
  await assert.rejects(setPersonName(account, '2', '   '), /first name/);
  await assert.rejects(
    setPersonName(account, '2', { firstName: 'Mary', lastName: '' }), /last name/);
  await assert.rejects(
    setPersonName(account, '2', { firstName: '', lastName: 'Watson' }), /first name/);
  await assert.rejects(setPersonName(account, '2',
    { firstName: 'x'.repeat(60), lastName: 'y'.repeat(60) }), /too long/);
  const denied = fake(() => { const e = new Error('Admin accounts are protected'); e.status = 400; throw e; });
  await assert.rejects(setPersonName(denied, '3', 'X Y'), /protected/);
});

test('delete/email go through callOp; missing function is a clear error', async () => {
  const seen = [];
  const callOp = async (op, payload) => { seen.push([op, payload]); return { ok: true }; };
  await deletePerson(callOp, '2');
  await changePersonEmail(callOp, '2', ' New@Example.com ');
  assert.deepEqual(seen, [
    ['delete-user', { userId: '2' }],
    ['change-email', { userId: '2', email: 'new@example.com' }],
  ]);
  await assert.rejects(changePersonEmail(callOp, '2', 'junk'), /valid email/);
  await assert.rejects(deletePerson(null, '2'), (err) => err.code === 'unknown-op');
  const unknown = new Error('Unknown operation'); unknown.status = 400; unknown.code = 'unknown-op';
  assert.match(peopleOpError(unknown, 'delete user'), /not deployed.*Nothing was changed/);
  assert.match(peopleOpError(new TypeError('fetch failed'), 'change email'), /not deployed/);
  const conflict = new Error('Another account already uses that email.'); conflict.status = 409;
  assert.match(peopleOpError(conflict, 'change email'), /already uses/);
});

test('activity: people admin actions are not revertible', async () => {
  const account = fake((path) => path.includes('audit_log')
    ? [{ id: 'a', actor_id: '1', action: 'delete-user', song_title: 'Mary', before: { userId: '2' }, created_at: '2026-01-01' },
       { id: 'b', actor_id: '1', action: 'edit-song', song_title: 'Song', before: {}, created_at: '2026-01-01' }]
    : [{ id: '1', email: 'a@x', display_name: 'Andrew', role: 'admin' }]);
  const entries = await loadActivity(account);
  assert.equal(entries[0].revertible, false);
  assert.equal(entries[1].revertible, true);
});

test('people wiring: menu, dialogs, callOp, protections in source', () => {
  const people = fs.readFileSync(new URL('../js/people.js', import.meta.url), 'utf8');
  const app = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  const ui = fs.readFileSync(new URL('../js/ui.js', import.meta.url), 'utf8');
  for (const label of ['Change access level', 'Change name', 'Change email', 'Delete user']) {
    assert.match(people, new RegExp(label));
  }
  assert.match(people, /field\('First name \(required\)', firstInput\)/);
  assert.match(people, /field\('Last name \(required\)', lastInput\)/);
  assert.match(people, /splitDisplayName\(person\.displayName/);
  assert.match(people, /overflowMenu\(/);
  assert.match(people, /Type DELETE to confirm/);
  assert.match(people, /sign in with the new email/);
  assert.match(app, /peopleView\(\{[\s\S]*?callOp:/);
  assert.match(ui, /disabled: item\.disabled/);
  const sql = fs.readFileSync(new URL('../supabase/people.sql', import.meta.url), 'utf8');
  assert.match(sql, /create or replace function public\.set_display_name/);
  assert.match(sql, /'set-name'/);
  assert.match(sql, /Admin accounts are protected/);
});

test('people card: no inline role select/pill, clean layout classes', () => {
  const people = fs.readFileSync(new URL('../js/people.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../css/app.css', import.meta.url), 'utf8');
  assert.doesNotMatch(people, /people-role-select/);
  assert.match(people, /people-profile-fields/);
  assert.match(people, /people-meta/);
  assert.match(css, /\.people-email \{[^}]*text-overflow: ellipsis/);
  assert.match(css, /\.people-card \{[^}]*flex-wrap: nowrap/);
});

test('people filters: access, search, sorts', async () => {
  const { filterPeople } = await import('../js/people.js');
  const rows = [
    { displayName: 'Zed', email: 'z@x', role: 'viewer', joinedAt: '2026-01-01', lastActiveAt: '2026-03-01' },
    { displayName: 'Amy', email: 'a@x', role: 'editor', joinedAt: '2026-02-01', lastActiveAt: '2026-01-15' },
    { displayName: 'Bob', email: 'b@x', role: 'viewer', joinedAt: '2026-03-01', lastActiveAt: '2026-02-01' },
  ];
  assert.deepEqual(filterPeople(rows, { access: 'viewer' }).map(r => r.displayName), ['Bob', 'Zed']);
  assert.deepEqual(filterPeople(rows, { sort: 'joined-asc' }).map(r => r.displayName), ['Zed', 'Amy', 'Bob']);
  assert.deepEqual(filterPeople(rows, { sort: 'active-desc' }).map(r => r.displayName), ['Zed', 'Bob', 'Amy']);
  assert.deepEqual(filterPeople(rows, { sort: 'name-asc' }).map(r => r.displayName), ['Amy', 'Bob', 'Zed']);
  assert.deepEqual(filterPeople(rows, { query: 'a@x' }).map(r => r.displayName), ['Amy']);
});
test('people popup/list/presence wiring', () => {
  const people = fs.readFileSync(new URL('../js/people.js', import.meta.url), 'utf8');
  const sql = fs.readFileSync(new URL('../supabase/people.sql', import.meta.url), 'utf8');
  assert.match(people, /people-profile-open/); assert.match(people, /Last login/);
  assert.match(people, /people_online|people-online/); assert.match(sql, /people_admin_details/);
  assert.match(sql, /touch_presence/); assert.match(sql, /is_admin\(\)/);
});
