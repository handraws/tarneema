// Tarneema — worship song chords & lyrics, offline-first.
// Routing is hash-based so it works on GitHub Pages with no rewrites:
//   #/                      library
//   #/song/:id?t=2&pl=:pid&i=0
//   #/note?pl=:pid&i=1     (a playlist note, as a stop between songs)
//   #/playlists
//   #/playlist/:id          (local-… My playlist on this device only)
//   #/review                (editor/admin — needs-review queue)
//   #/people                (admin only — role management)
//   #/activity              (editor own / admin all — audit log)
//   #/live                  (signed-in — Live Sets the band edits together)
//   #/live/:id              (one live set; members only, RLS-enforced)
//   #/import-playlist?d=…   (shared playlist link — save as new playlist)

import { h, openModal, confirmDialog, field, overflowMenu, isModalOpen } from './ui.js';
import { renderSections, transposePill, songDirection, currentKeyOf } from './render.js';
import { searchSongs } from './search.js';
import { ALL_KEYS, normalizeKey, transposeKey, normalizeTranspose, parseTranspose, spokenKey } from './music.js';
import {
  loadPrefs,
  savePrefs,
  clearLegacyAdminStorage,
  loadQueue,
  saveQueue,
  clearQueue,
  idbGetLibrary,
  idbSetLibrary,
  loadLocalPlaylists,
  saveLocalPlaylists,
  isLocalPlaylistId,
  isPlaylistNote,
  playlistSongCount,
  playlistSongNumber,
  adjacentPlaylistItemIndex,
  resolvePlaylistSongIndex,
  parseRouteIndex,
  loadOpsQueue,
  saveOpsQueue,
  clearOpsQueue,
} from './store.js';
import {
  renderSongEditor,
  addSongDialog,
  newPlaylistDialog,
  playlistBar,
  playlistMenu,
  playlistKeyPill,
  playlistRemoveButton,
  playlistDragHandle,
  playlistNoteButton,
  playlistNoteOpenButton,
  addToPlaylistDialog,
  resetEditorSelection,
  resetEditorHistory,
  beginEditorDraft,
  commitEditorDraft,
  discardEditorDraft,
  hasUnsavedEditorChanges,
  editorDraftSession,
  pendingNewSong,
  draftTitleIssue,
} from './editor.js';
import { openStage } from './stage.js';
import {
  playlistShareUrl,
  songShareUrl,
  decodePlaylistShare,
  extractPlaylistSharePayload,
  isInAppBrowser,
  materializeSharedPlaylist,
  showShareLinkDialog,
} from './share.js';
import {
  reviewQueueSongs,
  reviewQueueState,
  advanceReviewQueue,
  tickOffReviewReason,
  markSongReady,
} from './admin-tools.js';
import { printSong, printPlaylist } from './print.js';
import { createAccountClient, roleLabel, can as roleCan, resolveConfig, isStagingHostname, needsDisplayName, validateProfileInput, splitDisplayName, canSeeSaveStatus, isTransientSaveStatus } from './account.js';
import {
  AVATAR_OUTPUT_SIZE, AVATAR_MIN_ZOOM, AVATAR_MAX_ZOOM,
  createCropState, moveCrop, zoomCropAt, pinchCrop, resizeCropViewport,
  cropScale, cropSourceRect, uploadAvatarObject,
} from './avatar.js';
import { makeOp, normalizeOpsQueue, replayOps, opErrorMessage, canPerformOp, isNetworkSaveError, saveRetryDelayMs } from './library-ops.js';
import { peopleView, activityView } from './people.js';
import { createPlaylistSync, syncStatusLabel } from './playlist-sync.js';
import { liveSetsView, liveSetDetailView, purgeLiveSetCaches, avatarEl, createLiveSetPicker, readLiveSongContext, createLiveSetClient, saveLiveSetKey, updateLiveSongContextTranspose } from './live-set.js';
import {
  LIBRARY_POLL_MS, fetchLibraryConditional, checkLibraryHead,
  headValidatorsEqual, normalizeEtag, isPlausibleLibrary,
  decideLibraryApply, reapplyPendingOps, isStaleDeploy, diffSong, pollSkipTicks,
  libraryUpdateNeedsRender,
} from './library-live.js';
import {
  connectSongBroadcast, validateSongBroadcast, overlaySongEvent,
  reconcileProvisionals, isStaleSongEvent, PROVISIONAL_TIMEOUT_MS,
} from './song-broadcast.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let config = { owner: '', repo: '', branch: 'main', path: 'data/library.json' };
// Staging deploy (*.pages.dev): resolveConfig() points accounts at the
// staging Supabase project and the header shows a STAGING badge, so a
// staging tab can never be mistaken for production. Hostname-only —
// production (handraws.github.io) is completely unaffected.
const IS_STAGING = isStagingHostname(location.hostname);
if (IS_STAGING) document.title = `[STAGING] ${document.title}`;
let library = { version: 1, updatedAt: null, songs: [], playlists: [] };
let prefs = loadPrefs();
let dirty = false; // queued role-based edits not yet saved
let saving = false;
let saveAgain = false; // save requested while a save was already in flight
let saveStatus = ''; // inline status text in the header — no toasts, ever
let saveStatusKind = 'save'; // 'save' (contributor+ only) | 'general'
let saveStatusTimer = null;
function setSaveStatus(text, kind = 'save') {
  saveStatus = text; saveStatusKind = kind;
  clearTimeout(saveStatusTimer);
  if (isTransientSaveStatus(text)) {
    saveStatusTimer = setTimeout(() => { saveStatus = ''; renderHeader(); }, 8000);
  }
}
const visibleSaveStatus = () =>
  saveStatus && (saveStatusKind !== 'save' || canSeeSaveStatus(accountRole()))
    ? saveStatus : '';
let saveError = ''; // last save failure reason; shown in a bar under the
                    // header (header status text is hidden on phones,
                    // which once left a silent stuck Save button)
// Transient network failure while saving (fetch TypeError, server
// healthy — e.g. a momentary connection drop mid-review): the queued
// ops retry automatically with backoff instead of sitting queued
// until a manual Retry tap / reconnect. saveRetryPending marks that
// the queue is waiting on the network (not on a role/conflict the
// user must resolve); the attempt counter bounds the timer retries,
// after which an online/visibility return or Retry tap re-arms it.
let saveRetryTimer = null;
let saveRetryAttempt = 0;
let saveRetryPending = false;
function clearSaveRetryTimer() {
  clearTimeout(saveRetryTimer);
  saveRetryTimer = null;
}
function resetSaveRetry() {
  clearSaveRetryTimer();
  saveRetryAttempt = 0;
  saveRetryPending = false;
}
let loadError = '';
let editingSongId = null;
let closeStage = null;
let stageSongId = null; // song open in Full screen (null for notes/closed)
let stageReopen = false;
let autoSaveTimer = null;
let lastRouteKey = '';
let sidebarOpen = false;
let localPlaylistsLoaded = false; // sync must wait for the mirror
let localPlaylists = []; // My playlists — local mirror; syncs to the
// signed-in account across devices, local-only for guests
let playlistSync = null; // created once config + account client exist
let reviewCurrentId = null; // song shown in the admin review queue
let reviewReturn = false; // Done editing from the queue returns to it
let reviewSkippedIds = []; // Skip sends song to back of queue (session order)
let pendingOps = []; // role-based ops queued for the Edge Function
let account = null; // Supabase account client; null until config loads,
                    // disabled (no UI, no network) unless config.json
                    // carries supabaseUrl + supabaseAnonKey
let profileDialogState = null; // { userId, required, close } while the
                    // profile dialog (sidebar or required-name prompt)
                    // is open — one at a time, tied to one account, so
                    // sign-out/account change can close it and the
                    // prompt can never stack or loop
let profilePromptTimer = null; // deferred required-name prompt while
                    // another modal (e.g. sign-in) is still open

const libraryState = { query: '', keys: [], keysOpen: false, status: '', limit: 200 };
const songView = { key: '', transpose: 0, viewMenuOpen: false };

// Scroll restoration for list -> song -> back: tapping a song card saves
// where the list was scrolled to (plus how many library rows were rendered,
// so the position is reachable again); returning from that song — in-app
// back link or browser/device back — restores it instead of jumping to the
// top. Fresh entry (sidebar/logo, search/filter change) clears the saved
// positions so it starts at the top as before. We manage this ourselves,
// so the browser must not also try to restore scroll on history moves.
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
const listScrollPositions = new Map(); // 'library' | 'playlist:<id>' -> { y, limit? }
let scrollRestoreToken = 0;
function saveListScroll(key) {
  listScrollPositions.set(key, {
    y: window.scrollY,
    limit: key === 'library' ? libraryState.limit : undefined,
  });
}
function clearListScroll() {
  listScrollPositions.clear();
}

const accountRole = () => account?.role || null;
// Signed in (including 'unavailable' with a kept session, so the
// read-only offline Live Set copy stays reachable). Guests: no user.
const isSignedIn = () => Boolean(account?.userId());
// Role-based permissions are the only editing gate: signed-out users and
// viewers are never offered edit controls, and the Edge Function
// re-checks the role server-side for every queued operation.
const canAddSongs = () => roleCan(accountRole(), 'addSong');
const canEditSongs = () => roleCan(accountRole(), 'editSong');
const canReview = () => roleCan(accountRole(), 'reviewQueue');
const canAdminTools = () => roleCan(accountRole(), 'duplicates');
const isRoleAdmin = () => roleCan(accountRole(), 'manageRoles');
// Back-compat name: full-admin surfaces (duplicates/import/restore).
const isAdmin = () => canAdminTools();
const canSave = () => pendingOps.length > 0;
// Vocalist mode: Show Chords off hides chords AND every key surface.
const showChords = () => prefs.showChords !== false;
// IDs may be numbers or strings depending on the export; compare loosely.
const sameId = (a, b) => String(a) === String(b);
const songById = (id) => {
  const found = library.songs.find((s) => sameId(s.id, id));
  if (found) return found;
  // A brand-new song being edited exists only as a draft (not in
  // library.songs, so invisible to library/search/sync) until Done.
  const pending = pendingNewSong();
  return pending && sameId(pending.id, id) ? pending : undefined;
};
const localPlaylistById = (id) => localPlaylists.find((p) =>
  sameId(p.id, id) && (playlistSync?.isVisible(p.id) ?? true));
const visibleLocalPlaylists = () => localPlaylists.filter(
  (p) => playlistSync?.isVisible(p.id) ?? true);

/** Inline stroke icon (currentColor), shared style for icon-only buttons. */
function strokeIcon(className, paths) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '22');
  svg.setAttribute('height', '22');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of paths) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/** List-plus icon (playlist lines + plus): add to playlist. */
function playlistAddIcon() {
  return strokeIcon('playlist-add-icon', ['M4 6h9', 'M4 11h9', 'M4 16h6', 'M17 13v6', 'M14 16h6']);
}

/** Share icon (arrow up out of a tray). */
function shareIcon() {
  return strokeIcon('share-icon', ['M12 15V4', 'M7 9l5-5 5 5', 'M5 15v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3']);
}

/** Print icon (printer with paper). */
function printIcon() {
  return strokeIcon('print-icon', ['M7 8V4h10v4', 'M5 8h14a1 1 0 0 1 1 1v6h-4', 'M4 15V9a1 1 0 0 1 1-1', 'M7 13h10v7H7z']);
}

/** Expand icon (corner arrows): full screen. */
function fullScreenIcon() {
  return strokeIcon('full-screen-icon', ['M4 9V4h5', 'M20 9V4h-5', 'M4 15v5h5', 'M20 15v5h-5']);
}
/**
 * Resolve a playlist route id. Playlists are per-device only now: shared
 * playlist data may still exist in library.json but is never shown/used,
 * so old shared-playlist links resolve to null (not-found view).
 */
function findPlaylist(id) {
  if (id === null || id === undefined || id === '') return null;
  const local = localPlaylistById(id);
  return local ? { playlist: local, scope: 'local' } : null;
}
/** Label for a playlist stop: a note reads "Note", a song its title. */
function playlistItemLabel(item) {
  if (!item) return '';
  if (isPlaylistNote(item)) return 'Note';
  const song = songById(item.songId);
  return song ? song.title || '(untitled)' : '(song no longer in library)';
}

function playlistItemHash(playlist, index) {
  const item = playlist.items[index];
  return isPlaylistNote(item)
    ? `#/note?pl=${encodeURIComponent(playlist.id)}&i=${index}`
    : `#/song/${encodeURIComponent(item.songId)}?pl=${encodeURIComponent(playlist.id)}&i=${index}`;
}

/** Move to a playlist stop (song or note), optionally staying in Full screen. */
function goToPlaylistItem(playlist, targetIndex, { stage = false } = {}) {
  if (!playlist || targetIndex < 0 || targetIndex >= playlist.items.length) return;
  if (closeStage) {
    closeStage();
    closeStage = null;
    stageSongId = null;
  }
  stageReopen = stage;
  location.hash = playlistItemHash(playlist, targetIndex);
}

/** Prev/Next strip shared by the song page and the note page. Buttons
 *  name where they land (next/prev song title, or "Note"). */
function playlistNavBar(playlist, index, positionText) {
  const prevIndex = adjacentPlaylistItemIndex(playlist.items, index, -1);
  const nextIndex = adjacentPlaylistItemIndex(playlist.items, index, 1);
  const navBtn = (target, main, cls) =>
    h(
      'button',
      {
        type: 'button',
        class: `btn playlist-nav-btn ${cls}`,
        disabled: target < 0,
        onclick: () => goToPlaylistItem(playlist, target),
      },
      h('span', {}, main),
      target >= 0
        ? h('span', { class: 'playlist-nav-label', dir: 'auto' },
            playlistItemLabel(playlist.items[target]))
        : null,
    );
  return h(
    'div',
    { class: 'playlist-nav' },
    navBtn(prevIndex, '‹ Prev', 'playlist-nav-prev'),
    h('span', { class: 'playlist-position', dir: 'auto' }, positionText),
    navBtn(nextIndex, 'Next ›', 'playlist-nav-next'),
  );
}

async function persistLocalPlaylists() {
  const ok = await saveLocalPlaylists(localPlaylists);
  // Signed in: queue a playlist sync (offline changes replay on
  // reconnect — they differ from the last-synced base).
  playlistSync?.notifyLocalChange();
  if (!ok) {
    setSaveStatus('Warning: could not save my playlists on this device', 'general');
    renderHeader();
  }
  return ok;
}

function normalizeLibrary(data) {
  const lib = data && typeof data === 'object' ? data : {};
  const playlists = Array.isArray(lib.playlists) ? lib.playlists : [];
  for (const playlist of playlists) {
    // Accept both playlist shapes: { items: [{ songId, transpose }] } and the
    // export shape { entries|songs: [{ songId, position, transposeOffset }] }.
    if (!Array.isArray(playlist.items)) {
      const raw = playlist.entries || playlist.songs || [];
      playlist.items = [...raw]
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
        .map((entry) => ({
          songId: entry.songId,
          transpose: normalizeTranspose(entry.transpose ?? entry.transposeOffset ?? 0),
        }));
    }
    for (const item of playlist.items) {
      if (item && typeof item === 'object') item.transpose = normalizeTranspose(item.transpose);
    }
    // A song appears at most once per playlist (keep first + its key).
    const seenSongs = new Set();
    playlist.items = playlist.items.filter((item) => {
      const k = String(item.songId);
      if (seenSongs.has(k)) return false;
      seenSongs.add(k);
      return true;
    });
  }
  // Spread first so unknown fields from the export survive a save round-trip.
  return {
    ...lib,
    version: lib.version ?? 1,
    updatedAt: lib.updatedAt ?? null,
    songs: Array.isArray(lib.songs) ? lib.songs : [],
    playlists,
    // Resolved duplicate-group keys sync with the library (admin decisions).
    duplicatesResolved: Array.isArray(lib.duplicatesResolved)
      ? lib.duplicatesResolved.map(String)
      : [],
  };
}

/**
 * If a playlist arrived with `entries`/`songs` mirrors (export shape), keep
 * them in sync with `items` so a save stays readable by both shapes.
 */
function syncPlaylistMirrors() {
  for (const playlist of library.playlists) {
    const mirror = (playlist.items || []).map((item, i) => ({
      songId: item.songId,
      position: i,
      transposeOffset: item.transpose || 0,
    }));
    if (Array.isArray(playlist.entries)) playlist.entries = mirror;
    if (Array.isArray(playlist.songs)) playlist.songs = mirror.map((m) => ({ ...m }));
  }
}

// ---------------------------------------------------------------------------
// Preferences / theme
// ---------------------------------------------------------------------------

function updatePrefs(partial) {
  prefs = { ...prefs, ...partial };
  savePrefs(prefs);
  if (partial.theme) document.documentElement.dataset.theme = prefs.theme;
}

function applyViewPrefs(node) {
  node.style.setProperty('--lyric-size', `${prefs.lyricSize}px`);
  node.style.setProperty('--chord-size', `${prefs.chordSize}px`);
  if (prefs.chordColor) node.style.setProperty('--chord-color', prefs.chordColor);
  else node.style.removeProperty('--chord-color');
}

// ---------------------------------------------------------------------------
// Editing context handed to editor.js
// ---------------------------------------------------------------------------

function queueLibraryOp(op, payload) {
  pendingOps = [...pendingOps, makeOp(op, payload)];
  saveOpsQueue(pendingOps);
  // Fresh work gets the full retry schedule again if its save hits a
  // transient network failure; a pending timer for the older queue
  // is superseded by the save this edit is about to trigger.
  clearSaveRetryTimer();
  saveRetryAttempt = 0;
}

function markDirty(opEntry = null) {
  syncPlaylistMirrors();
  if (opEntry) queueLibraryOp(opEntry.op, opEntry.payload);
  dirty = true;
  if (!navigator.onLine) {
    // Offline edits queue and replay automatically on reconnect.
    saveRetryPending = true;
    setSaveStatus('Offline — edits queued, will sync when the connection returns');
    saveQueue({ library, syncPending: true, queuedAt: new Date().toISOString() });
  } else {
    setSaveStatus('Unsaved changes — saving shortly…');
    // Draft snapshot so edits survive a reload before the auto-save fires.
    saveQueue({ library, syncPending: false, queuedAt: new Date().toISOString() });
    scheduleAutoSave();
  }
  renderHeader();
}

/**
 * Debounced auto-save: a burst of edits replays through the Edge
 * Function a few seconds after editing pauses. The Save button still
 * saves now.
 */
function scheduleAutoSave() {
  if (!canSave()) return;
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => {
    if (dirty && navigator.onLine && canSave()) saveChanges();
  }, 6000);
}

/**
 * Ask before throwing away unsaved editor changes. Resolves true only
 * when the user chooses Discard. (Nothing in the editor saves before
 * Done editing, so discarding simply drops the draft.)
 */
