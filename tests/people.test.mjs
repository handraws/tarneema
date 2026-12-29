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

test('set role: RPC first, PATCH fallback when RPC missing', async () => {
  const calls = [];
  const account = fake((path) => { calls.push(path);
    if (path.includes('rpc')) { const e = new Error('no'); e.status = 404; throw e; } return null; });
  await setPersonRole(account, '2', 'editor');
  assert.match(calls[1], /profiles\?id=eq\.2/);
});
