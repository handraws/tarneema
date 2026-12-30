// Live library updates: fast conditional polling of data/library.json
// so a song edit saved on another device ("Done editing" -> Edge
// Function commit -> Pages deploy) appears on every open device —
// including a song already open, in a playlist/Live Set context, or
// in Full screen — within one poll of the deploy landing.
//
// The library file is ~2.2 MB, so polling must never download it
// in the steady state. Measured 30 Dec 2026: Cloudflare staging
// honours If-None-Match with a clean 304, but GitHub Pages/Fastly
// answers conditional GETs with a full 200 roughly half the time
// (edge variance) — at 2.5s that would be hundreds of MB/hour.
// So the poll is HEAD-first: a HEAD request (headers only, never
// a body) compares ETag/Last-Modified/Content-Length, and the
// full conditional GET runs only when HEAD says something moved.
// If HEAD is unsupported, fall back to conditional GET at a
// slower cadence. Correctness never depends on validators: a 200
// with the same ETag, or identical content hash, is "unchanged".
//
// Pure/injected-fetch helpers only; app.js owns timers, DOM and the
// apply/defer state machine. Unit-tested in tests/library-live.test.mjs.

export const LIBRARY_POLL_MS = 2500;
export const LIBRARY_URL = 'data/library.json';
// After our own save, Pages may keep serving the pre-edit file for
// a while; a fetched copy older than our local one inside this
// window is a stale deploy, never a reason to revert our own edit.
export const OWN_SAVE_STALE_WINDOW_MS = 30 * 60 * 1000;

/** FNV-1a hash of the raw file text (change detection only). */
export function hashLibraryText(text) {
  let hash = 0x811c9dc5;
  const str = String(text || '');
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${str.length}:${(hash >>> 0).toString(16)}`;
}

const headerOf = (res, name) => {
  try {
    return res?.headers?.get?.(name) || '';
  } catch {
    return '';
  }
};

/**
 * One conditional check of the published library.
 * prev = { etag, lastModified, textHash } from the last check
 * (all optional). Returns one of:
 *   { changed: false, validators }                 — 304 / same ETag /
 *                                                    same content hash
 *   { changed: true, data, validators }            — parsed new library
 * Throws on network/HTTP/parse failure; the caller keeps the
 * current library and retries next poll. Validators from a failed
 * or unchanged response are still returned where usable so the
 * next check stays conditional.
 */
export async function fetchLibraryConditional({
  url = LIBRARY_URL,
  prev = {},
  fetchFn = (...args) => fetch(...args),
} = {}) {
  const headers = {};
  if (prev.etag) headers['If-None-Match'] = prev.etag;
  else if (prev.lastModified) headers['If-Modified-Since'] = prev.lastModified;
  const res = await fetchFn(url, { cache: 'no-store', headers });
  const validators = {
    etag: headerOf(res, 'etag') || prev.etag || '',
    lastModified: headerOf(res, 'last-modified') || prev.lastModified || '',
    textHash: prev.textHash || '',
  };
  if (res.status === 304) return { changed: false, validators };
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  // Host/SW ignored the conditional but the ETag still matches:
  // unchanged, and the (possibly cached) body is never read.
  if (prev.etag && normalizeEtag(validators.etag) === normalizeEtag(prev.etag)) {
    try { await res.body?.cancel?.(); } catch { /* already read/closed */ }
    return { changed: false, validators };
  }
  const text = await res.text();
  const textHash = hashLibraryText(text);
  validators.textHash = textHash;
  if (prev.textHash && textHash === prev.textHash) {
    return { changed: false, validators };
  }
  return { changed: true, data: JSON.parse(text), validators };
}

/** Strip the weak-validator prefix so W/"x" and "x" compare equal. */
export function normalizeEtag(etag) {
  return String(etag || '').trim().replace(/^W\//i, '');
}

/** Validators from a HEAD (or GET) response. */
export function headValidatorsFrom(res) {
  return {
    etag: normalizeEtag(headerOf(res, 'etag')),
    lastModified: headerOf(res, 'last-modified') || '',
    contentLength: headerOf(res, 'content-length') || '',
  };
}

/** True when two HEAD validator sets describe the same file. */
export function headValidatorsEqual(a, b) {
  if (!a || !b) return false;
  if (a.etag && b.etag) return a.etag === b.etag;
  return Boolean(a.lastModified && b.lastModified &&
    a.lastModified === b.lastModified &&
    String(a.contentLength) === String(b.contentLength));
}

/**
 * HEAD check: has the published library moved since `prev`?
 * Returns { changed, validators }. With no prev, changed is true
 * (caller may still recognise the validators as its loaded copy).
 * Throws on network/HTTP failure (405/501 = HEAD unsupported).
 */
export async function checkLibraryHead({
  url = LIBRARY_URL,
  prev = null,
  fetchFn = (...args) => fetch(...args),
} = {}) {
  const res = await fetchFn(url, { method: 'HEAD', cache: 'no-store' });
  if (!res.ok) {
    const err = new Error(`${url}: HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const validators = headValidatorsFrom(res);
  return { changed: !headValidatorsEqual(prev, validators), validators };
}