async function confirmDiscardDraft() {
  const session = editorDraftSession();
  const title = session?.draft?.title || session?.original?.title || 'this song';
  return confirmDialog({
    title: 'Discard unsaved changes?',
    message: `Your edits to “${title}” have not been saved — nothing is saved until you tap Done editing.`,
    confirmLabel: 'Discard',
    cancelLabel: 'Keep editing',
    danger: true,
  });
}

/**
 * Done editing auto-save: run the same save/sync path as the header
 * Save button immediately. Online it replays the queued operation
 * through the Edge Function; offline it queues for reconnect
 * (saveChanges/markDirty handle both); a failed save keeps `dirty`
 * set so the header Save stays for retry.
 */
function saveAfterDoneEditing() {
  if (dirty) void saveChanges();
}

const ctx = {
  get library() {
    return library;
  },
  get account() {
    return account;
  },
  // Add-to-playlist picker Live Sets section: only when signed in
  // (null signed out, so no section and nothing fetched). A fresh
  // provider per dialog binds to the account that opened it.
  get liveSetPicker() {
    return account?.userId() ? createLiveSetPicker({ account }) : null;
  },
  get dirty() {
    return dirty;
  },
  markDirty,
  queueLibraryOp,
  get isAdmin() {
    return isAdmin();
  },
  get canAddSongs() { return canAddSongs(); },
  get canEditSongs() { return canEditSongs(); },
  get canDeleteSongs() { return canAdminTools(); },
  get showChords() {
    return showChords();
  },
  get localPlaylists() {
    return localPlaylists;
  },
  get visibleLocalPlaylists() {
    return visibleLocalPlaylists();
  },
  persistLocalPlaylists,
  rerender: () => render(),
  rerenderHeader: () => renderHeader(),
  navigate: (hash) => {
    location.hash = hash;
  },
  openSong: async (id, { edit = false } = {}) => {
    // Opening another song while a dirty draft is open would discard it:
    // confirm first (the hashchange guard covers plain link navigation).
    if (editingSongId && (!sameId(editingSongId, id) || !edit) && hasUnsavedEditorChanges()) {
      if (!(await confirmDiscardDraft())) return;
      discardEditorDraft();
      editingSongId = null;
    }
    // Opening a song from a list (e.g. just-added song from the library):
    // remember the list position so back returns to it.
    const { parts } = currentRoute();
    if (!parts.length) saveListScroll('library');
    else if (parts[0] === 'playlist' && parts[1]) saveListScroll(`playlist:${parts[1]}`);
    editingSongId = edit ? id : null;
    resetEditorSelection();
    if (edit) {
      const song = songById(id);
      if (song) beginEditorDraft(song);
    } else {
      discardEditorDraft();
    }
    const target = `#/song/${encodeURIComponent(id)}`;
    if (location.hash === target) render();
    else location.hash = target;
  },
  setEditing: async (on) => {
    if (on) {
      // Start a draft-only session: nothing saves until Done editing.
      editingSongId = currentSongId();
      resetEditorSelection();
      const song = songById(editingSongId);
      if (song) beginEditorDraft(song);
      render();
      return;
    }
    // Empty-title guard: never commit a blank title. Restore the title
    // editing started with and stay in the editor so it can be fixed.
    const titleIssue = draftTitleIssue(editorDraftSession());
    if (titleIssue) {
      const session = editorDraftSession();
      if (titleIssue.revertTitle) session.draft.title = titleIssue.revertTitle;
      await openModal({
        title: 'Title can’t be empty',
        body: h(
          'p',
          { class: 'modal-message' },
          titleIssue.revertTitle
            ? `The title was restored to “${titleIssue.revertTitle}”. ` +
              'Give the song a title, then tap Done editing again.'
            : 'Give the song a title, then tap Done editing again.',
        ),
        actions: [
          { label: 'Keep editing', kind: 'primary', onClick: (close) => close(true) },
        ],
      });
      render();
      return;
    }
    // Done editing: the one and only save point for song edits.
    const { changed, pendingDelete, isNew, song } = commitEditorDraft();
    editingSongId = null;
    resetEditorSelection();
    if (pendingDelete && song) {
      reviewReturn = false;
      if (!isNew) {
        library.songs = library.songs.filter((x) => !sameId(x.id, song.id));
        markDirty({ op: 'delete-song', payload: { songId: song.id } });
        saveAfterDoneEditing(); // delete syncs straight away too
      }
      // Deleting a never-committed new song saves nothing at all.
      location.hash = '#/';
      return;
    }
    if (isNew && song && !library.songs.some((x) => sameId(x.id, song.id))) {
      // The new song joins the library only now, on Done editing.
      library.songs.push(song);
    }
    if (changed) {
      markDirty(isNew
        ? { op: 'add-song', payload: { song: JSON.parse(JSON.stringify(song)) } }
        : { op: 'edit-song', payload: { song: JSON.parse(JSON.stringify(song)) } });
    }
    if (reviewReturn) {
      reviewReturn = false;
      songView.key = '';
      if (changed) saveAfterDoneEditing();
      location.hash = '#/review';
      maybeApplyPendingLibrary();
      return;
    }
    // Re-initialise transpose from the (possibly new) original key /
    // playlist playing key instead of keeping a pre-edit transpose.
    songView.key = '';
    render();
    // Done editing IS the save: replay the op / queue offline right
    // now instead of leaving a Save tap (or the autosave debounce)
    // behind. No-change Done (changed === false) saves nothing.
    if (changed) saveAfterDoneEditing();
    // A library update deferred behind this editor applies now
    // (blocked again if our own save is in flight; the stale guard
    // drops it if our edit is newer).
    maybeApplyPendingLibrary();
  },
  save: () => saveChanges(),
};

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

