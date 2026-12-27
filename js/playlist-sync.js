// Synced playlists: signed-in playlists mirror to Supabase
// (playlists / playlist_items, RLS own-row); guests stay local-only.
//
// Model: local-first snapshot sync, not an operation log. The device
// mirror (IndexedDB/localStorage via store.js) is always what the UI
// shows. Sync state kept alongside it records, per account:
//   map       local playlist id -> { uuid, userId }  (stable identity)
//   itemMap   playlist uuid -> item key -> item uuid
//   base      playlist uuid -> content key at last successful sync
//   localTimes playlist uuid -> when this device last changed it
//   pending   local changes are waiting for a successful sync
// A sync pulls the account's rows (including tombstones), three-way
// merges local vs remote against `base`, pushes what this device
// changed, applies what other devices changed, and rewrites `base`.
// Offline changes need no queue entries: they differ from `base`, so
// the next successful sync (reconnect / sign-in / app open) replays
// them. `pending` just drives the status line.
//
// Conflict rules (documented for Andrew):
// - One side changed since base: that side wins (push or pull).
// - Both sides changed the same playlist: last-write-wins per
//   playlist (this device's change time vs the row's updated_at).
// - Delete vs edit: delete wins, whichever side deleted. A tombstone
//   (deleted_at) propagates instead of resurrecting.
// - First sign-in: existing local playlists upload. A local playlist
//   whose name + contents exactly match an account playlist is the
//   same playlist (mapped, not duplicated) — signing in on a second
//   device never doubles the set. A name clash with different
//   contents keeps both: the uploading copy gets a " (2)" suffix.
//   Same-name playlists created deliberately later are allowed.
// - Playlists mapped to a different account on this device are never
//   uploaded to the new account; they stay local-only.

import { normalizeTranspose } from './music.js';
import { isPlaylistNote, normalizeLocalPlaylists } from './store.js';

export const PLAYLIST_SYNC_KEY = 'tarneema.playlistSync.v1';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v) => UUID_RE.test(String(v ?? ''));

export function makeUuid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const b = globalThis.crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Stable identity of an item inside its playlist, across devices. */
export function playlistItemKey(item) {
  return isPlaylistNote(item) ? `note:${item.id}` : `song:${item.songId}`;
}

/**
 * Content fingerprint for change detection and first-sign-in dedupe:
 * name + ordered items (song id + playing key, note text). Note ids
 * are excluded so the same setlist typed on two devices dedupes.
 */
export function playlistContentKey(playlist) {
  const items = (playlist?.items || []).map((item) =>
    isPlaylistNote(item)
      ? ['note', String(item.text ?? '').trim()]
      : ['song', String(item.songId), normalizeTranspose(item.transpose ?? 0)]);
  return JSON.stringify([String(playlist?.name ?? '').trim(), items]);
}

const normalizeName = (name) => String(name ?? '').trim().toLowerCase();

/** Remote rows -> local playlist shape. Tombstoned items drop out;
 *  notes take the row uuid as their local id so identity is stable. */
export function remotePlaylistToLocal(row, itemRows) {
  const items = [...(itemRows || [])]
    .filter((r) => r && !r.deleted_at)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((r) => {
      if (r.kind === 'note') {
        return { type: 'note', id: String(r.id), text: String(r.note ?? '').trim() };
      }
      const raw = String(r.song_id ?? '');
      return {
        songId: /^-?\d+$/.test(raw) ? Number(raw) : raw,
        transpose: normalizeTranspose(r.transpose_offset ?? 0),
      };
    })
    .filter((item) => !isPlaylistNote(item) || item.text);
  return normalizeLocalPlaylists([{
    id: `local-${row.id}`,
    name: row.name,
    items,
  }])[0];
}

