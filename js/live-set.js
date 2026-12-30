// Live Set: one shared set list the whole band edits together.
//
// Safety model (learned from the rolled-back shared playlists):
// - This is a SEPARATE feature with its own tables (live_sets /
//   live_set_members / live_set_items, see supabase/live-set.sql).
//   Personal playlists and playlist-sync.js are never touched here.
// - Andrew approved: ANY member edits items (add / transpose /
//   reorder / remove / note). Membership and rename/delete are
//   owner-managed; there is no self-join.
// - Sync is version-based, never merge-based: every change bumps
//   live_sets.version server-side (trigger). Realtime watches that
//   one row; on a bump (or a 5s poll seeing a newer version) the
//   client refetches the WHOLE set over REST and swaps it in only
//   if its version is not older (applySnapshot). Nothing is ever
//   deleted locally because a payload was absent/older, and the
//   offline snapshot in localStorage is read-only — it is never
//   uploaded, so a stale device cannot resurrect old state. Offline
//   cache keys are scoped to the signed-in account's userId, the
//   band list and member emails are never cached, and app.js purges
//   every live cache on sign-out / account change — so a second
//   person signing in on the same device can never see the first
//   person's sets offline. Snapshot fetches are sequenced (only the
//   latest request may apply) and version-checked end to end (see
//   fetchSnapshot), so overlapping polls/realtime bumps cannot swap
//   in a torn or stale set.
// - Realtime is a raw Phoenix WebSocket (no supabase-js vendoring,
//   same minimal-client approach as account.js): postgres_changes
//   on live_sets filtered by id, plus a PRIVATE presence channel
//   'live-set:<id>' (member-only via realtime.messages policies).
//   If the socket fails for any reason, 5s polling carries updates
//   — never a public fallback.
// - "Viewing" presence is heartbeat-based and that table
//   (live_set_presence, member-only RLS) is the source of truth:
//   the detail view upserts its own row every 10s while visible
//   and polls everyone's rows every 5s. Green ring = seen <25s
//   ago, grey = 25-60s, older rows drop off. The realtime presence
//   channel is still attempted and can fill in someone with no
//   heartbeat row yet (e.g. an older client), but it never
//   upgrades a heartbeat row's freshness and there is no
//   "presence unavailable" state to show.

import { h, confirmDialog, promptText, field, openModal, overflowMenu } from './ui.js';
import { searchSongs } from './search.js';
import { currentKeyOf, songDirection } from './render.js';
import { normalizeTranspose, stepTranspose, spokenKey, normalizeKey } from './music.js';
import { dragHandle, playlistNoteIcon } from './editor.js';

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in tests/live-set.test.mjs)
// ---------------------------------------------------------------------------

/**
 * Avatar initials: first-name + last-name initials from the full
 * display name ("Sara Jane Doe" -> SD), else email, else '?'.
 * A legacy one-word name gives one initial until its owner adds a
 * last name via the required profile prompt.
 */
function firstGrapheme(text) {
  const clean = String(text || '');
  if (!clean) return '';
  try {
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
      const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
      for (const part of segmenter.segment(clean)) return part.segment;
    }
  } catch { /* fall through to code point */ }
  return [...clean][0] || '';
}

export function initials(name, email) {
  const clean = String(name || '').trim();
  if (clean) {
    const parts = clean.split(/\s+/).filter(Boolean);
    const picked = parts.length > 1
      ? [parts[0], parts[parts.length - 1]]
      : parts;
    const letters = picked.map((p) => firstGrapheme(p));
    // Adjacent Arabic initials can visually ligate into one glyph;
    // a zero-width non-joiner keeps them as two initials.
    const joiner = letters.some((l) => /[\u0600-\u06FF]/.test(l)) ? '\u200C' : '';
    const out = letters.join(joiner).toUpperCase();
    if (out) return out;
  }
  const mail = String(email || '').trim();
  if (mail) return firstGrapheme(mail).toUpperCase();
  return '?';
}

/** Items in playing order: position, then creation, then id (stable). */
export function sortItems(items) {
  return [...(Array.isArray(items) ? items : [])].sort((a, b) => {
    const pa = Number(a?.position) || 0;
    const pb = Number(b?.position) || 0;
    if (pa !== pb) return pa - pb;
    const ca = String(a?.created_at || '');
    const cb = String(b?.created_at || '');
    if (ca !== cb) return ca < cb ? -1 : 1;
    return String(a?.id || '') < String(b?.id || '') ? -1 : 1;
  });
}

/**
 * Version guard for whole-set snapshots. Returns the snapshot to
 * keep: `incoming` only when it is a real snapshot whose version is
 * not older than the current one. An absent/malformed/older payload
 * NEVER replaces (or deletes) what is on screen — the rolled-back
 * shared playlists died from exactly that class of bug. Equal
 * versions apply (idempotent refetch; profile names may be fresher).
 */
export function applySnapshot(current, incoming) {
  if (!incoming || typeof incoming !== 'object' || !incoming.set) {
    return current || null;
  }
  const incomingVersion = Number(incoming.set.version);
  if (!current || !current.set) {
    return Number.isFinite(incomingVersion) ? incoming : current || null;
  }
  const currentVersion = Number(current.set.version);
  if (!Number.isFinite(incomingVersion)) return current;
  if (Number.isFinite(currentVersion) && incomingVersion < currentVersion) {
    return current;
  }
  return incoming;
}

/** Step a transpose offset by semitones, wrapped to -6..+6 (the same
 *  convention as playlist keys; the DB allows -11..11). */
export function nextTranspose(current, delta) {
  return stepTranspose(current, delta);
}

/** Item ids after moving index one step dir (-1/+1), or null if the
 *  move is impossible. Pure; the reorder RPC re-validates server-side. */
export function movedIds(items, index, dir) {
  const sorted = sortItems(items);
  const to = index + (dir < 0 ? -1 : 1);
  if (index < 0 || index >= sorted.length || to < 0 || to >= sorted.length) {
    return null;
  }
  const ids = sorted.map((item) => item.id);
  [ids[index], ids[to]] = [ids[to], ids[index]];
  return ids;
}

/**
 * Item ids after moving index `from` to index `to` (drag reorder),
 * or null when the move is a no-op / out of range. Pure; the
 * reorder RPC re-validates the full id list + version server-side.
 */
export function reorderedIds(items, from, to) {
  const sorted = sortItems(items);
  if (!Number.isInteger(from) || !Number.isInteger(to) ||
      from < 0 || from >= sorted.length ||
      to < 0 || to >= sorted.length || from === to) {
    return null;
  }
  const ids = sorted.map((item) => item.id);
  const [moved] = ids.splice(from, 1);
  ids.splice(to, 0, moved);
  return ids;
}

/**
 * Rows for the "Add to playlist" picker's Live Sets section: every
 * set the user is a member of (RLS already scoped the lists),
 * with song count and whether this song is already in it (the
 * unique (set_id, song_id) index means at most once). Pure.
 */
export function livePickerSets(sets, items, songId) {
  const bySet = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const key = String(item?.set_id ?? '');
    if (!key) continue;
    if (!bySet.has(key)) bySet.set(key, []);
    bySet.get(key).push(item);
  }
  return (Array.isArray(sets) ? sets : [])
    .filter((set) => set && set.id)
    .map((set) => {
      const own = bySet.get(String(set.id)) || [];
      return {
        id: set.id,
        name: set.name || '(untitled live set)',
        songCount: own.length,
        alreadyInSet: own.some(
          (item) => String(item.song_id) === String(songId)),
      };
    });
}

/** True when an add-item failure is the one-song-per-set unique
 *  index (live_set_items_set_song_key), not the position clash. */
export function isAlreadyInSetError(error) {
  return /live_set_items_set_song_key/.test(String(error?.message || ''));
}

function alreadyInSetError() {
  const err = new Error('That song is already in this set.');
  err.code = 'already_in_live_set';
  return err;
}

/**
 * Add a song to the end of a live set. `items` is what the caller
 * already knows (picker load / detail snapshot) for the end
 * position and the duplicate pre-check; on a position clash
 * (someone added at the same moment) refreshItems() refetches and
 * the add retries once at the new end. A duplicate — pre-check,
 * refreshed list, or the unique index itself — throws a friendly
 * already_in_live_set error, never a raw constraint message.
 */
export async function addSongToLiveSet(client, {
  setId, songId, createdBy, items = [], refreshItems,
} = {}) {
  let current = Array.isArray(items) ? items : [];
  for (let attemptNo = 0; attemptNo < 2; attemptNo++) {
    if (current.some((item) => String(item.song_id) === String(songId))) {
      throw alreadyInSetError();
    }
    const position = current.length
      ? Math.max(...current.map((i) => Number(i.position) || 0)) + 1
      : 0;
    try {
      return await client.addItem(setId, songId, position, createdBy);
    } catch (err) {
      if (isAlreadyInSetError(err)) throw alreadyInSetError();
      if (attemptNo === 0 && refreshItems &&
          (err?.status === 409 ||
           /duplicate|unique/i.test(String(err?.message || '')))) {
        current = await refreshItems();
        continue;
      }
      throw err;
    }
  }
  throw new Error('Could not add that song — try again.');
}

/**
 * Flatten a Phoenix presence state ({ key: [meta, ...] }) into one
 * entry per person, deduped by user_id (two devices = one avatar),
 * sorted by name. Metas without a user_id fall back to their key.
 */
export function presenceEntries(state) {
  const byUser = new Map();
  if (state && typeof state === 'object') {
    for (const [key, metas] of Object.entries(state)) {
      for (const meta of Array.isArray(metas) ? metas : []) {
        if (!meta || typeof meta !== 'object') continue;
        const userId = String(meta.user_id || key || '');
        if (!userId || byUser.has(userId)) continue;
        byUser.set(userId, {
          user_id: userId,
          name: String(meta.name || ''),
          avatar_url: typeof meta.avatar_url === 'string' ? meta.avatar_url : '',
        });
      }
    }
  }
  return [...byUser.values()].sort((a, b) =>
    (a.name || a.user_id).localeCompare(b.name || b.user_id));
}

/** Apply a Phoenix presence_diff ({ joins, leaves }) to a state map. */
export function applyPresenceDiff(state, diff) {
  const next = { ...(state && typeof state === 'object' ? state : {}) };
  const joins = diff?.joins && typeof diff.joins === 'object' ? diff.joins : {};
  const leaves = diff?.leaves && typeof diff.leaves === 'object' ? diff.leaves : {};
  for (const [key, metas] of Object.entries(joins)) {
    next[key] = Array.isArray(metas) ? metas : [];
  }
  for (const [key, metas] of Object.entries(leaves)) {
    const goneRefs = new Set(
      (Array.isArray(metas) ? metas : []).map((m) => m?.phx_ref).filter(Boolean),
    );
    const kept = (Array.isArray(next[key]) ? next[key] : [])
      .filter((m) => !goneRefs.has(m?.phx_ref));
    if (kept.length) next[key] = kept;
    else delete next[key];
  }
  return next;
}

/** Heartbeat freshness windows for the Viewing row. */
export const PRESENCE_LIVE_MS = 25000;
export const PRESENCE_RECENT_MS = 60000;

/**
 * Freshness of one heartbeat row: 'live' when seen <25s ago,
 * 'recent' at 25-60s, null when older / unparseable (drop off).
 * A last_seen slightly in the future (clock skew) counts as live.
 * `now` is in the same clock frame as last_seen — callers pass
 * Date.now() corrected by the server offset learned from their
 * own heartbeat response (see the detail view).
 */