async function fetchJSON(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

async function loadAll() {
  // Retired token unlock: wipe any stored GitHub token / local-admin
  // flag / local-preview overlay from older versions on this device.
  void clearLegacyAdminStorage();
  try {
    config = { ...config, ...(await fetchJSON('config.json')) };
  } catch {
    /* keep placeholder config; accounts stay disabled, viewing works */
  }
  // Staging (*.pages.dev) swaps in the staging Supabase project here,
  // after the fetch, so it applies even if config.json failed to load.
  // No-op (same object) on every other hostname, production included.
  config = resolveConfig(config, location.hostname);

  // Accounts are optional and must never block the library: start the
  // client (handles ?code= sign-in callback, restores session) in the
  // background and re-render the header/sidebar when its state lands.
  account = createAccountClient(config);
  // Last account userId seen by the change handler below; lets it
  // tell a session restore (null -> user: keep that user's scoped
  // Live Set offline cache, purge everyone else's + legacy keys)
  // apart from sign-out / account change (user -> null/other:
  // purge ALL Live Set caches).
  let lastAccountUserId = null;
  if (!account.enabled) {
    // Live Set can never render without accounts; its offline
    // caches (including legacy unscoped ones) have no business
    // staying on the device.
    purgeLiveSetCaches();
  }
  if (account.enabled) {
    playlistSync = createPlaylistSync({
      account,
      isReady: () => localPlaylistsLoaded,
      getLocal: () => localPlaylists,
      setLocal: async (playlists) => {
        localPlaylists = playlists;
        await saveLocalPlaylists(localPlaylists);
        render();
      },
      onStatus: () => renderHeader(),
    });
    account.onChange(() => {
      const nextUserId = account.userId() ? String(account.userId()) : null;
      const prevUserId = lastAccountUserId;
      lastAccountUserId = nextUserId;
      if (prevUserId !== nextUserId) {
        clearSongBroadcastState({ revert: Boolean(prevUserId) });
      }
      restartSongBroadcast();
      // Live Set offline-cache privacy, BEFORE any re-render so the
      // next view cannot read the previous account's copy:
      // - sign-out or account change (prev user -> null/other):
      //   purge every live cache and invalidate in-flight fetches.
      // - session restore / sign-in (null -> user): keep only this
      //   user's scoped keys; purge legacy + other accounts' keys.
      // - confirmed guest (null -> null, e.g. dead refresh token):
      //   purge everything — nobody is signed in to own a copy.
      if (prevUserId !== nextUserId) {
        // Per-account UI state never carries across people: stale
        // save/queue status, editor and review position reset.
        // (Queued ops themselves stay on-device; syncQueued below
        // regenerates an accurate status for the new account.)
        setSaveStatus(''); saveError = ''; resetSaveRetry();
        editingSongId = null; reviewCurrentId = null; reviewReturn = false; reviewSkippedIds = [];
        // The draft itself too: a new account must never inherit
        // (or commit) the previous person's unsaved edits, and a
        // pending new-song draft must not render for them.
        discardEditorDraft();
        try {
          sessionStorage.removeItem('tarneema.liveSongCtx');
          sessionStorage.removeItem('tarneema.returnOrigin');
        } catch { /* private mode */ }
        const gated = ['live', 'people', 'activity', 'review'];
        if (gated.includes(currentRoute().parts[0])) location.hash = '#/';
      }
      if (prevUserId && prevUserId !== nextUserId) {
        purgeLiveSetCaches();
      } else if (nextUserId) {
        purgeLiveSetCaches({ keepUserId: nextUserId });
      } else {
        purgeLiveSetCaches();
      }
      // Signed out while looking at a live set/list: leave the live
      // view immediately (render() below also gates the route, but
      // the hash must not keep pointing at the previous account's
      // set for the next person who signs in on this device).
      if (!nextUserId && currentRoute().parts[0] === 'live') {
        location.hash = '#/';
      }
      // A profile dialog belongs to the account that opened it:
      // sign-out / account change closes it rather than letting it
      // save (or keep prompting) as the previous person. The
      // required prompt's own Sign out button lands here too.
      if (profileDialogState && profileDialogState.userId !== nextUserId) {
        profileDialogState.close?.('account-changed');
      }
      render();
      // Signed in (fresh sign-in or session restore) with no display
      // name on the profile: prompt for one, non-dismissibly. No-op
      // for guests, unavailable, and anyone who already has a name.
      maybePromptForProfileName();
      // Signed in: pull/push playlists; signed out: back to local-only.
      playlistSync.accountChanged();
      // Signed in (or role landed) with queued ops: replay them.
      if (pendingOps.length && navigator.onLine && accountRole()) syncQueued();
    });
    account.init().catch(() => { /* init never throws; belt and braces */ });
  }

  let fetched = null;
  try {
    const initial = await fetchLibraryConditional({ prev: {} });
    libraryValidators = initial.validators;
    fetched = normalizeLibrary(initial.data);
    idbSetLibrary(fetched);
  } catch {
    fetched = await idbGetLibrary();
    if (fetched) fetched = normalizeLibrary(fetched);
  }


  // My playlists live outside the shared library: library updates, admin
  // saves and the offline queue never touch them.
  localPlaylists = await loadLocalPlaylists();
  localPlaylistsLoaded = true;
  playlistSync?.poke();
  const queue = await loadQueue();
  pendingOps = normalizeOpsQueue(await loadOpsQueue());

  if (queue && queue.library) {
    library = normalizeLibrary(queue.library);
    dirty = true;
    setSaveStatus(queue.syncPending
      ? 'Offline edits waiting to sync'
      : 'Unsaved changes restored');
  } else if (fetched) {
    library = fetched;
  } else {
    library = normalizeLibrary(null);
    loadError =
      'Could not load data/library.json. If this is a fresh deploy, add the library file; ' +
      'if you are offline, open the app once while online so it can cache the library.';
  }
  if (pendingOps.length) dirty = true;
  if (pendingOps.length && queue?.syncPending) saveRetryPending = true;
  if (dirty && !pendingOps.length) {
    // A pre-role-editing snapshot with no queued operations cannot be
    // published (there is no whole-library save path any more). Keep it
    // visible with Discard as the way out rather than silently dropping
    // or silently keeping it forever.
    saveError = 'Unsaved changes from an older version cannot be published — Discard to reload the published library.';
    setSaveStatus(saveError);
  }
  noteCanonicalLibrary(fetched || library);
  render();
  restartSongBroadcast();
  if (navigator.onLine && canSave()) syncQueued();
}

// --- Live library updates -------------------------------------------------
// Poll the published library conditionally every 2.5s while visible
// so an edit saved on another device appears here — open song,
// playlist/Live Set titles and keys, Full screen — within one poll
// of the Pages deploy landing, preserving transpose/scroll/view
// prefs. Never clobbers local work: dirty/queued/saving edits, an
// open editor draft, a modal, typing or a playlist drag defer the
// update (stashed, with a status note while editing) and it applies
// as soon as the way is clear. See js/library-live.js.
let libraryValidators = {}; // GET { etag, lastModified, textHash }
let libraryHeadValidators = null; // HEAD baseline (headers only)
let libraryHeadSupported = true;
let libraryGetTick = 0; // slower GET cadence if HEAD unsupported
let pendingLibraryUpdate = null; // fetched library awaiting a clear moment
let libraryPollInFlight = false;
let libraryPollFailures = 0;
let libraryPollSkip = 0;
let lastOwnSaveAt = 0;
let ownSaveChecks = null; // saved songs awaiting deploy confirmation

// Instant song broadcasts: provisional overlays awaiting canonical
// confirmation from the poll. canonicalLibraryMs is the updatedAt of
// the last confirmed published library; entries newer than it are
// provisional and revert if Pages never confirms them.
let canonicalLibraryMs = 0;
const provisionalSongs = new Map(); // songId -> {event, canonicalSong, timer}
const deferredSongEvents = new Map(); // songId -> event (editor/modal/…)
const seenBroadcastIds = new Set();
const lastBroadcastBySongMs = new Map();
let closeSongBroadcast = null;
let songBroadcastUserId = null;

function libraryApplyBlocked() {
  const active = document.activeElement;
  return decideLibraryApply({
    dirty,
    saving,
    pendingOps: pendingOps.length,
    editing: Boolean(editingSongId),
    modalOpen: isModalOpen(),
    typing: Boolean(active && /INPUT|TEXTAREA|SELECT/.test(active.tagName)),
    dragging: Boolean(document.querySelector('.playlist-dragging')),
  }) === 'defer';
}

function noteCanonicalLibrary(libraryLike) {
  const ms = Date.parse(libraryLike?.updatedAt || '') || 0;
  if (ms > canonicalLibraryMs && !provisionalSongs.size) canonicalLibraryMs = ms;
  else if (ms > canonicalLibraryMs &&
      [...provisionalSongs.values()].every((e) => e.event.libraryUpdatedAtMs <= ms)) {
    canonicalLibraryMs = ms;
  }
}

function expireProvisional(songId) {
  const entry = provisionalSongs.get(String(songId));
  if (!entry) return;
  if (libraryApplyBlocked()) {
    entry.timer = setTimeout(() => expireProvisional(songId), 5000);
    return;
  }
  provisionalSongs.delete(String(songId));
  // Revert to the canonical song captured before the overlay (or
  // remove a provisional add). Queued local ops re-apply on top.
  const fresh = JSON.parse(JSON.stringify(library));
  const i = fresh.songs.findIndex((x) => String(x.id) === String(songId));
  if (entry.canonicalSong) {
    if (i >= 0) fresh.songs[i] = entry.canonicalSong;
    else fresh.songs.push(entry.canonicalSong);
  } else if (i >= 0) fresh.songs.splice(i, 1);
  fresh.updatedAt = canonicalLibraryMs
    ? new Date(canonicalLibraryMs).toISOString() : fresh.updatedAt;
  reapplyPendingOps(fresh, pendingOps);
  if (JSON.stringify(fresh) !== JSON.stringify(library)) applyLibraryUpdate(fresh);
}

function applyProvisionalSongEvent(event) {
  const key = String(event.songId);
  const existing = provisionalSongs.get(key);
  if (existing) clearTimeout(existing.timer);
  const canonicalSong = existing
    ? existing.canonicalSong
    : (() => {
        const cur = library.songs.find((x) => String(x.id) === key);
        return cur ? JSON.parse(JSON.stringify(cur)) : null;
      })();
  const entry = { event, canonicalSong, timer: null };
  entry.timer = setTimeout(() => expireProvisional(key), PROVISIONAL_TIMEOUT_MS);
  provisionalSongs.set(key, entry);
  lastBroadcastBySongMs.set(key, event.libraryUpdatedAtMs);
  const fresh = reapplyPendingOps(overlaySongEvent(library, event), pendingOps);
  if (JSON.stringify(fresh) !== JSON.stringify(library)) applyLibraryUpdate(fresh);
}

function handleSongBroadcast(raw) {
  const event = validateSongBroadcast(raw);
  if (!event) return;
  if (event.op === 'refresh') { void refreshLibraryIfChanged(); return; }
  if (isStaleSongEvent(event, {
    canonicalMs: canonicalLibraryMs,
    seenEventIds: seenBroadcastIds,
    lastBySongMs: lastBroadcastBySongMs,
  })) return;
  seenBroadcastIds.add(event.eventId);
  if (seenBroadcastIds.size > 200) {
    seenBroadcastIds.delete(seenBroadcastIds.values().next().value);
  }
  if (libraryApplyBlocked()) {
    deferredSongEvents.set(String(event.songId), event);
    if (editingSongId) {
      setSaveStatus(
        'Library updated elsewhere — it will apply when you finish editing',
        'general');
      renderHeader();
    }
    return;
  }
  applyProvisionalSongEvent(event);
}

function maybeApplyDeferredSongEvents() {
  if (!deferredSongEvents.size || libraryApplyBlocked()) return;
  const events = [...deferredSongEvents.values()]
    .sort((a, b) => a.libraryUpdatedAtMs - b.libraryUpdatedAtMs);
  deferredSongEvents.clear();
  for (const event of events) {
    if (!isStaleSongEvent(event, {
      canonicalMs: canonicalLibraryMs, lastBySongMs: lastBroadcastBySongMs,
    })) applyProvisionalSongEvent(event);
  }
}

/** Reconcile provisionals against a canonical library; returns the
 *  library to apply (canonical + still-unconfirmed overlays). */
function reconcileWithProvisionals(fresh) {
  if (!provisionalSongs.size) { noteCanonicalLibrary(fresh); return fresh; }
  const timers = new Map([...provisionalSongs].map(([k, e]) => [k, e.timer]));
  const { library: reconciled, confirmed, canonicalMs } =
    reconcileProvisionals(fresh, provisionalSongs);
  for (const key of confirmed) clearTimeout(timers.get(key));
  if (canonicalMs > canonicalLibraryMs &&
      [...provisionalSongs.values()].every(
        (e) => e.event.libraryUpdatedAtMs <= canonicalMs)) {
    canonicalLibraryMs = canonicalMs;
  }
  // Deferred events the canonical copy already includes are moot.
  for (const [key, event] of [...deferredSongEvents]) {
    if (event.libraryUpdatedAtMs <= canonicalMs) deferredSongEvents.delete(key);
  }
  return reconciled;
}

function clearSongBroadcastState({ revert = false } = {}) {
  deferredSongEvents.clear();
  seenBroadcastIds.clear();
  lastBroadcastBySongMs.clear();
  const entries = [...provisionalSongs.entries()];
  provisionalSongs.clear();
  for (const [, entry] of entries) clearTimeout(entry.timer);
  if (revert && entries.length) {
    const fresh = JSON.parse(JSON.stringify(library));
    for (const [key, entry] of entries) {
      const i = fresh.songs.findIndex((x) => String(x.id) === key);
      if (entry.canonicalSong) {
        if (i >= 0) fresh.songs[i] = entry.canonicalSong;
        else fresh.songs.push(entry.canonicalSong);
      } else if (i >= 0) fresh.songs.splice(i, 1);
    }
    fresh.updatedAt = canonicalLibraryMs
      ? new Date(canonicalLibraryMs).toISOString() : fresh.updatedAt;
    reapplyPendingOps(fresh, pendingOps);
    if (JSON.stringify(fresh) !== JSON.stringify(library)) {
      applyLibraryUpdate(fresh);
    }
  }
}

function restartSongBroadcast() {
  const userId = account?.userId() ? String(account.userId()) : null;
  if (userId === songBroadcastUserId && closeSongBroadcast) return;
  if (closeSongBroadcast) closeSongBroadcast();
  closeSongBroadcast = null;
  songBroadcastUserId = userId;
  if (!userId || !account?.enabled) return;
  closeSongBroadcast = connectSongBroadcast(account, {
    onEvent: handleSongBroadcast,
    onStatus: () => {},
  });
}

/**
 * Swap in a fetched library. Mutates the library object in place
 * so references already handed out (Live Set ctx) stay current;
 * re-renders the current route preserving scroll (transpose and
 * view prefs live outside the library and are untouched); updates
 * or closes Full screen; notifies Live Set to refresh titles/keys.
 */
function applyLibraryUpdate(fresh) {
  const openId = currentSongId();
  const openDiff = diffSong(library, fresh, openId);
  const stageDiff = stageSongId !== null && stageSongId !== undefined
    ? diffSong(library, fresh, stageSongId)
    : null;
  for (const key of Object.keys(library)) {
    if (!(key in fresh)) delete library[key];
  }
  Object.assign(library, fresh);
  idbSetLibrary(library);
  window.dispatchEvent(new CustomEvent('tarneema:library-updated'));
  if (closeStage && stageDiff) {
    if (stageDiff.deleted) {
      // Keep the lyrics on screen mid-performance with a banner;
      // closing Full screen lands on the not-found song page.
      closeStage.markDeleted?.();
      setSaveStatus('This song was deleted from the library', 'general');
    } else if (stageDiff.changed && stageDiff.song) {
      closeStage.update?.(stageDiff.song);
    }
  }
  if (openDiff.deleted) {
    setSaveStatus('This song was deleted from the library', 'general');
  } else if (openDiff.changed) {
    setSaveStatus('Song updated', 'general');
  }
  const route = currentRoute().parts[0] || '';
  if (libraryUpdateNeedsRender({ route, openSongChanged: openDiff.changed })) {
    const y = window.scrollY;
    render();
    window.scrollTo(0, y);
  }
}

/** Apply a deferred update if the way is now clear. */
function maybeApplyPendingLibrary() {
  maybeApplyDeferredSongEvents();
  if (!pendingLibraryUpdate || libraryApplyBlocked()) return;
  const fresh = reconcileWithProvisionals(pendingLibraryUpdate);
  pendingLibraryUpdate = null;
  if (isStaleDeploy({
    currentUpdatedAt: library.updatedAt,
    freshUpdatedAt: fresh.updatedAt,
    msSinceOwnSave: Date.now() - lastOwnSaveAt,
    ownSaveChecks,
    freshLibrary: fresh,
  })) {
    // Our own just-saved edit is newer than this copy: drop it;
    // polling will fetch the deployed version when it lands.
    return;
  }
  ownSaveChecks = null; // confirmed absorbed (or no longer relevant)
  reapplyPendingOps(fresh, pendingOps);
  if (JSON.stringify(fresh) === JSON.stringify(library)) return;
  applyLibraryUpdate(fresh);
}

async function refreshLibraryIfChanged() {
  if (!navigator.onLine || libraryPollInFlight) return;
  if (libraryPollSkip > 0) {
    libraryPollSkip -= 1;
    return;
  }
  libraryPollInFlight = true;
  let pendingHeadValidators = null;
  try {
    // HEAD-first: headers only in the steady state. GitHub Pages
    // answers conditional GETs with a full 200 about half the time
    // (measured), so a GET poll at 2.5s could burn hundreds of
    // MB/hour; HEAD never carries a body on either host.
    if (libraryHeadSupported) {
      let head;
      try {
        head = await checkLibraryHead({ prev: libraryHeadValidators });
      } catch (err) {
        if (err.status === 405 || err.status === 501) {
          libraryHeadSupported = false;
        } else {
          throw err;
        }
      }
      if (head) {
        if (!head.changed) {
          libraryPollFailures = 0;
          maybeApplyPendingLibrary();
          return;
        }
        // First HEAD after load: if it matches the copy we loaded
        // (GET ETag, weak/strong normalised), baseline it without
        // downloading the library again.
        if (!libraryHeadValidators && libraryValidators.etag &&
            normalizeEtag(libraryValidators.etag) === head.validators.etag) {
          libraryHeadValidators = head.validators;
          libraryPollFailures = 0;
          maybeApplyPendingLibrary();
          return;
        }
        // Something moved: fall through to the full fetch, and
        // baseline HEAD only once that fetch succeeds.
        pendingHeadValidators = head.validators;
      }
    } else {
      // No HEAD support: conditional GET at ~10s cadence instead.
      libraryGetTick += 1;
      if (libraryGetTick % 4 !== 1) {
        maybeApplyPendingLibrary();
        return;
      }
    }
    const result = await fetchLibraryConditional({
      prev: libraryValidators,
    });
    libraryValidators = result.validators;
    if (pendingHeadValidators) {
      libraryHeadValidators = pendingHeadValidators;
    }
    libraryPollFailures = 0;
    if (!result.changed) {
      maybeApplyPendingLibrary();
      return;
    }
    if (!isPlausibleLibrary(result.data)) {
      // Captive portal / bad deploy / truncated file: never swap
      // a sane library for junk. Back off; a fixed deploy has a
      // new ETag and will be fetched then.
      throw new Error('implausible library payload');
    }
    const fresh = reapplyPendingOps(
      reconcileWithProvisionals(normalizeLibrary(result.data)), pendingOps);
    if (JSON.stringify(fresh) === JSON.stringify(library)) {
      ownSaveChecks = null;
      return;
    }
    if (isStaleDeploy({
      currentUpdatedAt: library.updatedAt,
      freshUpdatedAt: fresh.updatedAt,
      msSinceOwnSave: Date.now() - lastOwnSaveAt,
      ownSaveChecks,
      freshLibrary: fresh,
    })) {
      return; // deploy still serving pre-edit file; keep polling
    }
    if (ownSaveChecks?.length &&
        Date.parse(fresh.updatedAt || '') < Date.parse(library.updatedAt || '')) {
      // Confirmation window expired without the deploy absorbing
      // our save: applying the published copy, but say so plainly
      // rather than silently reverting the local edit.
      setSaveStatus(
        'Warning: published library may not include your last save yet',
        'general');
    }
    ownSaveChecks = null;
    if (libraryApplyBlocked()) {
      pendingLibraryUpdate = fresh;
      if (editingSongId) {
        setSaveStatus(
          'Library updated elsewhere — it will apply when you finish editing',
          'general');
        renderHeader();
      }
      return;
    }
    pendingLibraryUpdate = null;
    applyLibraryUpdate(fresh);
  } catch {
    // Offline/stale is fine; back off and let a later poll retry.
    libraryPollFailures += 1;
    libraryPollSkip = pollSkipTicks(libraryPollFailures);
  } finally {
    libraryPollInFlight = false;
  }
}

async function reloadLibraryFromSource() {
  try {
    const fetched = normalizeLibrary(await fetchJSON('data/library.json'));
    library = fetched;
    libraryValidators = {};
    libraryHeadValidators = null;
    pendingLibraryUpdate = null;
    idbSetLibrary(fetched);
    dirty = false;
    loadError = '';
  } catch {
    loadError = 'Could not reload data/library.json.';
  }
  render();
}

// ---------------------------------------------------------------------------
// Saving (role operations via the Edge Function / offline queue)
// ---------------------------------------------------------------------------

async function saveChanges() {
  if (saving) {
    // A newer commit (e.g. Done editing) landed mid-save: re-run once
    // this save finishes so it is not silently marked saved.
    saveAgain = true;
    return;
  }
  clearTimeout(autoSaveTimer);
  // This attempt supersedes any scheduled auto-retry; the attempt
  // counter survives so repeated failures keep backing off.
  clearSaveRetryTimer();
  syncPlaylistMirrors();
  if (!canSave()) {
    // No queued operations: nothing to publish. A dirty flag here is a
    // leftover from a save that just completed (saveAgain race), not a
    // permissions problem — clear it instead of nagging.
    if (dirty) {
      dirty = false;
      saveError = '';
      if (!saveStatus.startsWith('Saved')) setSaveStatus('');
      void clearQueue();
      renderHeader();
    }
    return;
  }
  library.updatedAt = new Date().toISOString();
  if (!navigator.onLine) {
    dirty = true; // queued, not saved yet — Save stays available
    await saveQueue({ library, syncPending: true, queuedAt: new Date().toISOString() });
    await saveOpsQueue(pendingOps);
    saveRetryPending = true; // online/visibility return retries it
    setSaveStatus('Offline — edits queued, will sync when the connection returns');
    renderHeader();
    return;
  }
  saving = true;
  const saveAccountId = account?.userId() ? String(account.userId()) : null;
  setSaveStatus('Saving…');
  renderHeader();
  try {
    // Replay queued operations through the Edge Function, which
    // re-checks the role server-side per op. Ops the signed-in role
    // cannot perform stay queued on this device.
    if (pendingOps.length && account?.enabled && accountRole()) {
      const replayable = [];
      const held = [];
      for (const entry of pendingOps) {
        if (canPerformOp(accountRole(), entry.op)) replayable.push(entry);
        else held.push(entry);
      }
      if (replayable.length) {
        const { remaining, error } = await replayOps(replayable, (op, payload) =>
          account.callLibraryOp(op, payload));
        if (!error) {
          // Remember what we saved so the live poll can tell a
          // stale pre-deploy copy from one that absorbed our edit.
          const checks = replayable.flatMap((entry) => {
            if ((entry.op === 'edit-song' || entry.op === 'add-song') &&
                entry.payload?.song) {
              return [{
                songId: entry.payload.song.id,
                songJson: JSON.stringify(entry.payload.song),
              }];
            }
            if (entry.op === 'delete-song') {
              return [{ songId: entry.payload?.songId, deleted: true }];
            }
            return [];
          });
          if (checks.length) ownSaveChecks = checks;
        }
        // Remove only ops that actually landed; ops queued WHILE this
        // save was in flight must survive (they were being dropped).
        const remainingIds = new Set(remaining.map((e) => e.id));
        const doneIds = new Set(replayable.filter((e) => !remainingIds.has(e.id)).map((e) => e.id));
        pendingOps = pendingOps.filter((e) => !doneIds.has(e.id));
        await saveOpsQueue(pendingOps);
        if (error) {
          // Duplicate title on add: the contributor already confirmed
          // in the Add dialog if it existed then; a race means asking
          // once more, then retrying with allowDuplicate.
          const failed = remaining[0];
          if (error.code === 'duplicate-title' && failed?.op === 'add-song') {
            const anyway = await confirmDialog({
              title: 'Song already exists',
              message: `${error.message} Add another song with this title anyway?`,
              confirmLabel: 'Add anyway',
              cancelLabel: 'Keep on this device',
            });
            if (anyway) {
              failed.payload = { ...failed.payload, allowDuplicate: true };
              await saveOpsQueue(pendingOps);
              saving = false;
              return saveChanges();
            }
          }
          throw error;
        }
      }
    }
    if (!pendingOps.length) {
      await clearOpsQueue();
      await clearQueue();
      dirty = saveAgain;
      resetSaveRetry(); // landed: no timer, no stale queued status
      lastOwnSaveAt = Date.now();
      idbSetLibrary(library);
      saveError = '';
      setSaveStatus(`Saved ✓ ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`);
    } else {
      // Queued ops exist but this account's role cannot perform them
      // (or nobody is signed in): keep everything on-device, say so
      // plainly. Signing in with a sufficient role replays them.
      dirty = true;
      resetSaveRetry(); // waiting on sign-in/role, not the network
      await saveQueue({ library, syncPending: true, queuedAt: new Date().toISOString() });
      saveError = 'Your account role does not allow that change — it is kept on this device.'; setSaveStatus(saveError);
    }
  } catch (err) {
    dirty = true;
    await saveOpsQueue(pendingOps);
    await saveQueue({ library, syncPending: true, queuedAt: new Date().toISOString() });
    const accountNow = account?.userId() ? String(account.userId()) : null;
    if (!pendingOps.length || accountNow !== saveAccountId) {
      // Queue discarded, or account switched, while the failure was
      // being persisted: ops stay queued on-device, but this attempt
      // must not set retry state/status for another account. The
      // sign-in sync replays them under the new account as before.
      resetSaveRetry();
    } else if (isNetworkSaveError(err)) {
      // Transient fetch failure: ops stay queued in order (partial
      // progress already removed above) and retry automatically
      // with backoff. The server ops are idempotent, so replaying
      // an op whose response was lost cannot duplicate it.
      saveRetryPending = true;
      const scheduled = scheduleSaveRetry();
      saveError = scheduled
        ? 'Could not reach the server — queued, retrying automatically…'
        : !navigator.onLine
          ? 'Could not reach the server — queued, will retry when the connection returns'
          : 'Could not reach the server — queued, tap Retry save to try again';
      setSaveStatus(saveError);
    } else {
      // HTTP failure (4xx role/conflict/limit, 5xx): never auto-retry
      // on a timer — the user resolves it / taps Retry save.
      resetSaveRetry();
      saveError = opErrorMessage(err); setSaveStatus(saveError);
    }
  } finally {
    saving = false;
    render();
    maybeApplyPendingLibrary();
    if (saveAgain) {
      saveAgain = false;
      if (dirty) void saveChanges();
    }
  }
}

async function syncQueued() {
  if (saving || !canSave()) return;
  const queue = await loadQueue();
  if (!pendingOps.length && !(queue && queue.syncPending)) return;
  // The in-memory library is at least as new as the queued snapshot (it was
  // loaded from it, or edited since), so save it rather than rewinding.
  dirty = true;
  await saveChanges();
}

/**
 * Schedule the next automatic retry of the queued ops after a
 * transient network failure (2s / 5s / 15s backoff). Returns false
 * when the schedule is exhausted or there is nothing network-queued
 * to retry — the queue then waits for an online/visibility return
 * (retryQueuedSaveNow) or a manual Retry save, still in order.
 */
function scheduleSaveRetry() {
  if (saveRetryTimer) return true; // a retry is already scheduled
  if (!saveRetryPending || !pendingOps.length || !navigator.onLine) return false;
  const delay = saveRetryDelayMs(saveRetryAttempt);
  if (delay === null) return false;
  saveRetryAttempt += 1;
  saveRetryTimer = setTimeout(() => {
    saveRetryTimer = null;
    if (!saveRetryPending || !pendingOps.length) return;
    // Went offline during the backoff: don't burn the attempt on a
    // fetch that cannot leave the device — the online event retries.
    // Say so instead of leaving a stale 'retrying automatically…'.
    if (!navigator.onLine) {
      saveRetryAttempt = Math.max(0, saveRetryAttempt - 1);
      saveError = 'Offline — edits queued, will sync when the connection returns';
      setSaveStatus(saveError);
      renderHeader();
      return;
    }
    void saveChanges();
  }, delay);
  return true;
}

/**
 * Connection is back / app returned to the foreground with a
 * network-queued save: retry now with a fresh backoff schedule.
 * No-op unless the queue is actually waiting on the network, so
 * role/conflict queues are never hammered by tab switches.
 */
function retryQueuedSaveNow() {
  if (!saveRetryPending || !pendingOps.length || !navigator.onLine) return;
  clearSaveRetryTimer();
  saveRetryAttempt = 0;
  void syncQueued();
}

// ---------------------------------------------------------------------------
// Account (optional Supabase sign-in; guest mode unchanged)
// ---------------------------------------------------------------------------

async function signInDialog() {
  if (!account?.enabled) return;
  let closeDialog = null;
  let cooldownTimer = null;
  const emailInput = h('input', {
    class: 'field-input', type: 'email', autocomplete: 'email',
    placeholder: 'you@example.com', dir: 'ltr', inputmode: 'email',
  });
  const codeInput = h('input', {
    class: 'field-input account-code-input', type: 'text', autocomplete: 'one-time-code',
    placeholder: '123456', dir: 'ltr', inputmode: 'numeric', pattern: '[0-9]*',
    maxlength: '10', 'aria-label': 'Sign-in code',
  });
  const statusEl = h('p', { class: 'form-error account-status', role: 'alert', 'aria-live': 'polite' });
  const emailStep = h('div', { class: 'account-step' });
  const codeStep = h('div', { class: 'account-step', hidden: true });
  const setStep = (code) => {
    emailStep.hidden = code;
    codeStep.hidden = !code;
    statusEl.textContent = '';
    (code ? codeInput : emailInput).focus();
  };
  const sendCodeBtn = h('button', { type: 'button', class: 'btn btn-primary account-wide-btn' },
    'Email me a sign-in code');
  const resendBtn = h('button', { type: 'button', class: 'btn btn-ghost account-wide-btn' },
    'Resend code');
  const startCooldown = () => {
    let left = 30;
    resendBtn.disabled = true;
    resendBtn.textContent = `Resend code (${left}s)`;
    clearInterval(cooldownTimer);
    cooldownTimer = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearInterval(cooldownTimer);
        resendBtn.disabled = false;
        resendBtn.textContent = 'Resend code';
      } else resendBtn.textContent = `Resend code (${left}s)`;
    }, 1000);
  };
  const sendCode = async () => {
    statusEl.textContent = 'Sending…';
    sendCodeBtn.disabled = true;
    const res = await account.sendEmailCode(emailInput.value);
    sendCodeBtn.disabled = false;
    if (!res.ok) { statusEl.textContent = res.message; return; }
    codeStep.querySelector('.account-code-sent').textContent =
      `We emailed a sign-in code to ${emailInput.value.trim()}. Enter it here — ` +
      'this signs in this app, even from your home screen.';
    setStep(true);
    startCooldown();
  };
  const sendLink = async () => {
    statusEl.textContent = 'Sending…';
    const res = await account.sendMagicLink(emailInput.value);
    statusEl.textContent = res.ok
      ? 'Check your email for a sign-in link.'
      : res.message;
  };
  const verify = async () => {
    statusEl.textContent = 'Checking…';
    const res = await account.verifyEmailCode(emailInput.value, codeInput.value);
    if (!res.ok) { statusEl.textContent = res.message; codeInput.select(); return; }
    clearInterval(cooldownTimer);
    if (closeDialog) closeDialog('signed-in');
  };
  sendCodeBtn.addEventListener('click', sendCode);
  resendBtn.addEventListener('click', async () => {
    statusEl.textContent = 'Sending…';
    const res = await account.sendEmailCode(emailInput.value);
    statusEl.textContent = res.ok ? 'New code sent.' : res.message;
    if (res.ok) startCooldown();
  });
  emailInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendCode(); }
  });
  codeInput.addEventListener('input', () => {
    codeInput.value = codeInput.value.replace(/\D/g, '').slice(0, 10);
  });
  codeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); verify(); }
  });
  emailStep.append(
    field('Email', emailInput),
    sendCodeBtn,
  );
  codeStep.append(
    h('p', { class: 'modal-message account-code-sent' }, ''),
    field('Sign-in code', codeInput),
    h('button', {
      type: 'button', class: 'btn btn-primary account-wide-btn', onclick: verify,
    }, 'Verify code and sign in'),
    resendBtn,
    h('button', {
      type: 'button', class: 'btn btn-ghost account-wide-btn',
      onclick: () => { clearInterval(cooldownTimer); codeInput.value = ''; setStep(false); },
    }, 'Use a different email'),
  );
  const body = h(
    'div', { class: 'account-dialog' },
    h('p', { class: 'modal-message' },
      'No account needed to view songs — an account syncs your playlists ' +
      'and favourites across your devices.'),
    emailStep,
    codeStep,
    statusEl,
  );
  await openModal({
    title: 'Sign in',
    body,
    actions: [{ label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) }],
    dismissible: false,
    onOpen: (close) => { closeDialog = close; },
  });
  clearInterval(cooldownTimer);
}


