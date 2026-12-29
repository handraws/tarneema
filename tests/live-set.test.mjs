import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  initials,
  sortItems,
  applySnapshot,
  nextTranspose,
  movedIds,
  presenceEntries,
  applyPresenceDiff,
  createRequestSequencer,
  createLiveSetClient,
  liveListCacheKey,
  liveSnapshotCacheKey,
  cacheableLiveList,
  cacheableLiveSnapshot,
  purgeLiveSetCaches,
} from '../js/live-set.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const sql = read('../supabase/live-set.sql');
const liveSet = read('../js/live-set.js');
const app = read('../js/app.js');
const account = read('../js/account.js');
const sw = read('../sw.js');

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('initials: name words, email fallback, placeholder', () => {
  assert.equal(initials('Andrew Thomas'), 'AT');
  assert.equal(initials('Mariam'), 'M');
  assert.equal(initials('  sara   jane  doe '), 'SJ');
  assert.equal(initials('', 'band@example.com'), 'B');
  assert.equal(initials(null, null), '?');
  assert.equal(initials('ترنيمة'), 'ت');
});

test('sortItems: position order, stable tiebreak, no mutation', () => {
  const items = [
    { id: 'c', position: 2, created_at: '2026-01-01' },
    { id: 'a', position: 0, created_at: '2026-01-02' },
    { id: 'b', position: 0, created_at: '2026-01-01' },
  ];
  assert.deepEqual(sortItems(items).map((i) => i.id), ['b', 'a', 'c']);
  assert.deepEqual(items.map((i) => i.id), ['c', 'a', 'b']);
  assert.deepEqual(sortItems(null), []);
  assert.deepEqual(sortItems(undefined), []);
});

test('applySnapshot: newer/equal apply, older/absent never replace', () => {
  const current = { set: { id: 's', version: 5 }, items: [{ id: 'x' }] };
  const newer = { set: { id: 's', version: 6 }, items: [] };
  const equal = { set: { id: 's', version: 5 }, items: [{ id: 'y' }] };
  const older = { set: { id: 's', version: 4 }, items: [] };
  assert.equal(applySnapshot(current, newer), newer);
  assert.equal(applySnapshot(current, equal), equal);
  // The rollback lesson: absent/older payloads never delete state.
  assert.equal(applySnapshot(current, older), current);
  assert.equal(applySnapshot(current, null), current);
  assert.equal(applySnapshot(current, undefined), current);
  assert.equal(applySnapshot(current, {}), current);
  assert.equal(applySnapshot(current, { set: { id: 's' } }), current);
  assert.equal(applySnapshot(null, newer), newer);
  assert.equal(applySnapshot(null, null), null);
});

test('nextTranspose wraps like playlist keys (-6..+6)', () => {
  assert.equal(nextTranspose(0, 1), 1);
  assert.equal(nextTranspose(0, -1), -1);
  assert.equal(nextTranspose(6, 1), -5);
  assert.equal(nextTranspose(-6, -1), 5);
  assert.equal(nextTranspose(11, 1), 0); // stored -11..11 normalises first
  assert.equal(nextTranspose('junk', 1), 1);
});

test('movedIds: one-step moves, ends are impossible', () => {
  const items = [
    { id: 'a', position: 0 },
    { id: 'b', position: 1 },
    { id: 'c', position: 2 },
  ];
  assert.deepEqual(movedIds(items, 0, 1), ['b', 'a', 'c']);
  assert.deepEqual(movedIds(items, 2, -1), ['a', 'c', 'b']);
  assert.equal(movedIds(items, 0, -1), null);
  assert.equal(movedIds(items, 2, 1), null);
  assert.equal(movedIds([], 0, 1), null);
});

test('presenceEntries dedupes devices per person and sorts', () => {
  const entries = presenceEntries({
    u2: [{ user_id: 'u2', name: 'Sara', avatar_url: 'https://x/y.png' }],
    u1: [
      { user_id: 'u1', name: 'Andrew', avatar_url: '' },
      { user_id: 'u1', name: 'Andrew', avatar_url: '' },
    ],
    junk: [null, 'nope'],
  });
  assert.deepEqual(entries.map((e) => e.user_id), ['u1', 'u2']);
  assert.equal(entries[1].avatar_url, 'https://x/y.png');
  assert.deepEqual(presenceEntries(null), []);
});