export function presenceFreshness(lastSeen, now = Date.now()) {
  const seen = Date.parse(String(lastSeen || ''));
  if (!Number.isFinite(seen) || !Number.isFinite(now)) return null;
  const age = now - seen;
  // Server-stamped, so only clock skew puts last_seen in the
  // future; anything far-future is bogus, not "live forever".
  if (age < -5 * 60 * 1000) return null;
  if (age < PRESENCE_LIVE_MS) return 'live';
  if (age <= PRESENCE_RECENT_MS) return 'recent';
  return null;
}

/**
 * Band-picker candidates: everyone from list_band_profiles except
 * me (and any extra excluded ids, e.g. people already in a set),
 * deduped by id, in the order the RPC returned them.
 */
export function bandPickerCandidates(band, myId, excludeIds = []) {
  const excluded = new Set(
    [myId, ...(Array.isArray(excludeIds) ? excludeIds : [])]
      .filter((id) => id !== null && id !== undefined && String(id) !== '')
      .map(String));
  const seen = new Set();
  const out = [];
  for (const person of Array.isArray(band) ? band : []) {
    const id = String(person?.id ?? '');
    if (!id || excluded.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(person);
  }
  return out;
}

/**
 * Attach display name / email / avatar to heartbeat rows from the
 * people we already know (snapshot members carry user_id, band
 * profiles carry id). Unknown ids keep blank profile fields; the
 * avatar falls back to '?' initials rather than guessing.
 */
export function enrichPresenceRows(rows, people) {
  const byId = new Map();
  for (const person of Array.isArray(people) ? people : []) {
    const id = String(person?.user_id ?? person?.id ?? '');
    if (id && !byId.has(id)) byId.set(id, person);
  }
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row && String(row.user_id ?? '') !== '')
    .map((row) => {
      const person = byId.get(String(row.user_id)) || {};
      return {
        user_id: String(row.user_id),
        last_seen: row.last_seen || null,
        display_name: person.display_name || person.name || '',
        email: person.email || '',
        avatar_url: person.avatar_url || '',
      };
    });
}

/**
 * Merge the Viewing row. Heartbeat rows are the source of truth
 * for freshness: a grey/stale heartbeat is never upgraded or
 * resurrected by realtime. Realtime-only people (no heartbeat row
 * at all — older client, or the table not applied yet) show as
 * live. When `selfLive` (detail open, online, snapshot loaded),
 * my own avatar is always present and green even before my first
 * heartbeat lands. Sorted: me first, then live before recent,
 * then by name.
 */
export function mergeViewing({
  heartbeatRows = [],
  realtimeEntries = [],
  self = null,
  selfLive = false,
  now = Date.now(),
  knownIds = null,
} = {}) {
  // Realtime presence payloads are client-chosen: when the caller
  // knows the member list, realtime-only entries for anyone else
  // are dropped (spoofed user_id), and names/avatars are taken
  // from profiles by the caller, never trusted from the payload.
  const known = knownIds ? new Set([...knownIds].map(String)) : null;
  const byUser = new Map();
  const heartbeatIds = new Set();
  for (const row of Array.isArray(heartbeatRows) ? heartbeatRows : []) {
    const userId = String(row?.user_id ?? '');
    if (!userId) continue;
    heartbeatIds.add(userId);
    const state = presenceFreshness(row.last_seen, now);
    if (!state) continue;
    byUser.set(userId, {
      user_id: userId,
      display_name: row.display_name || row.name || '',
      email: row.email || '',
      avatar_url: row.avatar_url || '',
      last_seen: row.last_seen || null,
      state,
    });
  }
  for (const entry of Array.isArray(realtimeEntries) ? realtimeEntries : []) {
    const userId = String(entry?.user_id ?? '');
    if (!userId) continue;
    const existing = byUser.get(userId);
    if (existing) {
      // Fill profile gaps only — freshness stays heartbeat-decided.
      if (!existing.display_name && entry.name) existing.display_name = entry.name;
      if (!existing.avatar_url && entry.avatar_url) {
        existing.avatar_url = entry.avatar_url;
      }
    } else if (!heartbeatIds.has(userId) && (!known || known.has(userId))) {
      byUser.set(userId, {
        user_id: userId,
        display_name: entry.name || '',
        email: '',
        avatar_url: entry.avatar_url || '',
        last_seen: null,
        state: 'live',
      });
    }
  }
  const selfId = String(self?.user_id ?? self?.id ?? '');
  if (selfId && selfLive) {
    const existing = byUser.get(selfId);
    byUser.set(selfId, {
      user_id: selfId,
      display_name: existing?.display_name || self.display_name || self.name || '',
      email: existing?.email || self.email || '',
      avatar_url: existing?.avatar_url || self.avatar_url || '',
      last_seen: existing?.last_seen || null,
      state: 'live',
    });
  }
  return [...byUser.values()]
    .map((entry) => ({ ...entry, is_self: Boolean(selfId) && entry.user_id === selfId }))
    .sort((a, b) =>
      Number(b.is_self) - Number(a.is_self) ||
      (a.state === b.state ? 0 : a.state === 'live' ? -1 : 1) ||
      (a.display_name || a.email || a.user_id)
        .localeCompare(b.display_name || b.email || b.user_id));
}

/**
 * Latest-request-wins sequencing, keyed (e.g. 'list', 'set:<id>').
 * begin() returns a token; only the most recent token for a key
 * isLatest(). Views capture a token before an async fetch and check
 * it after every await, so a slow earlier poll/realtime refetch can
 * never apply (render or cache) over a newer one — and invalidate()
 * on sign-out/account change makes every in-flight request stale.
 */
export function createRequestSequencer() {
  const latest = new Map();
  return {
    begin(key) {
      const token = (latest.get(key) || 0) + 1;
      latest.set(key, token);
      return token;
    },
    current(key) {
      return latest.get(key) || 0;
    },
    isLatest(key, token) {
      return token > 0 && latest.get(key) === token;
    },
    invalidate(key) {
      latest.set(key, (latest.get(key) || 0) + 1);
    },
    invalidateAll() {
      for (const key of latest.keys()) {
        latest.set(key, latest.get(key) + 1);
      }
    },
  };
}

/** Shared sequencer for the live views (across view instances, so a
 *  fetch started by a view the user already left cannot apply over
 *  the view they opened next). */
const liveRequests = createRequestSequencer();
const LIST_REQUEST_KEY = 'live-list';
const snapshotRequestKey = (setId) => `live-set:${setId}`;

// ---------------------------------------------------------------------------
// REST client (via ctx.account.rest — RLS scopes everything server-side)
// ---------------------------------------------------------------------------

const SET_SELECT = 'id,name,owner_id,version,created_at,updated_at';
const ITEM_SELECT =
  'id,set_id,song_id,transpose_offset,position,note,created_by,created_at,updated_at';

/**
 * True when an add-member failure just means the person is already
 * in the set: PostgREST surfaces the (set_id, user_id) primary-key
 * clash as HTTP 409 with Postgres code 23505. That is success for
 * an idempotent add (e.g. a retry after the first response was
 * lost), never a failure to report or retry forever.
 */
export function isAlreadyMemberError(error) {
  return Number(error?.status) === 409 || String(error?.code || '') === '23505';
}

/**
 * True when a create-set failure is ambiguous — the request may
 * have landed server-side and only the response was lost (offline
 * TypeError, status 0, or a 5xx). A definite 4xx (validation, RLS,
 * auth) means nothing was created, so no recovery lookup is safe
 * or needed: adopting a same-name set then could pick the wrong one.
 */
export function isAmbiguousCreateError(error) {
  if (error instanceof TypeError) return true;
  const status = Number(error?.status);
  return !Number.isFinite(status) || status === 0 || status >= 500;
}

/**
 * Find the set a lost create response most likely created: owned by
 * me, same name (trimmed, case-insensitive), created at/after the
 * attempt started (60s allowance for device/server clock skew), and
 * not one I already knew about before the attempt. Latest match
 * wins. Returns null when nothing qualifies — the caller then
 * surfaces the original error instead of guessing.
 */
export function findRecentOwnSet(sets, {
  name, ownerId, sinceMs, knownIds = [],
} = {}) {
  const wanted = String(name || '').trim().toLowerCase();
  const owner = String(ownerId || '');
  if (!wanted || !owner || !Number.isFinite(sinceMs)) return null;
  const known = new Set(
    (Array.isArray(knownIds) ? knownIds : []).map(String));
  let best = null;
  let bestAt = -Infinity;
  for (const set of Array.isArray(sets) ? sets : []) {
    if (!set?.id || known.has(String(set.id))) continue;
    if (String(set.owner_id || '') !== owner) continue;
    if (String(set.name || '').trim().toLowerCase() !== wanted) continue;
    const createdAt = Date.parse(String(set.created_at || ''));
    if (!Number.isFinite(createdAt) || createdAt < sinceMs - 60000) continue;
    if (createdAt > bestAt) {
      best = set;
      bestAt = createdAt;
    }
  }
  return best;
}