/**
 * Decode a chosen picture honouring EXIF orientation, so a portrait
 * phone photo is not sideways in the crop or the saved avatar.
 * createImageBitmap with imageOrientation:'from-image' is the
 * primary path; browsers that reject the options bag (older Safari)
 * fall back to an <img> (which applies EXIF orientation itself),
 * then to a plain bitmap as a last resort. Oversized images are downscaled to a 2048px
 * longest side where supported, so a 50MP photo cannot exhaust
 * phone memory while cropping. Returns { source, width, height,
 * close() } — close() releases the bitmap / object URL.
 */
async function decodeAvatarImage(file) {
  const finishBitmap = async (bitmap) => {
    const longest = Math.max(bitmap.width, bitmap.height);
    if (longest > 2048) {
      try {
        const ratio = 2048 / longest;
        const smaller = await createImageBitmap(bitmap, {
          resizeWidth: Math.max(1, Math.round(bitmap.width * ratio)),
          resizeHeight: Math.max(1, Math.round(bitmap.height * ratio)),
          resizeQuality: 'high',
        });
        if (smaller.width < bitmap.width || smaller.height < bitmap.height) {
          bitmap.close?.();
          bitmap = smaller;
        } else {
          smaller.close?.();
        }
      } catch { /* keep the full-size bitmap */ }
    }
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      close: () => bitmap.close?.(),
    };
  };
  if (typeof createImageBitmap === 'function') {
    try {
      return await finishBitmap(
        await createImageBitmap(file, { imageOrientation: 'from-image' }));
    } catch { /* options bag rejected — try the <img> path next */ }
  }
  // <img> applies EXIF orientation itself in modern browsers, so it
  // beats a plain createImageBitmap (which may ignore EXIF on
  // Safari and would frame/save the photo sideways).
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    if (!img.naturalWidth || !img.naturalHeight) throw new Error('decode');
    return {
      source: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      close: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    if (typeof createImageBitmap === 'function') {
      return finishBitmap(await createImageBitmap(file));
    }
    throw err;
  }
}

/** Render the chosen crop square to a 256px JPEG blob. */
function encodeAvatarCrop(decoded, state) {
  const rect = cropSourceRect(state);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = AVATAR_OUTPUT_SIZE;
  const ctx = canvas.getContext('2d');
  // JPEG has no transparency: transparent PNGs land on white,
  // not the canvas default black.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, AVATAR_OUTPUT_SIZE, AVATAR_OUTPUT_SIZE);
  ctx.drawImage(decoded.source,
    rect.x, rect.y, rect.size, rect.size,
    0, 0, AVATAR_OUTPUT_SIZE, AVATAR_OUTPUT_SIZE);
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => {
      canvas.width = canvas.height = 0; // release backing store
      if (b) resolve(b); else reject(new Error('encode'));
    }, 'image/jpeg', 0.85));
}

/** Upload to avatars/<user-id>/avatar.jpg; returns its public URL. */
async function uploadAvatar(account, userId, blob) {
  const token = await account.accessToken();
  return uploadAvatarObject({
    supabaseUrl: account.supabaseUrl,
    anonKey: account.anonKey,
    accessToken: token,
    userId,
    blob,
  });
}

/**
 * Profile dialog: first + last name (both compulsory — the band
 * sees the full name in Live Set presence/member lists; stored
 * joined in display_name, no schema change) + optional uploaded
 * photo with an inline circular crop step, initial-letter avatar
 * as fallback/preview. Two entries:
 * - sidebar Account -> Profile (dismissible, Cancel), and
 * - required prompt on sign-in/session restore when the profile is
 *   missing a first or last name (non-dismissible: no Escape/
 *   backdrop/Cancel; Save or Sign out are the only ways out).
 * One dialog at a time, bound to the account that opened it: the
 * account-change handler closes it on sign-out/account switch, and
 * save re-checks the account before and after the PATCH, so it can
 * never write one person's name onto another's profile.
 */
async function profileDialog({ required = false } = {}) {
  if (!account?.enabled || profileDialogState) return null;
  const userId = account.userId() ? String(account.userId()) : null;
  if (!userId) return null; // guests never see this
  const { user, profile } = account.state;
  const email = profile?.email || user?.email || '';
  // Existing display_name splits first word / rest; a legacy
  // one-word name pre-fills first name only and the required
  // prompt (needsDisplayName) brings the user here to add the rest.
  const existingName = splitDisplayName(
    profile?.display_name
      || user?.user_metadata?.full_name || user?.user_metadata?.name || '');
  const firstNameInput = h('input', {
    class: 'field-input', type: 'text', dir: 'auto', required: true,
    autocomplete: 'given-name', enterkeyhint: 'next', maxlength: '100',
    value: existingName.firstName,
    placeholder: 'First name',
    'aria-label': 'First name (required)',
  });
  const lastNameInput = h('input', {
    class: 'field-input', type: 'text', dir: 'auto', required: true,
    autocomplete: 'family-name', enterkeyhint: 'done', maxlength: '100',
    value: existingName.lastName,
    placeholder: 'Last name',
    'aria-label': 'Last name (required)',
  });
  const statusEl = h('p', {
    class: 'form-error account-status', role: 'alert', 'aria-live': 'polite',
  });
  // Photo: upload/take picture only (no URL field — nobody has one).
  // Cropped by the user, resized/compressed client-side, stored in
  // the avatars bucket at <user-id>/avatar.jpg; avatar_url holds
  // its public URL. No photo -> first+last initials everywhere.
  let avatarUrl = profile?.avatar_url || '';
  let pendingPhoto = null; // Blob awaiting upload on Save
  let pendingPreviewUrl = null; // object URL for pendingPhoto
  let removePhoto = false;
  let crop = null; // { decoded, state } while the crop step is open
  const photoInput = h('input', {
    type: 'file', accept: 'image/*', class: 'visually-hidden',
    'aria-label': 'Upload or take a profile picture',
  });
  const preview = h('span', { class: 'profile-dialog-preview' });
  const renderPreview = () => {
    preview.replaceChildren(avatarEl({
      display_name: `${firstNameInput.value} ${lastNameInput.value}`.trim(),
      email,
      avatar_url: removePhoto ? '' : avatarUrl,
    }, 'live-avatar live-avatar-large'));
  };
  firstNameInput.addEventListener('input', renderPreview);
  lastNameInput.addEventListener('input', renderPreview);
  const photoBtn = h('button', {
    type: 'button', class: 'btn btn-ghost',
    onclick: () => photoInput.click(),
  }, avatarUrl ? 'Change photo' : 'Upload / take picture');
  const removeBtn = h('button', {
    type: 'button', class: 'btn btn-ghost',
    onclick: () => {
      pendingPhoto = null; removePhoto = true; avatarUrl = '';
      if (pendingPreviewUrl) URL.revokeObjectURL(pendingPreviewUrl);
      pendingPreviewUrl = null;
      removeBtn.hidden = true; photoBtn.textContent = 'Upload / take picture';
      renderPreview();
    },
  }, 'Remove photo');
  removeBtn.hidden = !avatarUrl;

  // --- Inline crop step -------------------------------------------------
  // Square stage, circular mask (dimmed outside the circle is what
  // gets cut), drag to position, pinch or slider to zoom. The
  // preview canvas draws the same decoded bitmap the 256px output
  // is rendered from, so EXIF orientation cannot differ between
  // what the user frames and what gets saved.
  const cropCanvas = h('canvas', {
    class: 'avatar-crop-canvas', width: 512, height: 512,
    'aria-hidden': 'true',
  });
  const cropStage = h('div', {
    class: 'avatar-crop-stage', tabindex: '0',
    'aria-label': 'Crop your photo: drag to position, pinch or use ' +
      'the zoom slider to zoom. Arrow keys move, plus and minus zoom.',
  }, cropCanvas, h('div', { class: 'avatar-crop-mask', 'aria-hidden': 'true' }));
  const zoomSlider = h('input', {
    class: 'avatar-crop-zoom', type: 'range',
    min: String(AVATAR_MIN_ZOOM), max: String(AVATAR_MAX_ZOOM),
    step: '0.01', value: String(AVATAR_MIN_ZOOM),
    'aria-label': 'Zoom',
  });
  const cropUseBtn = h('button', {
    type: 'button', class: 'btn btn-primary',
    onclick: () => { void closeCrop(true); },
  }, 'Use photo');
  const cropCancelBtn = h('button', {
    type: 'button', class: 'btn btn-ghost',
    onclick: () => { void closeCrop(false); },
  }, 'Cancel crop');
  const cropBox = h('div', { class: 'avatar-crop' },
    h('p', { class: 'hint avatar-crop-hint' },
      'Drag to position your photo in the circle. Pinch or use the ' +
      'slider to zoom.'),
    cropStage,
    h('label', { class: 'avatar-crop-zoom-row' },
      h('span', { class: 'field-label' }, 'Zoom'), zoomSlider),
    h('div', { class: 'avatar-crop-actions' }, cropCancelBtn, cropUseBtn),
  );
  cropBox.hidden = true;

  const renderCrop = () => {
    if (!crop) return;
    const { decoded, state } = crop;
    const ctx = cropCanvas.getContext('2d');
    const factor = cropCanvas.width / state.viewport;
    const scale = cropScale(state) * factor;
    ctx.fillStyle = '#111111';
    ctx.fillRect(0, 0, cropCanvas.width, cropCanvas.height);
    ctx.drawImage(decoded.source,
      state.offsetX * factor, state.offsetY * factor,
      decoded.width * scale, decoded.height * scale);
    zoomSlider.value = String(state.zoom);
  };
  const setCropState = (state) => {
    if (!crop) return;
    crop.state = state;
    renderCrop();
  };
  async function openCrop(file) {
    const decoded = await decodeAvatarImage(file);
    cropBox.hidden = false;
    // Measure after unhiding so the viewport matches the real
    // rendered stage width on this phone/tablet.
    const viewport = cropStage.clientWidth || 260;
    crop = {
      decoded,
      state: createCropState(decoded.width, decoded.height, viewport),
    };
    photoBtn.disabled = true;
    removeBtn.disabled = true;
    statusEl.textContent = '';
    renderCrop();
    cropStage.focus();
  }
  async function closeCrop(confirm) {
    if (!crop) return;
    const { decoded, state } = crop;
    cropUseBtn.disabled = true;
    cropCancelBtn.disabled = true;
    try {
      if (confirm) {
        const blob = await encodeAvatarCrop(decoded, state);
        if (pendingPreviewUrl) URL.revokeObjectURL(pendingPreviewUrl);
        pendingPhoto = blob;
        pendingPreviewUrl = URL.createObjectURL(blob);
        removePhoto = false;
        avatarUrl = pendingPreviewUrl;
        removeBtn.hidden = false;
        photoBtn.textContent = 'Change photo';
        renderPreview();
      }
      // Cancel keeps the previous pending/existing photo untouched.
    } catch {
      statusEl.textContent = 'That picture could not be read — try another.';
    } finally {
      decoded.close();
      crop = null;
      cropBox.hidden = true;
      photoBtn.disabled = false;
      removeBtn.disabled = false;
      cropUseBtn.disabled = false;
      cropCancelBtn.disabled = false;
    }
  }
  // Pointer drag + pinch. Positions are stage-relative; the map
  // holds every active pointer so 2 -> 1 finger transitions do not
  // jump (the remaining finger's last position is already stored).
  const cropPointers = new Map();
  const stagePoint = (e) => {
    const rect = cropStage.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };
  cropStage.addEventListener('pointerdown', (e) => {
    if (!crop) return;
    e.preventDefault();
    try { cropStage.setPointerCapture(e.pointerId); } catch { /* noop */ }
    cropPointers.set(e.pointerId, stagePoint(e));
  });
  cropStage.addEventListener('pointermove', (e) => {
    if (!crop || !cropPointers.has(e.pointerId)) return;
    e.preventDefault();
    const before = [...cropPointers.values()];
    cropPointers.set(e.pointerId, stagePoint(e));
    const after = [...cropPointers.values()];
    if (after.length === 1) {
      setCropState(moveCrop(crop.state,
        after[0].x - before[0].x, after[0].y - before[0].y));
    } else if (after.length >= 2) {
      const dist = ([a, b]) => Math.hypot(a.x - b.x, a.y - b.y);
      const mid = ([a, b]) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
      const prevMid = mid(before);
      const nextMid = mid(after);
      setCropState(pinchCrop(crop.state,
        dist(before), dist(after), nextMid.x, nextMid.y,
        nextMid.x - prevMid.x, nextMid.y - prevMid.y));
    }
  });
  const endCropPointer = (e) => { cropPointers.delete(e.pointerId); };
  cropStage.addEventListener('pointerup', endCropPointer);
  cropStage.addEventListener('pointercancel', endCropPointer);
  cropStage.addEventListener('lostpointercapture', endCropPointer);
  cropStage.addEventListener('wheel', (e) => {
    if (!crop) return;
    e.preventDefault();
    const point = stagePoint(e);
    setCropState(zoomCropAt(crop.state,
      crop.state.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1), point.x, point.y));
  }, { passive: false });
  cropStage.addEventListener('keydown', (e) => {
    if (!crop) return;
    const step = e.shiftKey ? 1 : 10;
    const moves = {
      ArrowLeft: [-step, 0], ArrowRight: [step, 0],
      ArrowUp: [0, -step], ArrowDown: [0, step],
    };
    if (moves[e.key]) {
      e.preventDefault();
      setCropState(moveCrop(crop.state, ...moves[e.key]));
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      setCropState(zoomCropAt(crop.state, crop.state.zoom * 1.15));
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      setCropState(zoomCropAt(crop.state, crop.state.zoom / 1.15));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      void closeCrop(true);
    }
  });
  zoomSlider.addEventListener('input', () => {
    if (!crop) return;
    setCropState(zoomCropAt(crop.state, Number(zoomSlider.value)));
  });
  // Escape cancels the crop, not the whole dialog (the modal's own
  // Escape handler is capture-phase on document; beat it here).
  const onCropEscape = (e) => {
    if (crop && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      void closeCrop(false);
    }
  };
  document.addEventListener('keydown', onCropEscape, true);
  const onCropResize = () => {
    if (!crop) return;
    const viewport = cropStage.clientWidth;
    if (viewport && Math.abs(viewport - crop.state.viewport) > 1) {
      setCropState(resizeCropViewport(crop.state, viewport));
    }
  };
  window.addEventListener('resize', onCropResize);

  photoInput.addEventListener('change', async () => {
    const file = photoInput.files?.[0];
    photoInput.value = '';
    if (!file || crop) return;
    try {
      await openCrop(file);
    } catch {
      statusEl.textContent = 'That picture could not be read — try another.';
    }
  });
  renderPreview();
  const body = h('div', { class: 'profile-dialog' },
    h('p', { class: 'modal-message' },
      required
        ? 'Add your first and last name so the band knows who is who ' +
          'in Live Set. A photo is optional — without one, your ' +
          'initials are shown.'
        : 'Your full name and photo are shown to the band in Live ' +
          'Set. Without a photo, your initials are shown.'),
    h('div', { class: 'profile-dialog-row' },
      preview,
      h('div', { class: 'profile-dialog-fields' },
        field('First name (required)', firstNameInput),
        field('Last name (required)', lastNameInput),
        h('div', { class: 'profile-photo-actions' }, photoBtn, removeBtn, photoInput),
      ),
    ),
    cropBox,
    statusEl,
  );
  let busy = false;
  const accountStillMine = () =>
    account.userId() && String(account.userId()) === userId;
  const save = async (close) => {
    if (busy) return false;
    if (crop) {
      statusEl.textContent = 'Use or cancel the photo crop first.';
      cropUseBtn.focus();
      return false;
    }
    const check = validateProfileInput({
      firstName: firstNameInput.value, lastName: lastNameInput.value,
    });
    if (!check.ok) {
      statusEl.textContent = check.message;
      (check.field === 'lastName' ? lastNameInput : firstNameInput).focus();
      return false;
    }
    if (!accountStillMine()) return false;
    // avatar_url arrives with supabase/live-set.sql; before that SQL
    // lands the loaded profile has no such key, and PATCHing the
    // column would fail the whole save. Omit it when unknown and
    // empty; a photo the user actually entered still goes (and any
    // server error is shown, keeping the dialog open).
    const patch = { display_name: check.displayName };
    busy = true;
    statusEl.textContent = 'Saving…';
    try {
      if (pendingPhoto) {
        patch.avatar_url = await uploadAvatar(account, userId, pendingPhoto);
      } else if (removePhoto) {
        patch.avatar_url = null;
      } else if (profile && 'avatar_url' in profile) {
        patch.avatar_url = avatarUrl || null;
      }
      const rows = await account.rest(
        `/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`,
        {
          method: 'PATCH',
          body: patch,
          headers: { Prefer: 'return=representation' },
        },
      );
      if (!accountStillMine()) return false; // switched mid-save
      if (!Array.isArray(rows) || !rows.length) {
        statusEl.textContent =
          'Your profile could not be found on the server — ' +
          'try again, or sign out and back in.';
        return false;
      }
      // Local state first (stops the required prompt reappearing),
      // then close and refresh the sidebar name/avatar.
      account.setProfileLocal({ id: userId, email, ...patch });
      close('saved');
      renderHeader();
      return false;
    } catch (err) {
      if (!accountStillMine()) return false;
      statusEl.textContent = err instanceof TypeError || !navigator.onLine
        ? 'Could not save — check your connection and try again.'
        : `Could not save profile: ${err?.message || 'unknown error'}`;
      return false;
    } finally {
      busy = false;
    }
  };
  const signOut = async (close) => {
    if (busy) return false;
    busy = true;
    try {
      // onChange closes this dialog (account changed to guest) and
      // re-renders; the close below is then a no-op.
      await account.signOut();
      close('signed-out');
    } finally {
      busy = false;
    }
    return false;
  };
  for (const input of [firstNameInput, lastNameInput]) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        body.closest('.modal')?.querySelector('.btn-primary')?.click();
      }
    });
  }
  profileDialogState = { userId, required, close: null };
  let result = null;
  try {
    result = await openModal({
      title: required ? 'Add your name' : 'Profile',
      body,
      dismissible: !required,
      actions: required
        ? [
            { label: 'Sign out', kind: 'ghost', onClick: signOut },
            { label: 'Save profile', kind: 'primary', onClick: save },
          ]
        : [
            { label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) },
            { label: 'Save profile', kind: 'primary', onClick: save },
          ],
      onOpen: (close) => {
        if (profileDialogState?.userId === userId) {
          profileDialogState.close = close;
        }
        // Legacy one-word name: land straight in the empty last
        // name field (openModal focuses the first input after
        // onOpen, so defer past it).
        if (existingName.firstName && !existingName.lastName) {
          requestAnimationFrame(() => lastNameInput.focus());
        }
      },
    });
  } finally {
    if (profileDialogState?.userId === userId) profileDialogState = null;
    document.removeEventListener('keydown', onCropEscape, true);
    window.removeEventListener('resize', onCropResize);
    if (crop) { crop.decoded.close(); crop = null; }
    if (pendingPreviewUrl) URL.revokeObjectURL(pendingPreviewUrl);
  }
  // Closed because the account changed under it: the new account may
  // itself need the required prompt (the onChange call was skipped
  // while this dialog was still registered). Save/sign-out never
  // re-prompt — the name is set, or there is no account any more.
  if (result === 'account-changed') maybePromptForProfileName();
  return result;
}