test('applyPresenceDiff joins and leaves by phx_ref', () => {
  let state = { u1: [{ user_id: 'u1', phx_ref: 'r1' }] };
  state = applyPresenceDiff(state, {
    joins: { u2: [{ user_id: 'u2', phx_ref: 'r2' }] },
    leaves: {},
  });
  assert.deepEqual(Object.keys(state).sort(), ['u1', 'u2']);
  state = applyPresenceDiff(state, {
    joins: {},
    leaves: { u1: [{ user_id: 'u1', phx_ref: 'r1' }] },
  });
  assert.deepEqual(Object.keys(state), ['u2']);
});

// ---------------------------------------------------------------------------
// SQL: schema, RLS, RPCs, realtime publication, presence authorization
// ---------------------------------------------------------------------------

test('sql: tables, checks, deferred unique position', () => {
  assert.match(sql, /add column if not exists avatar_url text/);
  assert.match(sql, /create table if not exists public\.live_sets/);
  assert.match(sql, /version\s+bigint not null default 1/);
  assert.match(sql, /create table if not exists public\.live_set_members/);
  assert.match(sql, /primary key \(set_id, user_id\)/);
  assert.match(sql, /create table if not exists public\.live_set_items/);
  assert.match(sql, /song_id\s+text not null/);
  assert.match(sql, /transpose_offset between -11 and 11/);
  assert.match(sql, /unique \(set_id, position\) deferrable initially deferred/);
  assert.match(sql, /created_by\s+uuid references public\.profiles/);
});

test('sql: membership helpers are security definer with fixed search_path', () => {
  assert.match(sql, /function public\.is_live_set_member\(p_set_id uuid\)[\s\S]*?security definer\s+set search_path = public/);
  assert.match(sql, /function public\.is_live_set_owner\(p_set_id uuid\)[\s\S]*?security definer\s+set search_path = public/);
  assert.match(sql, /revoke all on function public\.is_live_set_member\(uuid\) from public, anon/);
  assert.match(sql, /grant execute on function public\.is_live_set_member\(uuid\)\s+to authenticated, service_role/);
});

test('sql: RLS — members read, any member edits items, owner manages set', () => {
  assert.match(sql, /alter table public\.live_sets\s+enable row level security/);
  assert.match(sql, /alter table public\.live_set_members enable row level security/);
  assert.match(sql, /alter table public\.live_set_items\s+enable row level security/);
  // Set: member/owner select, owner=self insert, owner-only update/delete.
  assert.match(sql, /policy live_sets_select_member[\s\S]*?owner_id = auth\.uid\(\) or public\.is_live_set_member\(id\)/);
  assert.match(sql, /policy live_sets_insert_own[\s\S]*?with check \(owner_id = auth\.uid\(\)\)/);
  assert.match(sql, /policy live_sets_update_owner[\s\S]*?using \(owner_id = auth\.uid\(\)\)/);
  assert.match(sql, /policy live_sets_delete_owner[\s\S]*?using \(owner_id = auth\.uid\(\)\)/);
  // Membership: owner adds, owner removes others, non-owner leaves.
  assert.match(sql, /policy live_set_members_insert_owner[\s\S]*?with check \(public\.is_live_set_owner\(set_id\)\)/);
  assert.match(sql, /policy live_set_members_delete[\s\S]*?is_live_set_owner\(set_id\) and user_id <> auth\.uid\(\)[\s\S]*?user_id = auth\.uid\(\) and not public\.is_live_set_owner\(set_id\)/);
  assert.doesNotMatch(sql, /policy live_set_members_update/);
  // Items: ANY member insert/update/delete; creator cannot be spoofed.
  assert.match(sql, /policy live_set_items_insert_member[\s\S]*?is_live_set_member\(set_id\)[\s\S]*?created_by = auth\.uid\(\)/);
  assert.match(sql, /policy live_set_items_update_member[\s\S]*?is_live_set_member\(set_id\)/);
  assert.match(sql, /policy live_set_items_delete_member[\s\S]*?is_live_set_member\(set_id\)/);
});

test('sql: triggers bump version and guard identity/version fields', () => {
  assert.match(sql, /trigger live_set_items_bump_version\s+after insert or update or delete on public\.live_set_items/);
  assert.match(sql, /trigger live_set_members_bump_version\s+after insert or delete on public\.live_set_members/);
  assert.match(sql, /set version = version \+ 1/);
  // Item cannot move between sets via UPDATE.
  assert.match(sql, /new\.set_id is distinct from old\.set_id/);
  assert.match(sql, /live_set_items identity fields are immutable/);
  // Direct rename cannot choose a version; bump trigger depth distinguishes.
  assert.match(sql, /pg_trigger_depth\(\) <= 1/);
  assert.match(sql, /new\.owner_id = old\.owner_id/);
});