export function createLiveSetClient(ctx) {
  const rest = (path, opts) => ctx.account.rest(path, opts);
  const eq = (v) => encodeURIComponent(String(v));
  // fetchSnapshot sequencing within this client: starting a newer
  // snapshot fetch supersedes any still in flight (the view-level
  // sequencer above decides what may apply; this stops a superseded
  // fetch wasting retries and ever resolving as if it were current).
  let snapshotSeq = 0;
  return {
    async listSets() {
      const rows = await rest(
        `/rest/v1/live_sets?select=${SET_SELECT}&order=updated_at.desc`,
      );
      return Array.isArray(rows) ? rows : [];
    },
    /** Items of one set (member-only RLS), in playing order. */
    async listSetItems(setId) {
      const rows = await rest(
        `/rest/v1/live_set_items?set_id=eq.${eq(setId)}` +
        `&select=${ITEM_SELECT}&order=position.asc`,
      );
      return Array.isArray(rows) ? rows : [];
    },
    /**
     * Items across every set I am a member of (RLS scopes the
     * unfiltered select to member sets only) — one query feeds the
     * add-to-playlist picker's counts / already-in-set marks.
     */
    async listMySetItems() {
      const rows = await rest(
        `/rest/v1/live_set_items?select=${ITEM_SELECT}&order=position.asc`,
      );
      return Array.isArray(rows) ? rows : [];
    },
    async getSet(setId) {
      const rows = await rest(
        `/rest/v1/live_sets?id=eq.${eq(setId)}&select=${SET_SELECT}`,
      );
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    },
    async listBand() {
      const rows = await rest('/rest/v1/rpc/list_band_profiles', {
        method: 'POST',
        body: {},
      });
      return Array.isArray(rows) ? rows : [];
    },
    /**
     * Whole-set snapshot: set + members (enriched with band profiles,
     * since profiles RLS hides other people's rows) + sorted items.
     * Resolves null when the set is gone / not visible to me.
     *
     * Coherence: the set row is read first, then members/items, then
     * the set row is RE-READ. Every item/membership change bumps
     * live_sets.version server-side, so an unchanged version across
     * the whole window proves members/items match that version. If
     * the version moved mid-fetch (someone edited while we read),
     * the torn snapshot is discarded and refetched, up to
     * maxAttempts; still moving after that throws
     * 'live_set_changed_during_fetch' and the caller keeps what is
     * on screen until the next poll/realtime bump. A newer
     * fetchSnapshot on this client supersedes this one: it throws
     * 'live_set_superseded' instead of resolving stale data.
     * `band` (with emails) is returned for in-memory use only — it
     * must never be cached; see cacheableLiveSnapshot().
     */
    async fetchSnapshot(setId, { maxAttempts = 3 } = {}) {
      const seq = ++snapshotSeq;
      const superseded = () => {
        const err = new Error('live_set_superseded');
        err.code = 'live_set_superseded';
        return err;
      };
      // Band profiles only enrich names/avatars; they do not affect
      // the version, so fetch once across any coherence retries.
      const bandPromise = this.listBand().catch(() => []);
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const set = await this.getSet(setId);
        if (seq !== snapshotSeq) throw superseded();
        if (!set) return null;
        const [memberRows, itemRows, band] = await Promise.all([
          rest(`/rest/v1/live_set_members?set_id=eq.${eq(setId)}` +
            '&select=set_id,user_id,joined_at&order=joined_at.asc'),
          rest(`/rest/v1/live_set_items?set_id=eq.${eq(setId)}` +
            `&select=${ITEM_SELECT}&order=position.asc`),
          bandPromise,
        ]);
        if (seq !== snapshotSeq) throw superseded();
        // Re-check the version AFTER the items fetch: this is what
        // makes the snapshot one coherent server state.
        const confirm = await this.getSet(setId);
        if (seq !== snapshotSeq) throw superseded();
        if (!confirm) return null; // deleted / membership removed mid-fetch
        if (Number(confirm.version) !== Number(set.version)) {
          continue; // changed while reading — refetch the whole set
        }
        const profileById = new Map(band.map((p) => [String(p.id), p]));
        const members = (Array.isArray(memberRows) ? memberRows : []).map((m) => {
          const profile = profileById.get(String(m.user_id)) || {};
          return {
            ...m,
            display_name: profile.display_name || '',
            email: profile.email || '',
            avatar_url: profile.avatar_url || '',
          };
        });
        return {
          set: confirm,
          members,
          items: sortItems(Array.isArray(itemRows) ? itemRows : []),
          band,
          fetchedAt: new Date().toISOString(),
        };
      }
      const err = new Error('live_set_changed_during_fetch');
      err.code = 'live_set_changed_during_fetch';
      throw err;
    },
    async createSet(name) {
      const rows = await rest('/rest/v1/rpc/create_live_set', {
        method: 'POST',
        body: { p_name: name },
      });
      return Array.isArray(rows) ? rows[0] : rows;
    },
    renameSet(setId, name) {
      return rest(`/rest/v1/live_sets?id=eq.${eq(setId)}`, {
        method: 'PATCH',
        body: { name },
        headers: { Prefer: 'return=representation' },
      });
    },
    deleteSet(setId) {
      return rest(`/rest/v1/live_sets?id=eq.${eq(setId)}`, { method: 'DELETE' });
    },
    /**
     * Idempotent add: on-conflict ignore-duplicates on the
     * (set_id, user_id) primary key, so re-adding someone already
     * in the set (retry after a lost response, double-tap) is a
     * no-op success — no 409, no version bump. The 409/23505 catch
     * is belt-and-braces for any path that still surfaces the clash.
     * An ignored duplicate returns no row; callers must not expect one.
     */
    async addMember(setId, userId) {
      try {
        return await rest('/rest/v1/live_set_members?on_conflict=set_id,user_id', {
          method: 'POST',
          body: { set_id: setId, user_id: userId },
          headers: {
            Prefer: 'resolution=ignore-duplicates,return=representation',
          },
        });
      } catch (error) {
        if (isAlreadyMemberError(error)) return [];
        throw error;
      }
    },
    /**
     * Heartbeat presence: upsert MY row (RLS: insert/update own row
     * only, members only). last_seen is also server-stamped by
     * trigger; the returned row lets the caller learn the
     * server-vs-device clock offset for freshness maths.
     */
    async heartbeatPresence(setId, userId) {
      const rows = await rest(
        '/rest/v1/live_set_presence?on_conflict=set_id,user_id',
        {
          method: 'POST',
          body: {
            set_id: setId,
            user_id: userId,
            last_seen: new Date().toISOString(),
          },
          headers: {
            Prefer: 'resolution=merge-duplicates,return=representation',
          },
        },
      );
      return Array.isArray(rows) ? rows[0] || null : rows;
    },
    /** Everyone's heartbeat rows for a set (member-only select). */
    async listPresence(setId) {
      const rows = await rest(
        `/rest/v1/live_set_presence?set_id=eq.${eq(setId)}` +
        '&select=set_id,user_id,last_seen&order=last_seen.desc',
      );
      return Array.isArray(rows) ? rows : [];
    },
    removeMember(setId, userId) {
      return rest(
        `/rest/v1/live_set_members?set_id=eq.${eq(setId)}&user_id=eq.${eq(userId)}`,
        { method: 'DELETE' },
      );
    },
    addItem(setId, songId, position, createdBy) {
      return rest('/rest/v1/live_set_items', {
        method: 'POST',
        body: {
          set_id: setId,
          song_id: String(songId),
          transpose_offset: 0,
          position,
          created_by: createdBy,
        },
        headers: { Prefer: 'return=representation' },
      });
    },
    updateItem(itemId, patch) {
      return rest(`/rest/v1/live_set_items?id=eq.${eq(itemId)}`, {
        method: 'PATCH',
        body: patch,
        headers: { Prefer: 'return=representation' },
      });
    },
    deleteItem(itemId) {
      return rest(`/rest/v1/live_set_items?id=eq.${eq(itemId)}`, {
        method: 'DELETE',
      });
    },
    reorder(setId, expectedVersion, orderedIds) {
      return rest('/rest/v1/rpc/reorder_live_set_items', {
        method: 'POST',
        body: {
          p_set_id: setId,
          p_expected_version: expectedVersion,
          p_ordered_ids: orderedIds,
        },
      });
    },
  };
}

/**
 * Add members one by one, collecting failures instead of stopping
 * at the first: a set that was just created should end up with as
 * many of the picked people as possible, and the caller can retry
 * just the failed ids (never re-create the set). Dedupes ids.
 */
export async function addLiveSetMembers(client, setId, memberIds) {
  const ids = [...new Set(
    (Array.isArray(memberIds) ? memberIds : [])
      .map((id) => String(id ?? ''))
      .filter(Boolean))];
  const added = [];
  const failed = [];
  for (const userId of ids) {
    try {
      await client.addMember(setId, userId);
      added.push(userId);
    } catch (error) {
      // Already a member = the add already happened (lost first
      // response); that is success, not a retryable failure.
      if (isAlreadyMemberError(error)) added.push(userId);
      else failed.push({ user_id: userId, error });
    }
  }
  return { added, failed };
}

/**
 * Create a set, then add the picked members (see above).
 *
 * Duplicate-create guard: if the create response is lost
 * (ambiguous failure, or a response with no set id), the set may
 * already exist server-side and a blind retry would create a
 * second one. `recoverCreatedSet(error)` then gets one chance to
 * find that set (reload the list, match a recent own set with the
 * same name — see findRecentOwnSet); if it returns a set, members
 * are added to THAT set and `recovered` is true. A definite 4xx
 * never triggers recovery, and no match rethrows the original error.
 */
export async function createLiveSetWithMembers(
  client, name, memberIds, { recoverCreatedSet } = {},
) {
  let set = null;
  let recovered = false;
  try {
    set = await client.createSet(name);
  } catch (error) {
    if (!recoverCreatedSet || !isAmbiguousCreateError(error)) throw error;
    set = await recoverCreatedSet(error).catch(() => null);
    if (!set?.id) throw error;
    recovered = true;
  }
  if (!set?.id) {
    // A create that "succeeded" without an id is just as ambiguous.
    if (recoverCreatedSet) {
      set = await recoverCreatedSet(null).catch(() => null);
      recovered = Boolean(set?.id);
    }
    if (!set?.id) throw new Error('The live set was not created.');
  }
  const { added, failed } = await addLiveSetMembers(client, set.id, memberIds);
  return { set, added, failed, recovered };
}

/**
 * Provider for the "Add to playlist" picker's Live Sets section
 * (editor.js renders it; app.js wires this in only when signed in,
 * so signed-out pickers have no live section and fetch nothing).
 * Bound to the account that opened the picker: a sign-out/account
 * change mid-dialog makes add() refuse rather than write as the
 * new account. list() caches each set's items for the end
 * position; a position clash refetches that set and retries once
 * (addSongToLiveSet). Duplicates surface as already_in_live_set.
 */
export function createLiveSetPicker(ctx) {
  const myId = String(ctx.account?.userId() || '');
  if (!myId) return null;
  const client = createLiveSetClient(ctx);
  const itemsBySet = new Map();
  const stillMine = () => String(ctx.account?.userId() || '') === myId;
  return {
    async list(song) {
      const [sets, items] = await Promise.all([
        client.listSets(),
        client.listMySetItems(),
      ]);
      if (!stillMine()) return [];
      itemsBySet.clear();
      for (const item of Array.isArray(items) ? items : []) {
        const key = String(item?.set_id ?? '');
        if (!key) continue;
        if (!itemsBySet.has(key)) itemsBySet.set(key, []);
        itemsBySet.get(key).push(item);
      }
      return livePickerSets(sets, items, song.id);
    },
    async add(set, song) {
      if (!stillMine()) {
        throw new Error('Your sign-in changed — close this and try again.');
      }
      await addSongToLiveSet(client, {
        setId: set.id,
        songId: song.id,
        createdBy: myId,
        items: itemsBySet.get(String(set.id)) || [],
        refreshItems: async () => {
          const fresh = await client.listSetItems(set.id);
          itemsBySet.set(String(set.id), fresh);
          return fresh;
        },
      });
      set.alreadyInSet = true;
      set.songCount = (Number(set.songCount) || 0) + 1;
    },
  };
}

// ---------------------------------------------------------------------------
// Offline snapshot cache (read-only, never uploaded)
//
// Privacy rules (review blocker):
// - Keys are scoped by the signed-in account's userId:
//   tarneema.live-set.u.<userId>.list
//   tarneema.live-set.u.<userId>.snapshot.<setId>
//   No userId => no key => nothing is read or written. One account
//   can never read another account's offline copy on a shared device.
// - The band list and member emails are NEVER cached (see
//   cacheableLiveList / cacheableLiveSnapshot): the picker data and
//   addresses exist in memory only, for the signed-in session.
// - purgeLiveSetCaches() removes legacy unscoped keys plus other
//   accounts' keys; app.js calls it on sign-out / account change.
// ---------------------------------------------------------------------------

const LIVE_CACHE_PREFIX = 'tarneema.live-set.';
const scopedCachePrefix = (userId) =>
  `${LIVE_CACHE_PREFIX}u.${encodeURIComponent(String(userId))}.`;

export function liveListCacheKey(userId) {
  return userId ? `${scopedCachePrefix(userId)}list` : null;
}

export function liveSnapshotCacheKey(userId, setId) {
  return userId && setId
    ? `${scopedCachePrefix(userId)}snapshot.${encodeURIComponent(String(setId))}`
    : null;
}

const pick = (row, fields) => {
  const out = {};
  for (const field of fields) {
    if (row && row[field] !== undefined) out[field] = row[field];
  }
  return out;
};
const SET_CACHE_FIELDS = ['id', 'name', 'owner_id', 'version', 'created_at', 'updated_at'];

/** The only list shape allowed into localStorage: set rows, no band. */
export function cacheableLiveList(sets) {
  return (Array.isArray(sets) ? sets : [])
    .filter((set) => set && set.id)
    .map((set) => pick(set, SET_CACHE_FIELDS));
}

/**
 * The only snapshot shape allowed into localStorage: set + members
 * (names/avatars for the offline member row, but NO emails) + items.
 * The band list is dropped entirely. Also applied when reading the
 * cache back, so a tampered/legacy payload cannot smuggle emails
 * onto the offline screen.
 */