/**
 * Required-name prompt gate, called on every account change
 * (sign-in and session restore alike). needsDisplayName() is the
 * whole policy: signed-in + loaded profile + missing first/last name. Deferred
 * while another modal is open (the sign-in dialog is still up when
 * its verify adopts the session) and re-checked from scratch when
 * the timer fires, so an account switch in between prompts — or
 * doesn't — for whoever is signed in then, never the old account.
 */
function maybePromptForProfileName() {
  if (!account?.enabled || profileDialogState || profilePromptTimer) return;
  if (!needsDisplayName(account.state)) return;
  if (isModalOpen()) {
    profilePromptTimer = setTimeout(() => {
      profilePromptTimer = null;
      maybePromptForProfileName();
    }, 400);
    return;
  }
  void profileDialog({ required: true });
}

function accountSection() {
  if (!account?.enabled) return null;
  const { status, user, profile } = account.state;
  const wrap = (children) => h(
    'div', { class: 'sidebar-settings sidebar-account' },
    h('h2', { class: 'sidebar-heading' }, 'Account'),
    ...children,
  );
  if (status === 'signed-in' || (status === 'unavailable' && user)) {
    const name = profile?.display_name
      || user?.user_metadata?.full_name || user?.user_metadata?.name || '';
    const email = profile?.email || user?.email || '';
    return wrap([
      h('div', { class: 'account-user' },
        // Photo if set, initial-letter avatar otherwise.
        avatarEl({ display_name: name, email, avatar_url: profile?.avatar_url }),
        h('span', { class: 'account-name' }, name || email),
        h('span', { class: 'badge badge-role' }, roleLabel(account.role)),
      ),
      name && email ? h('p', { class: 'hint account-email' }, email) : null,
      status === 'unavailable'
        ? h('p', { class: 'hint' }, 'Sync unavailable right now — songs and local playlists still work.')
        : playlistSync && syncStatusLabel(playlistSync.status)
          ? h('p', { class: 'hint account-sync-status' },
              `Playlists: ${syncStatusLabel(playlistSync.status)}${playlistSync.status === 'error' && playlistSync.lastError ? ` (${playlistSync.lastError.status || ''} ${playlistSync.lastError.message || ''})`.trimEnd() : ''}`)
          : null,
      h('button', {
        type: 'button', class: 'btn sidebar-tool-btn',
        onclick: () => {
          sidebarOpen = false;
          renderHeader();
          void profileDialog();
        },
      }, 'Profile'),
      h('button', {
        type: 'button', class: 'btn sidebar-tool-btn',
        onclick: async () => { await account.signOut(); renderHeader(); },
      }, 'Sign out'),
    ].filter(Boolean));
  }
  return wrap([
    h('button', {
      type: 'button', class: 'btn sidebar-tool-btn',
      onclick: () => signInDialog(),
    }, 'Sign in to sync playlists'),
    status === 'unavailable'
      ? h('p', { class: 'hint' }, 'Sync unavailable right now — songs and local playlists still work.')
      : h('p', { class: 'hint' }, 'Optional. Viewing songs never needs an account.'),
  ]);
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

function currentRoute() {
  const hash = location.hash.replace(/^#/, '') || '/';
  const [path, queryString] = hash.split('?');
  const parts = path.split('/').filter(Boolean).map((part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  });
  return { parts, params: new URLSearchParams(queryString || '') };
}

function currentSongId() {
  const { parts } = currentRoute();
  return parts[0] === 'song' ? parts[1] : null;
}

/**
 * Throw away queued/unsaved changes and reload the published library,
 * undoing the optimistic local edits. Only from the save bar, always
 * confirmed — the alternative (Retry) is the default path.
 */
async function discardQueuedChanges() {
  const ok = await confirmDialog({
    title: 'Discard queued changes?',
    message:
      'Your unsaved changes on this device will be thrown away and the ' +
      'published library reloaded. This cannot be undone.',
    confirmLabel: 'Discard changes',
    cancelLabel: 'Keep them',
    danger: true,
  });
  if (!ok) return;
  pendingOps = [];
  resetSaveRetry();
  await clearOpsQueue();
  await clearQueue();
  dirty = false;
  saveError = '';
  setSaveStatus('Queued changes discarded');
  await reloadLibraryFromSource();
}

/**
 * Visible save state under the header. The header Save button alone
 * was not enough: on phones the status text beside it is hidden, so a
 * failed save looked like a stuck button with no reason. Whenever
 * changes are waiting or a save failed, this bar says why and offers
 * Retry / Discard. Successful saves clear it (dirty + saveError reset).
 */
function renderSaveBar() {
  let bar = document.getElementById('save-bar');
  if (!bar) {
    bar = h('div', { id: 'save-bar' });
    const header = document.getElementById('app-header');
    header?.after(bar);
  }
  const waiting = dirty && !editingSongId &&
    (pendingOps.length > 0 || saveError);
  if (!waiting) {
    bar.replaceChildren();
    bar.className = '';
    return;
  }
  const count = pendingOps.length;
  const text = saveError ||
    `${count} change${count === 1 ? '' : 's'} waiting to save` +
      (navigator.onLine ? '' : ' — offline, will sync when the connection returns');
  bar.className = `save-bar${saveError ? ' save-bar-error' : ''}`;
  bar.replaceChildren(
    h('span', { class: 'save-bar-text', role: 'status' }, text),
    h('button', {
      type: 'button', class: 'btn btn-small btn-primary', disabled: saving,
      onclick: () => { void saveChanges(); },
    }, saving ? 'Saving…' : 'Retry save'),
    h('button', {
      type: 'button', class: 'btn btn-small btn-ghost', disabled: saving,
      onclick: () => { void discardQueuedChanges(); },
    }, 'Discard'),
  );
}

function renderHeader() {
  renderSaveBar();
  const header = document.getElementById('app-header');
  const { parts } = currentRoute();
  const section = ['playlists', 'playlist', 'note', 'import-playlist'].includes(parts[0])
    ? 'playlists'
    : parts[0] === 'duplicates'
      ? 'duplicates'
      : parts[0] === 'review'
        ? 'review'
        : parts[0] === 'people'
          ? 'people'
          : parts[0] === 'activity'
            ? 'activity'
            : parts[0] === 'live'
              ? 'live'
              : 'library';
  const admin = canAdminTools();
  const closeSidebar = () => {
    if (!sidebarOpen) return;
    sidebarOpen = false;
    renderHeader();
  };
  const navItem = (href, label, active) =>
    h(
      'a',
      {
        href,
        class: `sidebar-link${active ? ' active' : ''}`,
        onclick: () => {
          // Sidebar navigation is a fresh entry: forget any saved list
          // position, and if we're already on that page (hash won't
          // change, so no re-render) scroll back to the top.
          clearListScroll();
          closeSidebar();
          if (location.hash === href || (href === '#/' && !location.hash)) {
            window.scrollTo(0, 0);
          }
        },
      },
      label,
    );

  // Top bar: only the app name + menu button (plus small offline/save
  // status and the Save button so they are never lost). Library, Playlists,
  // Settings and Admin live in the sidebar.
  header.replaceChildren(
    ...[
      h(
        'button',
        {
          type: 'button',
          class: 'btn btn-small btn-ghost menu-btn',
          'aria-label': sidebarOpen ? 'Close menu' : 'Open menu',
          'aria-expanded': String(sidebarOpen),
          onclick: () => {
            sidebarOpen = !sidebarOpen;
            renderHeader();
          },
        },
        '☰',
      ),
      h(
        'a',
        {
          class: 'brand',
          href: '#/',
          'aria-label': 'Tarneema home',
          onclick: () => {
            // Logo = fresh entry to the library, same as the sidebar.
            clearListScroll();
            closeSidebar();
            if (location.hash === '#/' || !location.hash) window.scrollTo(0, 0);
          },
        },
        h('img', { class: 'brand-logo', src: 'icons/icon.svg', alt: '', 'aria-hidden': 'true', width: '38', height: '38' }),
        h('span', { class: 'brand-ar', lang: 'ar' }, 'ترنيمة'),
        h('span', { class: 'brand-en' }, 'Tarneema'),
      ),
      IS_STAGING
        ? h(
            'span',
            { class: 'staging-badge', title: 'Staging environment — test data only, not production' },
            'STAGING',
          )
        : null,
      h('span', { class: 'header-spacer' }),
      !navigator.onLine
        ? h(
            'span',
            { class: 'offline-indicator', title: 'You are offline. The library is available from cache.' },
            h('span', { class: 'offline-dot' }),
            'Offline',
          )
        : null,
      visibleSaveStatus() ? h('span', { class: 'save-status', 'aria-live': 'polite' }, visibleSaveStatus()) : null,
      canSave() && dirty && !editingSongId
        ? h(
            'button',
            { type: 'button', class: 'btn btn-small btn-primary', disabled: saving, onclick: () => { resetEditorSelection(); render(); saveChanges(); } },
            saving ? 'Saving…' : 'Save',
          )
        : null,
    ].filter(Boolean),
  );
  // Sidebar renders into a body-level root, NOT inside the header: the
  // header's backdrop-filter makes it the containing block for fixed
  // descendants, which clipped the drawer to the header's height.
  let sidebarRoot = document.getElementById('sidebar-root');
  if (!sidebarRoot) {
    sidebarRoot = h('div', { id: 'sidebar-root' });
    document.body.append(sidebarRoot);
  }
  sidebarRoot.replaceChildren(
    ...[
      sidebarOpen
        ? h('div', { class: 'sidebar-backdrop', onclick: () => closeSidebar() })
        : null,
      sidebarOpen
        ? h(
            'aside',
            { class: 'sidebar', 'aria-label': 'Menu' },
            h(
              'div',
              { class: 'sidebar-head' },
              h(
                'span',
                { class: 'brand' },
                h('img', { class: 'brand-logo brand-logo-large', src: 'icons/icon.svg', alt: '', 'aria-hidden': 'true', width: '46', height: '46' }),
                h('span', { class: 'brand-ar', lang: 'ar' }, 'ترنيمة'),
                h('span', { class: 'brand-en' }, 'Tarneema'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small btn-ghost',
                  'aria-label': 'Close menu',
                  onclick: () => closeSidebar(),
                },
                '✕',
              ),
            ),
            h(
              'nav',
              { class: 'sidebar-nav', 'aria-label': 'Main' },
              navItem('#/', 'Library', section === 'library'),
              navItem('#/playlists', 'Playlists', section === 'playlists'),
              isSignedIn()
                ? navItem('#/live', 'Live Set', section === 'live')
                : null,
              canReview()
                ? navItem(
                    '#/review',
                    `Review queue (${reviewQueueSongs(library.songs).length})`,
                    section === 'review',
                  )
                : null,
              isRoleAdmin()
                ? navItem('#/people', 'People', section === 'people')
                : null,
              roleCan(accountRole(), 'reviewQueue')
                ? navItem('#/activity', 'Activity', section === 'activity')
                : null,
            ),
            h(
              'div',
              { class: 'sidebar-settings' },
              h('h2', { class: 'sidebar-heading' }, 'Settings'),
              h(
                'div',
                { class: 'sidebar-setting-row' },
                h('span', {}, 'Appearance'),
                h(
                  'span',
                  { class: 'segmented' },
                  h(
                    'button',
                    {
                      type: 'button',
                      class: prefs.theme === 'dark' ? 'segmented-btn active' : 'segmented-btn',
                      onclick: () => {
                        updatePrefs({ theme: 'dark' });
                        renderHeader();
                      },
                    },
                    '☾ Dark',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      class: prefs.theme === 'light' ? 'segmented-btn active' : 'segmented-btn',
                      onclick: () => {
                        updatePrefs({ theme: 'light' });
                        renderHeader();
                      },
                    },
                    '☀ Light',
                  ),
                ),
              ),
              h(
                'div',
                { class: 'sidebar-setting-row' },
                h('span', { id: 'show-chords-label' }, 'Show Chords'),
                h(
                  'button',
                  {
                    type: 'button',
                    class: `toggle-switch${showChords() ? ' toggle-on' : ''}`,
                    role: 'switch',
                    'aria-checked': String(showChords()),
                    'aria-labelledby': 'show-chords-label',
                    onclick: () => {
                      const next = !showChords();
                      updatePrefs({ showChords: next });
                      if (!next) {
                        // No silent restriction: drop any active key filter.
                        libraryState.keys = [];
                        libraryState.keysOpen = false;
                      }
                      render(); // applies immediately, sidebar stays open
                    },
                  },
                  h('span', { class: 'toggle-track', 'aria-hidden': 'true' },
                    h('span', { class: 'toggle-knob' })),
                  h('span', { class: 'toggle-state' }, showChords() ? 'On' : 'Off'),
                ),
              ),
              visibleSaveStatus() ? h('p', { class: 'hint sidebar-status', 'aria-live': 'polite' }, visibleSaveStatus()) : null,
              !navigator.onLine ? h('p', { class: 'hint' }, 'Offline — library available from cache.') : null,
            ),
            accountSection(),
          )
        : null,
    ].filter(Boolean),
  );
}

// ---------------------------------------------------------------------------
// Library view
// ---------------------------------------------------------------------------

function statusLabel(status) {
  if (status === 'needs-review') return 'Needs review';
  if (status === 'ready') return 'Ready';
  return status || '';
}

function libraryView() {
  const chordsOn = showChords();
  if (!chordsOn) {
    // Vocalist mode: no Keys filter, and never silently filter by key.
    libraryState.keys = [];
    libraryState.keysOpen = false;
  }
  const wrap = h('div', { class: 'view library-view' });
  if (loadError) wrap.append(h('p', { class: 'banner banner-warn' }, loadError));

  const searchInput = h('input', {
    class: 'search-input',
    type: 'search',
    placeholder: 'Search title or lyrics…',
    value: libraryState.query,
    dir: 'auto',
    'aria-label': 'Search songs by title or lyrics',
    id: 'library-search',
  });
  const clearSearchBtn = h(
    'button',
    {
      type: 'button',
      class: 'search-clear-btn',
      'aria-label': 'Clear search',
      title: 'Clear search',
      hidden: !libraryState.query,
      onclick: () => {
        searchInput.value = '';
        libraryState.query = '';
        libraryState.limit = 200;
        clearListScroll();
        clearSearchBtn.hidden = true;
        syncSearchDir();
        renderList();
        searchInput.focus();
      },
    },
    '✕',
  );
  const searchWrap = h('div', { class: 'search-wrap' }, searchInput, clearSearchBtn);
  // Keep wrapper, input padding and clear button in the same direction:
  // Arabic query -> RTL (text right, ✕ at inline-end = left); English ->
  // LTR (text left, ✕ right). dir=auto on the input alone left the button
  // (in the LTR wrapper) overlapping the first Arabic word.
  const syncSearchDir = () => {
    const firstStrong = searchInput.value.match(/[A-Za-z\u0590-\u08FF]/)?.[0] || '';
    const dir = /[\u0590-\u08FF]/.test(firstStrong) ? 'rtl' : 'ltr';
    searchWrap.dir = dir;
    searchInput.dir = dir;
  };
  syncSearchDir();
  const presentKeys = ALL_KEYS.filter((k) =>
    library.songs.some((s) => normalizeKey(s.originalKey || '') === k),
  );
  // Multi-key filter: toggle chips; selected keys match as a union
  // (Em + G shows songs in Em OR G). No selection = all keys.
  const keysBtn = chordsOn ? h(
    'button',
    {
      type: 'button',
      class: `btn filter-btn${libraryState.keys.length ? ' filter-btn-active' : ''}`,
      'aria-expanded': String(libraryState.keysOpen),
      'aria-haspopup': 'true',
      'aria-label': libraryState.keys.length
        ? `Keys filter: ${libraryState.keys.map(spokenKey).join(', ')}`
        : 'Keys filter',
      onclick: () => {
        libraryState.keysOpen = !libraryState.keysOpen;
        renderList();
        // Rebuild controls so the panel + button label update.
        const fresh = libraryView();
        wrap.replaceWith(fresh);
        fresh.querySelector('.keys-btn')?.focus();
      },
    },
    libraryState.keys.length ? `Keys: ${libraryState.keys.join(', ')}` : 'Keys',
  ) : null;
  if (keysBtn) keysBtn.classList.add('keys-btn');
  const keysPanel = chordsOn && libraryState.keysOpen
    ? h(
        'div',
        { class: 'keys-panel', role: 'group', 'aria-label': 'Filter by keys (multiple allowed)' },
        h('p', { class: 'hint keys-panel-hint' }, 'Tap keys to filter — songs in any selected key are shown.'),
        h(
          'div',
          { class: 'keys-chips' },
          ...presentKeys.map((k) => {
            const active = libraryState.keys.includes(k);
            return h(
              'button',
              {
                type: 'button',
                class: `key-filter-chip${active ? ' active' : ''}`,
                'aria-pressed': String(active),
                'aria-label': spokenKey(k),
                onclick: () => {
                  libraryState.keys = active
                    ? libraryState.keys.filter((x) => x !== k)
                    : [...libraryState.keys, k];
                  libraryState.limit = 200;
                  clearListScroll(); // filter change: no stale position
                  const fresh = libraryView();
                  wrap.replaceWith(fresh);
                  // Keep the panel open and focus on the same chip.
                  fresh.querySelectorAll('.key-filter-chip').forEach((chip) => {
                    if (chip.textContent === k) chip.focus();
                  });
                },
              },
              k,
            );
          }),
        ),
        libraryState.keys.length
          ? h(
              'button',
              {
                type: 'button',
                class: 'btn btn-small btn-ghost keys-clear',
                onclick: () => {
                  libraryState.keys = [];
                  libraryState.limit = 200;
                  clearListScroll();
                  wrap.replaceWith(libraryView());
                },
              },
              'Clear all keys',
            )
          : null,
      )
    : null;

  // Status filter is editor/admin-only: viewers never see review states.
  let statusSelect = null;
  if (canReview()) {
    const presentStatuses = [...new Set(library.songs.map((s) => s.status).filter(Boolean))];
    statusSelect = h('select', { class: 'filter-select', 'aria-label': 'Filter by status' });
    statusSelect.append(h('option', { value: '' }, 'Status'));
    for (const st of presentStatuses) {
      const o = h('option', { value: st }, statusLabel(st));
      if (libraryState.status === st) o.selected = true;
      statusSelect.append(o);
    }
    statusSelect.addEventListener('change', () => {
      libraryState.status = statusSelect.value;
      libraryState.limit = 200;
      clearListScroll();
      renderList();
    });
  } else {
    libraryState.status = '';
  }

  const controls = h(
    'div',
    { class: 'library-controls' },
    searchWrap,
    h('div', { class: 'filter-row' }, keysBtn, statusSelect,
      canAddSongs()
        ? h('button', { type: 'button', class: 'btn btn-primary', onclick: () => addSongDialog(ctx) }, '+ Add song')
        : null),
    keysPanel,
  );
  const countEl = h('p', { class: 'result-count', 'aria-live': 'polite' });
  const listEl = h('div', { class: 'song-list' });
  wrap.append(controls, countEl, listEl);

  const renderList = () => {
    let results = searchSongs(library.songs, libraryState.query);
    if (chordsOn && libraryState.keys.length) {
      results = results.filter(({ song }) => libraryState.keys.includes(normalizeKey(song.originalKey || '')));
    }
    if (canReview() && libraryState.status) {
      results = results.filter(({ song }) => song.status === libraryState.status);
    }
    countEl.textContent =
      results.length === library.songs.length
        ? `${results.length} songs`
        : `${results.length} of ${library.songs.length} songs`;
    const shown = results.slice(0, libraryState.limit);
    listEl.replaceChildren(
      ...shown.map(({ song, matchType, snippet }) => {
        const rtl = songDirection(song) === 'rtl';
        const main = h(
          'a',
          {
            class: 'song-card-main song-card-link tap-strip',
            href: `#/song/${encodeURIComponent(song.id)}`,
            onclick: () => saveListScroll('library'),
            dir: rtl ? 'rtl' : 'ltr',
            lang: rtl ? 'ar' : 'en',
            'aria-label': `Open song: ${song.title || '(untitled)'}`,
          },
          h('span', { class: 'tap-strip-text' },
          h('span', { class: 'song-card-title', dir: 'auto' }, song.title || '(untitled)'),
          // Needs-review badge: admin only, tucked under the title so the
          // key/playlist cluster stays clean for everyone.
          canReview() && song.status === 'needs-review'
            ? h('span', { class: 'badge badge-review song-card-badge' }, '⚠ Needs review')
            : null,
          matchType === 'lyrics'
            ? h(
                'span',
                { class: 'match-note' },
                h('span', { class: 'match-label' }, 'Lyrics match'),
                h('span', { class: 'match-snippet', dir: 'auto' }, snippet || ''),
              )
            : null,
          ),
          h('span', { class: 'tap-strip-chevron', 'aria-hidden': 'true' }, rtl ? '‹' : '›'),
        );
        const keyChip = chordsOn && song.originalKey
          ? h('span', {
              class: 'key-chip',
              title: 'Original key',
              'aria-label': `Original key ${spokenKey(normalizeKey(song.originalKey))}`,
            }, normalizeKey(song.originalKey))
          : null;
        const playlistBtn = h(
          'button',
          {
            type: 'button',
            class: 'btn btn-small song-card-playlist-btn',
            'aria-label': `Add ${song.title || 'song'} to a playlist`,
            title: 'Add to playlist',
            onclick: () => addToPlaylistDialog(song, ctx),
          },
          playlistAddIcon(),
        );
        // Arabic: title right; from the left: playlist icon, then key chip.
        // English mirrors it: title left, key chip then playlist icon right.
        const cluster = h('span', { class: 'song-card-meta' },
          ...(rtl ? [playlistBtn, keyChip] : [keyChip, playlistBtn]).filter(Boolean));
        return h(
          'div',
          { class: `song-card${rtl ? ' song-card-rtl' : ''}` },
          ...(rtl ? [cluster, main] : [main, cluster]),
        );
      }),
    );
    if (!results.length) {
      listEl.append(
        h('p', { class: 'empty-note' },
          library.songs.length ? 'No songs match your search/filters.' : 'The library is empty.'),
      );
    }
    if (results.length > shown.length) {
      listEl.append(
        h(
          'button',
          {
            type: 'button',
            class: 'btn show-more',
            onclick: () => {
              libraryState.limit += 200;
              renderList();
            },
          },
          `Show more (${results.length - shown.length} remaining)`,
        ),
      );
    }
  };

  searchInput.addEventListener('input', () => {
    libraryState.query = searchInput.value;
    clearSearchBtn.hidden = !searchInput.value;
    syncSearchDir();
    libraryState.limit = 200;
    clearListScroll(); // search change: no stale position to restore
    renderList();
  });
  renderList();
  return wrap;
}

// ---------------------------------------------------------------------------
// Song view
// ---------------------------------------------------------------------------

const CHORD_COLORS = [
  { label: 'Theme', value: '' },
  { label: 'Amber', value: '#f5b041' },
  { label: 'Red', value: '#e03131' },
  { label: 'Teal', value: '#12b5a5' },
  { label: 'Blue', value: '#4dabf7' },
  { label: 'Purple', value: '#b197fc' },
  { label: 'Green', value: '#69db7c' },
];

function viewMenu(songContainer) {
  const lyricRange = h('input', {
    type: 'range', min: 14, max: 34, step: 1, value: prefs.lyricSize, 'aria-label': 'Lyric size',
  });
  const chordRange = h('input', {
    type: 'range', min: 11, max: 26, step: 1, value: prefs.chordSize, 'aria-label': 'Chord size',
  });
  lyricRange.addEventListener('input', () => {
    updatePrefs({ lyricSize: Number(lyricRange.value) });
    applyViewPrefs(songContainer);
  });
  chordRange.addEventListener('input', () => {
    updatePrefs({ chordSize: Number(chordRange.value) });
    applyViewPrefs(songContainer);
  });
  const swatches = h('div', { class: 'swatch-row' });
  for (const color of CHORD_COLORS) {
    swatches.append(
      h(
        'button',
        {
          type: 'button',
          class: `swatch${prefs.chordColor === color.value ? ' swatch-active' : ''}`,
          title: `Chord colour: ${color.label}`,
          'aria-label': `Chord colour ${color.label}`,
          style: color.value ? `background:${color.value}` : '',
          onclick: () => {
            updatePrefs({ chordColor: color.value });
            applyViewPrefs(songContainer);
            render();
          },
        },
        color.value ? '' : 'Auto',
      ),
    );
  }
  const customColor = h('input', {
    type: 'color',
    class: 'color-input',
    value: /^#[0-9a-f]{6}$/i.test(prefs.chordColor) ? prefs.chordColor : '#f5b041',
    'aria-label': 'Custom chord colour',
  });
  customColor.addEventListener('input', () => {
    updatePrefs({ chordColor: customColor.value });
    applyViewPrefs(songContainer);
  });
  return h(
    'div',
    { class: 'view-menu', role: 'menu', 'aria-label': 'View options' },
    h('div', { class: 'view-menu-row' },
      h('span', {}, 'Theme'),
      h('span', { class: 'segmented' },
        h('button', {
          type: 'button',
          class: prefs.theme === 'dark' ? 'segmented-btn active' : 'segmented-btn',
          onclick: () => { updatePrefs({ theme: 'dark' }); render(); },
        }, 'Dark'),
        h('button', {
          type: 'button',
          class: prefs.theme === 'light' ? 'segmented-btn active' : 'segmented-btn',
          onclick: () => { updatePrefs({ theme: 'light' }); render(); },
        }, 'Light'),
      ),
    ),
    h('label', { class: 'view-menu-row' }, h('span', {}, 'Lyric size'), lyricRange),
    // Chord size/colour only matter when chords are shown.
    ...(showChords()
      ? [
          h('label', { class: 'view-menu-row' }, h('span', {}, 'Chord size'), chordRange),
          h('div', { class: 'view-menu-row' }, h('span', {}, 'Chord colour'), swatches, customColor),
        ]
      : []),
  );
}

// General return origin: last non-song window (library/search, live
// set, playlist, review queue…). Song→song never overwrites it.
const RETURN_ORIGIN_KEY = 'tarneema.returnOrigin';
function rememberReturnOrigin(parts) {
  if (parts[0] === 'song' || parts[0] === 'note') return;
  // Only windows that actually render for this account: a gated
  // route (people/activity/review/live while signed out or under-
  // roled) falls back to the library, so remembering it would
  // label the back button "People" while landing on the library.
  // Unknown/malformed routes render the library too.
  const known = ['', 'playlists', 'playlist', 'live', 'review',
    'people', 'activity', 'import-playlist'];
  const gatedOut =
    !known.includes(parts[0] || '') ||
    (parts[0] === 'review' && !canReview()) ||
    (parts[0] === 'people' && !isRoleAdmin()) ||
    (parts[0] === 'activity' && !roleCan(accountRole(), 'reviewQueue')) ||
    (parts[0] === 'live' && !isSignedIn());
  if (gatedOut) {
    // This window renders as the library; reset the origin so a
    // stale "People"/"Live set" label cannot survive onto songs
    // opened from the fallback library.
    try {
      sessionStorage.setItem(RETURN_ORIGIN_KEY,
        JSON.stringify({ hash: '#/', label: 'Library' }));
    } catch { /* private mode */ }
    return;
  }
  let label = 'Library';
  if (parts[0] === 'playlist' && parts[1]) label = localPlaylistById(parts[1])?.name || 'Playlist';
  else if (parts[0] === 'playlists') label = 'Playlists';
  else if (parts[0] === 'live' && parts[1]) label = readLiveSongContext(parts[1])?.name || 'Live set';
  else if (parts[0] === 'live') label = 'Live Sets';
  else if (parts[0] === 'review') label = 'Review queue';
  else if (parts[0] === 'people') label = 'People';
  else if (parts[0] === 'activity') label = 'Activity';
  else if (parts[0] === 'import-playlist') label = 'Shared playlist';
  try {
    sessionStorage.setItem(RETURN_ORIGIN_KEY,
      JSON.stringify({ hash: location.hash || '#/', label }));
  } catch { /* private mode */ }
}
function readReturnOrigin() {
  try {
    const o = JSON.parse(sessionStorage.getItem(RETURN_ORIGIN_KEY) || 'null');
    if (!o || typeof o.hash !== 'string' || !o.hash.startsWith('#/') ||
        o.hash.startsWith('#/song/') || o.hash.startsWith('#/note')) return null;
    const head = o.hash.slice(2).split(/[/?]/)[0];
    if (!['', 'playlists', 'playlist', 'live', 'review', 'people',
      'activity', 'import-playlist'].includes(head)) return null;
    return { hash: o.hash, label: o.label || 'Library' };
  } catch { return null; }
}

function songViewEl(id, params) {
  const song = songById(id);
  const wrap = h('div', { class: 'view song-view' });
  if (!song) {
    wrap.append(
      h('p', { class: 'empty-note' }, 'Song not found.'),
      h('a', { class: 'btn', href: '#/' }, 'Back to library'),
    );
    return wrap;
  }

  const foundPlaylist = params.get('pl') ? findPlaylist(params.get('pl')) : null;
  let playlist = foundPlaylist ? foundPlaylist.playlist : null;
  const playlistScope = 'local';
  // Never trust the claimed index: it must be an integer, in range, and
  // actually point at this song. A stale/wrong index resolves to the
  // song's real position; a song that is not in the playlist at all
  // drops the playlist context (no Prev/Next into the wrong songs).
  let index = playlist ? resolvePlaylistSongIndex(playlist.items, params.get('i'), id) : -1;
  if (playlist && index < 0) playlist = null;
  const item = playlist ? playlist.items[index] : null;
  if (item) item.transpose = normalizeTranspose(item.transpose);
  // Live-set context (?ls=&i=): back returns to the set, Prev/Next
  // walk the set. Context (name/order/keys) is remembered in
  // sessionStorage when the song is tapped in the set; a deep link
  // without it still backs to the set, just without Prev/Next.
  const liveSetId = !playlist && isSignedIn() ? params.get('ls') : null;
  const liveSongCtx = liveSetId ? readLiveSongContext(liveSetId) : null;
  let liveIndex = -1;
  if (liveSongCtx) {
    const claimed = parseRouteIndex(params.get('i'));
    liveIndex = claimed !== null && liveSongCtx.items[claimed] &&
      sameId(liveSongCtx.items[claimed].songId, id)
      ? claimed
      : liveSongCtx.items.findIndex((entry) => sameId(entry.songId, id));
  }
  const liveItem = liveIndex >= 0 ? liveSongCtx.items[liveIndex] : null;

  // Canonicalise the URL (replaceState: no hashchange, no extra history
  // entry) when pl/i/t were stale or invalid, so copying/refreshing the
  // link keeps the corrected context.
  const rawT = params.get('t');
  const validT = rawT !== null && /^[+-]?\d+$/.test(rawT.trim())
    ? normalizeTranspose(Number(rawT.trim()))
    : null;
  const canonicalParams = new URLSearchParams();
  if (validT !== null) canonicalParams.set('t', String(validT));
  if (playlist) {
    canonicalParams.set('pl', playlist.id);
    canonicalParams.set('i', String(index));
  } else if (liveSetId) {
    canonicalParams.set('ls', liveSetId);
    if (liveIndex >= 0) canonicalParams.set('i', String(liveIndex));
  }
  const canonicalQuery = canonicalParams.toString();
  const canonicalHash =
    `#/song/${encodeURIComponent(id)}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
  if (location.hash !== canonicalHash && (params.has('pl') || params.has('ls') || params.has('i') || params.has('t'))) {
    history.replaceState(null, '', canonicalHash);
    lastHash = canonicalHash;
  }

  // Include the playlist item's transpose: if the playing key was changed
  // in the playlist since this song was last opened, reopening must pick
  // up the new key instead of reusing the cached transpose.
  const routeKey = `${id}|${playlist ? `${playlistScope}:${playlist.id}` : liveSetId ? `live:${liveSetId}` : ''}|${playlist ? index : liveIndex}|${item ? item.transpose : liveItem ? liveItem.transpose : ''}`;
  if (songView.key !== routeKey) {
    songView.key = routeKey;
    songView.viewMenuOpen = false;
    resetEditorSelection();
    // t must be an integer (wrapped to -6..+6); junk falls back to the
    // playlist playing key, then the original key.
    songView.transpose = parseTranspose(rawT, item ? item.transpose : liveItem ? liveItem.transpose : 0);
  }
  const editing = sameId(editingSongId, id) &&
    (canEditSongs() || (canAddSongs() && pendingNewSong() && sameId(pendingNewSong().id, id)));
  const dir = songDirection(song);

  const prevIndex = playlist ? adjacentPlaylistItemIndex(playlist.items, index, -1) : -1;
  const nextIndex = playlist ? adjacentPlaylistItemIndex(playlist.items, index, 1) : -1;
  const livePrev = liveIndex > 0 ? liveIndex - 1 : -1;
  const liveNext = liveSongCtx && liveIndex >= 0 && liveIndex < liveSongCtx.items.length - 1
    ? liveIndex + 1 : -1;
  const goLive = (target, stage = false) => {
    if (!liveSongCtx || target < 0) return;
    if (closeStage) { closeStage(); closeStage = null; stageSongId = null; }
    stageReopen = stage;
    const entry = liveSongCtx.items[target];
    location.hash = `#/song/${encodeURIComponent(entry.songId)}?ls=${encodeURIComponent(liveSetId)}&i=${target}&t=${normalizeTranspose(entry.transpose)}`;
  };
  const songNumber = playlist ? playlistSongNumber(playlist.items, index) : 0;
  const totalSongs = playlist ? playlistSongCount(playlist.items) : 0;

  const songContainer = h('div', { class: 'song-container' });
  applyViewPrefs(songContainer);

  const openStageHere = () => {
    stageSongId = id;
    closeStage = openStage({
      song,
      onClose: () => { closeStage = null; stageSongId = null; },
      transpose: songView.transpose,
      prefs,
      onPrefsChange: (partial) => updatePrefs(partial),
      onTranspose: (t) => {
        songView.transpose = normalizeTranspose(t);
        render();
      },
      playlist: playlist
        ? {
            hasPrev: prevIndex >= 0,
            hasNext: nextIndex >= 0,
            onPrev: () => goToPlaylistItem(playlist, prevIndex, { stage: true }),
            onNext: () => goToPlaylistItem(playlist, nextIndex, { stage: true }),
          }
        : liveSongCtx
          ? {
              hasPrev: livePrev >= 0,
              hasNext: liveNext >= 0,
              onPrev: () => goLive(livePrev, true),
              onNext: () => goLive(liveNext, true),
            }
          : null,
    });
  };

  // Top bar: back, title, controls. No source/original-key line.
  wrap.append(
    h(
      'div',
      { class: 'song-topbar' },
      h(
        'a',
        {
          class: 'btn btn-small btn-ghost back-link',
          href: playlist
            ? `#/playlist/${encodeURIComponent(playlist.id)}`
            : liveSetId ? `#/live/${encodeURIComponent(liveSetId)}`
            : readReturnOrigin()?.hash || '#/',
        },
        playlist ? `‹ ${playlist.name}`
          : liveSetId ? `‹ ${liveSongCtx?.name || 'Live set'}`
          : `‹ ${readReturnOrigin()?.label || 'Library'}`,
      ),
    ),
    h('h1', { class: 'song-title', dir }, song.title || '(untitled)'),
  );

  const controls = h('div', { class: 'song-controls' });
  if (!editing && showChords()) {
    controls.append(
      transposePill(song, songView.transpose, {
        onChange: (t) => {
          songView.transpose = normalizeTranspose(t);
          render();
        },
      }),
    );
  }
  controls.append(
    h(
      'span',
      { class: 'view-menu-wrap' },
      h(
        'button',
        {
          type: 'button',
          class: 'btn song-view-btn',
          'aria-haspopup': 'true',
          'aria-expanded': String(songView.viewMenuOpen),
          onclick: () => {
            songView.viewMenuOpen = !songView.viewMenuOpen;
            render();
          },
        },
        'View ▾',
      ),
      songView.viewMenuOpen
        ? h('div', {
            class: 'view-menu-backdrop',
            onclick: () => {
              songView.viewMenuOpen = false;
              render();
            },
          })
        : null,
      songView.viewMenuOpen ? viewMenu(songContainer) : null,
    ),
  );
  if (!editing) {
    controls.append(
      h(
        'button',
        {
          type: 'button',
          class: 'btn btn-stage song-icon-btn',
          'aria-label': 'Full screen',
          title: 'Full screen',
          onclick: openStageHere,
        },
        fullScreenIcon(),
      ),
    );
  }
  // While editing, Done editing stays a clear primary button in the row;
  // Edit itself lives in the ⋮ overflow below to keep one tidy row.
  if (editing) {
    controls.append(
      h(
        'button',
        {
          type: 'button',
          class: 'btn btn-primary song-done-btn',
          onclick: () => ctx.setEditing(false),
        },
        'Done editing',
      ),
    );
  }
  // Playlist button for everyone: adds to My playlists on this device.
  // (Hidden for an uncommitted new-song draft — see pendingNewSong.)
  if (!pendingNewSong() || !sameId(pendingNewSong().id, id)) controls.append(
    h(
      'button',
      {
        type: 'button',
        class: 'btn song-icon-btn song-card-playlist-btn',
        'aria-label': `Add ${song.title || 'song'} to a playlist`,
        title: 'Add to playlist',
        onclick: () => addToPlaylistDialog(song, ctx),
      },
      playlistAddIcon(),
    ),
  );
  // Secondary actions in one ⋮ menu: Edit (admin), Share, Print.
  if (!editing) {
    controls.append(overflowMenu([
      ...(canEditSongs() ? [{
        label: '✎ Edit song',
        onClick: () => ctx.setEditing(true),
      }] : []),
      {
        label: 'Share',
        ariaLabel: `Share link to ${song.title || 'song'}`,
        onClick: () => showShareLinkDialog({
          title: 'Share song',
          url: songShareUrl(location.href, song.id, songView.transpose),
          message: songView.transpose
            ? `Opens “${song.title || '(untitled)'}” in ${currentKeyOf(song, songView.transpose)}.`
            : `Opens “${song.title || '(untitled)'}” in its original key.`,
        }),
      },
      {
        label: 'Print',
        ariaLabel: `Print ${song.title || 'song'}`,
        onClick: () => printSong(song, { transpose: songView.transpose, showChords: showChords() }),
      },
    ], { ariaLabel: 'Song actions' }));
  }
  wrap.append(controls);

  // Needs-review panel (only for needs-review songs), collapsed.
  const reasons = song.reviewReasons || [];
  if (canReview() && !editing && song.status === 'needs-review') {
    wrap.append(
      h(
        'details',
        { class: 'review-panel' },
        h('summary', {}, `⚠ Needs review${reasons.length ? ` (${reasons.length})` : ''}`),
        reasons.length
          ? h('ul', { class: 'review-reasons' }, ...reasons.map((r) => h('li', { dir: 'auto' }, r)))
          : h('p', { class: 'hint' }, 'Marked as needing review; no reasons recorded.'),
      ),
    );
  }

  // Playlist Prev/Next (notes are stops too).
  if (playlist && !editing) {
    const bar = playlistNavBar(playlist, index,
      `${songNumber} of ${totalSongs}`);
    // Playing-key save: playlists are this-device only, so anyone can
    // save the playing key locally; it never syncs anywhere.
    if (showChords() && item && songView.transpose !== normalizeTranspose(item.transpose)) {
      bar.append(
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-small playlist-save-key',
            onclick: () => {
              item.transpose = normalizeTranspose(songView.transpose);
              persistLocalPlaylists();
              render();
            },
          },
          `Save key ${currentKeyOf(song, songView.transpose)} to my playlist`,
        ),
      );
    }
    wrap.append(bar);
  }

  if (liveSongCtx && liveIndex >= 0 && !editing) {
    const navBtn = (target, main, cls) => h('button', {
      type: 'button',
      class: `btn playlist-nav-btn ${cls}`,
      disabled: target < 0,
      onclick: () => goLive(target),
    }, h('span', {}, main),
    target >= 0
      ? h('span', { class: 'playlist-nav-label', dir: 'auto' },
          songById(liveSongCtx.items[target].songId)?.title || '(untitled)')
      : null);
    const liveBar = h('div', { class: 'playlist-nav' },
      navBtn(livePrev, '‹ Prev', 'playlist-nav-prev'),
      h('span', { class: 'playlist-position', dir: 'auto' },
        `${liveIndex + 1} of ${liveSongCtx.items.length}`),
      navBtn(liveNext, 'Next ›', 'playlist-nav-next'));
    // Save-key parity with private playlists: transposing on the
    // song page offers to save the key back to the live set, so
    // the whole band sees it (any member may edit the set).
    if (showChords() && liveItem &&
        songView.transpose !== normalizeTranspose(liveItem.transpose)) {
      const saveBtn = h('button', {
        type: 'button',
        class: 'btn btn-small playlist-save-key live-save-key',
        onclick: async () => {
          if (saveBtn.disabled) return;
          const savedTranspose = normalizeTranspose(songView.transpose);
          saveBtn.disabled = true;
          saveBtn.textContent = 'Saving key…';
          try {
            await saveLiveSetKey(
              createLiveSetClient({ account }), liveSetId, id,
              savedTranspose);
            updateLiveSongContextTranspose(
              liveSetId, id, savedTranspose);
            // The URL still carries t=<old key>; without this the
            // re-render re-initialises transpose from the stale t=
            // and the song snaps back to the old key.
            const fixed = `#/song/${encodeURIComponent(id)}` +
              `?ls=${encodeURIComponent(liveSetId)}&i=${liveIndex}` +
              `&t=${savedTranspose}`;
            if (currentSongId() !== null && sameId(currentSongId(), id)) {
              history.replaceState(null, '', fixed);
              lastHash = fixed;
              songView.transpose = savedTranspose;
              render();
            }
          } catch {
            saveBtn.disabled = false;
            saveBtn.textContent = "Couldn't save key — tap to retry";
          }
        },
      }, `Save key ${currentKeyOf(song, songView.transpose)} to live set`);
      liveBar.append(saveBtn);
    }
    wrap.append(liveBar);
  }

  if (editing) {
    songContainer.append(renderSongEditor(song, ctx));
  } else {
    songContainer.append(
      renderSections(song, { transpose: songView.transpose, showChords: showChords() }),
    );
  }
  wrap.append(songContainer);

  if (stageReopen && !editing) {
    stageReopen = false;
    // Open after this view is in the DOM.
    requestAnimationFrame(openStageHere);
  }
  return wrap;
}

