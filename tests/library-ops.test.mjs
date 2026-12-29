// Role-based editing tests: op permission matrix, offline queue replay,
// mocked Edge Function client, and static Edge Function guarantees.
// Run: node --test tests/

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OP_MIN_ROLE, canPerformOp, makeOp, normalizeOpsQueue, replayOps,
  opErrorMessage,
} from '../js/library-ops.js';
import { createAccountClient } from '../js/account.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const config = JSON.parse(read('config.json'));

test('op matrix: contributor adds, editor edits/reviews, admin everything', () => {
  const matrix = {
    viewer: [],
    contributor: ['add-song'],
    editor: ['add-song', 'edit-song', 'review-tick', 'mark-ready', 'audit-list'],
    admin: Object.keys(OP_MIN_ROLE),
  };
  for (const [role, allowed] of Object.entries(matrix)) {
    for (const op of Object.keys(OP_MIN_ROLE)) {
      assert.equal(canPerformOp(role, op), allowed.includes(op), `${role} ${op}`);
    }
  }
  assert.equal(canPerformOp(null, 'add-song'), false);
  assert.equal(canPerformOp('admin', 'nonsense'), false);
  assert.equal(canPerformOp('contributor', 'edit-song'), false);
  assert.equal(canPerformOp('editor', 'delete-song'), false);
  assert.equal(canPerformOp('editor', 'set-role'), false);
});

test('ops queue: make + normalize drops junk', () => {
  const op = makeOp('add-song', { song: { title: 'x' } }, 1000);
  assert.equal(op.op, 'add-song');
  assert.ok(op.id.startsWith('op-1000-'));
  const queue = normalizeOpsQueue([
    op, null, { op: 'bogus', payload: {} }, { op: 'edit-song' },
    { op: 'delete-song', payload: { songId: 3 } },
  ]);
  assert.deepEqual(queue.map((e) => e.op), ['add-song', 'delete-song']);
  assert.deepEqual(normalizeOpsQueue('nope'), []);
});

test('replay: in order, stops at first failure, keeps remainder', async () => {
  const sent = [];
  const queue = [
    makeOp('add-song', { n: 1 }), makeOp('edit-song', { n: 2 }),
    makeOp('edit-song', { n: 3 }),
  ];
  const ok = await replayOps(queue, async (op, payload) => { sent.push(payload.n); });
  assert.deepEqual(sent, [1, 2, 3]);
  assert.equal(ok.sent, 3);
  assert.deepEqual(ok.remaining, []);

  const boom = new Error('nope'); boom.status = 403;
  const failed = await replayOps(queue, async (op, payload) => {
    if (payload.n === 2) throw boom;
  });
  assert.equal(failed.sent, 1);
  assert.deepEqual(failed.remaining.map((e) => e.payload.n), [2, 3]);
  assert.equal(failed.error, boom);
  assert.match(opErrorMessage(boom), /role does not allow/);
  const conflict = new Error('exists'); conflict.status = 409;
  assert.match(opErrorMessage(conflict), /Save conflict/);
  const limited = new Error('limit'); limited.status = 429;
  assert.match(opErrorMessage(limited), /Daily limit/);
});

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}
const loc = { origin: 'https://handraws.github.io', pathname: '/tarneema/', search: '', hash: '#/' };
const session = {
  access_token: 'jwt-123', refresh_token: 'refresh-123',
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id: 'u1', email: 'a@example.com' },
};

test('callLibraryOp posts op+JWT to the Edge Function, never a role', async () => {
  let seen = null;
  const client = createAccountClient(config, {
    fetchFn: async (url, init) => {
      seen = { url, init };
      return { ok: true, json: async () => ({ ok: true, op: 'add-song', songId: 's1' }) };
    },
    storage: fakeStorage({ 'tarneema.account.session': JSON.stringify(session) }),
    locationLike: loc,
  });
  const data = await client.callLibraryOp('add-song', { song: { title: 'x' } });
  assert.equal(data.songId, 's1');
  assert.match(seen.url, /\/functions\/v1\/library-ops$/);
  assert.equal(seen.init.headers.Authorization, 'Bearer jwt-123');
  assert.equal(seen.init.headers.apikey, config.supabaseAnonKey);
  const body = JSON.parse(seen.init.body);
  assert.deepEqual(Object.keys(body).sort(), ['op', 'payload']);
  assert.equal(body.op, 'add-song');
});

test('callLibraryOp surfaces 403/409 with code; signed-out rejected locally', async () => {
  const client = createAccountClient(config, {
    fetchFn: async () => ({
      ok: false, status: 409,
      json: async () => ({ ok: false, code: 'duplicate-title', error: 'Already exists.' }),
    }),
    storage: fakeStorage({ 'tarneema.account.session': JSON.stringify(session) }),
    locationLike: loc,
  });
  await assert.rejects(client.callLibraryOp('add-song', {}), (err) => {
    assert.equal(err.status, 409);
    assert.equal(err.code, 'duplicate-title');
    return true;
  });
  const guest = createAccountClient(config, {
    fetchFn: async () => { throw new Error('must not be called'); },
    storage: fakeStorage(), locationLike: loc,
  });
  await assert.rejects(guest.callLibraryOp('add-song', {}), /Sign in first/);
});