export function cacheableLiveSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.set?.id) return null;
  return {
    set: pick(snapshot.set, SET_CACHE_FIELDS),
    members: (Array.isArray(snapshot.members) ? snapshot.members : []).map((m) =>
      pick(m, ['set_id', 'user_id', 'joined_at', 'display_name', 'avatar_url'])),
    items: (Array.isArray(snapshot.items) ? snapshot.items : []).map((item) =>
      pick(item, [
        'id', 'set_id', 'song_id', 'transpose_offset', 'position', 'note',
        'created_by', 'created_at', 'updated_at',
      ])),
    band: [],
    fetchedAt: snapshot.fetchedAt || null,
  };
}

/**
 * Remove live-set offline caches from storage. With keepUserId, that
 * account's scoped keys survive (session restore keeps its offline
 * copy) while legacy unscoped keys and every other account's keys
 * are removed. Without it, ALL live caches go (sign-out, account
 * change, confirmed guest). Unrelated keys are never touched.
 * Returns how many keys were removed.
 */
export function purgeLiveSetCaches({ keepUserId = null, storage } = {}) {
  const store = storage || globalThis.localStorage;
  if (!store) return 0;
  const keepPrefix = keepUserId ? scopedCachePrefix(keepUserId) : null;
  let removed = 0;
  try {
    const keys = [];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key) keys.push(key);
    }
    for (const key of keys) {
      if (!key.startsWith(LIVE_CACHE_PREFIX)) continue;
      if (keepPrefix && key.startsWith(keepPrefix)) continue;
      store.removeItem(key);
      removed += 1;
    }
  } catch { /* private mode etc. — scoped keys still gate reads */ }
  // Sign-out / account change (no keeper): any in-flight live fetch
  // is now stale — it must not re-cache or render data for the
  // account that just went away. A fresh view begins a new token.
  if (!keepUserId) liveRequests.invalidateAll();
  return removed;
}

function cacheWrite(key, value) {
  if (!key) return;
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch { /* private mode / quota — cache is best-effort */ }
}
function cacheRead(key) {
  if (!key) return null;
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
function cacheClear(key) {
  if (!key) return;
  try {
    globalThis.localStorage?.removeItem(key);
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Small shared UI pieces
// ---------------------------------------------------------------------------

// Exported for app.js: the sidebar account row and the profile
// dialog show the same photo-or-initials avatar as presence/members.
export function avatarEl(person, className = 'live-avatar') {
  const name = person?.display_name || person?.name || '';
  const email = person?.email || '';
  const url = String(person?.avatar_url || '').trim();
  const wrap = h('span', {
    class: className,
    title: name || email || '',
    'aria-hidden': 'true',
  }, initials(name, email));
  if (url && /^https?:\/\//.test(url)) {
    const img = h('img', {
      class: 'live-avatar-img',
      src: url,
      alt: '',
      referrerpolicy: 'no-referrer',
      loading: 'lazy',
    });
    img.addEventListener('error', () => img.remove());
    wrap.append(img);
  }
  return wrap;
}

function personLabel(person) {
  return person?.display_name || person?.name || person?.email || '(band member)';
}

function fmtWhen(value) {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleString([], {
        day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
      });
}

function errorText(err, fallback) {
  const message = String(err?.message || '');
  if (err?.code === 'live_set_changed_during_fetch') {
    return 'This set is changing quickly — retrying in a moment…';
  }
  if (/version_conflict/.test(message)) {
    return 'Someone else just changed this set — refreshed to the latest.';
  }
  if (/not_a_member/.test(message)) {
    return 'You are not a member of this set any more.';
  }
  if (err?.status === 404 || /could not find|does not exist|schema cache/i.test(message)) {
    return 'Live Set is not set up on the server yet (live-set.sql).';
  }
  return message ? `${fallback}: ${message}` : fallback;
}

/** Run `fn` every ms while the view is in the DOM; self-cleans. */
function whileMounted(wrap, ms, fn) {
  let wasConnected = false;
  const timer = setInterval(() => {
    if (wrap.isConnected) {
      wasConnected = true;
      fn();
    } else if (wasConnected) {
      clearInterval(timer);
    }
  }, ms);
  return () => clearInterval(timer);
}

// ---------------------------------------------------------------------------
// Realtime (raw Phoenix WebSocket; polling is the fallback)
// ---------------------------------------------------------------------------

/**
 * Connect postgres_changes (live_sets row only) + private presence.
 * callbacks: onChange() — a version bump landed, refetch;
 * onPresence(entries); onStatus('live'|'presence-unavailable'|
 * 'unavailable'). Returns close(). Never throws.
 */
function connectLiveRealtime(ctx, { setId, self, onChange, onPresence, onStatus }) {
  const account = ctx.account;
  let closed = false;
  let ws = null;
  let heartbeatTimer = null;
  let tokenTimer = null;
  let reconnectTimer = null;
  let attempt = 0;
  let refCounter = 0;
  let presenceState = {};
  const dbTopic = `realtime:live-set-changes:${setId}`;
  const presenceTopic = `realtime:live-set:${setId}`;
  let dbJoinRef = null;
  let presenceJoinRef = null;

  const nextRef = () => String(++refCounter);
  const send = (topic, event, payload, joinRef) => {
    if (!ws || ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify({
        topic, event, payload, ref: nextRef(), join_ref: joinRef || null,
      }));
    } catch { /* socket dying — close handler reconnects */ }
  };

  async function start() {
    if (closed) return;
    const base = account?.supabaseUrl;
    const anonKey = account?.anonKey;
    if (!base || !anonKey || typeof WebSocket === 'undefined') {
      onStatus('unavailable');
      return;
    }
    let token = null;
    try {
      token = await account.accessToken();
    } catch { /* handled below */ }
    if (closed) return;
    if (!token) {
      onStatus('unavailable');
      return;
    }
    const url = `${base.replace(/^http/, 'ws')}/realtime/v1/websocket` +
      `?apikey=${encodeURIComponent(anonKey)}&vsn=1.0.0`;
    try {
      ws = new WebSocket(url);
    } catch {
      scheduleReconnect();
      return;
    }

    ws.addEventListener('open', () => {
      attempt = 0;
      dbJoinRef = nextRef();
      ws.send(JSON.stringify({
        topic: dbTopic,
        event: 'phx_join',
        payload: {
          config: {
            broadcast: { ack: false, self: false },
            presence: { key: self.id, enabled: false },
            postgres_changes: [{
              event: '*',
              schema: 'public',
              table: 'live_sets',
              filter: `id=eq.${setId}`,
            }],
            private: false,
          },
          access_token: token,
        },
        ref: dbJoinRef,
        join_ref: dbJoinRef,
      }));
      presenceJoinRef = nextRef();
      ws.send(JSON.stringify({
        topic: presenceTopic,
        event: 'phx_join',
        payload: {
          config: {
            broadcast: { ack: false, self: false },
            presence: { key: self.id, enabled: true },
            private: true,
          },
          access_token: token,
        },
        ref: presenceJoinRef,
        join_ref: presenceJoinRef,
      }));
      clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(
        () => send('phoenix', 'heartbeat', {}, null), 25000);
      // Keep channel auth fresh across token rotation.
      clearInterval(tokenTimer);
      tokenTimer = setInterval(async () => {
        try {
          const fresh = await account.accessToken();
          if (fresh && !closed) {
            send(dbTopic, 'access_token', { access_token: fresh }, dbJoinRef);
            send(presenceTopic, 'access_token',
              { access_token: fresh }, presenceJoinRef);
          }
        } catch { /* next reconnect re-auths */ }
      }, 30 * 60 * 1000);
    });

    ws.addEventListener('message', (event) => {
      let msg = null;
      try {
        msg = JSON.parse(String(event.data || ''));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.event === 'phx_reply') {
        const status = msg.payload?.status;
        if (msg.ref === presenceJoinRef) {
          if (status === 'ok') {
            send(presenceTopic, 'presence', {
              type: 'presence',
              event: 'track',
              payload: {
                user_id: self.id,
                name: self.name || '',
                avatar_url: self.avatar_url || '',
                online_at: new Date().toISOString(),
              },
            }, presenceJoinRef);
          } else {
            // Private presence denied (policies not applied yet, or
            // not a member): no public fallback, polling carries on.
            console.warn('Live Set presence join denied:',
              msg.payload?.response || msg.payload);
            onStatus('presence-unavailable');
          }
        } else if (msg.ref === dbJoinRef) {
          onStatus(status === 'ok' ? 'live' : 'unavailable');
        }
        return;
      }
      if (msg.topic === dbTopic && msg.event === 'postgres_changes') {
        onChange(msg.payload?.data || null);
        return;
      }
      if (msg.topic === presenceTopic && msg.event === 'presence_state') {
        presenceState = msg.payload && typeof msg.payload === 'object'
          ? msg.payload : {};
        onPresence(presenceEntries(presenceState));
        return;
      }
      if (msg.topic === presenceTopic && msg.event === 'presence_diff') {
        presenceState = applyPresenceDiff(presenceState, msg.payload);
        onPresence(presenceEntries(presenceState));
      }
    });

    const onDead = () => {
      clearInterval(heartbeatTimer);
      clearInterval(tokenTimer);
      if (!closed) {
        onStatus('unavailable');
        scheduleReconnect();
      }
    };
    ws.addEventListener('error', () => {
      try { ws.close(); } catch { /* already closed */ }
    });
    ws.addEventListener('close', onDead);
  }

  function scheduleReconnect() {
    if (closed || reconnectTimer) return;
    attempt += 1;
    const delay = Math.min(30000, 2000 * attempt);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      start();
    }, delay);
  }

  start();
  return function close() {
    closed = true;
    clearInterval(heartbeatTimer);
    clearInterval(tokenTimer);
    clearTimeout(reconnectTimer);
    if (ws) {
      send(presenceTopic, 'phx_leave', {}, presenceJoinRef);
      send(dbTopic, 'phx_leave', {}, dbJoinRef);
      try { ws.close(); } catch { /* ignore */ }
      ws = null;
    }
  };
}

// ---------------------------------------------------------------------------
// List view (#/live). Profile editing lives in the sidebar Account
// section (app.js profile dialog), not on this page.
// ---------------------------------------------------------------------------