test('sql: RPCs — atomic create, version-checked reorder, band picker', () => {
  assert.match(sql, /function public\.create_live_set\(p_name text\)/);
  assert.match(sql, /insert into public\.live_set_members \(set_id, user_id\)\s+values \(v_set\.id, v_uid\)/);
  assert.match(sql, /function public\.reorder_live_set_items\(\s+p_set_id uuid,\s+p_expected_version bigint,\s+p_ordered_ids uuid\[\]\s*\)/);
  assert.match(sql, /raise exception 'version_conflict'/);
  assert.match(sql, /raise exception 'not_a_member'/);
  assert.match(sql, /for update/);
  assert.match(sql, /count\(distinct u\.val\)/);
  assert.match(sql, /set position = \(o\.ord - 1\)::integer/);
  assert.match(sql, /function public\.list_band_profiles\(\)/);
  assert.match(sql, /select p\.id, p\.email, p\.display_name, p\.avatar_url/);
  // The picker RPC must not leak roles.
  const picker = sql.slice(sql.indexOf('list_band_profiles()'),
    sql.indexOf('Row Level Security'));
  assert.doesNotMatch(picker, /p\.role/);
});

test('sql: RETURNS TABLE outputs cannot collide with columns (ambiguous id)', () => {
  // Regression: create_live_set's OUT variables (id/name/...) made
  // ON CONFLICT (id) / RETURNING * ambiguous at call time. Output
  // names are the client contract, so the fix is the directive, not
  // renaming (renaming would also need DROP FUNCTION — create or
  // replace cannot change a return type).
  for (const fn of ['create_live_set(p_name text)', 'list_band_profiles()']) {
    const start = sql.indexOf(`function public.${fn}`);
    assert.ok(start >= 0, fn);
    const body = sql.slice(start, sql.indexOf('$$;', start));
    assert.match(body, /as \$\$\n#variable_conflict use_column\n/, fn);
  }
  // Exactly the two RETURNS TABLE functions carry the directive.
  assert.equal([...sql.matchAll(/^#variable_conflict use_column$/gm)].length, 2);
  assert.equal([...sql.matchAll(/returns table \(/g)].length, 2);
  // Output field names unchanged (client reads rows[0].id etc.).
  assert.match(sql, /returns table \(\s+id uuid,\s+name text,\s+owner_id uuid,\s+version bigint,\s+created_at timestamptz,\s+updated_at timestamptz\s+\)/);
  assert.match(sql, /returns table \(\s+id uuid,\s+email text,\s+display_name text,\s+avatar_url text\s+\)/);
  assert.match(liveSet, /return Array\.isArray\(rows\) \? rows\[0\] : rows;/);
  // The colliding statements are still there, now column-resolved;
  // every other reference in both bodies is qualified or v_*/p_*.
  assert.match(sql, /on conflict \(id\) do nothing;/);
  assert.match(sql, /returning \* into v_set;/);
  assert.match(sql, /where s\.id = v_set\.id;/);
  const picker = sql.slice(sql.indexOf('function public.list_band_profiles()'),
    sql.indexOf('Row Level Security'));
  assert.match(picker, /order by p\.display_name nulls last, p\.email nulls last;/);
  assert.doesNotMatch(picker, /(?<![\w.])display_name(?![\w])\s*(,|from|where)/);
});

test('sql: grants — authenticated CRUD, anon nothing, service_role all', () => {
  assert.match(sql, /revoke all on public\.live_sets, public\.live_set_members,\s+public\.live_set_items from public, anon/);
  assert.match(sql, /grant select, insert, update, delete\s+on public\.live_sets, public\.live_set_members, public\.live_set_items\s+to authenticated/);
  assert.match(sql, /grant all on public\.live_sets, public\.live_set_members,\s+public\.live_set_items to service_role/);
  for (const fn of ['create_live_set(text)', 'list_band_profiles()']) {
    assert.ok(sql.includes(`revoke all on function public.${fn} from public, anon`), fn);
  }
});

test('sql: realtime publishes live_sets only; presence is member-only', () => {
  assert.match(sql, /alter publication supabase_realtime add table public\.live_sets/);
  assert.doesNotMatch(sql, /add table public\.live_set_items/);
  assert.doesNotMatch(sql, /add table public\.live_set_members/);
  assert.doesNotMatch(sql, /add table public\.playlists/);
  assert.match(sql, /live_set_presence_receive on realtime\.messages/);
  assert.match(sql, /live_set_presence_send on realtime\.messages/);
  assert.match(sql, /extension in \('broadcast', 'presence'\)/);
  assert.match(sql, /realtime\.topic\(\) ~ '\^live-set:\[0-9a-fA-F\]\{8\}-/);
  assert.match(sql, /is_live_set_member\(\s+substring\(realtime\.topic\(\) from 10\)::uuid\)/);
});

// ---------------------------------------------------------------------------
// Client wiring + isolation from personal playlists
// ---------------------------------------------------------------------------

test('client: REST via account, reorder carries expected version', () => {
  assert.match(liveSet, /ctx\.account\.rest/);
  assert.match(liveSet, /rpc\/create_live_set/);
  assert.match(liveSet, /rpc\/reorder_live_set_items/);
  assert.match(liveSet, /p_expected_version: expectedVersion/);
  assert.match(liveSet, /rpc\/list_band_profiles/);
  assert.match(liveSet, /searchSongs\(ctx\.library\?\.songs/);
  // Profile editing moved to the sidebar Account section (app.js);
  // the Live Set list page no longer carries a profile section and
  // this module never patches profiles.
  assert.doesNotMatch(liveSet, /profileSection|My profile|saveProfile/);
  assert.doesNotMatch(liveSet, /\/rest\/v1\/profiles/);
  // Avatar (photo or initials) is shared with the sidebar/dialog.
  assert.match(liveSet, /export function avatarEl\(/);
});

test('client: offline snapshot is read-only and never uploaded', () => {
  assert.match(liveSet, /liveSnapshotCacheKey\(myId, setId\)/);
  assert.match(liveSet, /liveListCacheKey\(myId\)/);
  assert.match(liveSet, /read-only copy/);
  assert.match(liveSet, /nothing here will be uploaded/);
  // Mutations bail out in read-only mode.
  assert.match(liveSet, /if \(busy \|\| readOnly \|\| gone \|\| !accountStillMine\(\)\) return/);
});

test('account: minimal realtime getters, avatar-safe profile fetch', () => {
  assert.match(account, /get supabaseUrl\(\)/);
  assert.match(account, /get anonKey\(\)/);
  assert.match(account, /async accessToken\(\)/);
  assert.match(account, /select=id,email,display_name,role,avatar_url/);
  // Fallback select keeps sign-in working before live-set.sql lands.
  assert.match(account, /select=id,email,display_name,role`/);
});

test('app: signed-in sidebar entry, routes, isolated ctx, sw v79', () => {
  assert.match(app, /from '\.\/live-set\.js'/);
  assert.match(app, /navItem\('#\/live', 'Live Set', section === 'live'\)/);
  assert.match(app, /parts\[0\] === 'live' && isSignedIn\(\)/);
  assert.match(app, /liveSetDetailView\(liveCtx, parts\[1\]\)/);
  const liveCtx = app.slice(app.indexOf('const liveCtx'), app.indexOf('view = parts[1]'));
  assert.match(liveCtx, /account/);
  assert.match(liveCtx, /library/);
  assert.match(liveCtx, /showChords/);
  assert.match(liveCtx, /navigate/);
  assert.match(liveCtx, /openSong/);
  assert.doesNotMatch(liveCtx, /playlist/i);
  assert.match(sw, /CACHE_VERSION = 'v79'/);
  assert.match(sw, /js\/live-set\.js/);
});

test('isolation: live-set module never touches playlist sync/store', () => {
  assert.doesNotMatch(liveSet, /from '\.\/playlist-sync\.js'|from '\.\/store\.js'|localPlaylists|persistLocalPlaylists/);
  assert.doesNotMatch(liveSet, /\/rest\/v1\/playlists|playlist_items/);
});

// ---------------------------------------------------------------------------
// Review blocker: user-scoped offline cache, no band/emails cached,
// purge on sign-out/account change, fetchSnapshot sequencing
// ---------------------------------------------------------------------------

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    keys: () => [...map.keys()].sort(),
  };
}

test('cache keys are scoped by account userId; no user, no key', () => {
  assert.equal(liveListCacheKey('user-a'), 'tarneema.live-set.u.user-a.list');
  assert.equal(
    liveSnapshotCacheKey('user-a', 'set-1'),
    'tarneema.live-set.u.user-a.snapshot.set-1');
  assert.notEqual(liveListCacheKey('user-a'), liveListCacheKey('user-b'));
  assert.notEqual(
    liveSnapshotCacheKey('user-a', 'set-1'),
    liveSnapshotCacheKey('user-b', 'set-1'));
  assert.equal(liveListCacheKey(null), null);
  assert.equal(liveListCacheKey(''), null);
  assert.equal(liveSnapshotCacheKey(null, 'set-1'), null);
  assert.equal(liveSnapshotCacheKey('user-a', null), null);
  // No unscoped legacy key is ever read or written by the client.
  assert.doesNotMatch(liveSet, /tarneema\.live-set\.list'/);
  assert.doesNotMatch(liveSet, /tarneema\.live-set\.snapshot\.\$\{/);
  assert.doesNotMatch(liveSet, /LIST_CACHE_KEY|snapshotCacheKey\(setId\)/);
});

test('cacheable shapes never carry the band list or member emails', () => {
  const band = [
    { id: 'user-a', email: 'a@example.com', display_name: 'A', avatar_url: '' },
    { id: 'user-b', email: 'b@example.com', display_name: 'B', avatar_url: '' },
  ];
  const list = cacheableLiveList([
    { id: 's1', name: 'Sunday', owner_id: 'user-a', version: 2, band, email: 'x@example.com' },
    { name: 'no id' },
    null,
  ]);
  assert.deepEqual(list, [
    { id: 's1', name: 'Sunday', owner_id: 'user-a', version: 2 },
  ]);
  assert.doesNotMatch(JSON.stringify(list), /example\.com|band/);

  const snapshot = cacheableLiveSnapshot({
    set: { id: 's1', name: 'Sunday', owner_id: 'user-a', version: 2 },
    members: [{
      set_id: 's1', user_id: 'user-b', joined_at: '2026-01-01',
      display_name: 'B', email: 'b@example.com', avatar_url: 'https://x/b.png',
    }],
    items: [{
      id: 'i1', set_id: 's1', song_id: '42', transpose_offset: 1,
      position: 0, note: 'quiet', created_by: 'user-a',
    }],
    band,
    fetchedAt: '2026-01-02T00:00:00.000Z',
  });
  assert.deepEqual(snapshot.band, []);
  assert.equal(snapshot.members[0].display_name, 'B');
  assert.equal('email' in snapshot.members[0], false);
  assert.equal(snapshot.items[0].note, 'quiet');
  assert.doesNotMatch(JSON.stringify(snapshot), /example\.com/);
  assert.equal(cacheableLiveSnapshot(null), null);
  assert.equal(cacheableLiveSnapshot({ members: [] }), null);
  // The write sites cache only the stripped shapes.
  assert.match(liveSet, /sets: cacheableLiveList\(sets\)/);
  assert.match(liveSet, /snapshot: cacheableLiveSnapshot\(applied\)/);
  assert.doesNotMatch(liveSet, /cacheWrite\([^)]*band/);
});

test('purgeLiveSetCaches: keep one account, or purge all on sign-out', () => {
  const seed = () => fakeStorage({
    'tarneema.live-set.list': 'legacy',
    'tarneema.live-set.snapshot.s1': 'legacy',
    [liveListCacheKey('user-a')]: 'a-list',
    [liveSnapshotCacheKey('user-a', 's1')]: 'a-snap',
    [liveListCacheKey('user-b')]: 'b-list',
    [liveSnapshotCacheKey('user-b', 's2')]: 'b-snap',
    'tarneema.account.session': 'keep-me',
    'unrelated': 'keep-me-too',
  });

  // Session restore / sign-in as B: legacy + A's keys go, B's stay.
  const kept = seed();
  assert.equal(purgeLiveSetCaches({ keepUserId: 'user-b', storage: kept }), 4);
  assert.deepEqual(kept.keys(), [
    liveListCacheKey('user-b'),
    liveSnapshotCacheKey('user-b', 's2'),
    'tarneema.account.session',
    'unrelated',
  ].sort());

  // Sign-out / account change: every live cache goes.
  const all = seed();
  assert.equal(purgeLiveSetCaches({ storage: all }), 6);
  assert.deepEqual(all.keys(), ['tarneema.account.session', 'unrelated']);
});

test('app: purge + navigate off live view on sign-out/account change', () => {
  assert.match(app, /import \{ liveSetsView, liveSetDetailView, purgeLiveSetCaches, avatarEl \}/);
  // Previous user -> null/other purges all; null -> user keeps only
  // that user's scoped keys; confirmed guest purges all. All before
  // render() so the next view cannot read the old account's copy.
  const handler = app.slice(app.indexOf('account.onChange'), app.indexOf('account.init'));
  assert.match(handler, /prevUserId && prevUserId !== nextUserId\) \{\s+purgeLiveSetCaches\(\);/);
  assert.match(handler, /purgeLiveSetCaches\(\{ keepUserId: nextUserId \}\)/);
  assert.ok(handler.indexOf('purgeLiveSetCaches') < handler.indexOf('render();'));
  // Signed out on a live route: hash leaves the live view, then render.
  assert.match(handler, /!nextUserId && currentRoute\(\)\.parts\[0\] === 'live'/);
  assert.match(handler, /location\.hash = '#\/';/);
  assert.ok(handler.indexOf("location.hash = '#/';") < handler.indexOf('render();'));
});

test('request sequencer: only the latest token per key applies', () => {
  const seq = createRequestSequencer();
  const first = seq.begin('set:s1');
  const second = seq.begin('set:s1');
  assert.equal(seq.isLatest('set:s1', first), false);
  assert.equal(seq.isLatest('set:s1', second), true);
  // Keys are independent; invalidate stales in-flight work (sign-out).
  const list = seq.begin('list');
  seq.invalidate('set:s1');
  assert.equal(seq.isLatest('set:s1', second), false);
  assert.equal(seq.isLatest('list', list), true);
  seq.invalidateAll();
  assert.equal(seq.isLatest('list', list), false);
  // Views check the token (and the account) after awaiting.
  assert.match(liveSet, /liveRequests\.begin\(LIST_REQUEST_KEY\)/);
  assert.match(liveSet, /liveRequests\.begin\(key\)/);
  assert.match(liveSet, /if \(!stillCurrent\(\)\) return;/);
  assert.match(liveSet, /err\?\.code === 'live_set_superseded'/);
});

// Mock REST for fetchSnapshot: setVersions is the queue of versions
// successive getSet calls return (null = set gone); itemBatches is
// the queue of item rows successive items fetches return.
function snapshotClient({ setVersions, itemBatches }) {
  const calls = { getSet: 0, items: 0, members: 0, band: 0 };
  const client = createLiveSetClient({
    account: {
      rest: async (path) => {
        if (path.startsWith('/rest/v1/live_sets?')) {
          const version = setVersions[Math.min(calls.getSet, setVersions.length - 1)];
          calls.getSet += 1;
          return version === null
            ? []
            : [{ id: 's1', name: 'Sunday', owner_id: 'user-a', version }];
        }
        if (path.startsWith('/rest/v1/live_set_members?')) {
          calls.members += 1;
          return [{ set_id: 's1', user_id: 'user-b', joined_at: '2026-01-01' }];
        }
        if (path.startsWith('/rest/v1/live_set_items?')) {
          const batch = itemBatches[Math.min(calls.items, itemBatches.length - 1)];
          calls.items += 1;
          return batch;
        }
        if (path === '/rest/v1/rpc/list_band_profiles') {
          calls.band += 1;
          return [{ id: 'user-b', email: 'b@example.com', display_name: 'B', avatar_url: '' }];
        }
        throw new Error(`unexpected path ${path}`);
      },
    },
  });
  return { client, calls };
}

test('fetchSnapshot: stable version returns one coherent snapshot', async () => {
  const { client, calls } = snapshotClient({
    setVersions: [3, 3],
    itemBatches: [[{ id: 'i1', position: 0 }]],
  });
  const snap = await client.fetchSnapshot('s1');
  assert.equal(snap.set.version, 3);
  assert.deepEqual(snap.items.map((i) => i.id), ['i1']);
  assert.equal(snap.members[0].display_name, 'B');
  // Band/emails exist in memory only; the cacheable shape strips them.
  assert.equal(snap.band[0].email, 'b@example.com');
  assert.doesNotMatch(JSON.stringify(cacheableLiveSnapshot(snap)), /example\.com/);
  // Set row read before AND re-checked after the items fetch.
  assert.equal(calls.getSet, 2);
  assert.equal(calls.items, 1);
});

test('fetchSnapshot: version move mid-fetch discards and refetches', async () => {
  const { client, calls } = snapshotClient({
    // Read v1, confirm sees v2 (edited mid-fetch) -> refetch whole
    // set: read v2, confirm v2. Items from the torn read never apply.
    setVersions: [1, 2, 2, 2],
    itemBatches: [[{ id: 'torn', position: 0 }], [{ id: 'fresh', position: 0 }]],
  });
  const snap = await client.fetchSnapshot('s1');
  assert.equal(snap.set.version, 2);
  assert.deepEqual(snap.items.map((i) => i.id), ['fresh']);
  assert.equal(calls.getSet, 4);
  assert.equal(calls.items, 2);
});

test('fetchSnapshot: gone at confirm resolves null; endless churn throws', async () => {
  const gone = snapshotClient({ setVersions: [1, null], itemBatches: [[]] });
  assert.equal(await gone.client.fetchSnapshot('s1'), null);

  let version = 0;
  // Every getSet returns a newer version: confirm never matches.
  const client = createLiveSetClient({
    account: {
      rest: async (path) => {
        if (path.startsWith('/rest/v1/live_sets?')) {
          version += 1;
          return [{ id: 's1', name: 'Sunday', owner_id: 'user-a', version }];
        }
        if (path.includes('live_set_members')) return [];
        if (path.includes('live_set_items')) return [];
        return [];
      },
    },
  });
  await assert.rejects(client.fetchSnapshot('s1'), (err) => {
    assert.equal(err.code, 'live_set_changed_during_fetch');
    return true;
  });
  assert.equal(version, 6); // 3 attempts x (read + confirm)
});

test('fetchSnapshot: a newer request supersedes an in-flight one', async () => {
  let releaseFirst;
  let getSetCalls = 0;
  const client = createLiveSetClient({
    account: {
      rest: async (path) => {
        if (path.startsWith('/rest/v1/live_sets?')) {
          getSetCalls += 1;
          if (getSetCalls === 1) {
            // First request hangs on its initial set read.
            return new Promise((resolve) => { releaseFirst = resolve; });
          }
          return [{ id: 's1', name: 'Sunday', owner_id: 'user-a', version: 5 }];
        }
        return [];
      },
    },
  });
  const stale = client.fetchSnapshot('s1');
  const staleCheck = assert.rejects(stale, (err) => {
    assert.equal(err.code, 'live_set_superseded');
    return true;
  });
  const fresh = await client.fetchSnapshot('s1');
  assert.equal(fresh.set.version, 5);
  releaseFirst([{ id: 's1', name: 'Sunday', owner_id: 'user-a', version: 4 }]);
  await staleCheck;
});

test('sql: presence topic pattern is grouped UUID form in both policies', () => {
  const patterns = [...sql.matchAll(/realtime\.topic\(\) ~ '([^']+)'/g)]
    .map((m) => m[1]);
  assert.equal(patterns.length, 2);
  for (const pattern of patterns) {
    assert.equal(
      pattern,
      '^live-set:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$');
    const re = new RegExp(pattern);
    assert.equal(re.test('live-set:123e4567-e89b-12d3-a456-426614174000'), true);
    assert.equal(re.test('live-set:123E4567-E89B-12D3-A456-426614174000'), true);
    // The old loose {36} class accepted all of these; the cast would
    // then raise inside the policy. Grouped form rejects them.
    assert.equal(re.test(`live-set:${'-'.repeat(36)}`), false);
    assert.equal(re.test('live-set:123e4567e89b-12d3-a456-4266141740000'), false);
    assert.equal(re.test('live-set:123e4567-e89b-12d3-a456-42661417400'), false);
    assert.equal(re.test('live-set:123e4567-e89b-12d3-a456-426614174000x'), false);
    assert.equal(re.test('other:123e4567-e89b-12d3-a456-426614174000'), false);
  }
  assert.doesNotMatch(sql, /\[0-9a-fA-F-\]\{36\}/);
});

test('sql: one song per set + avatar bucket own-folder write', () => {
  assert.match(sql, /live_set_items_set_song_key/);
  assert.match(sql, /insert into storage\.buckets/);
  assert.match(sql, /avatars_own_insert/);
  assert.match(liveSet, /disabled: count > 0/);
  assert.match(liveSet, /Already in set/);
  assert.match(liveSet, /presence join denied/);
});