// ---------------------------------------------------------------------------
// Playlist note view (a stop between songs)
// ---------------------------------------------------------------------------

function noteViewEl(params) {
  const wrap = h('div', { class: 'view note-view' });
  const found = params.get('pl') ? findPlaylist(params.get('pl')) : null;
  const playlist = found ? found.playlist : null;
  const index = playlist ? (parseRouteIndex(params.get('i')) ?? -1) : -1;
  const item = playlist && index >= 0 ? playlist.items[index] : null;
  if (!playlist || !isPlaylistNote(item)) {
    stageReopen = false;
    wrap.append(
      h('p', { class: 'empty-note' }, 'Note not found.'),
      h('a', { class: 'btn', href: playlist ? `#/playlist/${encodeURIComponent(playlist.id)}` : '#/playlists' },
        playlist ? 'Back to playlist' : 'Back to playlists'),
    );
    return wrap;
  }
  const prevIndex = adjacentPlaylistItemIndex(playlist.items, index, -1);
  const nextIndex = adjacentPlaylistItemIndex(playlist.items, index, 1);
  const openStageHere = () => {
    stageSongId = null;
    closeStage = openStage({
      note: item,
      onClose: () => { closeStage = null; stageSongId = null; },
      prefs,
      onPrefsChange: (partial) => updatePrefs(partial),
      playlist: {
        hasPrev: prevIndex >= 0,
        hasNext: nextIndex >= 0,
        onPrev: () => goToPlaylistItem(playlist, prevIndex, { stage: true }),
        onNext: () => goToPlaylistItem(playlist, nextIndex, { stage: true }),
      },
    });
  };
  wrap.append(
    h('div', { class: 'song-topbar' },
      h('a', {
        class: 'btn btn-small btn-ghost back-link',
        href: `#/playlist/${encodeURIComponent(playlist.id)}`,
      }, `‹ ${playlist.name}`)),
    h('div', { class: 'song-controls' },
      h('button', {
        type: 'button',
        class: 'btn btn-stage song-icon-btn',
        'aria-label': 'Full screen',
        title: 'Full screen',
        onclick: openStageHere,
      }, fullScreenIcon())),
    playlistNavBar(playlist, index, 'Note'),
    h('div', { class: 'playlist-note-page' },
      h('div', { class: 'playlist-note-page-text', dir: 'auto' }, item.text || '')),
  );
  if (stageReopen) {
    stageReopen = false;
    requestAnimationFrame(openStageHere);
  }
  return wrap;
}