export function liveSetsView(ctx) {
  const client = createLiveSetClient(ctx);
  const myId = String(ctx.account.userId() || '');
  const accountStillMine = () =>
    Boolean(myId) && String(ctx.account.userId() || '') === myId;
  const wrap = h('div', { class: 'view live-view' });
  const statusEl = h('p', { class: 'hint live-status', 'aria-live': 'polite' },
    'Loading live sets…');
  const listEl = h('div', { class: 'song-list live-list' });
  // Latest band list from load(), in memory only (never cached) —
  // the create dialog's member picker seeds from it, then refreshes.
  let latestBand = [];
  // Sets load() last showed. The create dialog snapshots their ids
  // before creating, so a lost create response can be matched to a
  // NEW same-name set instead of creating a duplicate on retry.
  let latestSets = [];

  async function openCreateDialog() {
    const nameInput = h('input', {
      class: 'field-input', type: 'text', dir: 'auto',
      placeholder: 'e.g. Sunday morning',
      'aria-label': 'New live set name',
    });
    const pickerEl = h('div', { class: 'live-member-picker' });
    const errorEl = h('p', {
      class: 'form-error live-create-error', role: 'alert', 'aria-live': 'polite',
    });
    const checkboxes = new Map(); // userId -> checkbox input
    // Once the set exists, Create never creates a second one: a
    // retry only re-adds the members whose add failed.
    let createdSet = null;
    let pendingIds = [];
    let busy = false;
    const checkedIds = () =>
      [...checkboxes.entries()].filter(([, box]) => box.checked).map(([id]) => id);

    const renderPicker = (band, note = '') => {
      const keepChecked = new Set(checkedIds());
      checkboxes.clear();
      const candidates = bandPickerCandidates(band, myId);
      pickerEl.replaceChildren(
        h('span', { class: 'field-label' }, 'Add members'),
        candidates.length
          ? h('p', { class: 'hint live-picker-hint' },
              'Tick who is in this set — they can see and edit it straight away.')
          : h('p', { class: 'hint live-picker-hint' },
              note || 'No other band accounts yet — you can add people later from inside the set.'),
        ...candidates.map((person) => {
          const box = h('input', {
            type: 'checkbox', class: 'live-member-checkbox',
            'aria-label': `Add ${personLabel(person)}`,
          });
          box.checked = keepChecked.has(String(person.id));
          checkboxes.set(String(person.id), box);
          return h('label', { class: 'live-member-pick' },
            box,
            avatarEl(person),
            h('span', { class: 'live-member-pick-text' },
              h('span', { class: 'live-member-name', dir: 'auto' },
                personLabel(person)),
              person.display_name && person.email
                ? h('span', { class: 'hint live-member-pick-email' }, person.email)
                : null));
        }),
      );
    };
    renderPicker(latestBand,
      latestBand.length ? '' : 'Loading band members…');
    // Fresh picker source in case someone just signed up; a failure
    // keeps whatever load() already fetched (creating alone and
    // adding people later always works).
    client.listBand().then((fresh) => {
      if (!accountStillMine() || !Array.isArray(fresh)) return;
      if (fresh.length) latestBand = fresh;
      if (!createdSet) renderPicker(latestBand);
    }).catch(() => {
      if (!createdSet && !bandPickerCandidates(latestBand, myId).length) {
        renderPicker([], 'Could not load band members — create the set and add people from inside it.');
      }
    });

    const setControlsDisabled = (disabled) => {
      nameInput.disabled = disabled || Boolean(createdSet);
      for (const box of checkboxes.values()) box.disabled = disabled || Boolean(createdSet);
      // Create AND Cancel are disabled while a create/add is in
      // flight: no double-submit, and no closing the dialog out
      // from under a request whose result still has to land here.
      const buttons = body.closest('.modal')
        ?.querySelectorAll('.modal-actions .btn') || [];
      for (const button of buttons) button.disabled = disabled;
    };

    const body = h('div', { class: 'live-create-dialog' },
      field('Live set name', nameInput),
      pickerEl,
      errorEl);
    nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        body.closest('.modal')?.querySelector('.btn-primary')?.click();
      }
    });

    await openModal({
      title: 'New live set',
      body,
      // Non-dismissible: Escape/backdrop must not silently drop
      // this dialog once a set may exist (createdSet, or a create
      // still in flight) — that path skipped the created notice +
      // list reload. The explicit Cancel button is the way out.
      dismissible: false,
      actions: [
        {
          label: 'Cancel', kind: 'ghost',
          onClick: (close) => {
            if (busy) return false;
            if (createdSet) {
              statusEl.textContent =
                `Created “${createdSet.name || 'live set'}” — add members from inside the set.`;
              load({ quiet: true });
            }
            close(null);
          },
        },
        {
          label: 'Create', kind: 'primary',
          onClick: async (close) => {
            if (busy) return false;
            const name = nameInput.value.trim();
            if (!createdSet && !name) {
              errorEl.textContent = 'Give the live set a name first.';
              nameInput.focus();
              return false;
            }
            busy = true;
            setControlsDisabled(true);
            errorEl.textContent = createdSet ? 'Adding members…' : 'Creating…';
            try {
              let failed;
              let recoveredNote = '';
              if (!createdSet) {
                // Snapshot what existed before this attempt: if the
                // create response is lost, recovery reloads the
                // list and adopts a new same-name set of mine
                // rather than letting a retry create a duplicate.
                const attemptStartedAt = Date.now();
                const knownIds = latestSets.map((set) => set.id);
                const result = await createLiveSetWithMembers(
                  client, name, checkedIds(), {
                    recoverCreatedSet: async () => {
                      const sets = await client.listSets();
                      if (!accountStillMine()) return null;
                      latestSets = Array.isArray(sets) ? sets : [];
                      // Surface whatever now exists in the list
                      // behind the dialog, match or not.
                      load({ quiet: true });
                      return findRecentOwnSet(latestSets, {
                        name,
                        ownerId: myId,
                        sinceMs: attemptStartedAt,
                        knownIds,
                      });
                    },
                  });
                createdSet = result.set;
                failed = result.failed;
                if (result.recovered) {
                  recoveredNote =
                    `“${createdSet.name || name}” was already created — ` +
                    'using that set instead of making a duplicate. ';
                }
              } else {
                failed = (await addLiveSetMembers(
                  client, createdSet.id, pendingIds)).failed;
              }
              if (!accountStillMine()) {
                close(null);
                return false;
              }
              if (failed.length) {
                pendingIds = failed.map((f) => f.user_id);
                errorEl.textContent = recoveredNote +
                  `Set created, but ${failed.length} member${failed.length === 1 ? '' : 's'} ` +
                  'could not be added. Tap Retry to try again, or Cancel and add them from inside the set.';
                const primary = body.closest('.modal')?.querySelector('.btn-primary');
                if (primary) primary.textContent = 'Retry adding';
                return false;
              }
              close(null);
              ctx.navigate(`#/live/${encodeURIComponent(createdSet.id)}`);
              return false;
            } catch (err) {
              errorEl.textContent = errorText(err, 'Could not create live set');
              if (!createdSet && isAmbiguousCreateError(err)) {
                // Recovery already looked and found no match (or the
                // lookup itself failed): refresh the list behind
                // the dialog and say so, so a retry is a choice,
                // not a blind duplicate.
                load({ quiet: true });
                errorEl.textContent +=
                  ' The list has been refreshed — check it before retrying, in case the set was created.';
              }
              return false;
            } finally {
              busy = false;
              setControlsDisabled(false);
            }
          },
        },
      ],
    });
  }

  const createBtn = h('button', {
    type: 'button', class: 'btn btn-primary',
    onclick: () => { openCreateDialog(); },
  }, '+ New live set');

  wrap.append(
    h('h1', { class: 'view-title' }, 'Live Set'),
    h('p', { class: 'hint' },
      'One set list for the whole band — every member can add songs, ' +
      'change keys and reorder, and everyone sees it update live. ' +
      'The owner manages who is in the set.'),
    h('div', { class: 'live-create-row' }, createBtn),
    statusEl,
    listEl,
  );

  const renderList = (sets, band, readOnly) => {
    const profileById = new Map((band || []).map((p) => [String(p.id), p]));
    listEl.replaceChildren(...sets.map((set) => {
      const owner = profileById.get(String(set.owner_id));
      const mine = String(set.owner_id) === myId;
      return h('a', {
        class: 'song-card live-set-card',
        href: `#/live/${encodeURIComponent(set.id)}`,
      },
        h('span', { class: 'song-card-main' },
          h('span', { class: 'song-card-title', dir: 'auto' },
            set.name || '(untitled live set)'),
          h('span', { class: 'song-card-sub' },
            [
              mine ? 'You own this set' : `Owner: ${personLabel(owner)}`,
              set.updated_at ? `updated ${fmtWhen(set.updated_at)}` : null,
              readOnly ? 'offline copy — read-only' : null,
            ].filter(Boolean).join(' · '))),
        h('span', { class: 'song-card-meta' }, '›'),
      );
    }));
    if (!sets.length) {
      listEl.append(h('p', { class: 'empty-note' },
        'No live sets yet — tap + New live set to create one.'));
    }
  };

  let loading = false;
  async function load({ quiet = false } = {}) {
    if (loading) return;
    loading = true;
    // Only the latest list request may apply, and only while the
    // account that started it is still signed in — a sign-out /
    // account change mid-fetch must not render or re-cache this
    // account's sets (purgeLiveSetCaches already removed them).
    const token = liveRequests.begin(LIST_REQUEST_KEY);
    const stillCurrent = () =>
      liveRequests.isLatest(LIST_REQUEST_KEY, token) && accountStillMine();
    try {
      const [sets, band] = await Promise.all([
        client.listSets(),
        client.listBand().catch(() => []),
      ]);
      if (!stillCurrent()) return;
      latestSets = Array.isArray(sets) ? sets : [];
      if (Array.isArray(band) && band.length) latestBand = band;
      // Cache the sets under THIS account's key only; the band list
      // (names + emails) stays in memory and is never cached.
      cacheWrite(liveListCacheKey(myId), {
        savedAt: new Date().toISOString(),
        sets: cacheableLiveList(sets),
      });
      // Quiet polls only refresh the list — never clobber a create
      // status message the user is reading.
      if (!quiet) {
        statusEl.textContent = sets.length
          ? `${sets.length} live set${sets.length === 1 ? '' : 's'}`
          : '';
      }
      renderList(sets, band, false);
    } catch (err) {
      if (!stillCurrent()) return;
      const cached = cacheRead(liveListCacheKey(myId));
      const cachedSets = cacheableLiveList(cached?.sets);
      latestSets = cachedSets;
      if (cachedSets.length) {
        statusEl.textContent =
          `Offline — showing your last saved list from ${fmtWhen(cached.savedAt)} (read-only).`;
        // No band from cache, ever: owner names resolve online only.
        renderList(cachedSets, [], true);
      } else {
        statusEl.textContent = errorText(err, 'Could not load live sets');
        renderList([], [], false);
      }
    } finally {
      loading = false;
    }
  }
  load();
  // Keep the list fresh (e.g. someone adds you to a set).
  whileMounted(wrap, 5000, () => {
    if (document.visibilityState === 'visible' && navigator.onLine) load({ quiet: true });
  });
  return wrap;
}

// ---------------------------------------------------------------------------
// Detail view (#/live/:id)
// ---------------------------------------------------------------------------