/** Local playlist -> playlist_items rows with stable item uuids. */
export function localPlaylistToItemRows(playlist, playlistUuid, itemMap, uuidFn = makeUuid) {
  const map = { ...(itemMap || {}) };
  const rows = (playlist.items || []).map((item, position) => {
    const key = playlistItemKey(item);
    if (!isUuid(map[key])) map[key] = isPlaylistNote(item) && isUuid(item.id) ? item.id : uuidFn();
    return isPlaylistNote(item)
      ? {
          id: map[key], playlist_id: playlistUuid, position, kind: 'note',
          song_id: null, transpose_offset: 0, note: item.text, deleted_at: null,
        }
      : {
          id: map[key], playlist_id: playlistUuid, position, kind: 'song',
          song_id: String(item.songId),
          transpose_offset: normalizeTranspose(item.transpose ?? 0),
          note: null, deleted_at: null,
        };
  });
  // Forget mappings for items that no longer exist.
  const live = new Set((playlist.items || []).map(playlistItemKey));
  for (const key of Object.keys(map)) if (!live.has(key)) delete map[key];
  return { rows, itemMap: map };
}

export function emptySyncState() {
  return { map: {}, itemMap: {}, base: {}, localTimes: {}, pending: false, lastSyncAt: null };
}

export function parseSyncState(raw) {
  try {
    const s = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!s || typeof s !== 'object') return emptySyncState();
    return {
      map: s.map && typeof s.map === 'object' ? s.map : {},
      itemMap: s.itemMap && typeof s.itemMap === 'object' ? s.itemMap : {},
      base: s.base && typeof s.base === 'object' ? s.base : {},
      localTimes: s.localTimes && typeof s.localTimes === 'object' ? s.localTimes : {},
      pending: s.pending === true,
      lastSyncAt: s.lastSyncAt || null,
    };
  } catch {
    return emptySyncState();
  }
}

export function syncStatusLabel(status) {
  switch (status) {
    case 'syncing': return 'Syncing…';
    case 'offline': return 'Offline — will sync';
    case 'error': return 'Sync unavailable — will retry';
    case 'synced': return 'Synced';
    default: return '';
  }
}

/**
 * deps: account (rest(path,opts), state, userId()), storage,
 * getLocal() -> playlists, setLocal(playlists) (persist + render),
 * isOnline(), now(), uuidFn, onStatus(status), debounceMs.
 */
