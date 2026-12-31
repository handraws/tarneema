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
// - A mapping tagged to this account whose uuid actually belongs to
//   another account's row (stale mirror from an account switch) is
//   invisible in the owner-filtered pull, so the push upsert hits
//   RLS 403. That playlist is remapped to a fresh uuid owned by the
//   current account (items regenerated too) and pushed again —
//   never deleted, and the other account's row is never touched.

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
export function localPlaylistToItemRows(playlist, playlistUuid, itemMap, uuidFn = makeUuid, opts = {}) {
  const map = opts.forceNewItemIds ? {} : { ...(itemMap || {}) };
  // Desktop/local mirrors can contain duplicate songs/notes or
  // malformed items (older imports, guest edits). Duplicate keys
  // reuse one item uuid, and a single upsert batch containing the
  // same id twice is rejected by Postgres ("cannot affect row a
  // second time") — one bad local playlist then blocks ALL sync
  // on that device with a generic error. Keep first occurrence,
  // drop items that cannot satisfy table checks.
  const seenKeys = new Set();
  const cleanItems = (playlist.items || []).filter((item) => {
    if (!item || typeof item !== 'object') return false;
    if (isPlaylistNote(item)) {
      if (!String(item.text ?? '').trim()) return false;
    } else if (item.songId === null || item.songId === undefined || String(item.songId) === '') {
      return false;
    }
    const key = playlistItemKey(item);
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    return true;
  });
  const rows = cleanItems.map((item, position) => {
    const key = playlistItemKey(item);
    if (!isUuid(map[key])) {
      map[key] = !opts.forceNewItemIds && isPlaylistNote(item) && isUuid(item.id) ? item.id : uuidFn();
    }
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
  const live = new Set(cleanItems.map(playlistItemKey));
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

/** RLS rejection from PostgREST (owner mismatch on an upsert). */
export function isPlaylistRlsError(err) {
  return err?.status === 403
    && (err?.code === '42501' || /row-level security/i.test(String(err?.message || '')));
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
  let lastError = null;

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
    // Tag playlists created/changed while signed in to THIS
    // account immediately: if sync never runs (offline) and the
    // next person signs in on this device, they must not upload
    // (or see) the previous account's playlists. Guest-created
    // playlists stay unmapped and claimable at first sign-in.
    if (signedIn() && uid) {
      let tagged = false;
      for (const playlist of deps.getLocal()) {
        if (!state.map[playlist.id]) {
          state.map[playlist.id] = { uuid: uuidFn(), userId: uid };
          tagged = true;
        }
      }
      if (tagged) saveState();
    }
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

  async function pushPlaylist(uid, playlist, uuid, opts = {}) {
    // Insert-only first: merge-duplicates upsert against another
    // account's row can fail RLS on the conflict-update path before
    // remap logic ever sees a clean signal (v98 desktop persistence).
    // ignore-duplicates returns no row when the uuid already exists;
    // if our owner-filtered pull did not contain it, it is not ours.
    const inserted = await deps.account.rest('/rest/v1/playlists?on_conflict=id', {
      method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
      body: [{ id: uuid, owner_id: uid, name: String(playlist.name ?? '').trim() || 'Untitled playlist', deleted_at: null }],
    });
    if (!Array.isArray(inserted) || !inserted.length) {
      const own = opts.knownRemote ? [1] : await deps.account.rest(
        `/rest/v1/playlists?id=eq.${uuid}&owner_id=eq.${uid}&select=id`).catch(() => []);
      if (!Array.isArray(own) || !own.length) {
        const err = new Error('new row violates row-level security policy for table "playlists"');
        err.status = 403; err.code = '42501'; err.ownerMismatch = true;
        throw err;
      }
      await deps.account.rest(`/rest/v1/playlists?id=eq.${uuid}&owner_id=eq.${uid}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: { name: String(playlist.name ?? '').trim() || 'Untitled playlist', deleted_at: null },
      });
    }
    try {
    let { rows, itemMap } = localPlaylistToItemRows(
      playlist, uuid, state.itemMap[uuid], uuidFn, opts);
    state.itemMap[uuid] = itemMap;
    if (rows.length) {
      try {
        await deps.account.rest('/rest/v1/playlist_items?on_conflict=id', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: rows,
        });
      } catch (err) {
        // Item uuids can also belong to another account's rows
        // (note ids carried in the local mirror). Regenerate every
        // item id and retry once under the same playlist uuid.
        if (!isPlaylistRlsError(err) || opts.forceNewItemIds) throw err;
        ({ rows, itemMap } = localPlaylistToItemRows(
          playlist, uuid, null, uuidFn, { forceNewItemIds: true }));
        state.itemMap[uuid] = itemMap;
        await deps.account.rest('/rest/v1/playlist_items?on_conflict=id', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: rows,
        });
      }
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
    } catch (err) {
      // Playlist row is already ours: remapping now would duplicate
      // it. Surface the error instead of remapping in the caller.
      err.afterPlaylistUpsert = true;
      throw err;
    }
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
      // Page through everything: Supabase caps a response at
      // 1000 rows silently, and a truncated pull would tombstone
      // the "missing" items on the next push.
      const fetchAll = async (base) => {
        const rows = [];
        for (let offset = 0; ; offset += 1000) {
          const sep = base.includes('?') ? '&' : '?';
          const page = await deps.account.rest(
            `${base}${sep}limit=1000&offset=${offset}`);
          if (!Array.isArray(page) || !page.length) break;
          rows.push(...page);
          if (page.length < 1000) break;
        }
        return rows;
      };
      const [remoteRows, remoteItems] = await Promise.all([
        fetchAll(`/rest/v1/playlists?owner_id=eq.${uid}&select=*&order=id.asc`),
        fetchAll('/rest/v1/playlist_items?select=*&order=position.asc,id.asc'),
      ]);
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

      const localSnapshotJson = JSON.stringify(deps.getLocal());
      let local = JSON.parse(localSnapshotJson);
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
          const clash = [...remoteLocal.values()].some(
            (r) => normalizeName(r.name) === normalizeName(playlist.name));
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
        if (entry?.userId === uid) {
          if (localByUuid.has(entry.uuid)) {
            // Two local playlists claiming one server identity:
            // keep both, give the later one its own uuid.
            entry.uuid = uuidFn();
            state.localTimes[entry.uuid] = now();
          }
          localByUuid.set(entry.uuid, playlist);
        } else otherAccountLocal.push(playlist);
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
      for (const uuid of uuids) {
        const localPl = localByUuid.get(uuid) || null;
        const remoteRow = remoteByUuid.get(uuid) || null;
        const remotePl = remoteLocal.get(uuid) || null;
        const baseKey = state.base[uuid] ?? null;
        const localKey = localPl ? playlistContentKey(localPl) : null;
        const remoteKey = remotePl ? playlistContentKey(remotePl) : null;

        if (remoteRow?.deleted_at) {
          // Deleted on another device: delete wins over local edits.
          if (localPl) { /* drop from result */ }
          delete state.base[uuid];
          delete state.localTimes[uuid];
          delete state.itemMap[uuid];
          continue;
        }
        if (!localPl) {
          if (remotePl && baseKey === null) {
            resultByUuid.set(uuid, remotePl); // new from another device
          } else if (remotePl) {
            // Deleted here: propagate tombstone. State cleanup is
            // deferred until pushDelete succeeds — clearing base
            // first made a failed delete resurrect the playlist
            // on retry ("new from another device").
            deletes.push(uuid);
          }
          continue;
        }
        if (!remotePl) {
          pushes.push([localPl, uuid, false]); // new here (or remote row missing)
          resultByUuid.set(uuid, localPl);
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
            pushes.push([localPl, uuid, true]);
            resultByUuid.set(uuid, localPl);
          } else {
            resultByUuid.set(uuid, { ...remotePl, id: localPl.id });
          }
        } else if (localChanged && !remoteChanged) {
          pushes.push([localPl, uuid, true]);
          resultByUuid.set(uuid, localPl);
        } else if (remoteChanged && !localChanged) {
          resultByUuid.set(uuid, { ...remotePl, id: localPl.id });
        } else {
          // Both changed: last-write-wins per playlist.
          const localAt = state.localTimes[uuid] || 0;
          const remoteAt = Date.parse(remoteRow.updated_at || 0) || 0;
          if (localAt > remoteAt) {
            pushes.push([localPl, uuid, true]);
            resultByUuid.set(uuid, localPl);
          } else {
            resultByUuid.set(uuid, { ...remotePl, id: localPl.id });
          }
        }
      }

      // -- Apply pushes/deletes, then the merged local mirror -------------
      for (const uuid of deletes) {
        try {
          await pushDelete(uuid);
        } catch (err) {
          // Not ours to delete (owner mismatch): skip it, never
          // force it, and don't let it block every other push.
          if (!isPlaylistRlsError(err)) throw err;
        }
        delete state.base[uuid];
        delete state.localTimes[uuid];
        delete state.itemMap[uuid];
      }
      for (let i = 0; i < pushes.length; i += 1) {
        const [playlist, uuid, knownRemote] = pushes[i];
        try {
          await pushPlaylist(uid, playlist, uuid, { knownRemote });
        } catch (err) {
          if (!isPlaylistRlsError(err) || (err.afterPlaylistUpsert && !err.ownerMismatch)) throw err;
          let entry = state.map[playlist.id];
          if (entry?.userId !== uid || entry.uuid !== uuid) entry = Object.values(state.map).find((e) => e?.userId === uid && e.uuid === uuid);
          if (!entry) throw err;
          // Owner mismatch: this uuid is another account's row.
          // Remap the local playlist to a fresh uuid owned by the
          // current account, preserving its items, and push again.
          // The other account's row and the local copy both stay.
          const newUuid = uuidFn();
          entry.uuid = newUuid;
          if (resultByUuid.has(uuid)) {
            resultByUuid.set(newUuid, resultByUuid.get(uuid));
            resultByUuid.delete(uuid);
          }
          delete state.base[uuid];
          if (state.localTimes[uuid]) {
            state.localTimes[newUuid] = state.localTimes[uuid];
            delete state.localTimes[uuid];
          }
          delete state.itemMap[uuid];
          pushes[i] = [playlist, newUuid, false];
          saveState();
          await pushPlaylist(uid, playlist, newUuid, { forceNewItemIds: true });
        }
      }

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
        } else {
          ordered.push(playlist);
        }
      }
      const remoteOnly = [...resultByUuid.entries()]
        .filter(([uuid]) => !seen.has(uuid))
        .sort((a, b) => String(remoteByUuid.get(a[0])?.updated_at || '')
          .localeCompare(String(remoteByUuid.get(b[0])?.updated_at || '')));
      for (const [uuid, playlist] of remoteOnly) {
        ordered.push(playlist);
        state.map[playlist.id] = { uuid, userId: uid };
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
      if (before !== localSnapshotJson) {
        // Local edits landed while sync was in flight: pushes
        // above are saved and base reflects them, but applying
        // the merged mirror now would clobber the newer edits.
        // Keep local as-is and rerun to merge/pull cleanly.
        state.pending = true;
        saveState();
        rerun = true;
        return { ok: true, pushed: pushes.length, deleted: deletes.length, deferred: true };
      }
      if (before !== after) {
        applyingRemote = true;
        try { await deps.setLocal(ordered); } finally { applyingRemote = false; }
      }
      state.pending = false;
      lastError = null;
      state.lastSyncAt = new Date(now()).toISOString();
      saveState();
      setStatus('synced');
      return { ok: true, pushed: pushes.length, deleted: deletes.length };
    } catch (err) {
      lastError = err;
      // Surface the real reason (console + sidebar detail): a
      // generic "unavailable" hid a device-local data problem.
      try { console.warn('Playlist sync failed:', err?.status || '', err?.code || '', err?.message || err); } catch {}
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
    /** A playlist is visible to the current account (or guest)
     *  only if unmapped (guest-created) or mapped to them. */
    isVisible(localId) {
      const entry = state.map[localId];
      if (!entry) return true;
      return Boolean(userId()) && entry.userId === userId();
    },
    get status() { return status; },
    get pending() { return state.pending; },
    get lastError() { return lastError; },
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
  };
}
