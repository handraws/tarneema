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
  presenceFreshness,
  bandPickerCandidates,
  enrichPresenceRows,
  mergeViewing,
  addLiveSetMembers,
  createLiveSetWithMembers,
  isAlreadyMemberError,
  isAmbiguousCreateError,
  findRecentOwnSet,
  createRequestSequencer,
  createLiveSetClient,
  liveListCacheKey,
  liveSnapshotCacheKey,
  cacheableLiveList,
  cacheableLiveSnapshot,
  purgeLiveSetCaches,
  reorderedIds,
  livePickerSets,
  isAlreadyInSetError,
  addSongToLiveSet,
  createLiveSetPicker,
} from '../js/live-set.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const sql = read('../supabase/live-set.sql');
const liveSet = read('../js/live-set.js');
const app = read('../js/app.js');
const account = read('../js/account.js');
const sw = read('../sw.js');
const css = read('../css/app.css');
const editor = read('../js/editor.js');

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('initials: name words, email fallback, placeholder', () => {
  assert.equal(initials('Andrew Thomas'), 'AT');
  assert.equal(initials('Mariam'), 'M');
  assert.equal(initials('  sara   jane  doe '), 'SD'); // first + last
  assert.equal(initials('', 'band@example.com'), 'B');
  assert.equal(initials(null, null), '?');
  assert.equal(initials('ترنيمة'), 'ت');
  assert.equal(initials('مريم حداد'), 'م\u200Cح'); // no ligation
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
  assert.match(sql, /select p\.id,\s+case when public\.is_admin\(\)/);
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
  assert.match(picker, /order by p\.display_name nulls last, p\.id;/);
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

test('app: signed-in sidebar entry, routes, isolated ctx, sw v97', () => {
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
  assert.match(sw, /CACHE_VERSION = 'v97'/);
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
  assert.match(app, /createLiveSetClient, saveLiveSetKey/);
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
  assert.match(sql, /avatars_own_select/);
  assert.match(liveSet, /disabled: count > 0/);
  assert.match(liveSet, /Already in set/);
  assert.match(liveSet, /presence join denied/);
});

// ---------------------------------------------------------------------------
// Create dialog: modal + member picker (no inline name input)
// ---------------------------------------------------------------------------

test('bandPickerCandidates excludes self/extra ids, dedupes, keeps order', () => {
  const band = [
    { id: 'me', display_name: 'Me' },
    { id: 'u2', display_name: 'Sara' },
    { id: 'u1', display_name: 'Andrew' },
    { id: 'u2', display_name: 'Sara again' },
    { id: '', display_name: 'Nobody' },
    null,
  ];
  assert.deepEqual(
    bandPickerCandidates(band, 'me').map((p) => p.id), ['u2', 'u1']);
  assert.deepEqual(
    bandPickerCandidates(band, 'me', ['u1']).map((p) => p.id), ['u2']);
  assert.deepEqual(bandPickerCandidates(null, 'me'), []);
  assert.deepEqual(bandPickerCandidates(band, null).map((p) => p.id),
    ['me', 'u2', 'u1']);
});

test('createLiveSetWithMembers creates first, then adds; failures collected', async () => {
  const calls = [];
  const client = {
    createSet: async (name) => { calls.push(`create:${name}`); return { id: 's1', name }; },
    addMember: async (setId, userId) => {
      calls.push(`add:${setId}:${userId}`);
      if (userId === 'bad') throw new Error('nope');
      return {};
    },
  };
  const result = await createLiveSetWithMembers(
    client, 'Sunday', ['u1', 'bad', 'u2', 'u1']);
  assert.equal(result.set.id, 's1');
  assert.deepEqual(result.added, ['u1', 'u2']); // deduped, order kept
  assert.deepEqual(result.failed.map((f) => f.user_id), ['bad']);
  assert.deepEqual(calls, [
    'create:Sunday', 'add:s1:u1', 'add:s1:bad', 'add:s1:u2',
  ]);
  // Retry adds only the failed ids — never re-creates the set.
  const retry = await addLiveSetMembers(
    { addMember: async () => ({}) }, 's1', result.failed.map((f) => f.user_id));
  assert.deepEqual(retry, { added: ['bad'], failed: [] });
  await assert.rejects(
    createLiveSetWithMembers({ createSet: async () => null }, 'X', []),
    /not created/);
});

test('addMember is idempotent: ignore-duplicates + 409/23505 = success', async () => {
  const calls = [];
  const ok = createLiveSetClient({
    account: {
      rest: async (path, opts) => { calls.push([path, opts]); return []; },
    },
  });
  // Already-member (ignored duplicate) resolves with no row.
  assert.deepEqual(await ok.addMember('s1', 'u1'), []);
  assert.equal(calls[0][0],
    '/rest/v1/live_set_members?on_conflict=set_id,user_id');
  assert.equal(calls[0][1].method, 'POST');
  assert.deepEqual(calls[0][1].body, { set_id: 's1', user_id: 'u1' });
  assert.match(calls[0][1].headers.Prefer,
    /resolution=ignore-duplicates,return=representation/);

  const conflict = (status, code) => createLiveSetClient({
    account: {
      rest: async () => {
        const err = new Error('duplicate key');
        err.status = status;
        err.code = code;
        throw err;
      },
    },
  });
  assert.deepEqual(await conflict(409, '23505').addMember('s1', 'u1'), []);
  assert.deepEqual(await conflict(409, null).addMember('s1', 'u1'), []);
  assert.deepEqual(await conflict(400, '23505').addMember('s1', 'u1'), []);
  await assert.rejects(conflict(403, '42501').addMember('s1', 'u1'),
    /duplicate key/);
  assert.equal(isAlreadyMemberError({ status: 409 }), true);
  assert.equal(isAlreadyMemberError({ code: '23505' }), true);
  assert.equal(isAlreadyMemberError({ status: 403, code: '42501' }), false);
  assert.equal(isAlreadyMemberError(null), false);

  // The batch helper also treats already-member as added, so a
  // retry after a lost add response never reports a false failure.
  const batch = await addLiveSetMembers({
    addMember: async (setId, userId) => {
      if (userId === 'already') {
        const err = new Error('duplicate key');
        err.status = 409;
        err.code = '23505';
        throw err;
      }
      if (userId === 'bad') throw new Error('nope');
      return [];
    },
  }, 's1', ['u1', 'already', 'bad']);
  assert.deepEqual(batch.added, ['u1', 'already']);
  assert.deepEqual(batch.failed.map((f) => f.user_id), ['bad']);
});

test('findRecentOwnSet matches only a new, recent, own, same-name set', () => {
  const sinceMs = Date.parse('2026-12-30T00:00:00.000Z');
  const at = (offsetMs) => new Date(sinceMs + offsetMs).toISOString();
  const sets = [
    { id: 'known', name: 'Sunday', owner_id: 'me', created_at: at(5000) },
    { id: 'theirs', name: 'Sunday', owner_id: 'other', created_at: at(5000) },
    { id: 'old', name: 'Sunday', owner_id: 'me', created_at: at(-3600000) },
    { id: 'other-name', name: 'Friday', owner_id: 'me', created_at: at(5000) },
    { id: 'match', name: ' sunday ', owner_id: 'me', created_at: at(2000) },
    { id: 'later', name: 'Sunday', owner_id: 'me', created_at: at(9000) },
  ];
  const found = findRecentOwnSet(sets, {
    name: 'Sunday', ownerId: 'me', sinceMs, knownIds: ['known'],
  });
  assert.equal(found.id, 'later'); // latest qualifying match wins
  assert.equal(findRecentOwnSet(sets, {
    name: 'Sunday', ownerId: 'me', sinceMs, knownIds: ['known', 'later', 'match'],
  }), null);
  // 60s clock-skew allowance, but no further.
  assert.equal(findRecentOwnSet(
    [{ id: 'skew', name: 'Sunday', owner_id: 'me', created_at: at(-30000) }],
    { name: 'Sunday', ownerId: 'me', sinceMs }).id, 'skew');
  assert.equal(findRecentOwnSet(null,
    { name: 'Sunday', ownerId: 'me', sinceMs }), null);
  assert.equal(findRecentOwnSet(sets,
    { name: '', ownerId: 'me', sinceMs }), null);
});

test('create recovery: lost response adopts existing set, never duplicates', async () => {
  assert.equal(isAmbiguousCreateError(new TypeError('Failed to fetch')), true);
  assert.equal(isAmbiguousCreateError({ status: 0 }), true);
  assert.equal(isAmbiguousCreateError({ status: 503 }), true);
  assert.equal(isAmbiguousCreateError({ status: 400 }), false);
  assert.equal(isAmbiguousCreateError({ status: 401 }), false);

  let creates = 0;
  const addedTo = [];
  const client = {
    createSet: async () => { creates += 1; throw new TypeError('lost'); },
    addMember: async (setId, userId) => { addedTo.push(`${setId}:${userId}`); },
  };
  const result = await createLiveSetWithMembers(client, 'Sunday', ['u1'], {
    recoverCreatedSet: async () => ({ id: 'existing', name: 'Sunday' }),
  });
  assert.equal(creates, 1); // no second create
  assert.equal(result.set.id, 'existing');
  assert.equal(result.recovered, true);
  assert.deepEqual(addedTo, ['existing:u1']);
  assert.deepEqual(result.added, ['u1']);

  // No match found: original error surfaces, nothing adopted.
  await assert.rejects(
    createLiveSetWithMembers(client, 'Sunday', [], {
      recoverCreatedSet: async () => null,
    }),
    /lost/);
  // Recovery lookup itself failing also surfaces the original error.
  await assert.rejects(
    createLiveSetWithMembers(client, 'Sunday', [], {
      recoverCreatedSet: async () => { throw new Error('list failed'); },
    }),
    /lost/);
  // Definite 4xx: recovery must not run (nothing was created).
  let recoveries = 0;
  await assert.rejects(
    createLiveSetWithMembers({
      createSet: async () => {
        const err = new Error('bad name');
        err.status = 400;
        throw err;
      },
      addMember: async () => {},
    }, 'Sunday', [], {
      recoverCreatedSet: async () => { recoveries += 1; return { id: 'x' }; },
    }),
    /bad name/);
  assert.equal(recoveries, 0);
  // Id-less "success" is ambiguous too and recovers the same way.
  const idless = await createLiveSetWithMembers({
    createSet: async () => null,
    addMember: async () => {},
  }, 'Sunday', [], {
    recoverCreatedSet: async () => ({ id: 'existing', name: 'Sunday' }),
  });
  assert.equal(idless.set.id, 'existing');
  assert.equal(idless.recovered, true);
});

test('list view: New live set opens a modal picker, no inline input', () => {
  assert.doesNotMatch(liveSet, /live-create-input/);
  assert.doesNotMatch(css, /live-create-input/);
  // The row holds only the button now.
  assert.match(liveSet, /h\('div', \{ class: 'live-create-row' \}, createBtn\)/);
  assert.match(liveSet, /onclick: \(\) => \{ openCreateDialog\(\); \}/);
  // Existing openModal pattern, name field + checkbox picker from
  // list_band_profiles (client.listBand), self excluded.
  assert.match(liveSet, /await openModal\(\{\s+title: 'New live set'/);
  assert.match(liveSet, /field\('Live set name', nameInput\)/);
  assert.match(liveSet, /type: 'checkbox', class: 'live-member-checkbox'/);
  assert.match(liveSet, /bandPickerCandidates\(band, myId\)/);
  assert.match(liveSet, /client\.listBand\(\)\.then/);
  assert.match(liveSet, /label: 'Cancel', kind: 'ghost'/);
  assert.match(liveSet, /label: 'Create', kind: 'primary'/);
  // Create then add selected; a retry never creates a second set.
  assert.match(liveSet, /createLiveSetWithMembers\(\s+client, name, checkedIds\(\), \{/);
  // Non-dismissible create modal: Escape/backdrop cannot drop it
  // once a set may exist; explicit Cancel (busy-guarded) is the exit.
  assert.match(liveSet, /title: 'New live set',\s+body,\s+(?:\/\/[^\n]*\n\s+)+dismissible: false,/);
  assert.match(liveSet, /label: 'Cancel', kind: 'ghost',\s+onClick: \(close\) => \{\s+if \(busy\) return false;/);
  // Create/Cancel disabled while pending; lost-response recovery
  // reloads the list and matches a recent own set.
  assert.match(liveSet, /querySelectorAll\('\.modal-actions \.btn'\)/);
  assert.match(liveSet, /recoverCreatedSet: async \(\) => \{/);
  assert.match(liveSet, /findRecentOwnSet\(latestSets, \{/);
  assert.match(liveSet, /addLiveSetMembers\(\s+client, createdSet\.id, pendingIds\)/);
  assert.match(liveSet, /Retry adding/);
  assert.match(css, /\.live-member-pick \{/);
  assert.match(css, /\.live-member-checkbox \{[^}]*accent-color: var\(--accent\)/);
});

// ---------------------------------------------------------------------------
// Heartbeat presence: freshness, merge, client, SQL, wiring
// ---------------------------------------------------------------------------

test('presenceFreshness: green <25s, grey 25-60s, then gone', () => {
  const now = Date.parse('2026-12-30T00:00:00.000Z');
  const at = (ageMs) => new Date(now - ageMs).toISOString();
  assert.equal(presenceFreshness(at(0), now), 'live');
  assert.equal(presenceFreshness(at(24999), now), 'live');
  assert.equal(presenceFreshness(at(25000), now), 'recent');
  assert.equal(presenceFreshness(at(60000), now), 'recent');
  assert.equal(presenceFreshness(at(60001), now), null);
  assert.equal(presenceFreshness(at(-5000), now), 'live'); // clock skew
  assert.equal(presenceFreshness('junk', now), null);
  assert.equal(presenceFreshness(null, now), null);
});

test('mergeViewing: heartbeat is truth, realtime fills gaps, self always live', () => {
  const now = Date.parse('2026-12-30T00:00:00.000Z');
  const at = (ageMs) => new Date(now - ageMs).toISOString();
  const heartbeatRows = enrichPresenceRows([
    { user_id: 'grey', last_seen: at(40000) },
    { user_id: 'stale', last_seen: at(120000) },
    { user_id: 'green', last_seen: at(5000) },
  ], [
    { user_id: 'grey', display_name: 'Grey', email: 'g@example.com', avatar_url: '' },
    { id: 'green', display_name: 'Green', email: '', avatar_url: 'https://x/g.png' },
  ]);
  assert.equal(heartbeatRows[0].display_name, 'Grey');
  assert.equal(heartbeatRows[2].avatar_url, 'https://x/g.png');

  const entries = mergeViewing({
    heartbeatRows,
    realtimeEntries: [
      // Must not upgrade the grey heartbeat or resurrect the stale one.
      { user_id: 'grey', name: 'Grey', avatar_url: 'https://x/grey.png' },
      { user_id: 'stale', name: 'Stale', avatar_url: '' },
      // No heartbeat row at all: realtime-only shows live.
      { user_id: 'rt', name: 'Realtime', avatar_url: '' },
    ],
    self: { user_id: 'me', display_name: 'Me', email: '', avatar_url: '' },
    selfLive: true,
    now,
  });
  assert.deepEqual(entries.map((e) => [e.user_id, e.state]), [
    ['me', 'live'], // own icon first, always shown when live
    ['green', 'live'],
    ['rt', 'live'],
    ['grey', 'recent'],
  ]);
  // Realtime filled the grey person's missing avatar, not freshness.
  assert.equal(entries[3].avatar_url, 'https://x/grey.png');
  assert.equal(entries[0].is_self, true);

  // Not live (offline copy): no forced self entry.
  const offline = mergeViewing({
    heartbeatRows: [],
    realtimeEntries: [],
    self: { user_id: 'me', display_name: 'Me' },
    selfLive: false,
    now,
  });
  assert.deepEqual(offline, []);
});

test('client: heartbeat upsert + presence poll REST shapes', async () => {
  const calls = [];
  const client = createLiveSetClient({
    account: {
      rest: async (path, opts) => {
        calls.push([path, opts]);
        return [{ set_id: 's1', user_id: 'me', last_seen: '2026-12-30T00:00:00Z' }];
      },
    },
  });
  const row = await client.heartbeatPresence('s1', 'me');
  assert.equal(row.user_id, 'me');
  assert.equal(calls[0][0],
    '/rest/v1/live_set_presence?on_conflict=set_id,user_id');
  assert.equal(calls[0][1].method, 'POST');
  assert.equal(calls[0][1].body.set_id, 's1');
  assert.equal(calls[0][1].body.user_id, 'me');
  assert.ok(calls[0][1].body.last_seen);
  assert.match(calls[0][1].headers.Prefer,
    /resolution=merge-duplicates,return=representation/);

  const rows = await client.listPresence('s1');
  assert.equal(rows.length, 1);
  assert.match(calls[1][0],
    /^\/rest\/v1\/live_set_presence\?set_id=eq\.s1&select=set_id,user_id,last_seen/);
});

test('sql: live_set_presence heartbeat table, member-only RLS, own-row write', () => {
  assert.match(sql, /create table if not exists public\.live_set_presence/);
  assert.match(sql, /last_seen timestamptz not null default now\(\)/);
  // PK (set_id, user_id) on the presence table specifically.
  const table = sql.slice(sql.indexOf('create table if not exists public.live_set_presence'),
    sql.indexOf('create index if not exists live_set_presence_set_seen_idx'));
  assert.match(table, /primary key \(set_id, user_id\)/);
  assert.match(table, /references public\.live_sets \(id\) on delete cascade/);
  assert.match(sql, /alter table public\.live_set_presence enable row level security/);
  // Member-only select; insert/update own row only, while a member.
  assert.match(sql, /policy live_set_presence_select_member[\s\S]{0,400}live_set_members m/);
  assert.match(sql, /policy live_set_presence_insert_own on public\.live_set_presence\s+for insert to authenticated\s+with check \(\s+user_id = auth\.uid\(\)/);
  assert.match(sql, /policy live_set_presence_update_own on public\.live_set_presence\s+for update to authenticated\s+using \(\s+user_id = auth\.uid\(\)[\s\S]*?with check \(\s+user_id = auth\.uid\(\)/);
  // Own/owner delete + member-removal cleanup: former members'
  // last_seen is not retained.
  assert.match(sql, /policy live_set_presence_delete_own on public\.live_set_presence\s+for delete/);
  assert.match(sql, /live_set_members_presence_cleanup/);
  assert.match(sql, /grant select, insert, update, delete on public\.live_set_presence to authenticated/);
  assert.match(sql, /revoke all on public\.live_set_presence from public, anon/);
  // Server-stamped last_seen, immutable identity, NO version bump.
  assert.match(sql, /function public\.stamp_live_set_presence\(\)/);
  assert.match(sql, /new\.last_seen = now\(\);/);
  assert.match(sql, /trigger live_set_presence_stamp\s+before insert or update on public\.live_set_presence/);
  assert.doesNotMatch(sql, /on public\.live_set_presence\s+for each row execute function public\.bump_live_set_version/);
  assert.match(sql, /revoke all on function public\.stamp_live_set_presence\(\) from public, anon, authenticated/);
  // Idempotent re-apply: every presence policy drops first.
  for (const policy of [
    'live_set_presence_select_member',
    'live_set_presence_insert_own',
    'live_set_presence_update_own',
    'live_set_presence_delete_own',
  ]) {
    assert.ok(sql.includes(`drop policy if exists ${policy} on public.live_set_presence`), policy);
  }
});

test('detail: Viewing row, heartbeat 10s, poll 5s, visibility, cleanup', () => {
  assert.match(liveSet, /h\('span', \{ class: 'live-presence-label' \}, 'Viewing'\)/);
  assert.doesNotMatch(liveSet, /Here now/);
  assert.doesNotMatch(liveSet, /Presence unavailable|presenceUnavailable/);
  assert.match(liveSet, /live-viewing-\$\{person\.state\}/);
  assert.match(css, /\.live-viewing-live \{[^}]*#22c55e/);
  assert.match(css, /\.live-viewing-recent \{[^}]*#9ca3af/);
  // Heartbeat every 10s while detail open; viewing poll every 5s.
  assert.match(liveSet, /heartbeatTimer = setInterval\(sendHeartbeat, 10000\)/);
  assert.match(liveSet, /presencePollTimer = setInterval\(/);
  assert.match(liveSet, /pollPresence\(\);\s+\}, 5000\)/);
  assert.match(liveSet, /client\.heartbeatPresence\(setId, myId\)/);
  assert.match(liveSet, /client\.listPresence\(setId\)/);
  // Visibility return heartbeats + polls immediately; hidden pauses.
  assert.match(liveSet, /addEventListener\('visibilitychange', onVisibility\)/);
  const onVisibility = liveSet.slice(liveSet.indexOf('const onVisibility'));
  assert.match(onVisibility, /sendHeartbeat\(\);/);
  assert.match(onVisibility, /pollPresence\(\);/);
  // Cleanup on leave: intervals, listener, realtime phx_leave.
  assert.match(liveSet, /function stopPresence\(\) \{[\s\S]*?clearInterval\(heartbeatTimer\);[\s\S]*?clearInterval\(presencePollTimer\);/);
  assert.match(liveSet, /function cleanupView\(\) \{[\s\S]*?stopPresence\(\);[\s\S]*?removeEventListener\('visibilitychange', onVisibility\);[\s\S]*?closeRealtime\(\)/);
  assert.match(liveSet, /send\(presenceTopic, 'phx_leave'/);
  // Realtime presence attempt kept (private channel), heartbeat wins.
  assert.match(liveSet, /realtimePresence = entries;/);
  assert.match(liveSet, /private: true/);
});

// ---------------------------------------------------------------------------
// Detail actions: only + Add song visible, rest in the ⋮ menu
// ---------------------------------------------------------------------------

test('detail actions: + Add song + overflow menu only', () => {
  const start = liveSet.indexOf('function renderActions()');
  const actions = liveSet.slice(start, liveSet.indexOf('function renderSnapshot()'));
  assert.match(actions, /'\+ Add song'/);
  assert.match(actions, /overflowMenu\(menuItems, \{ ariaLabel: 'Live set actions' \}\)/);
  // Exactly one visible button is built here (the menu toggle is
  // overflowMenu's own ⋮ button from ui.js).
  assert.equal([...actions.matchAll(/h\('button'/g)].length, 1);
  // Owner menu vs member menu.
  assert.match(actions, /label: 'Add member', onClick: addMemberDialog/);
  assert.match(actions, /label: 'Add song note', onClick: addNoteDialog/);
  assert.match(actions, /label: 'Rename', onClick: renameDialog/);
  assert.match(actions, /label: 'Delete set', danger: true, onClick: deleteSetDialog/);
  assert.match(actions, /label: 'Leave set', danger: true, onClick: leaveSetDialog/);
  assert.match(actions, /isOwner\(\)\s+\? \[/);
  // No old visible secondary buttons anywhere in the detail view.
  assert.doesNotMatch(liveSet, /\}, '\+ Add member'\)/);
  assert.doesNotMatch(liveSet, /\}, 'Rename'\)/);
  assert.doesNotMatch(liveSet, /\}, 'Delete set'\)/);
  assert.doesNotMatch(liveSet, /\}, 'Leave set'\)/);
  // Menu handlers keep their guards (owner/member, read-only).
  assert.match(liveSet, /async function renameDialog\(\) \{[\s\S]*?if \(gone \|\| !isOwner\(\)\) return;/);
  assert.match(liveSet, /async function deleteSetDialog\(\) \{[\s\S]*?if \(gone \|\| !isOwner\(\)\) return;/);
  assert.match(liveSet, /async function leaveSetDialog\(\) \{[\s\S]*?if \(gone \|\| isOwner\(\)\) return;/);
  assert.match(css, /\.live-actions \.overflow-menu-toggle \{ width: 44px; height: 44px;/);
});


// ---------------------------------------------------------------------------
// Round 4: private-playlist rows, drag reorder, picker Live Sets,
// members dropdown
// ---------------------------------------------------------------------------

test('reorderedIds: drag move to any index, no-op/out-of-range null', () => {
  const items = [
    { id: 'a', position: 0 },
    { id: 'b', position: 1 },
    { id: 'c', position: 2 },
    { id: 'd', position: 3 },
  ];
  assert.deepEqual(reorderedIds(items, 0, 2), ['b', 'c', 'a', 'd']);
  assert.deepEqual(reorderedIds(items, 3, 0), ['d', 'a', 'b', 'c']);
  assert.deepEqual(reorderedIds(items, 1, 2), ['a', 'c', 'b', 'd']);
  assert.equal(reorderedIds(items, 1, 1), null);
  assert.equal(reorderedIds(items, -1, 0), null);
  assert.equal(reorderedIds(items, 0, 4), null);
  assert.equal(reorderedIds([], 0, 0), null);
  // Input order is not mutated.
  assert.deepEqual(items.map((i) => i.id), ['a', 'b', 'c', 'd']);
});

test('livePickerSets: counts + already-in-set per member set', () => {
  const sets = [
    { id: 's1', name: 'Sunday' },
    { id: 's2', name: '' },
    { id: 's3', name: 'Youth' },
  ];
  const items = [
    { set_id: 's1', song_id: 'song-1', position: 0 },
    { set_id: 's1', song_id: 'song-2', position: 1 },
    { set_id: 's3', song_id: 'song-9', position: 0 },
    { set_id: 'other', song_id: 'song-1', position: 0 },
  ];
  assert.deepEqual(livePickerSets(sets, items, 'song-1'), [
    { id: 's1', name: 'Sunday', songCount: 2, alreadyInSet: true },
    { id: 's2', name: '(untitled live set)', songCount: 0, alreadyInSet: false },
    { id: 's3', name: 'Youth', songCount: 1, alreadyInSet: false },
  ]);
  assert.deepEqual(livePickerSets(null, null, 'x'), []);
});

test('addSongToLiveSet: end position, duplicate friendly, position retry', async () => {
  const calls = [];
  const client = {
    addItem: async (setId, songId, position, by) => {
      calls.push([setId, songId, position, by]);
      return [{ id: 'new' }];
    },
  };
  await addSongToLiveSet(client, {
    setId: 's1', songId: 'song-3', createdBy: 'me',
    items: [{ song_id: 'a', position: 0 }, { song_id: 'b', position: 5 }],
  });
  assert.deepEqual(calls, [['s1', 'song-3', 6, 'me']]);

  // Pre-check duplicate: no POST, friendly coded error.
  calls.length = 0;
  await assert.rejects(
    addSongToLiveSet(client, {
      setId: 's1', songId: 'a', createdBy: 'me',
      items: [{ song_id: 'a', position: 0 }],
    }),
    (err) => err.code === 'already_in_live_set' &&
      /already in this set/.test(err.message));
  assert.equal(calls.length, 0);

  // Unique (set_id, song_id) index racing the pre-check: same error.
  const dupClient = {
    addItem: async () => {
      const err = new Error(
        'duplicate key value violates unique constraint "live_set_items_set_song_key"');
      err.status = 409; err.code = '23505';
      throw err;
    },
  };
  assert.equal(isAlreadyInSetError(
    new Error('... "live_set_items_set_song_key"')), true);
  assert.equal(isAlreadyInSetError(
    new Error('... "live_set_items_set_position_key"')), false);
  await assert.rejects(
    addSongToLiveSet(dupClient, { setId: 's1', songId: 'x', createdBy: 'me', items: [] }),
    (err) => err.code === 'already_in_live_set');

  // Position clash: refresh and retry once at the new end.
  const positions = [];
  let attempt = 0;
  const clashClient = {
    addItem: async (setId, songId, position) => {
      positions.push(position);
      attempt += 1;
      if (attempt === 1) {
        const err = new Error(
          'duplicate key value violates unique constraint "live_set_items_set_position_key"');
        err.status = 409;
        throw err;
      }
      return [{ id: 'new' }];
    },
  };
  await addSongToLiveSet(clashClient, {
    setId: 's1', songId: 'x', createdBy: 'me',
    items: [{ song_id: 'a', position: 0 }],
    refreshItems: async () => [
      { song_id: 'a', position: 0 }, { song_id: 'b', position: 1 }],
  });
  assert.deepEqual(positions, [1, 2]);

  // Refresh revealing the song landed meanwhile: duplicate, no retry POST.
  let posts = 0;
  await assert.rejects(
    addSongToLiveSet({
      addItem: async () => {
        posts += 1;
        const err = new Error('duplicate key ... position');
        err.status = 409;
        throw err;
      },
    }, {
      setId: 's1', songId: 'x', createdBy: 'me', items: [],
      refreshItems: async () => [{ song_id: 'x', position: 0 }],
    }),
    (err) => err.code === 'already_in_live_set');
  assert.equal(posts, 1);
});

test('createLiveSetPicker: signed-out null, list/add, account-change refusal', async () => {
  assert.equal(createLiveSetPicker({ account: { userId: () => null } }), null);
  assert.equal(createLiveSetPicker({ account: null }), null);

  let userId = 'me';
  const posts = [];
  const account = {
    userId: () => userId,
    rest: async (path, opts = {}) => {
      if (path.startsWith('/rest/v1/live_sets?')) {
        return [{ id: 's1', name: 'Sunday' }, { id: 's2', name: 'Youth' }];
      }
      if (path === '/rest/v1/live_set_items?select=id,set_id,song_id,transpose_offset,position,note,created_by,created_at,updated_at&order=position.asc') {
        return [
          { id: 'i1', set_id: 's1', song_id: 'song-1', position: 0 },
          { id: 'i2', set_id: 's2', song_id: 'song-2', position: 0 },
        ];
      }
      if (path === '/rest/v1/live_set_items' && opts.method === 'POST') {
        posts.push(opts.body);
        return [{ id: 'i3', ...opts.body }];
      }
      throw new Error(`unexpected ${path}`);
    },
  };
  const picker = createLiveSetPicker({ account });
  const sets = await picker.list({ id: 'song-1' });
  assert.deepEqual(sets, [
    { id: 's1', name: 'Sunday', songCount: 1, alreadyInSet: true },
    { id: 's2', name: 'Youth', songCount: 1, alreadyInSet: false },
  ]);
  await picker.add(sets[1], { id: 'song-1' });
  assert.deepEqual(posts, [{
    set_id: 's2', song_id: 'song-1', transpose_offset: 0,
    position: 1, created_by: 'me',
  }]);
  assert.equal(sets[1].alreadyInSet, true);
  assert.equal(sets[1].songCount, 2);

  userId = 'someone-else';
  await assert.rejects(
    picker.add(sets[0], { id: 'song-9' }), /sign-in changed/);
  assert.deepEqual(await picker.list({ id: 'song-1' }), []);
});

test('detail rows: exact private layout, shared drag handle, no arrows', () => {
  const start = liveSet.indexOf('function renderItems()');
  const rows = liveSet.slice(start, liveSet.indexOf('function renderMembers()'));
  // [✕] [key pill] [number + title] [drag handle] in DOM order.
  const order = [
    rows.indexOf("'playlist-remove-btn'"),
    rows.indexOf('keyStepper(item, song)'),
    rows.indexOf('titleNode,'),
    rows.indexOf('dragHandle({'),
  ];
  assert.ok(order.every((n) => n >= 0), JSON.stringify(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.match(rows, /class: 'song-card playlist-item live-item'/);
  assert.match(rows, /class: 'playlist-index'/);
  assert.match(rows, /String\(index \+ 1\)/);
  assert.match(rows, /disabled: readOnly,\n\s+onMove: reorderItems/);
  // No old ↑/↓/📝 controls anywhere in the live module.
  assert.doesNotMatch(liveSet, /live-move-btn|live-item-controls|'↑'|'↓'|'📝'/);
  assert.doesNotMatch(css, /\.live-move-btn|\.live-item-controls/);
  // Amber note strip under the row, same classes as private notes.
  assert.match(rows, /class: 'playlist-note-btn live-note-btn'/);
  assert.match(rows, /playlistNoteIcon\(\)/);
  assert.match(css, /\.live-note-btn \{[^}]*flex: 1 1 100%/);
  assert.match(css, /\.live-note-btn \{[\s\S]*?border-inline-start: 4px solid var\(--accent\)/);
  // Key pill keeps Original/+N labelling.
  assert.match(liveSet, /const offsetLabel = transpose === 0\n\s+\? 'Original'/);
  // Shared drag core in editor.js: touch + keyboard, private wrapper.
  assert.match(liveSet, /import \{ dragHandle, playlistNoteIcon \} from '\.\/editor\.js'/);
  assert.match(editor, /export function dragHandle\(\{ index, count, disabled/);
  assert.match(editor, /handle\.addEventListener\('pointerdown'/);
  assert.match(editor, /handle\.addEventListener\('pointermove'/);
  assert.match(editor, /e\.key !== 'ArrowUp' && e\.key !== 'ArrowDown'/);
  assert.match(editor, /export function playlistDragHandle\(playlist, index, ctx\) \{\n\s+return dragHandle\(/);
  assert.match(editor, /class: 'drag-dots'/);
  assert.match(css, /\.playlist-drag-handle \{[^}]*touch-action: none/);
});

test('detail drag sync: version-checked RPC, optimistic, conflict refresh', () => {
  const start = liveSet.indexOf('function reorderItems(from, to)');
  const fn = liveSet.slice(start, liveSet.indexOf('function onDragStateChange'));
  assert.match(fn, /const ids = reorderedIds\(items, from, to\)/);
  assert.match(fn, /client\.reorder\(setId, version, ids\)/);
  assert.match(fn, /snapshot = \{\n\s+\.\.\.snapshot,/);
  // Rollback only when nothing newer applied; always refetch after.
  assert.match(fn, /Number\(snapshot\.set\.version\) === Number\(version\)/);
  assert.match(fn, /await refetch\(\{ quiet: true \}\)/);
  assert.match(liveSet, /version_conflict[\s\S]*?refreshed to the latest/);
  // Mid-drag refetches defer instead of tearing rows out of the DOM.
  assert.match(liveSet, /if \(dragging\) \{\n\s+pendingRefetch = true;/);
  assert.match(liveSet, /onDragStateChange,/);
});

test('picker: Live Sets section signed-in only, duplicate disabled', () => {
  const start = editor.indexOf('export async function addToPlaylistDialog');
  const dialog = editor.slice(start);
  assert.match(dialog, /const livePicker = ctx\.liveSetPicker \|\| null/);
  assert.match(dialog, /if \(livePicker\) \{/);
  assert.match(dialog, /'Live Sets'/);
  assert.match(dialog, /livePicker\.list\(song\)/);
  assert.match(dialog, /await livePicker\.add\(set, song\)/);
  assert.match(dialog, /disabled: already \|\| addingId !== null/);
  assert.match(dialog, /'✓ Already in set'/);
  assert.match(dialog, /err\?\.code === 'already_in_live_set'/);
  assert.match(dialog, /already in “\$\{set\.name\}”/);
  // Inline status only — no toasts anywhere in the picker.
  assert.match(dialog, /picker-live-status/);
  assert.doesNotMatch(dialog, /toast/i);
  // Signed out: app.js supplies null, so no section / no fetch.
  assert.match(app, /get liveSetPicker\(\) \{\n\s+return account\?\.userId\(\) \? createLiveSetPicker\(\{ account \}\) : null;/);
  // Both entry points (library card + song page) use this dialog.
  assert.equal([...app.matchAll(/addToPlaylistDialog\(song, ctx\)/g)].length, 2);
});

test('members dropdown replaces band list; Viewing row kept', () => {
  const start = liveSet.indexOf('function renderMembers()');
  const fn = liveSet.slice(start, liveSet.indexOf('async function renameDialog()'));
  assert.match(fn, /h\('details', \{/);
  assert.match(fn, /class: 'live-members-dropdown'/);
  assert.match(fn, /h\('summary', \{ class: 'live-members-summary' \},\n\s+`Members in this set \(\$\{members\.length\}\)`\)/);
  assert.match(fn, /avatarEl\(member\)/);
  assert.match(fn, /owner \? 'Owner' : 'Member'/);
  assert.match(fn, /membersOpen = details\.open/);
  assert.doesNotMatch(liveSet, /Band in this set/);
  // Viewing presence row is untouched and always rendered.
  assert.match(liveSet, /h\('span', \{ class: 'live-presence-label' \}, 'Viewing'\)/);
  assert.match(css, /\.live-members-summary \{[^}]*min-height: 44px/);
  assert.match(css, /\.live-members-dropdown\[open\] \.live-members-summary::after/);
});

test('no literal null: direct append/replaceChildren filter conditional children', () => {
  // Native append/replaceChildren stringify null to "null" text;
  // only h() skips null children. Members dropdown (viewer, no
  // owner hint) and Viewing row must filter their child lists.
  const members = liveSet.slice(
    liveSet.indexOf('function renderMembers()'),
    liveSet.indexOf('async function renameDialog()'));
  assert.match(members, /details\.append\(\.\.\.\[/);
  assert.match(members, /\]\.filter\(Boolean\)\)/);
  const presence = liveSet.slice(
    liveSet.indexOf('function renderPresence()'),
    liveSet.indexOf('async function sendHeartbeat()'));
  assert.match(presence, /presenceEl\.replaceChildren\(\.\.\.\[/);
  assert.match(presence, /\]\.filter\(Boolean\)\)/);
});

test('Viewing row is icons only; tap shows name tooltip above icon', () => {
  const presence = liveSet.slice(
    liveSet.indexOf('function renderPresence()'),
    liveSet.indexOf('async function sendHeartbeat()'));
  // No names beside the icons any more.
  assert.doesNotMatch(presence, /live-presence-names.*join/);
  assert.doesNotMatch(presence, /\.join\(', '\)/);
  // Each icon is a button; tapping toggles its name tooltip.
  assert.match(presence, /class: 'live-viewing-btn'/);
  assert.match(presence, /class: 'live-viewing-tip', dir: 'auto', role: 'tooltip'/);
  assert.match(presence, /viewingTipId = open \? null : String\(person\.user_id\)/);
  assert.match(presence, /event\.stopPropagation\(\)/);
  // Green live ring retained on the avatar inside the button.
  assert.match(presence, /live-viewing-\$\{person\.state\}/);
  assert.match(css, /\.live-viewing-live \{[^}]*#22c55e/);
  // Tooltip sits above the icon; tap elsewhere dismisses.
  assert.match(css, /\.live-viewing-tip \{[^}]*bottom: calc\(100% \+ 8px\)/);
  // Native button chrome must not show as white boxes (Android).
  assert.match(css, /\.live-viewing-btn \{[^}]*appearance: none/);
  assert.match(css, /\.live-viewing-btn \{[^}]*background: transparent/);
  assert.match(liveSet, /document\.addEventListener\('click', onDocumentClick\)/);
  assert.match(liveSet, /viewingTipId = null;\n      renderPresence\(\);/);
});

import { rememberLiveSongContext, readLiveSongContext } from '../js/live-set.js';
test('live song return context round-trips per set', () => {
  const store = { data: {}, getItem(k){return this.data[k]??null;}, setItem(k,v){this.data[k]=v;} };
  rememberLiveSongContext({ set:{id:'s1',name:'Sunday morning'}, items:[
    {song_id:2,transpose_offset:2,position:1},{song_id:1,transpose_offset:0,position:0}] }, store);
  const ctx = readLiveSongContext('s1', store);
  assert.equal(ctx.name, 'Sunday morning');
  assert.deepEqual(ctx.items.map(i=>i.songId), [1,2]);
  assert.equal(ctx.items[1].transpose, 2);
  assert.equal(readLiveSongContext('other', store), null);
});

import { saveLiveSetKey, updateLiveSongContextTranspose } from '../js/live-set.js';
test('QA blockers: save key from song page writes live item, removed song fails', async () => {
  const calls = [];
  const client = {
    listSetItems: async () => [{ id: 'i1', song_id: '42', transpose_offset: 0 }],
    updateItem: async (id, patch) => { calls.push([id, patch]); return [{ id, ...patch }]; },
  };
  await saveLiveSetKey(client, 's1', 42, 3);
  assert.deepEqual(calls, [['i1', { transpose_offset: 3 }]]);
  await assert.rejects(() => saveLiveSetKey(client, 's1', 99, 1),
    /song_not_in_live_set/);
  assert.match(app, /Save key .* to live set/);
});
test('QA blockers: remembered live transpose updates after save', () => {
  const store = { data: {}, getItem(k){return this.data[k]??null;}, setItem(k,v){this.data[k]=v;} };
  rememberLiveSongContext({ set:{id:'s1',name:'S'}, items:[
    {id:'i1',song_id:7,transpose_offset:0,position:0}] }, store);
  assert.equal(updateLiveSongContextTranspose('s1', 7, -2, store), true);
  assert.equal(readLiveSongContext('s1', store).items[0].transpose, -2);
  assert.equal(updateLiveSongContextTranspose('s1', 8, 1, store), false);
});
test('QA blockers: far-future presence is not live forever', () => {
  const now = Date.parse('2026-12-30T00:00:00Z');
  assert.equal(presenceFreshness(new Date(now + 60_000).toISOString(), now), 'live');
  assert.equal(presenceFreshness(new Date(now + 3600_000).toISOString(), now), null);
});
test('QA blockers: SQL has no stray end, people block synced, emails admin-only', () => {
  const sql = readFileSync(new URL('../supabase/live-set.sql', import.meta.url), 'utf8');
  const people = readFileSync(new URL('../supabase/people.sql', import.meta.url), 'utf8');
  assert.doesNotMatch(sql, /end \$\$;\nend \$\$;/);
  assert.ok(sql.includes(people), 'appended people block must match people.sql');
  const broadcast = readFileSync(new URL('../supabase/song-broadcast.sql', import.meta.url), 'utf8');
  assert.ok(sql.endsWith(broadcast), 'appended song-broadcast block must match song-broadcast.sql');
  assert.match(sql, /case when public\.is_admin\(\) or p\.id = auth\.uid\(\)\s+then p\.email else null end/);
});
test('QA blockers: draft discarded on account change; routing is crash-safe', () => {
  assert.match(app, /prevUserId !== nextUserId[\s\S]{0,900}discardEditorDraft\(\);/);
  assert.match(app, /try \{ return decodeURIComponent\(part\); \} catch \{ return part; \}/);
  assert.match(app, /parts\[0\] === 'people' && !isRoleAdmin\(\)/);
  assert.match(app, /parts\[0\] === 'live' && !isSignedIn\(\)/);
  assert.match(app, /isHashForSong/);
  assert.match(app, /removeItem\('tarneema\.liveSongCtx'\)/);
});

test('QA: realtime presence cannot spoof a non-member', () => {
  const entries = mergeViewing({
    heartbeatRows: [], now: Date.now(), knownIds: ['u1'],
    realtimeEntries: [
      { user_id: 'u1', name: 'Real', avatar_url: '' },
      { user_id: 'admin-uuid', name: 'Fake Admin', avatar_url: 'https://evil.example/x.png' },
    ],
  });
  assert.deepEqual(entries.map((e) => e.user_id), ['u1']);
});