export function createPlaylistSync(deps) {
  const storage = deps.storage || globalThis.localStorage;
  const now = deps.now || (() => Date.now());
  const uuidFn = deps.uuidFn || makeUuid;
  const isOnline = deps.isOnline || (() => globalThis.navigator?.onLine !== false);
  let state = emptySyncState();
  try { state = parseSyncState(storage.getItem(PLAYLIST_SYNC_KEY)); } catch { /* fresh */ }
  let status = 'guest';
  let running = false;
  let rerun = false;
  let timer = null;
  let applyingRemote = false;

  function saveState() {
    try { storage.setItem(PLAYLIST_SYNC_KEY, JSON.stringify(state)); } catch { /* mirror still safe */ }
  }
  function setStatus(next) {
    if (status === next) return;
    status = next;
    try { deps.onStatus?.(status); } catch { /* UI only */ }
  }
  const userId = () => deps.account?.userId?.() || null;
  const signedIn = () => deps.account?.state?.status === 'signed-in' && !!userId();

  /** Record local change times (for last-write-wins) and schedule sync. */
  function notifyLocalChange() {
    if (applyingRemote) return;
    const uid = userId();
    for (const playlist of deps.getLocal()) {
      const entry = state.map[playlist.id];
      const key = playlistContentKey(playlist);
      if (entry && entry.userId === uid && state.base[entry.uuid] !== key) {
        state.localTimes[entry.uuid] = now();
      }
    }
    if (signedIn()) {
      state.pending = true;
      saveState();
      setStatus(isOnline() ? status === 'synced' ? 'syncing' : status : 'offline');
      schedule();
    }
  }

  function schedule(ms = deps.debounceMs ?? 700) {
    clearTimeout(timer);
    timer = setTimeout(() => { void syncNow(); }, ms);
  }

  async function pushPlaylist(uid, playlist, uuid, role = 'owner') {
    if (role === 'owner') {
      await deps.account.rest('/rest/v1/playlists?on_conflict=id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: [{ id: uuid, owner_id: uid, name: playlist.name, deleted_at: null }],
      });
    } else {
      // Editor member: rename only — never touch owner_id/deleted_at.
      await deps.account.rest(`/rest/v1/playlists?id=eq.${uuid}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: { name: playlist.name },
      });
    }
    const { rows, itemMap } = localPlaylistToItemRows(playlist, uuid, state.itemMap[uuid], uuidFn);
    state.itemMap[uuid] = itemMap;
    if (rows.length) {
      await deps.account.rest('/rest/v1/playlist_items?on_conflict=id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: rows,
      });
    }
    // Tombstone rows for items removed on this device (or left over
    // from a replace): everything for this playlist not in the live set.
    const liveIds = rows.map((r) => r.id);
    const filter = liveIds.length
      ? `playlist_id=eq.${uuid}&id=not.in.(${liveIds.join(',')})&deleted_at=is.null`
      : `playlist_id=eq.${uuid}&deleted_at=is.null`;
    await deps.account.rest(`/rest/v1/playlist_items?${filter}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: { deleted_at: new Date(now()).toISOString() },
    });
  }

  async function pushDelete(uuid) {
    await deps.account.rest(`/rest/v1/playlists?id=eq.${uuid}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: { deleted_at: new Date(now()).toISOString() },
    });
  }

  async function syncNow() {
    // Never sync before the device mirror has loaded: an empty
    // not-yet-loaded list looks exactly like "deleted everything"
    // and would tombstone the account's playlists.
    if (deps.isReady && !deps.isReady()) return { ok: false, reason: 'not-ready' };
    if (!signedIn()) { setStatus('guest'); return { ok: false, reason: 'guest' }; }
    if (running) { rerun = true; return { ok: false, reason: 'running' }; }
    if (!isOnline()) {
      state.pending = true; saveState(); setStatus('offline');
      return { ok: false, reason: 'offline' };
    }
    running = true;
    setStatus('syncing');
    const uid = userId();
    try {
      // Claim pending email invites first so newly shared playlists
      // appear in this same pull. Missing tables (SQL not run yet)
      // must not break personal sync: fall back to own rows only.
      let sharedAvailable = true;
      try {
        await deps.account.rest('/rest/v1/rpc/claim_playlist_invites', {
          method: 'POST', body: {},
        });
      } catch { sharedAvailable = false; }
      let memberRows = [];
      if (sharedAvailable) {
        try {
          memberRows = await deps.account.rest('/rest/v1/playlist_members?select=*') || [];
        } catch { sharedAvailable = false; }
      }
      const [remoteRows, remoteItems] = await Promise.all([
        deps.account.rest(sharedAvailable
          ? '/rest/v1/playlists?select=*'
          : `/rest/v1/playlists?owner_id=eq.${uid}&select=*`),
        deps.account.rest('/rest/v1/playlist_items?select=*&order=position.asc'),
      ]);
      // My membership role per playlist + who else is on playlists I own.
      const myRoleByUuid = new Map();
      const memberCountByUuid = new Map();
      for (const m of memberRows) {
        memberCountByUuid.set(m.playlist_id, (memberCountByUuid.get(m.playlist_id) || 0) + 1);
        if (m.user_id === uid) myRoleByUuid.set(m.playlist_id, m.role === 'viewer' ? 'viewer' : 'editor');
      }
      const roleForRow = (row) => (row.owner_id === uid
        ? 'owner'
        : (myRoleByUuid.get(row.id) || null));
      const itemsByPlaylist = new Map();
      for (const row of remoteItems || []) {
        if (!itemsByPlaylist.has(row.playlist_id)) itemsByPlaylist.set(row.playlist_id, []);
        itemsByPlaylist.get(row.playlist_id).push(row);
      }
      const remoteByUuid = new Map((remoteRows || []).map((r) => [r.id, r]));
      const remoteLocal = new Map(); // uuid -> local-shape playlist (alive only)
      for (const row of remoteRows || []) {
        if (!row.deleted_at) {
          remoteLocal.set(row.id, remotePlaylistToLocal(row, itemsByPlaylist.get(row.id)));
        }
      }

      let local = [...deps.getLocal()];
      const firstSyncForUser = !Object.values(state.map).some((e) => e?.userId === uid)
        && Object.keys(state.base).length === 0;

      // -- Identity: map unmapped local playlists -------------------------
      const claimedRemote = new Set(
        Object.values(state.map).filter((e) => e?.userId === uid).map((e) => e.uuid));
      for (const playlist of local) {
        const entry = state.map[playlist.id];
        if (entry) continue;
        const key = playlistContentKey(playlist);
        // Exact name+contents already in the account: same playlist.
        let match = null;
        for (const [uuid, remote] of remoteLocal) {
          // Never dedupe a local copy into someone else's shared
          // playlist — that would silently join the group.
          if (remoteByUuid.get(uuid)?.owner_id !== uid) continue;
          if (!claimedRemote.has(uuid) && playlistContentKey(remote) === key) { match = uuid; break; }
        }
        if (match) {
          state.map[playlist.id] = { uuid: match, userId: uid };
          claimedRemote.add(match);
          continue;
        }
        // First-sign-in name clash with different contents: keep both,
        // suffix the uploading copy. Later same-name playlists are fine.
        if (firstSyncForUser) {
          const clash = [...remoteLocal.entries()].some(
            ([uuid, r]) => remoteByUuid.get(uuid)?.owner_id === uid
              && normalizeName(r.name) === normalizeName(playlist.name));
          if (clash) {
            const names = new Set([
              ...local.map((p) => normalizeName(p.name)),
              ...[...remoteLocal.values()].map((r) => normalizeName(r.name)),
            ]);
            let n = 2;
            while (names.has(normalizeName(`${playlist.name} (${n})`))) n += 1;
            playlist.name = `${playlist.name} (${n})`;
          }
        }
        const uuid = uuidFn();
        state.map[playlist.id] = { uuid, userId: uid };
        claimedRemote.add(uuid);
        state.localTimes[uuid] = state.localTimes[uuid] || now();
      }

      // -- Three-way merge -------------------------------------------------
      const localByUuid = new Map();
      const otherAccountLocal = [];
      for (const playlist of local) {
        const entry = state.map[playlist.id];
        if (entry?.userId === uid) localByUuid.set(entry.uuid, playlist);
        else otherAccountLocal.push(playlist);
      }
      const uuids = new Set([
        ...localByUuid.keys(),
        ...remoteByUuid.keys(),
        ...Object.entries(state.map)
          .filter(([, e]) => e?.userId === uid).map(([localId]) => state.map[localId].uuid),
      ]);
      const resultByUuid = new Map(); // uuid -> final local playlist
      const pushes = [];
      const deletes = [];
      const leaves = [];
      for (const uuid of uuids) {
        const localPl = localByUuid.get(uuid) || null;
        const remoteRow = remoteByUuid.get(uuid) || null;
        const remotePl = remoteLocal.get(uuid) || null;
        const baseKey = state.base[uuid] ?? null;
        const localKey = localPl ? playlistContentKey(localPl) : null;
        const remoteKey = remotePl ? playlistContentKey(remotePl) : null;
        const entry = localPl ? state.map[localPl.id] : null;
        const role = remoteRow ? roleForRow(remoteRow) : (entry?.role || 'owner');
        if (entry && remoteRow) {
          entry.role = role;
          entry.ownerId = remoteRow.owner_id;
          entry.memberCount = memberCountByUuid.get(uuid) || 0;
          entry.ownerEmail = remoteRow.owner_email || entry.ownerEmail || null;
        }

        if (remoteRow?.deleted_at) {
          // Deleted on another device: delete wins over local edits.
          if (localPl) { /* drop from result */ }
          delete state.base[uuid];
          delete state.localTimes[uuid];
          delete state.itemMap[uuid];
          continue;
        }
        if (!localPl) {
          // Deleted-here only if THIS account had it mapped locally.
          // Sync base is device-wide, so account switching must not
          // read another account's base as "I deleted/left it".
          const hadLocally = Object.values(state.map)
            .some((e) => e?.userId === uid && e.uuid === uuid);
          if (remotePl && !hadLocally) {
            resultByUuid.set(uuid, remotePl); // new from another device / newly shared
          } else if (remotePl && role === 'owner') {
            deletes.push(uuid); // deleted here: propagate tombstone to everyone
            delete state.base[uuid];
            delete state.localTimes[uuid];
            delete state.itemMap[uuid];
          } else if (remotePl) {
            leaves.push(uuid); // member removed it here: leave, don't delete for all
            delete state.base[uuid];
            delete state.localTimes[uuid];
            delete state.itemMap[uuid];
          }
          continue;
        }
        if (!remotePl) {
          if (entry?.role && entry.role !== 'owner' && baseKey !== null) {
            // Was shared with me, now invisible: owner removed me (or
            // unshared). Drop locally; NEVER re-upload as my own.
            delete state.base[uuid];
            delete state.localTimes[uuid];
            delete state.itemMap[uuid];
            continue;
          }
          pushes.push([localPl, uuid, 'owner']); // new here (or remote row missing)
          resultByUuid.set(uuid, localPl);
          continue;
        }
        if (role === 'viewer') {
          // View-only member: local edits never push; remote truth wins.
          resultByUuid.set(uuid, { ...remotePl, id: localPl.id });
          continue;
        }
        const localChanged = baseKey !== null && localKey !== baseKey;
        const remoteChanged = baseKey !== null && remoteKey !== baseKey;
        if (localKey === remoteKey) {
          resultByUuid.set(uuid, localPl);
        } else if (baseKey === null) {
          // Mapped by dedupe/clash handling above but contents differ
          // and no synced base: remote is the account truth unless
          // this device changed it after mapping (localTimes set).
          if ((state.localTimes[uuid] || 0) > Date.parse(remoteRow.updated_at || 0)) {
            pushes.push([localPl, uuid, role]);
            resultByUuid.set(uuid, localPl);
          } else {
            resultByUuid.set(uuid, { ...remotePl, id: localPl.id });
          }
        } else if (localChanged && !remoteChanged) {
          pushes.push([localPl, uuid, role]);
          resultByUuid.set(uuid, localPl);
        } else if (remoteChanged && !localChanged) {
          resultByUuid.set(uuid, { ...remotePl, id: localPl.id });
        } else {
          // Both changed: last-write-wins per playlist.
          const localAt = state.localTimes[uuid] || 0;
          const remoteAt = Date.parse(remoteRow.updated_at || 0) || 0;
          if (localAt > remoteAt) {
            pushes.push([localPl, uuid, role]);
            resultByUuid.set(uuid, localPl);
          } else {
            resultByUuid.set(uuid, { ...remotePl, id: localPl.id });
          }
        }
      }

      // -- Apply pushes/deletes, then the merged local mirror -------------
      for (const uuid of deletes) await pushDelete(uuid);
      for (const uuid of leaves) {
        await deps.account.rest(
          `/rest/v1/playlist_members?playlist_id=eq.${uuid}&user_id=eq.${uid}`,
          { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      }
      for (const [playlist, uuid, role] of pushes) await pushPlaylist(uid, playlist, uuid, role);

      // Preserve this device's order; remote-only playlists append in
      // remote updated order. Other-account local playlists stay put.
      const ordered = [];
      const seen = new Set();
      for (const playlist of local) {
        const entry = state.map[playlist.id];
        if (entry?.userId === uid) {
          const final = resultByUuid.get(entry.uuid);
          if (final && !seen.has(entry.uuid)) {
            ordered.push(final);
            seen.add(entry.uuid);
          }
        } else if (!entry?.uuid || !resultByUuid.has(entry.uuid)) {
          // Other-account copy of a playlist this account also has
          // (account switching on one device) is a duplicate: drop it
          // so the owner/member never opens the wrong copy.
          ordered.push(playlist);
        }
      }
      const remoteOnly = [...resultByUuid.entries()]
        .filter(([uuid]) => !seen.has(uuid))
        .sort((a, b) => String(remoteByUuid.get(a[0])?.updated_at || '')
          .localeCompare(String(remoteByUuid.get(b[0])?.updated_at || '')));
      for (const [uuid, playlist] of remoteOnly) {
        ordered.push(playlist);
        const row = remoteByUuid.get(uuid);
        state.map[playlist.id] = {
          uuid, userId: uid,
          role: row ? roleForRow(row) : 'owner',
          ownerId: row?.owner_id || uid,
          memberCount: memberCountByUuid.get(uuid) || 0,
          ownerEmail: row?.owner_email || null,
        };
        seen.add(uuid);
      }
      // Drop mappings for playlists deleted everywhere.
      const liveLocalIds = new Set(ordered.map((p) => p.id));
      for (const [localId, entry] of Object.entries(state.map)) {
        if (entry?.userId === uid && !liveLocalIds.has(localId)) delete state.map[localId];
      }
      for (const [uuid, playlist] of resultByUuid) {
        state.base[uuid] = playlistContentKey(playlist);
        if (!pushes.some(([, u]) => u === uuid)) delete state.localTimes[uuid];
      }

      const before = JSON.stringify(deps.getLocal());
      const after = JSON.stringify(ordered);
      if (before !== after) {
        applyingRemote = true;
        try { await deps.setLocal(ordered); } finally { applyingRemote = false; }
      }
      state.pending = false;
      state.lastSyncAt = new Date(now()).toISOString();
      saveState();
      setStatus('synced');
      return { ok: true, pushed: pushes.length, deleted: deletes.length };
    } catch (err) {
      state.pending = true;
      saveState();
      setStatus(!isOnline() || err instanceof TypeError ? 'offline' : 'error');
      return { ok: false, reason: 'error', error: err };
    } finally {
      running = false;
      if (rerun) { rerun = false; schedule(50); }
    }
  }

  return {
    get status() { return status; },
    get pending() { return state.pending; },
    notifyLocalChange,
    syncNow,
    /** Call on sign-in / sign-out / account state changes. */
    accountChanged() {
      if (signedIn()) { void syncNow(); }
      else setStatus('guest');
    },
    /** Call on reconnect / app open / tab visible. */
    poke() {
      if (signedIn()) void syncNow();
    },
    /** Sharing info for a local playlist, or null if not synced/shared-aware. */
    shareInfo(localId) {
      const entry = state.map[localId];
      if (!entry) return null;
      if (entry.userId !== userId() && (!entry.role || entry.role === 'owner')) return null;
      return {
        uuid: entry.uuid,
        role: entry.role || 'owner',
        ownerId: entry.ownerId || userId(),
        ownerEmail: entry.ownerEmail || null,
        memberCount: entry.memberCount || 0,
        isShared: (entry.role && entry.role !== 'owner') || (entry.memberCount || 0) > 0,
        canEdit: !entry.role || entry.role !== 'viewer',
      };
    },
    /** Owner invites by email; pending invite if they have no account yet. */
    async invite(localId, email, role = 'editor') {
      if (!signedIn()) throw new Error('Sign in first.');
      // Wait out any in-flight sync so the mapping is settled.
      for (let i = 0; i < 50 && running; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
      }
      await syncNow(); // make sure the playlist exists server-side
      const entry = state.map[localId];
      if (!entry) throw new Error('Playlist has not synced yet — check your connection.');
      const rows = await deps.account.rest('/rest/v1/rpc/invite_to_playlist', {
        method: 'POST',
        body: {
          p_playlist_id: entry.uuid,
          p_email: String(email || '').trim().toLowerCase(),
          p_role: role === 'viewer' ? 'viewer' : 'editor',
        },
      });
      await syncNow();
      return Array.isArray(rows) ? rows[0] : rows;
    },
    /** Members + pending invites for the sharing dialog (owner view). */
    async listSharing(localId) {
      const entry = state.map[localId];
      if (!entry) return { members: [], invites: [] };
      // Owner-only security-definer RPC is authoritative (direct
      // table reads depend on RLS helper evaluation); fall back to
      // direct reads until Andrew re-runs the updated SQL.
      try {
        const data = await deps.account.rest('/rest/v1/rpc/list_playlist_sharing', {
          method: 'POST', body: { p_playlist_id: entry.uuid },
        });
        const row = Array.isArray(data) ? data[0] : data;
        if (row && (Array.isArray(row.members) || Array.isArray(row.invites))) {
          return { members: row.members || [], invites: row.invites || [] };
        }
      } catch (err) {
        // Owner-only rejection from an existing RPC is real. A missing
        // RPC (404 / PGRST202, updated SQL not re-run yet) — or any
        // other RPC failure — falls back to direct RLS-scoped reads,
        // which return the owner's member/invite rows under the
        // original policies.
        const missing = err?.status === 404 || err?.code === 'PGRST202'
          || /could not find the function|function .* does not exist/i.test(err?.message || '');
        if (!missing && /owner/i.test(err?.message || '')) throw err;
      }
      // One failing direct read must not hide the other: return
      // whichever succeeds, throw only if both fail.
      const [m, i] = await Promise.allSettled([
        deps.account.rest(`/rest/v1/playlist_members?playlist_id=eq.${entry.uuid}&select=*`),
        deps.account.rest(`/rest/v1/playlist_invites?playlist_id=eq.${entry.uuid}&select=*`),
      ]);
      if (m.status === 'rejected' && i.status === 'rejected') throw m.reason;
      return {
        members: m.status === 'fulfilled' ? (m.value || []) : [],
        invites: i.status === 'fulfilled' ? (i.value || []) : [],
      };
    },
    async removeMember(localId, memberUserId) {
      const entry = state.map[localId];
      await deps.account.rest(
        `/rest/v1/playlist_members?playlist_id=eq.${entry.uuid}&user_id=eq.${memberUserId}`,
        { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      await syncNow();
    },
    async setMemberRole(localId, memberUserId, role) {
      const entry = state.map[localId];
      await deps.account.rest(
        `/rest/v1/playlist_members?playlist_id=eq.${entry.uuid}&user_id=eq.${memberUserId}`,
        { method: 'PATCH', headers: { Prefer: 'return=minimal' },
          body: { role: role === 'viewer' ? 'viewer' : 'editor' } });
      await syncNow();
    },
    async revokeInvite(localId, inviteId) {
      await deps.account.rest(`/rest/v1/playlist_invites?id=eq.${inviteId}`,
        { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      await syncNow();
    },
    /** Member leaves: remove locally; sync deletes only my membership. */
    async leave(localId) {
      const next = deps.getLocal().filter((p) => p.id !== localId);
      applyingRemote = true;
      try { await deps.setLocal(next); } finally { applyingRemote = false; }
      notifyLocalChange();
      return syncNow();
    },
  };
}