/** Sanity gate before a fetched library may replace the local one. */
export function isPlausibleLibrary(data) {
  return Boolean(data && Array.isArray(data.songs) &&
    data.songs.length > 0 &&
    data.songs.every((s) => s && s.id !== undefined && s.id !== null));
}

/**
 * Has a fetched library demonstrably absorbed our own saved ops?
 * checks = [{ songId, songJson }] for edit/add (songJson is the
 * saved song stringified) or [{ songId, deleted: true }].
 */
export function ownSaveConfirmed(freshLibrary, checks) {
  if (!Array.isArray(checks) || !checks.length) return true;
  return checks.every((check) => {
    const song = songIn(freshLibrary, check.songId);
    if (check.deleted) return !song;
    return Boolean(song) && JSON.stringify(song) === check.songJson;
  });
}

/**
 * May a fetched library be applied right now, or must it wait?
 * Never clobber: unsaved/queued/saving local edits, an open editor
 * draft (clean or dirty — the draft was built from the old song),
 * an open modal, active typing, or a playlist drag in flight.
 * Returns 'apply' | 'defer'.
 */
export function decideLibraryApply({
  saving = false,
  editing = false,
  modalOpen = false,
  typing = false,
  dragging = false,
} = {}) {
  // dirty/pendingOps deliberately do NOT defer: a failed/queued save
  // (e.g. staging dummy token 401) must not freeze live updates
  // forever. Queued ops are re-applied on top of the fresh library
  // (reapplyPendingOps) so local edits stay visible and queued.
  if (saving || editing || modalOpen || typing || dragging) {
    return 'defer';
  }
  return 'apply';
}

/** Re-apply queued local ops onto a fresh library (in place). */
export function reapplyPendingOps(library, ops = []) {
  if (!library || !Array.isArray(library.songs)) return library;
  for (const entry of ops || []) {
    const payload = entry?.payload || {};
    if ((entry.op === 'edit-song' || entry.op === 'add-song') && payload.song?.id !== undefined) {
      const i = library.songs.findIndex((x) => String(x.id) === String(payload.song.id));
      const copy = JSON.parse(JSON.stringify(payload.song));
      if (i >= 0) library.songs[i] = copy; else library.songs.push(copy);
    } else if (entry.op === 'delete-song' && payload.songId !== undefined) {
      library.songs = library.songs.filter((x) => String(x.id) !== String(payload.songId));
    } else if (entry.op === 'mark-ready' && payload.songId !== undefined) {
      const song = library.songs.find((x) => String(x.id) === String(payload.songId));
      if (song) { song.status = 'ready'; song.reviewReasons = []; }
    } else if (entry.op === 'review-tick' && payload.songId !== undefined) {
      const song = library.songs.find((x) => String(x.id) === String(payload.songId));
      if (song && Array.isArray(song.reviewReasons) && payload.reason) {
        song.reviewReasons = song.reviewReasons.filter((r) => r !== payload.reason);
        if (!song.reviewReasons.length) song.status = 'ready';
      }
    }
  }
  return library;
}