test('Edge Function: server-side role checks, audit, GitHub proxy', () => {
  const fn = read('supabase/functions/library-ops/index.ts');
  // JWT verified + role from profiles, never from the request body.
  assert.match(fn, /auth\/v1\/user/);
  assert.match(fn, /profiles\?id=eq\./);
  assert.doesNotMatch(fn, /caller\.role = payload|role: payload\.role/);
  // Full op matrix present.
  for (const op of Object.keys(OP_MIN_ROLE)) assert.match(fn, new RegExp(`"${op}"`));
  assert.match(fn, /"add-song": "contributor"/);
  assert.match(fn, /"edit-song": "editor"/);
  assert.match(fn, /"delete-song": "admin"/);
  assert.match(fn, /403, "forbidden"/);
  assert.match(fn, /409,\s*\n?\s*"duplicate-title"/);
  assert.match(fn, /429, "rate-limit"/);
  // GitHub commit with server-side token secret + conflict retry x3.
  assert.match(fn, /Deno\.env\.get\("GITHUB_TOKEN"\)/);
  assert.match(fn, /attempt < 3/);
  assert.match(fn, /api\.github\.com\/repos/);
  // Audit before/after + revert + self/last-admin guards.
  assert.match(fn, /writeAudit/);
  assert.match(fn, /applyRevert/);
  assert.match(fn, /self-protected/);
  assert.match(fn, /\["viewer", "contributor", "editor"\]\.includes\(role\)/);
  assert.match(fn, /last-admin/);
  // CORS locked to the app origin; no secrets baked in.
  assert.match(fn, /https:\/\/handraws\.github\.io/);
  assert.doesNotMatch(fn, /sb_secret_[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9]/);
  // Song validation: title, chords, caps.
  assert.match(fn, /no-title/);
  assert.match(fn, /bad-chord/);
  assert.match(fn, /512 \* 1024/);
});

