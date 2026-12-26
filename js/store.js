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
};

export function loadPrefs() {
  return { ...DEFAULT_PREFS, ...readJSON(KEYS.prefs, {}) };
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