/**
 * Stale-deploy guard: a fetched library older than the local one
 * shortly after our own save is Pages still serving the pre-edit
 * file. Defer (keep polling; the deploy will land) rather than
 * reverting the edit we just made. An older copy with no recent
 * own save is a genuine rollback and applies normally.
 */
export function isStaleDeploy({
  currentUpdatedAt,
  freshUpdatedAt,
  msSinceOwnSave = Infinity,
  ownSaveChecks = null,
  freshLibrary = null,
} = {}) {
  // Strongest signal: our saved songs are demonstrably in the
  // fetched copy (or our deletion is reflected) — confirmed, apply.
  if (ownSaveChecks?.length && freshLibrary &&
      ownSaveConfirmed(freshLibrary, ownSaveChecks)) {
    return false;
  }
  const current = Date.parse(currentUpdatedAt || '');
  const fresh = Date.parse(freshUpdatedAt || '');
  if (!Number.isFinite(current) || !Number.isFinite(fresh)) return false;
  if (fresh >= current) return false;
  // Older than local: stale deploy while our save is unconfirmed,
  // for up to 30 minutes (Pages/CDN can lag far past 3 minutes).
  // After that, treat it as a genuine rollback and apply.
  if (ownSaveChecks?.length) return msSinceOwnSave < OWN_SAVE_STALE_WINDOW_MS;
  return msSinceOwnSave < 3 * 60 * 1000;
}

const songIn = (library, songId) =>
  (library?.songs || []).find((s) => String(s.id) === String(songId)) || null;

/**
 * What happened to one song between two library versions?
 * { existed, exists, deleted, changed, titleChanged, keyChanged }
 * changed compares the whole song object (lyrics/chords/title/key).
 */
export function diffSong(oldLibrary, newLibrary, songId) {
  if (songId === null || songId === undefined || songId === '') {
    return {
      existed: false, exists: false, deleted: false,
      changed: false, titleChanged: false, keyChanged: false,
    };
  }
  const before = songIn(oldLibrary, songId);
  const after = songIn(newLibrary, songId);
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  return {
    existed: Boolean(before),
    exists: Boolean(after),
    deleted: Boolean(before && !after),
    changed,
    titleChanged: Boolean(before && after && before.title !== after.title),
    keyChanged: Boolean(
      before && after && before.originalKey !== after.originalKey),
    song: after,
  };
}

/**
 * Failure backoff for the poll loop: consecutive failures skip
 * ticks, doubling the wait up to ~30s, so a dead network/host does
 * not mean a request every 2.5s forever. Success resets to 0.
 * Returns how many poll ticks to skip after `failures` failures.
 */
export function pollSkipTicks(failures) {
  const n = Math.max(0, Math.floor(Number(failures) || 0));
  // 1 failure: retry in ~5s; then ~10s, ~20s, capped ~30s.
  return n >= 4 ? 11 : [0, 1, 3, 7][n];
}

/**
 * Does applying this update need a route re-render? Song route:
 * only when the open song itself changed/deleted (unrelated edits
 * must not rebuild the DOM under the reader). Live Set route:
 * never (the view refreshes its own titles via CustomEvent,
 * preserving presence). Everything else (library, playlist,
 * review, note): yes, titles/keys come from the library.
 */
export function libraryUpdateNeedsRender({ route = '', openSongChanged = false } = {}) {
  if (route === 'live' || route === 'people' || route === 'activity') return false;
  if (route === 'song') return Boolean(openSongChanged);
  return true;
}