test('app gates UI by role and routes People/Activity', () => {
  const app = read('js/app.js');
  assert.match(app, /canAddSongs\(\)/);
  assert.match(app, /canEditSongs\(\)/);
  assert.match(app, /canReview\(\)/);
  assert.match(app, /#\/people/);
  assert.match(app, /#\/activity/);
  // Legacy token unlock is gone: no button, dialog, PAT storage or
  // whole-library GitHub save path in the client.
  assert.doesNotMatch(app, /Legacy admin|adminDialog|getPat|saveLibraryToGitHub/);
  assert.doesNotMatch(read('js/store.js'), /export function (getPat|setPat|isLocalAdmin|setLocalAdmin)/);
  assert.equal(fs.existsSync(path.join(root, 'js/github.js')), false);
  assert.doesNotMatch(read('sw.js'), /js\/github\.js/);
  // Stored token/flag/overlay from older versions are wiped on load.
  assert.match(app, /clearLegacyAdminStorage\(\)/);
  assert.match(read('js/store.js'), /tarneema\.' \+ 'pat'|PREFIX \+ 'pat'/);
  assert.match(read('js/store.js'), /localStorage\.removeItem\(key\)/);
  assert.match(app, /op: 'add-song'/);
  assert.match(app, /op: 'edit-song'/);
  assert.match(app, /op: 'delete-song'/);
  assert.match(app, /op: 'review-tick'/);
  assert.match(read('js/duplicates.js'), /duplicates-resolve/);
  assert.match(read('js/people.js'), /loadPeople/);
  assert.doesNotMatch(read('js/people.js'), /list-people|audit-list/);
  assert.match(read('js/people.js'), /audit-revert/);
  assert.match(read('sw.js'), /js\/library-ops\.js/);
  assert.match(read('sw.js'), /js\/people\.js/);
  assert.match(read('sw.js'), /CACHE_VERSION = 'v\d+'/);
});

test('grants: service_role explicit in schema + fix-grants (403 root cause)', () => {
  for (const rel of ['supabase/schema.sql', 'supabase/fix-grants.sql']) {
    const sql = read(rel);
    assert.match(sql, /grant all on public\.profiles[\s\S]*?to service_role/);
    assert.match(sql, /grant all on public\.profiles[\s\S]*?public\.audit_log[\s\S]*?to service_role/);
    assert.match(sql, /revoke all on public\.profiles[\s\S]*?from anon/);
    assert.match(sql, /alter default privileges in schema public\s+grant all on tables to service_role/);
    assert.match(sql, /grant usage, select on all sequences/);
  }
});

test('Edge Function: sb_secret headers, audit non-fatal, idempotent retries', () => {
  const fn = read('supabase/functions/library-ops/index.ts');
  // Opaque keys in apikey only; legacy JWT in both; env fallbacks.
  assert.match(fn, /SERVICE_KEY\.startsWith\("sb_"\)/);
  assert.match(fn, /SUPABASE_SECRET_KEYS/);
  assert.doesNotMatch(fn, /Authorization: `Bearer \$\{SERVICE_KEY\}`[\s\S]{0,200}apikey: SERVICE_KEY,\n\s+Authorization/);
  // Real DB error surfaced, not a bare status.
  assert.match(fn, /dbCode: data\?\.code/);
  assert.match(fn, /permission denied|data\?\.message/);
  // Audit failure after commit does not fail the op.
  assert.match(fn, /async function writeAudit[\s\S]*?catch \(err\)[\s\S]*?return false/);
  assert.match(fn, /auditWarning/);
  // Idempotent retries: already-landed ops succeed as noChange.
  assert.match(fn, /applied\.noChange/);
  assert.match(fn, /alreadySaved: true/);
  assert.match(fn, /deepEqual\(before, song\)/);
});

test('app: save failure bar with reason, Retry and Discard', () => {
  const app = read('js/app.js');
  assert.match(app, /renderSaveBar/);
  assert.match(app, /save-bar-error/);
  assert.match(app, /Retry save/);
  assert.match(app, /discardQueuedChanges/);
  assert.match(app, /saveError = opErrorMessage\(err\); setSaveStatus\(saveError\)/);
  assert.match(read('css/app.css'), /\.save-bar \{/);
});

test('people admin ops: admin-only, never queued offline', () => {
  assert.equal(OP_MIN_ROLE['delete-user'], 'admin');
  assert.equal(OP_MIN_ROLE['change-email'], 'admin');
  assert.equal(canPerformOp('editor', 'delete-user'), false);
  assert.equal(canPerformOp('editor', 'change-email'), false);
  assert.equal(canPerformOp('admin', 'delete-user'), true);
  const queue = normalizeOpsQueue([
    makeOp('delete-user', { userId: '2' }),
    makeOp('change-email', { userId: '2', email: 'a@b.co' }),
    makeOp('add-song', { song: { title: 'x' } }),
  ]);
  assert.deepEqual(queue.map((e) => e.op), ['add-song']);
});

test('Edge Function: delete-user/change-email guards + audit', () => {
  const fn = read('supabase/functions/library-ops/index.ts');
  assert.match(fn, /"delete-user": "admin"/);
  assert.match(fn, /"change-email": "admin"/);
  assert.match(fn, /op === "change-email"[\s\S]*?changeEmail\(caller, payload\)/);
  assert.match(fn, /op === "delete-user"[\s\S]*?deleteUser\(caller, payload\)/);
  // Self + admin protection and UUID validation server-side.
  assert.match(fn, /self-protected/);
  assert.match(fn, /admin-protected/);
  assert.match(fn, /UUID_RE\.test\(userId\)/);
  // Auth Admin API with service headers; email confirmed, mirrored,
  // rolled back on mirror failure; duplicate email is a 409.
  assert.match(fn, /auth\/v1\/admin\//);
  assert.match(fn, /email_confirm: true/);
  assert.match(fn, /email-mirror/);
  assert.match(fn, /email-exists/);
  assert.match(fn, /method: "DELETE"/);
  assert.match(fn, /action: "change-email"/);
  assert.match(fn, /action: "delete-user"/);
  // People ops are not library ops (no GitHub commit path).
  const libraryOps = fn.match(/const LIBRARY_OPS = new Set\(\[([\s\S]*?)\]\);/)[1];
  assert.doesNotMatch(libraryOps, /delete-user|change-email/);
});

test('Edge Function CORS: prod, localhost, staging previews only', () => {
  const fn = read('supabase/functions/library-ops/index.ts');
  const m = fn.match(/const STAGING_PREVIEW_ORIGIN =\s*\n?\s*(\/.+\/);/);
  assert.ok(m, 'staging preview regex present');
  const re = eval(m[1]); // eslint-disable-line no-eval -- regex literal from source
  const exact = new Set([...fn.matchAll(/"(https?:\/\/[^"]+)"/g)].map((x) => x[1])
    .filter((o) => o.includes('github.io') || o.includes('localhost') ||
      o.includes('127.0.0.1') || o === 'https://tarneema-staging.pages.dev'));
  const allowed = (o) => exact.has(o) || re.test(o);
  for (const o of [
    'https://handraws.github.io',
    'http://localhost:8000',
    'http://127.0.0.1:8000',
    'https://tarneema-staging.pages.dev',
    'https://live-set.tarneema-staging.pages.dev',
    'https://97a64945.tarneema-staging.pages.dev',
  ]) assert.equal(allowed(o), true, o);
  for (const o of [
    'https://evil-tarneema-staging.pages.dev',
    'https://x.tarneema-staging.pages.dev.evil.com',
    'https://a.b.tarneema-staging.pages.dev',
    'http://live-set.tarneema-staging.pages.dev',
    'https://live-set.tarneema-staging.pages.dev:8443',
    'https://tarneema-staging.pages.dev.evil.com',
    'https://handraws.github.io.evil.com',
    'https://evil.com',
    '',
  ]) assert.equal(allowed(o), false, o || '(empty)');
  assert.match(fn, /isAllowedOrigin\(origin\)/);
});