export function liveSetDetailView(ctx, setId) {
  const client = createLiveSetClient(ctx);
  const myId = String(ctx.account.userId() || '');
  const wrap = h('div', { class: 'view live-detail-view' });
  const titleEl = h('h1', { class: 'view-title live-title', dir: 'auto' }, 'Live Set');
  const presenceEl = h('div', { class: 'live-presence', 'aria-live': 'polite' });
  const statusEl = h('p', { class: 'hint live-status', 'aria-live': 'polite' },
    'Loading…');
  const actionsEl = h('div', { class: 'live-actions' });
  const membersEl = h('section', { class: 'live-members' });
  const itemsEl = h('div', { class: 'song-list live-items' });
  wrap.append(
    h('div', { class: 'song-topbar' },
      h('a', { class: 'btn btn-small btn-ghost back-link', href: '#/live' },
        '‹ Live Sets')),
    titleEl,
    presenceEl,
    statusEl,
    actionsEl,
    itemsEl,
    membersEl,
  );

  let snapshot = null; // last applied server snapshot (version-guarded)
  // Viewing presence: heartbeat rows are the source of truth;
  // realtime entries only fill in people with no heartbeat row.
  let heartbeatRows = [];
  let realtimePresence = [];
  let serverOffsetMs = 0; // server clock minus device clock
  let heartbeatTimer = null;
  let presencePollTimer = null;
  let heartbeatInFlight = false;
  let presencePollInFlight = false;
  let presenceToken = 0;
  let readOnly = false; // offline snapshot on screen
  let gone = false; // set deleted / membership removed (server said so)
  let busy = false;
  let dragging = false; // a row drag is in flight (defer re-renders)
  let pendingRefetch = false; // refetch asked for mid-drag
  let membersOpen = false; // members dropdown survives re-renders
  let viewingTipId = null; // tapped Viewing icon showing its name
  let closeRealtime = null;
  let refetchTimer = null;

  const isOwner = () =>
    Boolean(snapshot && String(snapshot.set.owner_id) === myId);
  // This view belongs to the account that opened it. After sign-out
  // or an account change it must not fetch, render, cache or
  // navigate as that account (app.js also purges + re-renders).
  const accountStillMine = () =>
    Boolean(myId) && String(ctx.account.userId() || '') === myId;
  const songById = (id) =>
    (ctx.library?.songs || []).find((s) => String(s.id) === String(id));

  function setStatus(text) {
    statusEl.textContent = text;
  }

  function selfPerson() {
    const me = (snapshot?.members || [])
      .find((m) => String(m.user_id) === myId) || {};
    const profile = ctx.account.state.profile || {};
    return {
      user_id: myId,
      display_name: me.display_name || profile.display_name || '',
      email: me.email || profile.email || '',
      avatar_url: me.avatar_url || profile.avatar_url || '',
    };
  }

  // "Live" for my own Viewing icon: set loaded, online, editable.
  const viewingLive = () =>
    Boolean(snapshot && !readOnly && !gone && navigator.onLine &&
      accountStillMine());

  function renderPresence() {
    if (!snapshot || gone) {
      presenceEl.replaceChildren();
      return;
    }
    const entries = mergeViewing({
      heartbeatRows: enrichPresenceRows(heartbeatRows, [
        ...(snapshot.members || []),
        ...(snapshot.band || []),
      ]),
      realtimeEntries: enrichPresenceRows(
        realtimePresence.map((e) => ({ user_id: e.user_id, last_seen: null })),
        [...(snapshot.members || []), ...(snapshot.band || [])],
      ).map((row) => ({
        user_id: row.user_id, name: row.display_name,
        avatar_url: row.avatar_url,
      })),
      knownIds: [...(snapshot.members || []).map((m) => m.user_id), snapshot.set.owner_id],
      self: selfPerson(),
      selfLive: viewingLive(),
      now: Date.now() + serverOffsetMs,
    });
    // Icons only (Andrew): names appear in a tooltip above the
    // icon when tapped, never beside the row. NOTE: build the
    // child list and filter it — passing a conditional null
    // straight to replaceChildren/append renders literal "null"
    // text (only the h() helper skips null children).
    if (viewingTipId &&
        !entries.some((person) => String(person.user_id) === viewingTipId)) {
      viewingTipId = null;
    }
    presenceEl.replaceChildren(...[
      h('span', { class: 'live-presence-label' }, 'Viewing'),
      entries.length
        ? h('span', { class: 'live-presence-avatars' },
            ...entries.map((person) => {
              const label =
                `${personLabel(person)}${person.is_self ? ' (you)' : ''}`;
              const open = viewingTipId === String(person.user_id);
              return h('button', {
                type: 'button',
                class: 'live-viewing-btn',
                'aria-label': `Viewing: ${label}${person.state === 'live' ? ', live now' : ''}`,
                'aria-expanded': open ? 'true' : 'false',
                onclick: (event) => {
                  event.stopPropagation();
                  viewingTipId = open ? null : String(person.user_id);
                  renderPresence();
                },
              },
                avatarEl(person,
                  `live-avatar live-viewing-avatar live-viewing-${person.state}`),
                open
                  ? h('span', {
                      class: 'live-viewing-tip', dir: 'auto', role: 'tooltip',
                    }, label)
                  : null);
            }))
        : h('span', { class: 'hint live-presence-names' }, 'No one recently'),
    ].filter(Boolean));
  }

  async function sendHeartbeat() {
    if (heartbeatInFlight || !viewingLive() || !wrap.isConnected ||
        document.visibilityState !== 'visible') {
      return;
    }
    heartbeatInFlight = true;
    try {
      const row = await client.heartbeatPresence(setId, myId);
      if (!accountStillMine() || gone) return;
      const serverSeen = Date.parse(String(row?.last_seen || ''));
      if (Number.isFinite(serverSeen)) {
        const offset = serverSeen - Date.now();
        // Trust a sane offset (device clocks can be minutes out);
        // ignore anything absurd rather than skewing everyone.
        if (Math.abs(offset) < 12 * 60 * 60 * 1000) serverOffsetMs = offset;
      }
      // Reflect my own row immediately; the 5s poll confirms it.
      const mine = {
        set_id: setId,
        user_id: myId,
        last_seen: row?.last_seen ||
          new Date(Date.now() + serverOffsetMs).toISOString(),
      };
      heartbeatRows = [
        mine,
        ...heartbeatRows.filter((r) => String(r.user_id) !== myId),
      ];
      renderPresence();
    } catch {
      // Heartbeat table not applied yet, or a transient failure:
      // realtime presence + my own icon carry the row, and the
      // next 10s tick retries. No "unavailable" message.
    } finally {
      heartbeatInFlight = false;
    }
  }

  async function pollPresence() {
    if (presencePollInFlight || !snapshot || gone || !wrap.isConnected ||
        !accountStillMine() || document.visibilityState !== 'visible' ||
        !navigator.onLine) {
      return;
    }
    presencePollInFlight = true;
    const token = ++presenceToken;
    try {
      const rows = await client.listPresence(setId);
      if (token !== presenceToken || !accountStillMine() || gone) return;
      heartbeatRows = rows;
      renderPresence();
    } catch {
      // Keep the last rows: they age green -> grey -> gone on the
      // re-render below instead of vanishing on one failed poll.
      if (token === presenceToken) renderPresence();
    } finally {
      presencePollInFlight = false;
    }
  }

  function startPresence() {
    if (heartbeatTimer || presencePollTimer || gone) return;
    sendHeartbeat();
    pollPresence();
    heartbeatTimer = setInterval(sendHeartbeat, 10000);
    presencePollTimer = setInterval(() => {
      renderPresence(); // age rings even between successful polls
      pollPresence();
    }, 5000);
  }

  function stopPresence() {
    clearInterval(heartbeatTimer);
    clearInterval(presencePollTimer);
    heartbeatTimer = null;
    presencePollTimer = null;
    presenceToken += 1; // in-flight poll must not render after leave
  }

  function keyStepper(item, song) {
    const transpose = normalizeTranspose(item.transpose_offset);
    const playingKey = currentKeyOf(song, transpose);
    const offsetLabel = transpose === 0
      ? 'Original'
      : (transpose > 0 ? `+${transpose}` : `${transpose}`);
    const step = (delta) => () => mutate(async () => {
      await client.updateItem(item.id, {
        transpose_offset: nextTranspose(item.transpose_offset, delta),
      });
    });
    return h('span', {
      class: 'playlist-key-pill live-key-pill', role: 'group',
      'aria-label': `Playing key ${spokenKey(playingKey)}, ${offsetLabel}`,
    },
      h('button', {
        type: 'button', class: 'key-pill-arrow', disabled: readOnly,
        'aria-label': 'Lower key', title: 'Lower key', onclick: step(-1),
      }, '‹'),
      h('button', {
        type: 'button', class: 'key-pill-value', disabled: readOnly,
        title: 'Tap to reset to original key',
        'aria-label': `Playing key ${spokenKey(playingKey)}, ${transpose === 0 ? 'original key' : `${offsetLabel} semitone${Math.abs(transpose) === 1 ? '' : 's'}`}. Tap to reset to original key ${spokenKey(normalizeKey(song.originalKey || 'C'))}`,
        onclick: () => {
          if (transpose) {
            mutate(() => client.updateItem(item.id, { transpose_offset: 0 }));
          }
        },
      },
        h('span', { class: 'key-pill-name' }, playingKey),
        h('span', { class: 'key-pill-sub' }, offsetLabel)),
      h('button', {
        type: 'button', class: 'key-pill-arrow', disabled: readOnly,
        'aria-label': 'Raise key', title: 'Raise key', onclick: step(1),
      }, '›'),
    );
  }

  // Song note editing: tapping the amber note strip edits it;
  // adding a first note lives in the ⋮ menu (Add song note), so
  // the row itself stays exactly the private-playlist row.
  async function editItemNote(item) {
    if (readOnly || gone) return;
    const note = await promptText({
      title: 'Song note',
      label: 'Note (shown under the title for everyone)',
      value: item.note || '',
      multiline: true,
    });
    if (note === null) return;
    mutate(() => client.updateItem(item.id, {
      note: note.trim() ? note.trim() : null,
    }));
  }

  async function addNoteDialog() {
    if (readOnly || gone || !snapshot) return;
    const items = sortItems(snapshot.items);
    if (!items.length) {
      setStatus('Add a song first, then add a note to it.');
      return;
    }
    let closeModal = () => {};
    const list = h('div', { class: 'picker-list' },
      ...items.map((item, index) => {
        const song = songById(item.song_id);
        return h('button', {
          type: 'button', class: 'picker-item',
          onclick: () => {
            closeModal(null);
            editItemNote(item);
          },
        },
          h('span', { class: 'picker-item-title', dir: 'auto' },
            `${index + 1}. ${song?.title || '(song no longer in library)'}`),
          item.note
            ? h('span', { class: 'hint picker-item-meta' }, 'Has note')
            : null);
      }));
    await openModal({
      title: 'Add song note',
      body: h('div', {},
        h('p', { class: 'hint' }, 'Pick the song the note belongs to:'),
        list),
      actions: [{ label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) }],
      onOpen: (close) => { closeModal = close; },
    });
  }

  // Drag/keyboard reorder commit: optimistic local order (so the
  // row lands where it was dropped, like a private playlist), then
  // the version-checked reorder RPC. A version conflict (someone
  // else edited mid-drag) refreshes to server truth via the
  // refetch; any other failure rolls the optimistic order back
  // first. The snapshot version never changes locally, so the
  // version guard in applySnapshot still decides what applies.
  function reorderItems(from, to) {
    if (busy || readOnly || gone || !snapshot || !accountStillMine()) {
      return false; // drag visuals already snapped back on cleanup
    }
    const items = sortItems(snapshot.items);
    const ids = reorderedIds(items, from, to);
    if (!ids) return false;
    const previous = snapshot.items;
    const version = snapshot.set.version;
    const byId = new Map(items.map((item) => [String(item.id), item]));
    busy = true;
    snapshot = {
      ...snapshot,
      items: ids.map((id, i) => ({ ...byId.get(String(id)), position: i })),
    };
    renderItems();
    setStatus('Saving…');
    (async () => {
      try {
        await client.reorder(setId, version, ids);
        setStatus('');
      } catch (err) {
        // Roll back only if nothing newer has applied meanwhile;
        // a newer snapshot is server truth and must not be undone.
        if (snapshot && Number(snapshot.set.version) === Number(version)) {
          snapshot = { ...snapshot, items: previous };
          renderItems();
        }
        setStatus(errorText(err, 'Could not save that change'));
      } finally {
        busy = false;
        pendingRefetch = false;
        await refetch({ quiet: true });
      }
    })();
    return true;
  }

  function onDragStateChange(active) {
    dragging = active;
    if (!active && pendingRefetch) {
      // Let a committing drop start its reorder first (busy then
      // owns the refresh); a cancelled drag just catches up.
      setTimeout(() => {
        if (pendingRefetch && !busy && !dragging) {
          pendingRefetch = false;
          refetch({ quiet: true });
        }
      }, 0);
    }
  }

  // Rows match private playlist rows exactly:
  // [✕] [‹ key Original/+N ›] [number + title] [⠿ drag handle],
  // with the song's note (when it has one) as an amber strip
  // under the row, like a private playlist note row. No ↑/↓.
  function renderItems() {
    const items = snapshot ? sortItems(snapshot.items) : [];
    if (!items.length) {
      itemsEl.replaceChildren(h('p', { class: 'empty-note' },
        readOnly
          ? 'This offline copy has no songs.'
          : 'No songs yet — tap + Add song. Anyone in the set can add.'));
      return;
    }
    itemsEl.replaceChildren(...items.map((item, index) => {
      const song = songById(item.song_id);
      const transpose = normalizeTranspose(item.transpose_offset);
      const dir = song ? songDirection(song) : 'ltr';
      const titleNode = song
        ? h('a', {
            class: 'song-card-main playlist-item-link tap-strip',
            href: `#/song/${encodeURIComponent(song.id)}?ls=${encodeURIComponent(setId)}&i=${index}` +
              (ctx.showChords === false ? '' : `&t=${transpose}`),
            onclick: () => rememberLiveSongContext(snapshot),
            dir,
            lang: dir === 'rtl' ? 'ar' : 'en',
            'aria-label': `Open song: ${song.title || '(untitled)'}`,
          },
            h('span', { class: 'playlist-index', 'aria-hidden': 'true' },
              String(index + 1)),
            h('span', { class: 'tap-strip-text' },
              h('span', { class: 'song-card-title', dir: 'auto' },
                song.title || '(untitled)')))
        : h('span', { class: 'song-card-main playlist-item-title' },
            h('span', { class: 'song-card-title' },
              '(song no longer in library)'));
      return h('div', { class: 'song-card playlist-item live-item' },
        h('button', {
          type: 'button',
          class: 'playlist-remove-btn',
          disabled: readOnly,
          'aria-label': 'Remove from live set',
          title: 'Remove from live set',
          onclick: async () => {
            const ok = await confirmDialog({
              title: 'Remove song?',
              message: `Remove «${song?.title || 'this song'}» from “${snapshot.set.name}” for everyone?`,
              confirmLabel: 'Remove',
              danger: true,
            });
            if (ok) mutate(() => client.deleteItem(item.id));
          },
        }, '✕'),
        song && ctx.showChords !== false ? keyStepper(item, song) : null,
        titleNode,
        dragHandle({
          index,
          count: items.length,
          disabled: readOnly,
          onMove: reorderItems,
          onDragStateChange,
        }),
        item.note
          ? h('button', {
              type: 'button',
              class: 'playlist-note-btn live-note-btn',
              dir: 'auto',
              disabled: readOnly,
              'aria-label': 'Edit note',
              title: 'Tap to edit note',
              onclick: () => editItemNote(item),
            },
              playlistNoteIcon(),
              h('span', { class: 'playlist-note-text', dir: 'auto' },
                item.note))
          : null,
      );
    }));
  }

  // Collapsible "Members in this set (N)" dropdown (native
  // details/summary: keyboard + RTL friendly, no JS menu). The
  // Viewing row above the songs stays always visible; this list
  // only expands on tap. Open state survives snapshot re-renders.
  function renderMembers() {
    const members = snapshot?.members || [];
    const details = h('details', {
      class: 'live-members-dropdown',
      open: membersOpen ? true : undefined,
    });
    details.addEventListener('toggle', () => {
      membersOpen = details.open;
    });
    details.append(...[
      h('summary', { class: 'live-members-summary' },
        `Members in this set (${members.length})`),
      h('div', { class: 'live-member-list' },
        ...members.map((member) => {
          const isMe = String(member.user_id) === myId;
          const owner = String(member.user_id) === String(snapshot.set.owner_id);
          return h('div', { class: 'live-member-row' },
            avatarEl(member),
            h('span', { class: 'live-member-name', dir: 'auto' },
              personLabel(member)),
            h('span', { class: 'badge badge-role' },
              owner ? 'Owner' : 'Member'),
            isMe ? h('span', { class: 'hint' }, 'you') : null,
            isOwner() && !isMe && !readOnly
              ? h('button', {
                  type: 'button', class: 'btn btn-small btn-ghost',
                  'aria-label': `Remove ${personLabel(member)} from this set`,
                  onclick: async () => {
                    const ok = await confirmDialog({
                      title: 'Remove member?',
                      message: `Remove ${personLabel(member)} from “${snapshot.set.name}”? They will no longer see or edit this set.`,
                      confirmLabel: 'Remove',
                      danger: true,
                    });
                    if (ok) {
                      mutate(() => client.removeMember(setId, member.user_id));
                    }
                  },
                }, 'Remove')
              : null,
          );
        })),
      isOwner() && !readOnly
        ? h('p', { class: 'hint' },
            'Only you can add or remove people. Everyone in the set can edit the songs.')
        : null,
    ].filter(Boolean));
    membersEl.replaceChildren(details);
  }

  async function renameDialog() {
    if (readOnly) { setStatus('Offline — read-only. Changes need a connection.'); return; }
    if (gone || !isOwner()) return;
    const name = await promptText({
      title: 'Rename live set',
      label: 'Live set name',
      value: snapshot.set.name,
    });
    if (name && name.trim() && name.trim() !== snapshot.set.name) {
      mutate(() => client.renameSet(setId, name.trim()));
    }
  }

  async function deleteSetDialog() {
    if (readOnly) { setStatus('Offline — read-only. Changes need a connection.'); return; }
    if (gone || !isOwner()) return;
    const ok = await confirmDialog({
      title: 'Delete live set?',
      message: `Delete “${snapshot.set.name}” for everyone? The songs stay in the library.`,
      confirmLabel: 'Delete live set',
      danger: true,
    });
    if (!ok || busy) return;
    busy = true;
    try {
      await client.deleteSet(setId);
      cacheClear(liveSnapshotCacheKey(myId, setId));
      stopPresence();
      if (closeRealtime) closeRealtime();
      if (accountStillMine()) ctx.navigate('#/live');
    } catch (err) {
      setStatus(errorText(err, 'Could not delete live set'));
    } finally {
      busy = false;
    }
  }

  async function leaveSetDialog() {
    if (readOnly) { setStatus('Offline — read-only. Changes need a connection.'); return; }
    if (gone || isOwner()) return;
    const ok = await confirmDialog({
      title: 'Leave live set?',
      message: `Leave “${snapshot.set.name}”? The owner can add you back.`,
      confirmLabel: 'Leave',
      danger: true,
    });
    if (!ok || busy) return;
    busy = true;
    try {
      await client.removeMember(setId, myId);
      cacheClear(liveSnapshotCacheKey(myId, setId));
      stopPresence();
      if (closeRealtime) closeRealtime();
      if (accountStillMine()) ctx.navigate('#/live');
    } catch (err) {
      setStatus(errorText(err, 'Could not leave live set'));
    } finally {
      busy = false;
    }
  }

  // One visible action (+ Add song); everything else lives in the
  // ⋮ overflow, same pattern as the song header. Owner: Add
  // member / Add song note / Rename / Delete set. Member: Add
  // song note / Leave set.
  function renderActions() {
    if (!snapshot || gone) {
      actionsEl.replaceChildren();
      return;
    }
    const menuItems = isOwner()
      ? [
          { label: 'Add member', onClick: addMemberDialog },
          { label: 'Add song note', onClick: addNoteDialog },
          { label: 'Rename', onClick: renameDialog },
          { label: 'Delete set', danger: true, onClick: deleteSetDialog },
        ]
      : [
          { label: 'Add song note', onClick: addNoteDialog },
          { label: 'Leave set', danger: true, onClick: leaveSetDialog },
        ];
    actionsEl.replaceChildren(
      h('button', {
        type: 'button', class: 'btn btn-primary', disabled: readOnly,
        onclick: addSongDialog,
      }, '+ Add song'),
      overflowMenu(menuItems, { ariaLabel: 'Live set actions' }),
    );
  }

  function renderSnapshot() {
    if (!snapshot) return;
    titleEl.textContent = snapshot.set.name || '(untitled live set)';
    renderPresence();
    renderActions();
    renderItems();
    renderMembers();
  }

  function showGone() {
    gone = true;
    stopPresence();
    if (closeRealtime) closeRealtime();
    titleEl.textContent = 'Live Set';
    presenceEl.replaceChildren();
    actionsEl.replaceChildren();
    itemsEl.replaceChildren(h('p', { class: 'empty-note' },
      'This live set is gone, or you are no longer a member.'));
    membersEl.replaceChildren();
    setStatus('');
  }

  function showOfflineCopy() {
    if (!accountStillMine()) return false;
    const cached = cacheRead(liveSnapshotCacheKey(myId, setId));
    // Re-sanitize on read and verify it is this set: the offline
    // screen must never show a band list or member emails, whatever
    // ended up in storage.
    const offline = cacheableLiveSnapshot(cached?.snapshot);
    if (offline && String(offline.set.id) === String(setId)) {
      snapshot = offline;
      readOnly = true;
      renderSnapshot();
      setStatus(
        `Offline — read-only copy saved ${fmtWhen(cached.savedAt)}. ` +
        'Changes need a connection; nothing here will be uploaded.');
      return true;
    }
    return false;
  }

  async function refetch({ quiet = false } = {}) {
    if (gone || !accountStillMine()) return;
    // Never re-render the rows out from under an in-flight drag:
    // remember the ask and catch up when the drag ends (a
    // committing drop reorders against the version it started
    // from, so a mid-drag edit surfaces as a conflict + refresh).
    if (dragging) {
      pendingRefetch = true;
      return;
    }
    // Sequencing: only the latest refetch for this set may apply.
    // Poll, realtime, visibility and post-mutation refetches overlap
    // freely; a superseded one (or one whose account signed out /
    // changed mid-flight, which also invalidates every token via
    // purgeLiveSetCaches) renders and caches nothing.
    const key = snapshotRequestKey(setId);
    const token = liveRequests.begin(key);
    const stillCurrent = () =>
      liveRequests.isLatest(key, token) && accountStillMine();
    try {
      const fresh = await client.fetchSnapshot(setId);
      if (!stillCurrent()) return;
      if (!fresh) {
        // Server answered: set deleted or membership removed. (An
        // absent/older payload inside applySnapshot never does this;
        // only an explicit empty result from the server does.)
        cacheClear(liveSnapshotCacheKey(myId, setId));
        showGone();
        return;
      }
      const applied = applySnapshot(snapshot, fresh);
      const changed = applied !== snapshot;
      snapshot = applied;
      if (readOnly) {
        readOnly = false;
        renderSnapshot();
        setStatus('Back online — live again ✓');
      } else if (changed) {
        renderSnapshot();
        if (!quiet) setStatus('');
      }
      // Cache under THIS account's key, stripped of band/emails.
      // Never overwrite a newer cached copy (another tab may have
      // saved a later version while this fetch was in flight).
      const cacheKey = liveSnapshotCacheKey(myId, setId);
      const existing = cacheRead(cacheKey);
      if (!(Number(existing?.snapshot?.set?.version) >
          Number(applied?.set?.version))) {
        cacheWrite(cacheKey, {
          savedAt: new Date().toISOString(),
          snapshot: cacheableLiveSnapshot(applied),
        });
      }
      ensureRealtime();
      startPresence();
    } catch (err) {
      if (!stillCurrent() || err?.code === 'live_set_superseded') return;
      if (!snapshot) {
        if (!showOfflineCopy()) {
          setStatus(errorText(err, 'Could not load this live set'));
          itemsEl.replaceChildren(h('p', { class: 'empty-note' },
            'Check your connection and try again.'));
        }
      } else if (!navigator.onLine) {
        readOnly = true;
        renderSnapshot();
        setStatus('Offline — read-only. Changes need a connection.');
      }
      // Transient failure with a snapshot on screen: keep showing it;
      // the next poll/realtime bump retries. Never blank the set.
    }
  }

  function scheduleRefetch() {
    if (refetchTimer) return;
    refetchTimer = setTimeout(() => {
      refetchTimer = null;
      refetch({ quiet: true });
    }, 250);
  }

  /** One mutation at a time; always refetch after (win or lose) so
   *  the screen shows server truth, guarded by version. */
  async function mutate(fn, { conflictOk = false } = {}) {
    if (busy || readOnly || gone || !accountStillMine()) return;
    busy = true;
    setStatus('Saving…');
    try {
      await fn();
      setStatus('');
    } catch (err) {
      setStatus(errorText(err, 'Could not save that change'));
      if (!conflictOk && /version_conflict/.test(String(err?.message || ''))) {
        setStatus('Someone else just changed this set — refreshed to the latest.');
      }
    } finally {
      busy = false;
      await refetch({ quiet: true });
    }
  }

  async function addSongDialog() {
    if (readOnly || gone) return;
    const search = h('input', {
      class: 'field-input', type: 'text', dir: 'auto',
      placeholder: 'Search title or lyrics…',
      'aria-label': 'Search songs to add',
    });
    const list = h('div', { class: 'picker-list' });
    let closeModal = () => {};
    const renderList = () => {
      const all = searchSongs(ctx.library?.songs || [], search.value);
      const results = all.slice(0, 30);
      list.replaceChildren(...results.map(({ song }) => {
        const count = (snapshot?.items || [])
          .filter((i) => String(i.song_id) === String(song.id)).length;
        return h('button', {
          type: 'button', class: 'picker-item',
          disabled: count > 0,
          'aria-disabled': count > 0 ? 'true' : undefined,
          onclick: () => {
            closeModal(null);
            mutate(() => addSongToLiveSet(client, {
              setId,
              songId: song.id,
              createdBy: myId,
              items: snapshot?.items || [],
              // Through refetch(), not a bare fetchSnapshot:
              // sequencing + account guards decide what applies.
              refreshItems: async () => {
                await refetch({ quiet: true });
                return snapshot?.items || [];
              },
            }));
          },
        },
          h('span', { class: 'picker-item-title', dir: 'auto' },
            song.title || '(untitled)'),
          count
            ? h('span', { class: 'hint picker-item-meta' },
                '✓ Already in set')
            : ctx.showChords === false || !song.originalKey
              ? null
              : h('span', { class: 'key-chip' },
                  normalizeKey(song.originalKey)),
        );
      }));
      if (!results.length) {
        list.append(h('p', { class: 'hint' }, 'No songs match.'));
      }
      if (all.length > results.length) {
        list.append(h('p', { class: 'hint picker-cap-hint' },
          search.value.trim()
            ? `Showing first ${results.length} of ${all.length} — keep typing to narrow it down`
            : `Showing first ${results.length} — type to search`));
      }
    };
    search.addEventListener('input', renderList);
    renderList();
    await openModal({
      title: `Add song to “${snapshot?.set?.name || 'live set'}”`,
      body: h('div', {}, field('Search', search), list),
      actions: [{ label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) }],
      onOpen: (close) => { closeModal = close; },
    });
  }

  async function addMemberDialog() {
    if (readOnly) { setStatus('Offline — read-only. Changes need a connection.'); return; }
    if (gone || !isOwner()) return;
    const search = h('input', {
      class: 'field-input', type: 'search', dir: 'auto',
      placeholder: 'Search name or email…',
      'aria-label': 'Search band members to add',
    });
    const list = h('div', { class: 'picker-list' });
    let closeModal = () => {};
    let band = snapshot?.band || [];
    const renderList = () => {
      const memberIds = new Set(
        (snapshot?.members || []).map((m) => String(m.user_id)));
      const query = search.value.trim().toLowerCase();
      const candidates = band.filter((person) =>
        !memberIds.has(String(person.id)) &&
        (!query ||
          String(person.display_name || '').toLowerCase().includes(query) ||
          String(person.email || '').toLowerCase().includes(query)));
      list.replaceChildren(...candidates.map((person) =>
        h('button', {
          type: 'button', class: 'picker-item',
          onclick: () => {
            closeModal(null);
            mutate(() => client.addMember(setId, person.id));
          },
        },
          avatarEl(person),
          h('span', { class: 'picker-item-title', dir: 'auto' },
            personLabel(person)),
          person.display_name && person.email
            ? h('span', { class: 'hint picker-item-meta' }, person.email)
            : null,
        )));
      if (!candidates.length) {
        list.append(h('p', { class: 'hint' },
          band.length
            ? 'Everyone with an account is already in this set (or no one matches).'
            : 'No band accounts found yet — they need to sign in once first.'));
      }
    };
    search.addEventListener('input', renderList);
    renderList();
    // Refresh the picker source in case someone just signed up.
    client.listBand().then((fresh) => {
      if (accountStillMine() && Array.isArray(fresh) && fresh.length) {
        band = fresh;
        renderList();
      }
    }).catch(() => { /* keep snapshot band */ });
    await openModal({
      title: 'Add member',
      body: h('div', {},
        h('p', { class: 'hint' },
          'They will be able to see and edit this set straight away.'),
        field('Search', search), list),
      actions: [{ label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) }],
      onOpen: (close) => { closeModal = close; },
    });
  }

  function ensureRealtime() {
    if (closeRealtime || gone || !snapshot || !accountStillMine()) return;
    const me = (snapshot.members || [])
      .find((m) => String(m.user_id) === myId) || {};
    const profile = ctx.account.state.profile || {};
    closeRealtime = connectLiveRealtime(ctx, {
      setId,
      self: {
        id: myId,
        name: me.display_name || profile.display_name || profile.email || '',
        avatar_url: me.avatar_url || profile.avatar_url || '',
      },
      onChange: () => { if (accountStillMine()) scheduleRefetch(); },
      onPresence: (entries) => {
        if (!accountStillMine()) return;
        realtimePresence = entries;
        renderPresence();
      },
      // No status UI: heartbeat presence is the source of truth,
      // so a denied/failed realtime presence channel shows no
      // "unavailable" message — polling carries everything.
      onStatus: () => {},
    });
  }

  // A song edit landed in the library (app.js conditional poll):
  // titles/keys in this set come from ctx.library, which app.js
  // mutated in place — just re-render the items. No view
  // recreation, so presence/realtime are untouched.
  function onLibraryUpdated() {
    if (wrap.isConnected && snapshot && !gone && !dragging) renderItems();
  }
  window.addEventListener('tarneema:library-updated', onLibraryUpdated);

  refetch();

  // Leaving the view: stop every timer, drop the visibility
  // listener, and leave both realtime channels (phx_leave inside
  // close()). My heartbeat row simply ages out for everyone else
  // (green -> grey -> gone); there is no delete-own-row policy.
  let wasConnected = false;
  let cleanedUp = false;
  function cleanupView() {
    if (cleanedUp) return;
    cleanedUp = true;
    window.removeEventListener('tarneema:library-updated', onLibraryUpdated);
    clearInterval(pollTimer);
    clearInterval(cleanupTimer);
    clearTimeout(refetchTimer);
    stopPresence();
    document.removeEventListener('visibilitychange', onVisibility);
    if (closeRealtime) closeRealtime();
  }
  const cleanupTimer = setInterval(() => {
    if (wrap.isConnected) wasConnected = true;
    else if (wasConnected) cleanupView();
  }, 1000);

  // Poll fallback: every 5s while visible, check the version row and
  // refetch the whole set only when it moved (or we have nothing).
  const pollTimer = setInterval(async () => {
    if (!wrap.isConnected) return;
    wasConnected = true;
    if (gone || !accountStillMine() ||
        document.visibilityState !== 'visible' || !navigator.onLine) {
      return;
    }
    if (!snapshot || readOnly) {
      refetch({ quiet: true });
      return;
    }
    // Capture the refetch sequence: if a refetch started (or the
    // account changed) while this version check was in flight, its
    // answer is stale and must not declare the set gone.
    const seqAtStart = liveRequests.current(snapshotRequestKey(setId));
    try {
      const row = await client.getSet(setId);
      if (!accountStillMine() ||
          liveRequests.current(snapshotRequestKey(setId)) !== seqAtStart) {
        return;
      }
      if (!row) {
        cacheClear(liveSnapshotCacheKey(myId, setId));
        showGone();
      } else if (Number(row.version) > Number(snapshot.set.version)) {
        scheduleRefetch();
      }
    } catch {
      /* transient — next poll retries; realtime may still deliver */
    }
  }, 5000);

  // Returning to the tab: catch up immediately (also refreshes
  // member names/avatars, which do not bump the version), and
  // heartbeat + poll presence straight away so my ring is green
  // again without waiting for the next 10s/5s tick. While hidden,
  // heartbeats pause (gated on visibility) and my row ages to
  // grey for everyone else, which is the truth.
  const onVisibility = () => {
    if (document.visibilityState === 'visible' && wrap.isConnected && !gone) {
      wasConnected = true;
      refetch({ quiet: true });
      sendHeartbeat();
      pollPresence();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);

  // Tap anywhere else dismisses the Viewing name tooltip. The
  // listener removes itself once this view leaves the page.
  const onDocumentClick = () => {
    if (!wrap.isConnected) {
      document.removeEventListener('click', onDocumentClick);
      return;
    }
    if (viewingTipId) {
      viewingTipId = null;
      renderPresence();
    }
  };
  document.addEventListener('click', onDocumentClick);

  return wrap;
}