// ---------------------------------------------------------------------------
// Playlists views
// ---------------------------------------------------------------------------

function playlistCard(playlist) {
  return h(
    'a',
    { class: 'song-card', href: `#/playlist/${encodeURIComponent(playlist.id)}` },
    h('span', { class: 'song-card-main' },
      h('span', { class: 'song-card-title', dir: 'auto' }, playlist.name || '(untitled playlist)'),
      h('span', { class: 'song-card-sub' },
        `${playlistSongCount(playlist.items)} song${playlistSongCount(playlist.items) === 1 ? '' : 's'}`)),
    h('span', { class: 'song-card-meta' }, '›'),
  );
}

async function importPlaylistLinkDialog() {
  const input = h('textarea', {
    class: 'field-input', rows: '4',
    placeholder: 'Paste the shared playlist link here',
    'aria-label': 'Shared playlist link',
  });
  const status = h('p', { class: 'hint', 'aria-live': 'polite' }, '');
  const body = h('div', {},
    h('p', { class: 'modal-message' },
      'Got a playlist link in Messenger or another app? Copy it there, paste it here, and it saves into this app.'),
    input, status);
  await openModal({
    title: 'Import playlist from link',
    body,
    actions: [
      { label: 'Cancel', onClick: (close) => close(false) },
      {
        label: 'Open playlist', kind: 'primary',
        onClick: (close) => {
          const payload = extractPlaylistSharePayload(input.value);
          if (!payload || !decodePlaylistShare(payload)) {
            status.textContent = 'That link could not be read — copy the whole link and try again.';
            input.focus();
            return;
          }
          close(true);
          location.hash = `#/import-playlist?d=${payload}`;
        },
      },
    ],
  });
}

function playlistsView() {
  const wrap = h('div', { class: 'view playlists-view' });
  wrap.append(
    h('h1', { class: 'view-title' }, 'Playlists'),
    h('p', { class: 'hint playlists-section-hint' },
      account?.state?.status === 'signed-in'
        ? `Your playlists, synced to your account across your devices${playlistSync && syncStatusLabel(playlistSync.status) ? ` · ${syncStatusLabel(playlistSync.status)}` : ''}. They also work offline.`
        : 'Your own playlists, saved only on this device. They work offline and are not shared or synced. Sign in to sync them across your devices.'),
    h(
      'div',
      { class: 'library-controls' },
      h(
        'button',
        { type: 'button', class: 'btn btn-primary', onclick: () => newPlaylistDialog(ctx, 'local') },
        '+ New playlist',
      ),
      h(
        'button',
        { type: 'button', class: 'btn', onclick: importPlaylistLinkDialog },
        'Import from link',
      ),
    ),
  );
  if (!visibleLocalPlaylists().length) {
    wrap.append(h('p', { class: 'empty-note playlists-empty' },
      'No playlists yet — create one, or use the playlist button on any song.'));
  } else {
    const list = h('div', { class: 'song-list' });
    for (const playlist of visibleLocalPlaylists()) list.append(playlistCard(playlist));
    wrap.append(list);
  }
  return wrap;
}

function playlistView(id) {
  const found = findPlaylist(id);
  const wrap = h('div', { class: 'view playlist-view' });
  if (!found) {
    wrap.append(
      h('p', { class: 'empty-note' }, 'Playlist not found on this device.'),
      h('a', { class: 'btn', href: '#/playlists' }, 'Back to playlists'),
    );
    return wrap;
  }
  const { playlist } = found;
  const scope = 'local';
  const changed = () => {
    persistLocalPlaylists();
    render();
  };
  wrap.append(
    h('div', { class: 'song-topbar' },
      h('a', { class: 'btn btn-small btn-ghost back-link', href: '#/playlists' }, '‹ Playlists')),
    h('div', { class: 'playlist-title-row' },
      h('h1', { class: 'view-title playlist-title', dir: 'auto' }, playlist.name || '(untitled playlist)'),
      playlistMenu(playlist, ctx)),
  );
  // One tidy row: Add song / Add note, then Share + Print icon buttons.
  const sharePlaylist = () => {
    const { url, tooLong, tooLarge } = playlistShareUrl(location.href, playlist);
    showShareLinkDialog({
      title: 'Share playlist',
      url,
      tooLong: tooLong || tooLarge,
      message: tooLarge
        ? 'This playlist is too large to share by link. Split it into smaller playlists.'
        : undefined,
      message: `Anyone opening this link can save “${playlist.name}” (${playlistSongCount(playlist.items)} songs) as a new playlist on their device.`,
    });
  };
  wrap.append(
    h('div', { class: 'playlist-actions-row' },
      playlistBar(playlist, ctx, scope),
      h('button', {
        type: 'button', class: 'btn song-icon-btn playlist-action-icon-btn',
        'aria-label': 'Share playlist', title: 'Share playlist', onclick: sharePlaylist,
      }, shareIcon()),
      h('button', {
        type: 'button', class: 'btn song-icon-btn playlist-action-icon-btn',
        'aria-label': 'Print / PDF', title: 'Print / PDF',
        onclick: () => printPlaylist(playlist, (id) => songById(id), { showChords: showChords() }),
      }, printIcon()),
    ),
  );
  if (!playlist.items.length) {
    wrap.append(h('p', { class: 'empty-note' }, 'This playlist is empty.'));
  }
  const list = h('div', { class: 'song-list' });
  let songNo = 0;
  playlist.items.forEach((item, i) => {
    if (isPlaylistNote(item)) {
      list.append(
        h('div', { class: 'song-card playlist-item playlist-note-item' },
          playlistRemoveButton(playlist, i, ctx),
          playlistNoteButton(playlist, i, ctx),
          playlistNoteOpenButton(playlist, i),
          playlistDragHandle(playlist, i, ctx)),
      );
      return;
    }
    songNo += 1;
    const number = songNo;
    const song = songById(item.songId);
    if (!song) {
      list.append(
        h('div', { class: 'song-card song-card-missing playlist-item' },
          playlistRemoveButton(playlist, i, ctx, '(song no longer in library)'),
          h('span', { class: 'song-card-main playlist-item-title' },
            h('span', { class: 'song-card-title' }, '(song no longer in library)')),
          playlistDragHandle(playlist, i, ctx)),
      );
      return;
    }
    const dir = songDirection(song);
    // One clean line: remove, ‹ key › pill, tappable title, drag dots.
    const row = h(
      'div',
      { class: 'song-card playlist-item' },
      playlistRemoveButton(playlist, i, ctx, song.title || '(untitled)'),
      showChords() ? playlistKeyPill(playlist, i, song, ctx) : null,
      h(
        'a',
        {
          class: 'song-card-main playlist-item-link tap-strip',
          href: `#/song/${encodeURIComponent(song.id)}?pl=${encodeURIComponent(playlist.id)}&i=${i}`,
          onclick: () => saveListScroll(`playlist:${playlist.id}`),
          dir,
          lang: dir === 'rtl' ? 'ar' : 'en',
          'aria-label': `Open song: ${song.title || '(untitled)'}`,
        },
        h('span', { class: 'playlist-index', 'aria-hidden': 'true' }, String(number)),
        h('span', { class: 'tap-strip-text' },
          h('span', { class: 'song-card-title', dir: 'auto' }, song.title || '(untitled)'),
        ),
      ),
      playlistDragHandle(playlist, i, ctx),
    );
    list.append(row);
  });
  wrap.append(list);
  return wrap;
}


// ---------------------------------------------------------------------------
// Review queue (admin only): step through needs-review songs one at a time
// ---------------------------------------------------------------------------

