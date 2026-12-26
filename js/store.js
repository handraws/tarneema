// Persistence: preferences and the admin token in localStorage; the library
// snapshot, local-preview overlay and offline save queue in IndexedDB
// (the library is several MB, beyond localStorage quotas).
// Everything degrades quietly if storage is unavailable (private mode etc.).

const PREFIX = 'tarneema.';
const KEYS = {
  prefs: PREFIX + 'prefs',
  pat: PREFIX + 'pat',
  localAdmin: PREFIX + 'localAdmin',
  overlay: PREFIX + 'overlayLibrary',
  queue: PREFIX + 'queuedLibrary',
  localPlaylists: PREFIX + 'localPlaylists',
};

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}
function writeJSON(key, value) {
  try {
    if (value === null || value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

// ---- Preferences -----------------------------------------------------------

export const DEFAULT_PREFS = {
  theme: 'dark', // 'dark' | 'light'
  lyricSize: 20, // px at 100% in song view
  chordSize: 15, // px at 100% in song view
  chordColor: '', // '' = theme default, else a CSS colour
  stageZoom: 100, // percent, 35..250
  wakeLock: false, // keep screen awake in stage mode
  showChords: true, // false = lyrics-only vocalist mode (keys hidden too)
};

export function loadPrefs() {
  const prefs = { ...DEFAULT_PREFS, ...readJSON(KEYS.prefs, {}) };
  // Old saved prefs have no showChords field -> default true (above).
  prefs.showChords = prefs.showChords !== false;
  return prefs;
}
export function savePrefs(prefs) {
  writeJSON(KEYS.prefs, prefs);
}

// ---- Admin token / local-preview unlock ------------------------------------
// The GitHub PAT lives only in this device's localStorage. It is never sent
// anywhere except api.github.com (see github.js).

export function getPat() {
  try {
    return localStorage.getItem(KEYS.pat) || '';
  } catch {
    return '';
  }
}
export function setPat(pat) {
  try {
    if (pat) localStorage.setItem(KEYS.pat, pat);
    else localStorage.removeItem(KEYS.pat);
  } catch { /* storage unavailable */ }
}
export function isLocalAdmin() {
  try {
    return localStorage.getItem(KEYS.localAdmin) === '1';
  } catch {
    return false;
  }
}
export function setLocalAdmin(on) {
  try {
    if (on) localStorage.setItem(KEYS.localAdmin, '1');
    else localStorage.removeItem(KEYS.localAdmin);
  } catch { /* storage unavailable */ }
}

// ---- Local-preview overlay & offline queue ----------------------------------
// Overlay: edits made while config.json has no owner/repo. Applied over the
// fetched library on load, on this device only.
// Queue: a full library snapshot waiting to be committed to GitHub when the
// connection returns (also used as the unsaved-edits draft).
//
// These hold the whole library, which is several MB — too big for
// localStorage quotas — so they live in IndexedDB, with a localStorage
// fallback only if IndexedDB is unavailable. (Prefs and the PAT above are
// small and stay in localStorage.)

export async function loadOverlay() {
  return (await idbGet('overlayLibrary')) ?? readJSON(KEYS.overlay, null);
}
export async function saveOverlay(library) {
  if (await idbSet('overlayLibrary', library)) return true;
  return writeJSON(KEYS.overlay, library);
}
export async function clearOverlay() {
  await idbSet('overlayLibrary', null);
  writeJSON(KEYS.overlay, null);
}
export async function loadQueue() {
  return (await idbGet('queuedLibrary')) ?? readJSON(KEYS.queue, null);
}
export async function saveQueue(entry) {
  if (await idbSet('queuedLibrary', entry)) return true;
  return writeJSON(KEYS.queue, entry);
}
export async function clearQueue() {
  await idbSet('queuedLibrary', null);
  writeJSON(KEYS.queue, null);
}

// ---- My playlists (this device only) ---------------------------------------
// Viewer-local playlists: created by anyone, stored only on this device in
// IndexedDB (localStorage mirror/fallback), never merged into library.json
// and never committed to GitHub. IDs are always `local-…` so they can never
// collide with shared playlist IDs in routes.

export function isLocalPlaylistId(id) {
  return String(id ?? '').startsWith('local-');
}

/** A playlist item is either a song {songId, transpose} or a note
 *  {type:'note', id, text} sitting between songs. */
export function isPlaylistNote(item) {
  return !!item && typeof item === 'object' && item.type === 'note';
}

/** Songs only — notes never count towards playlist song counts. */
export function playlistSongCount(items) {
  return (Array.isArray(items) ? items : []).filter((item) => !isPlaylistNote(item)).length;
}

/** 1-based song number of the item at `index` (notes are unnumbered). */
export function playlistSongNumber(items, index) {
  let n = 0;
  (Array.isArray(items) ? items : []).forEach((item, i) => {
    if (i <= index && !isPlaylistNote(item)) n += 1;
  });
  return n;
}

/** Index of the next/previous playlist stop from `from`: notes are stops
 *  too, so this is simply the neighbouring item. -1 at the true ends. */
export function adjacentPlaylistItemIndex(items, from, direction) {
  const list = Array.isArray(items) ? items : [];
  const i = from + direction;
  return i >= 0 && i < list.length ? i : -1;
}

/** Index of the next/previous song item from `from`, skipping notes. -1 if none. */
export function adjacentPlaylistSongIndex(items, from, direction) {
  const list = Array.isArray(items) ? items : [];
  for (let i = from + direction; i >= 0 && i < list.length; i += direction) {
    if (!isPlaylistNote(list[i])) return i;
  }
  return -1;
}

/** Sanitise persisted local playlists into [{ id, name, items }] where items
 *  mix songs {songId, transpose} and notes {type:'note', id, text}. */
export function normalizeLocalPlaylists(data) {
  const raw = Array.isArray(data) ? data : [];
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    let id = String(entry.id ?? '').trim();
    if (!id) continue;
    if (!isLocalPlaylistId(id)) id = `local-${id}`;
    if (seen.has(id)) {
      let n = 2;
      while (seen.has(`${id}-${n}`)) n += 1;
      id = `${id}-${n}`;
    }
    seen.add(id);
    const rawItems = Array.isArray(entry.items) ? entry.items : entry.entries || entry.songs || [];
    const seenSongs = new Set();
    const seenNotes = new Set();
    const items = [...rawItems]
      .filter((item) => item && typeof item === 'object'
        && (isPlaylistNote(item) || (item.songId !== undefined && item.songId !== null)))
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      .map((item, i) => {
        if (isPlaylistNote(item)) {
          const text = String(item.text ?? '').trim();
          if (!text) return null; // empty notes are never kept
          let noteId = String(item.id ?? '').trim() || `note-${id}-${i}`;
          if (seenNotes.has(noteId)) {
            let n = 2;
            while (seenNotes.has(`${noteId}-${n}`)) n += 1;
            noteId = `${noteId}-${n}`;
          }
          seenNotes.add(noteId);
          return { type: 'note', id: noteId, text };
        }
        return {
          songId: item.songId,
          transpose: Number(item.transpose ?? item.transposeOffset ?? 0) || 0,
        };
      })
      .filter(Boolean)
      // A song appears at most once per playlist; notes always stay.
      .filter((item) => {
        if (isPlaylistNote(item)) return true;
        const key = String(item.songId);
        if (seenSongs.has(key)) return false;
        seenSongs.add(key);
        return true;
      });
    out.push({ id, name: String(entry.name ?? '').trim() || '(untitled playlist)', items });
  }
  return out;
}

export async function loadLocalPlaylists() {
  const fromDb = await idbGet('localPlaylists');
  if (Array.isArray(fromDb)) return normalizeLocalPlaylists(fromDb);
  return normalizeLocalPlaylists(readJSON(KEYS.localPlaylists, []));
}

export async function saveLocalPlaylists(playlists) {
  const clean = normalizeLocalPlaylists(playlists);
  // Mirror to localStorage (small) so they survive even if IndexedDB is
  // unavailable/evicted; IndexedDB remains the primary store.
  const localOk = writeJSON(KEYS.localPlaylists, clean);
  const dbOk = await idbSet('localPlaylists', clean);
  return dbOk || localOk;
}

// ---- IndexedDB library snapshot ---------------------------------------------
// A second offline copy alongside the service-worker cache, so the library
// still opens if the SW cache was evicted.

const DB_NAME = 'tarneema';
const DB_STORE = 'kv';

function openDb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) return reject(new Error('no indexedDB'));
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const req = db.transaction(DB_STORE).objectStore(DB_STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

async function idbSet(key, value) {
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readwrite');
      if (value === null || value === undefined) tx.objectStore(DB_STORE).delete(key);
      else tx.objectStore(DB_STORE).put(value, key);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

export function idbGetLibrary() {
  return idbGet('library');
}

export function idbSetLibrary(library) {
  return idbSet('library', library);
}