// Song-page return context: when a song is opened from a live set,
// remember the set (name + ordered songs/keys) for this tab session
// so the song page can label its back button with the set name and
// offer Prev/Next within the set. Session-only, never uploaded.
const LIVE_SONG_CTX_KEY = 'tarneema.liveSongCtx';
export function rememberLiveSongContext(snapshot, storage) {
  try {
    const store = storage || sessionStorage;
    if (!snapshot?.set?.id) return;
    store.setItem(LIVE_SONG_CTX_KEY, JSON.stringify({
      setId: String(snapshot.set.id),
      name: snapshot.set.name || 'Live set',
      items: sortItems(snapshot.items).map((item) => ({
        itemId: item.id || null,
        songId: item.song_id,
        transpose: normalizeTranspose(item.transpose_offset),
      })),
    }));
  } catch { /* private mode */ }
}
export function readLiveSongContext(setId, storage) {
  try {
    const store = storage || sessionStorage;
    const raw = store.getItem(LIVE_SONG_CTX_KEY);
    const ctx = raw ? JSON.parse(raw) : null;
    if (!ctx || String(ctx.setId) !== String(setId) || !Array.isArray(ctx.items)) return null;
    return ctx;
  } catch { return null; }
}

/** Update one remembered live-song transpose (after Save key). */
export function updateLiveSongContextTranspose(setId, songId, transpose, storage) {
  try {
    const store = storage || sessionStorage;
    const ctx = readLiveSongContext(setId, store);
    if (!ctx) return false;
    let changed = false;
    for (const entry of ctx.items) {
      if (String(entry.songId) === String(songId)) {
        entry.transpose = normalizeTranspose(transpose);
        changed = true;
      }
    }
    if (changed) store.setItem(LIVE_SONG_CTX_KEY, JSON.stringify(ctx));
    return changed;
  } catch { return false; }
}

/**
 * Save a playing key from the song page back to the live set item.
 * Resolves the item fresh from the server (the remembered context
 * may be stale / the song may have been removed), so a removed
 * song fails loudly instead of writing to a dead row. Any member
 * may do this (RLS member-update). Returns the updated row(s).
 */
export async function saveLiveSetKey(client, setId, songId, transpose) {
  const items = await client.listSetItems(setId);
  const item = (Array.isArray(items) ? items : [])
    .find((row) => String(row.song_id) === String(songId));
  if (!item) {
    const err = new Error('song_not_in_live_set');
    err.code = 'song_not_in_live_set';
    throw err;
  }
  return client.updateItem(item.id, {
    transpose_offset: normalizeTranspose(transpose),
  });
}