function reviewQueueView() {
  const wrap = h('div', { class: 'view review-queue-view' });
  const state = reviewQueueState(library.songs, reviewCurrentId, reviewSkippedIds);
  if (!state.song) {
    reviewCurrentId = null;
    wrap.append(
      h('h1', { class: 'view-title' }, 'Review queue'),
      h('p', { class: 'empty-note' }, '🎉 All clear — no songs need review.'),
      h('a', { class: 'btn', href: '#/' }, 'Back to library'),
    );
    return wrap;
  }
  const song = state.song;
  reviewCurrentId = song.id;
  const reasons = song.reviewReasons || [];
  const dir = songDirection(song);
  const syncAndRender = (opEntry = null) => {
    markDirty(opEntry);
    if (dirty) void saveChanges();
    render();
  };
  // Capture where to land BEFORE a tick/mark-ready removes this song
  // from the queue (afterwards there is no position to advance from).
  const nextId = advanceReviewQueue(library.songs, song.id, 1, reviewSkippedIds);
  const prevId = advanceReviewQueue(library.songs, song.id, -1, reviewSkippedIds);
  const goNextAfterResolve = () => { reviewCurrentId = nextId ?? prevId ?? null; };

  wrap.append(
    h('div', { class: 'song-topbar' },
      h('a', { class: 'btn btn-small btn-ghost back-link', href: '#/' }, '‹ Exit queue')),
    h('h1', { class: 'view-title' }, 'Review queue'),
    h('p', { class: 'result-count', 'aria-live': 'polite' },
      `${state.position} of ${state.total} left to review`),
    h('h2', { class: 'song-title review-song-title', dir }, song.title || '(untitled)'),
    showChords() && song.originalKey
      ? h('p', { class: 'hint' }, `Original key: ${normalizeKey(song.originalKey)}`)
      : null,
    h('div', { class: 'review-panel review-queue-panel' },
      h('p', { class: 'review-queue-heading' },
        reasons.length ? 'Tick off each check as you verify it:' : 'No reasons recorded for this song.'),
      reasons.length
        ? h('ul', { class: 'review-reasons review-tick-list' },
            ...reasons.map((reason, i) => {
              const tick = h('input', {
                type: 'checkbox',
                'aria-label': `Mark resolved: ${reason}`,
                onchange: () => {
                  const { removed, nowReady } = tickOffReviewReason(song, i);
                  if (nowReady) goNextAfterResolve();
                  syncAndRender({
                    op: 'review-tick',
                    payload: { songId: song.id, reasonIndex: i, reason: removed },
                  });
                },
              });
              return h('li', {}, h('label', { class: 'review-tick' }, tick,
                h('span', { dir: 'auto' }, reason)));
            }))
        : null,
    ),
    h('div', { class: 'review-queue-actions' },
      h('button', {
        type: 'button', class: 'btn', disabled: prevId === null,
        onclick: () => { reviewCurrentId = prevId; render(); },
      }, '‹ Prev'),
      h('button', {
        type: 'button', class: 'btn',
        onclick: () => { reviewReturn = true; ctx.openSong(song.id, { edit: true }); },
      }, '✎ Edit song'),
      h('button', {
        type: 'button', class: 'btn btn-primary',
        onclick: async () => {
          if (reasons.length) {
            const ok = await confirmDialog({
              title: 'Mark ready?',
              message: `“${song.title || '(untitled)'}” still has ${reasons.length} unchecked reason${reasons.length === 1 ? '' : 's'}. Mark it ready anyway?`,
              confirmLabel: 'Mark ready',
              cancelLabel: 'Keep reviewing',
            });
            if (!ok) return;
          }
          goNextAfterResolve();
          markSongReady(song);
          syncAndRender({ op: 'mark-ready', payload: { songId: song.id } });
        },
      }, '✓ Mark ready'),
      h('button', {
        type: 'button', class: 'btn', disabled: nextId === null,
        onclick: () => { reviewSkippedIds = [...reviewSkippedIds.filter(x=>String(x)!==String(song.id)), song.id]; reviewCurrentId = nextId ?? song.id; render(); },
      }, 'Skip ›'),
    ),
  );
  const container = h('div', { class: 'song-container' });
  applyViewPrefs(container);
  container.append(renderSections(song, { transpose: 0, showChords: showChords() }));
  wrap.append(container);
  return wrap;
}

// ---------------------------------------------------------------------------
// Shared playlist link landing: preview + save as a new local playlist
// ---------------------------------------------------------------------------

function importPlaylistView(params) {
  const wrap = h('div', { class: 'view import-playlist-view' });
  const decoded = decodePlaylistShare(params.get('d') || '');
  if (!decoded) {
    wrap.append(
      h('h1', { class: 'view-title' }, 'Shared playlist'),
      h('p', { class: 'empty-note' },
        'This playlist link could not be read — it may have been cut off when it was sent. Ask for the link again.'),
      h('a', { class: 'btn', href: '#/playlists' }, 'Go to my playlists'),
    );
    return wrap;
  }
  const preview = materializeSharedPlaylist(
    decoded, library.songs, localPlaylists.map((p) => p.name));
  if (isInAppBrowser()) {
    const copyStatus = h('span', { class: 'hint', 'aria-live': 'polite' }, '');
    wrap.append(h('div', { class: 'banner banner-warn inapp-browser-banner' },
      h('p', {},
        'You opened this inside another app\u2019s browser. A playlist saved here will not appear in your installed Tarneema app. ' +
        'Copy this link, open Tarneema, then Playlists \u2192 Import from link and paste it.'),
      h('button', {
        type: 'button', class: 'btn',
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(location.href);
            copyStatus.textContent = ' Link copied.';
          } catch {
            copyStatus.textContent = ' Long-press the link in the message and choose Copy.';
          }
        },
      }, 'Copy this link'),
      copyStatus));
  }
  wrap.append(
    h('h1', { class: 'view-title' }, 'Shared playlist'),
    h('h2', { class: 'song-title', dir: 'auto' }, decoded.name || '(untitled playlist)'),
    h('p', { class: 'result-count' },
      `${preview.songCount} song${preview.songCount === 1 ? '' : 's'}` +
      (preview.noteCount ? ` · ${preview.noteCount} note${preview.noteCount === 1 ? '' : 's'}` : '')),
    ...(preview.missing.length
      ? [h('p', { class: 'banner banner-warn' },
          `${preview.missing.length} song${preview.missing.length === 1 ? ' is' : 's are'} no longer in the library and will be skipped.`)]
      : []),
    h('div', { class: 'song-list import-preview-list' },
      ...decoded.items.map((item) => {
        if (item.type === 'note') {
          return h('div', { class: 'song-card playlist-note-item import-preview-note' },
            h('span', { class: 'song-card-main', dir: 'auto' }, `📝 ${item.text}`));
        }
        const song = songById(item.songId);
        const dir = song ? songDirection(song) : 'ltr';
        const rowAttrs = song
          ? { class: 'song-card song-card-link', href: `#/song/${encodeURIComponent(song.id)}?t=${item.transpose || 0}` }
          : { class: 'song-card song-card-missing' };
        return h(song ? 'a' : 'div', rowAttrs,
          h('span', { class: 'song-card-main', dir, lang: dir === 'rtl' ? 'ar' : 'en' },
            h('span', { class: 'song-card-title', dir: 'auto' },
              song ? song.title || '(untitled)' : '(song no longer in library)')),
          song && showChords()
            ? h('span', { class: 'key-chip' }, currentKeyOf(song, item.transpose || 0))
            : null);
      })),
    h('div', { class: 'review-queue-actions' },
      h('button', {
        type: 'button', class: 'btn btn-primary',
        disabled: !preview.playlist.items.length,
        onclick: async () => {
          // Re-materialise at save time so the name is still unique.
          const { playlist } = materializeSharedPlaylist(
            decoded, library.songs, localPlaylists.map((p) => p.name));
          localPlaylists.push(playlist);
          await persistLocalPlaylists();
          location.hash = `#/playlist/${encodeURIComponent(playlist.id)}`;
        },
      }, 'Save as new playlist'),
      h('a', { class: 'btn', href: '#/playlists' }, 'Not now'),
    ),
    h('p', { class: 'hint' },
      account?.state?.status === 'signed-in'
        ? 'Saved to your account and synced across your devices. It does not change the sender’s playlist.'
        : 'Saved only on this device, works offline. It does not change the sender’s playlist.'),
  );
  return wrap;
}

// ---------------------------------------------------------------------------
// Render / routing
// ---------------------------------------------------------------------------

function render() {
  document.documentElement.dataset.theme = prefs.theme;
  renderHeader();
  const { parts, params } = currentRoute();
  const routeKey = parts.join('/');
  const routeChanged = routeKey !== lastRouteKey;
  // Returning from a song to the list it was opened from (in-app back link
  // or browser/device back — both arrive here via hashchange) restores the
  // saved scroll position. Any other arrival at a list is a fresh entry
  // and starts at the top. The saved position is kept, not consumed, so
  // back/forward cycles restore each time; sidebar/logo/search/filter
  // clear it (see clearListScroll call sites).
  let restoreY = null;
  if (routeChanged && (lastRouteKey.startsWith('song/') || lastRouteKey === 'note')) {
    const listKey =
      parts[0] === 'playlist' && parts[1]
        ? `playlist:${parts[1]}`
        : !parts.length
          ? 'library'
          : null;
    const saved = listKey ? listScrollPositions.get(listKey) : null;
    if (saved) {
      restoreY = saved.y;
      // Make sure enough library rows render to reach the position.
      if (listKey === 'library' && saved.limit) {
        libraryState.limit = Math.max(libraryState.limit, saved.limit);
      }
    }
  }
  rememberReturnOrigin(parts);
  const main = document.getElementById('app');
  let view;
  if (parts[0] === 'song' && parts[1]) view = songViewEl(parts[1], params);
  else if (parts[0] === 'note') view = noteViewEl(params);
  else if (parts[0] === 'playlists') view = playlistsView();
  else if (parts[0] === 'playlist' && parts[1]) view = playlistView(parts[1]);
  else if (parts[0] === 'review' && canReview()) view = reviewQueueView();
  else if (parts[0] === 'people' && isRoleAdmin()) {
    view = peopleView({
      account,
      callOp: (op, payload) => account.callLibraryOp(op, payload),
      currentUserId: account?.state?.user?.id,
      rerender: () => render(),
    });
  } else if (parts[0] === 'activity' && roleCan(accountRole(), 'reviewQueue')) {
    view = activityView({
      account,
      callOp: (op, payload) => account.callLibraryOp(op, payload),
      canRevert: isRoleAdmin(),
      onReverted: () => reloadLibraryFromSource(),
    });
  }
  else if (parts[0] === 'live' && isSignedIn()) {
    // Live Set gets its own narrow ctx: account REST/realtime, the
    // library for titles/search, chord visibility, navigation. It
    // never receives playlist state or playlist-sync (isolation).
    const liveCtx = {
      account,
      library,
      showChords: showChords(),
      navigate: ctx.navigate,
      openSong: ctx.openSong,
    };
    view = parts[1] ? liveSetDetailView(liveCtx, parts[1]) : liveSetsView(liveCtx);
  }
  else if (parts[0] === 'import-playlist') view = importPlaylistView(params);
  else view = libraryView();
  main.replaceChildren(view);
  if (routeChanged) {
    lastRouteKey = routeKey;
    // Instant (no smooth scrolling), synchronously after the new view is
    // in the DOM so there's no flash of the top, then once more next
    // frame in case layout height settled after the first apply.
    window.scrollTo(0, restoreY ?? 0);
    if (restoreY) {
      const token = ++scrollRestoreToken;
      requestAnimationFrame(() => {
        if (token === scrollRestoreToken && lastRouteKey === routeKey) {
          window.scrollTo(0, restoreY);
        }
      });
    }
  }
}

// Leaving the editor without Done editing discards the draft — confirm
// first when it is dirty. Covers back link, sidebar/logo navigation,
// playlist Prev/Next and browser/device back (best effort: the hash is
// put back while asking; cancelling leaves an extra history entry, so a
// second Back asks again rather than silently discarding).
let lastHash = location.hash;
// Exact song-route match (song 12 must not match #/song/123).
function isHashForSong(hash, songId) {
  const m = /^#\/song\/([^/?]+)/.exec(hash || '');
  if (!m) return false;
  try { return sameId(decodeURIComponent(m[1]), songId); }
  catch { return sameId(m[1], songId); }
}
let guardBypassHash = null;
let discardPromptOpen = false;
window.addEventListener('hashchange', async () => {
  const targetHash = location.hash;
  if (guardBypassHash === targetHash) {
    guardBypassHash = null;
    lastHash = targetHash;
  } else if (
    editingSongId &&
    hasUnsavedEditorChanges() &&
    targetHash !== lastHash &&
    !isHashForSong(targetHash, editingSongId)
  ) {
    if (discardPromptOpen) {
      // Already asking: stay on the song page.
      guardBypassHash = lastHash;
      location.hash = lastHash;
      return;
    }
    discardPromptOpen = true;
    const fromHash = lastHash;
    guardBypassHash = fromHash;
    location.hash = fromHash; // stay put while asking
    sidebarOpen = false;
    render();
    const discard = await confirmDiscardDraft();
    discardPromptOpen = false;
    if (!discard) return; // Keep editing: draft and editor untouched
    discardEditorDraft();
    editingSongId = null;
    reviewReturn = false;
    guardBypassHash = targetHash;
    lastHash = targetHash;
    if (location.hash === targetHash) render();
    else location.hash = targetHash;
    return;
  } else {
    lastHash = targetHash;
    // Navigating away from the edited song with a clean draft (or to the
    // same song) ends the session silently.
    if (editingSongId && !isHashForSong(targetHash, editingSongId)) {
      discardEditorDraft();
      editingSongId = null;
      reviewReturn = false;
    }
  }
  sidebarOpen = false;
  // Navigating (including reopening the same song from a playlist after
  // its playing key changed) re-initialises the song transpose from the
  // playlist item / URL instead of reusing the previous visit's key.
  songView.key = '';
  render();
  maybeReloadForUpdate();
  // Editor session may have just ended (discard/navigation):
  // a deferred library update applies now.
  maybeApplyPendingLibrary();
});
window.addEventListener('online', () => { refreshLibraryIfChanged();
  renderHeader();
  // A network-queued save retries immediately on reconnect with a
  // fresh backoff schedule; any other queued ops sync as before.
  if (saveRetryPending) retryQueuedSaveNow();
  else syncQueued();
  playlistSync?.poke();
});
// Returning to the app is the other moment a transient failure may
// have healed (connection swapped, server reachable again): retry a
// network-queued save straight away instead of waiting out backoff.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') retryQueuedSaveNow();
});
window.addEventListener('offline', renderHeader);
window.addEventListener('pageshow', () => {
  maybeApplyPendingLibrary();
  refreshLibraryIfChanged();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && sidebarOpen) {
    sidebarOpen = false;
    renderHeader();
  } else if (e.key === 'Escape' && songView.viewMenuOpen) {
    songView.viewMenuOpen = false;
    render();
  }
});

let maybeReloadForUpdate = () => {};
let checkForAppUpdate = () => {};

// Closing/reloading the tab with an unsaved editor draft (including a
// brand-new song not yet committed) asks first — the draft exists only
// in memory until Done editing.
window.addEventListener('beforeunload', (e) => {
  if (hasUnsavedEditorChanges()) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// Service worker: offline shell + library (see sw.js). When it fetches a
// newer library.json in the background it tells us, and we swap it in —
// unless there are unsaved edits or an editor is open.
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  const hadController = !!navigator.serviceWorker.controller;
  let reloadingForUpdate = false;
  let updateReloadPending = false;
  const reloadForUpdate = () => {
    if (reloadingForUpdate) return;
    // Never yank the page away from an unsaved editor draft; the reload
    // happens on the next navigation once the draft is resolved.
    if (hasUnsavedEditorChanges()) {
      updateReloadPending = true;
      setSaveStatus('Update ready — it will apply when you finish editing', 'general');
      renderHeader();
      return;
    }
    // Loop guard across reloads: at most one update reload per 30s.
    try {
      const last = Number(sessionStorage.getItem('tarneema.swReloadAt') || 0);
      if (Date.now() - last < 30000) return;
      sessionStorage.setItem('tarneema.swReloadAt', String(Date.now()));
    } catch { /* sessionStorage unavailable — in-memory guard still applies */ }
    reloadingForUpdate = true;
    location.reload();
  };
  // Exposed for the hashchange handler: apply a deferred update reload
  // once no dirty draft is in the way.
  maybeReloadForUpdate = () => {
    if (updateReloadPending && !hasUnsavedEditorChanges()) {
      updateReloadPending = false;
      reloadForUpdate();
    }
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // A new version took over: reload once so the page runs the new code
    // instead of the stale cached shell. First install (no previous
    // controller) does not reload — the page just loaded fresh — unless
    // this page was itself served by an older worker, which is exactly
    // the hadController case.
    if (!hadController) return;
    reloadForUpdate();
  });
  const activateWaiting = (reg) => {
    // A worker installed by a previous visit may be stuck waiting (old
    // versions did not skipWaiting reliably): tell it to take over now.
    if (reg.waiting && navigator.serviceWorker.controller) {
      reg.waiting.postMessage({ type: 'SKIP_WAITING' });
    }
  };
  navigator.serviceWorker
    // updateViaCache:'none' — the SW script itself must never come from
    // the HTTP cache, or a returning viewer keeps running the old UI
    // until the cached sw.js expires.
    .register('sw.js', { updateViaCache: 'none' })
    .then((reg) => {
      activateWaiting(reg);
      reg.addEventListener('updatefound', () => {
        const installing = reg.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed') activateWaiting(reg);
        });
      });
      const checkForUpdate = () => reg.update().catch(() => {});
      checkForAppUpdate = checkForUpdate;
      checkForUpdate();
      // Returning to the tab is when a stale UI is most noticeable:
      // check again whenever it becomes visible / regains focus.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          checkForUpdate();
          playlistSync?.poke();
          refreshLibraryIfChanged();
        }
      });
      window.addEventListener('focus', () => { checkForUpdate(); refreshLibraryIfChanged(); });
    })
    .catch(() => {
      /* offline support is progressive enhancement */
    });
  navigator.serviceWorker.addEventListener('message', (event) => {
    if (!event.data || event.data.type !== 'library-updated') return;
    // Same conditional fetch + apply/defer path as the poll: the
    // worker saw a newer library, our validators are stale, so the
    // check returns the new copy (or defers behind editor/modal).
    refreshLibraryIfChanged();
  });
}

// Instant updates while the app stays open, independent of the
// service worker: conditional library poll every 2.5s while
// visible/online (304 in the steady state), playlist sync poke
// every ~10s, app-version check every ~60s. Deferred updates
// (editor/modal/typing/drag) apply on the first clear tick.
let pollTicks = 0;
setInterval(() => {
  if (document.visibilityState !== 'visible' || !navigator.onLine) return;
  pollTicks += 1;
  maybeApplyPendingLibrary();
  refreshLibraryIfChanged();
  if (pollTicks % 4 === 0) playlistSync?.poke();
  if (pollTicks % 12 === 1 && account?.userId()) account.rest('/rest/v1/rpc/touch_presence',{method:'POST',body:{}}).catch(()=>{});
  if (pollTicks % 24 === 0) checkForAppUpdate();
}, LIBRARY_POLL_MS);

loadAll();
