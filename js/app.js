// Tarneema — worship song chords & lyrics, offline-first.
// Routing is hash-based so it works on GitHub Pages with no rewrites:
//   #/                      library
//   #/song/:id?t=2&pl=:pid&i=0
//   #/note?pl=:pid&i=1     (a playlist note, as a stop between songs)
//   #/playlists
//   #/playlist/:id          (local-… My playlist on this device only)
//   #/duplicates            (admin only — duplicate-song review queue)
//   #/review                (editor/admin — needs-review queue)
//   #/people                (admin only — role management)
//   #/activity              (editor own / admin all — audit log)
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
import { duplicatesView, visibleDuplicateGroups } from './duplicates.js';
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
  backupFilename,
  downloadBackup,
  validateImportedSongs,
  planSongImport,
  applySongImport,
  validateBackupLibrary,
  reviewQueueSongs,
  reviewQueueState,
  advanceReviewQueue,
  tickOffReviewReason,
  markSongReady,
} from './admin-tools.js';
import { printSong, printPlaylist } from './print.js';
import { createAccountClient, roleLabel, can as roleCan } from './account.js';
import { makeOp, normalizeOpsQueue, replayOps, opErrorMessage, canPerformOp } from './library-ops.js';
import { peopleView, activityView } from './people.js';
import { createPlaylistSync, syncStatusLabel } from './playlist-sync.js';
import { createRealtime } from './realtime.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let config = { owner: '', repo: '', branch: 'main', path: 'data/library.json' };
let library = { version: 1, updatedAt: null, songs: [], playlists: [] };
let prefs = loadPrefs();
let dirty = false; // queued role-based edits not yet saved
let saving = false;
let saveAgain = false; // save requested while a save was already in flight
let saveStatus = ''; // inline status text in the header — no toasts, ever
let saveError = ''; // last save failure reason; shown in a bar under the
                    // header (header status text is hidden on phones,
                    // which once left a silent stuck Save button)
let loadError = '';
let editingSongId = null;
let closeStage = null;
let stageReopen = false;
let autoSaveTimer = null;
let lastRouteKey = '';
let sidebarOpen = false;
let localPlaylistsLoaded = false; // sync must wait for the mirror
let localPlaylists = []; // My playlists — local mirror; syncs to the
// signed-in account across devices, local-only for guests
let playlistSync = null; // created once config + account client exist
let realtime = null; // Supabase Realtime subscription while signed in
let duplicateGroups = []; // audit groups from data/duplicates.json (admin screen)
let duplicatesLoaded = false;
let reviewCurrentId = null; // song shown in the admin review queue
let reviewReturn = false; // Done editing from the queue returns to it
let pendingOps = []; // role-based ops queued for the Edge Function
let account = null; // Supabase account client; null until config loads,
                    // disabled (no UI, no network) unless config.json
                    // carries supabaseUrl + supabaseAnonKey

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
const localPlaylistById = (id) => localPlaylists.find((p) => sameId(p.id, id));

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
    saveStatus = 'Warning: could not save my playlists on this device';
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
}

function markDirty(opEntry = null) {
  syncPlaylistMirrors();
  if (opEntry) queueLibraryOp(opEntry.op, opEntry.payload);
  dirty = true;
  if (!navigator.onLine) {
    // Offline edits queue and replay automatically on reconnect.
    saveStatus = 'Offline — edits queued, will sync when the connection returns';
    saveQueue({ library, syncPending: true, queuedAt: new Date().toISOString() });
  } else {
    saveStatus = 'Unsaved changes — saving shortly…';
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
  persistLocalPlaylists,
  canEditPlaylist: (playlist) => playlistSync?.shareInfo(playlist.id)?.canEdit !== false,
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

  // Accounts are optional and must never block the library: start the
  // client (handles ?code= sign-in callback, restores session) in the
  // background and re-render the header/sidebar when its state lands.
  account = createAccountClient(config);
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
    let realtimePokeTimer = null;
    realtime = createRealtime({
      getAccess: () => account.realtimeAccess(),
      onEvent: () => {
        // Instant shared-playlist updates: debounce bursts, then sync.
        clearTimeout(realtimePokeTimer);
        realtimePokeTimer = setTimeout(() => playlistSync?.poke(), 300);
      },
    });
    account.onChange(() => {
      render();
      if (account.state.status === 'signed-in') realtime.start();
      else realtime.stop();
      // Signed in: pull/push playlists; signed out: back to local-only.
      playlistSync.accountChanged();
      // Signed in (or role landed) with queued ops: replay them.
      if (pendingOps.length && navigator.onLine && accountRole()) syncQueued();
    });
    account.init().catch(() => { /* init never throws; belt and braces */ });
  }

  let fetched = null;
  try {
    fetched = normalizeLibrary(await fetchJSON('data/library.json'));
    idbSetLibrary(fetched);
  } catch {
    fetched = await idbGetLibrary();
    if (fetched) fetched = normalizeLibrary(fetched);
  }

  // Duplicate-review groups (admin screen data; best-effort so a deploy
  // without the file still loads — the screen just shows none).
  try {
    const dupData = await fetchJSON('data/duplicates.json');
    duplicateGroups = Array.isArray(dupData?.groups) ? dupData.groups : [];
  } catch {
    duplicateGroups = [];
  }
  duplicatesLoaded = true;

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
    saveStatus = queue.syncPending
      ? 'Offline edits waiting to sync'
      : 'Unsaved changes restored';
  } else if (fetched) {
    library = fetched;
  } else {
    library = normalizeLibrary(null);
    loadError =
      'Could not load data/library.json. If this is a fresh deploy, add the library file; ' +
      'if you are offline, open the app once while online so it can cache the library.';
  }
  if (pendingOps.length) dirty = true;
  if (dirty && !pendingOps.length) {
    // A pre-role-editing snapshot with no queued operations cannot be
    // published (there is no whole-library save path any more). Keep it
    // visible with Discard as the way out rather than silently dropping
    // or silently keeping it forever.
    saveError = saveStatus =
      'Unsaved changes from an older version cannot be published — Discard to reload the published library.';
  }
  render();
  if (navigator.onLine && canSave()) syncQueued();
}

let lastLibraryRefresh = 0;
/** Pick up edits made on another device: refetch the published
 *  library when returning to the app. Skips while editing, while
 *  unsaved changes wait, or while typing; throttled to 20s. */
async function refreshLibraryIfChanged() {
  if (dirty || editingSongId || !navigator.onLine || isModalOpen()) return;
  const active = document.activeElement;
  if (active && /INPUT|TEXTAREA|SELECT/.test(active.tagName)) return;
  const now = Date.now();
  if (now - lastLibraryRefresh < 15000) return;
  lastLibraryRefresh = now;
  try {
    const fresh = normalizeLibrary(await fetchJSON('data/library.json'));
    if (JSON.stringify(fresh) === JSON.stringify(library)) return;
    library = fresh;
    idbSetLibrary(fresh);
    const y = window.scrollY;
    render();
    window.scrollTo(0, y); // background update must not move the page
  } catch { /* offline/stale is fine; next return retries */ }
}

async function reloadLibraryFromSource() {
  try {
    const fetched = normalizeLibrary(await fetchJSON('data/library.json'));
    library = fetched;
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
  syncPlaylistMirrors();
  if (!canSave()) {
    if (dirty) {
      saveError = saveStatus = 'Sign in with an account that has editing access to save.';
      renderHeader();
    }
    return;
  }
  library.updatedAt = new Date().toISOString();
  if (!navigator.onLine) {
    dirty = true; // queued, not saved yet — Save stays available
    await saveQueue({ library, syncPending: true, queuedAt: new Date().toISOString() });
    await saveOpsQueue(pendingOps);
    saveStatus = 'Offline — edits queued, will sync when the connection returns';
    renderHeader();
    return;
  }
  saving = true;
  saveStatus = 'Saving…';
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
        pendingOps = [...remaining, ...held];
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
      idbSetLibrary(library);
      saveError = '';
      saveStatus = `Saved ✓ ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    } else {
      // Queued ops exist but this account's role cannot perform them
      // (or nobody is signed in): keep everything on-device, say so
      // plainly. Signing in with a sufficient role replays them.
      dirty = true;
      await saveQueue({ library, syncPending: true, queuedAt: new Date().toISOString() });
      saveError = saveStatus = 'Your account role does not allow that change — it is kept on this device.';
    }
  } catch (err) {
    dirty = true;
    await saveOpsQueue(pendingOps);
    if (err instanceof TypeError || !navigator.onLine) {
      await saveQueue({ library, syncPending: true, queuedAt: new Date().toISOString() });
      saveError = saveStatus = 'Could not reach the server — queued, will sync when online';
    } else {
      saveError = saveStatus = opErrorMessage(err);
      // Keep the snapshot so edits survive reload while Save retries.
      await saveQueue({ library, syncPending: true, queuedAt: new Date().toISOString() });
    }
  } finally {
    saving = false;
    render();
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
        h('span', { class: 'account-name' }, name || email),
        h('span', { class: 'badge badge-role' }, roleLabel(account.role)),
      ),
      name && email ? h('p', { class: 'hint account-email' }, email) : null,
      status === 'unavailable'
        ? h('p', { class: 'hint' }, 'Sync unavailable right now — songs and local playlists still work.')
        : playlistSync && syncStatusLabel(playlistSync.status)
          ? h('p', { class: 'hint account-sync-status' },
              `Playlists: ${syncStatusLabel(playlistSync.status, playlistSync.lastError)}`)
          : null,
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
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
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
  await clearOpsQueue();
  await clearQueue();
  dirty = false;
  saveError = '';
  saveStatus = 'Queued changes discarded';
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
      h('span', { class: 'header-spacer' }),
      !navigator.onLine
        ? h(
            'span',
            { class: 'offline-indicator', title: 'You are offline. The library is available from cache.' },
            h('span', { class: 'offline-dot' }),
            'Offline',
          )
        : null,
      saveStatus ? h('span', { class: 'save-status', 'aria-live': 'polite' }, saveStatus) : null,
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
              // Duplicates review is admin-only: public viewers never
              // see the entry (or the screen — see routing).
              admin
                ? navItem(
                    '#/duplicates',
                    duplicatesLoaded
                      ? `Duplicates (${visibleDuplicateGroups(duplicateGroups, library.songs, library.duplicatesResolved).length})`
                      : 'Duplicates',
                    section === 'duplicates',
                  )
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
              saveStatus ? h('p', { class: 'hint sidebar-status', 'aria-live': 'polite' }, saveStatus) : null,
              !navigator.onLine ? h('p', { class: 'hint' }, 'Offline — library available from cache.') : null,
            ),
            admin
              ? h(
                  'div',
                  { class: 'sidebar-settings sidebar-admin-tools' },
                  h('h2', { class: 'sidebar-heading' }, 'Admin tools'),
                  h('button', {
                    type: 'button', class: 'btn sidebar-tool-btn',
                    onclick: () => { closeSidebar(); downloadBackup(library); saveStatus = 'Backup downloaded'; renderHeader(); },
                  }, '⬇ Backup library'),
                  h('button', {
                    type: 'button', class: 'btn sidebar-tool-btn',
                    onclick: () => { closeSidebar(); importSongsFromFile(); },
                  }, 'Import songs (JSON)'),
                  h('button', {
                    type: 'button', class: 'btn sidebar-tool-btn',
                    onclick: () => { closeSidebar(); restoreBackupFromFile(); },
                  }, 'Restore backup'),
                  h('p', { class: 'hint' },
                    'Import loads a songs JSON file (e.g. prepared from new Drive sheets). Ask Muse to check Drive for new sheets.'),
                )
              : null,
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
  }
  const canonicalQuery = canonicalParams.toString();
  const canonicalHash =
    `#/song/${encodeURIComponent(id)}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
  if (location.hash !== canonicalHash && (params.has('pl') || params.has('i') || params.has('t'))) {
    history.replaceState(null, '', canonicalHash);
    lastHash = canonicalHash;
  }

  // Include the playlist item's transpose: if the playing key was changed
  // in the playlist since this song was last opened, reopening must pick
  // up the new key instead of reusing the cached transpose.
  const routeKey = `${id}|${playlist ? `${playlistScope}:${playlist.id}` : ''}|${index}|${item ? item.transpose : ''}`;
  if (songView.key !== routeKey) {
    songView.key = routeKey;
    songView.viewMenuOpen = false;
    resetEditorSelection();
    // t must be an integer (wrapped to -6..+6); junk falls back to the
    // playlist playing key, then the original key.
    songView.transpose = parseTranspose(rawT, item ? item.transpose : 0);
  }
  const editing = editingSongId === id &&
    (canEditSongs() || (canAddSongs() && pendingNewSong() && sameId(pendingNewSong().id, id)));
  const dir = songDirection(song);

  const prevIndex = playlist ? adjacentPlaylistItemIndex(playlist.items, index, -1) : -1;
  const nextIndex = playlist ? adjacentPlaylistItemIndex(playlist.items, index, 1) : -1;
  const songNumber = playlist ? playlistSongNumber(playlist.items, index) : 0;
  const totalSongs = playlist ? playlistSongCount(playlist.items) : 0;

  const songContainer = h('div', { class: 'song-container' });
  applyViewPrefs(songContainer);

  const openStageHere = () => {
    closeStage = openStage({
      song,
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
          href: playlist ? `#/playlist/${encodeURIComponent(playlist.id)}` : '#/',
        },
        playlist ? `‹ ${playlist.name}` : '‹ Library',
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
    if (showChords() && item && ctx.canEditPlaylist(playlist)
        && songView.transpose !== normalizeTranspose(item.transpose)) {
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
    closeStage = openStage({
      note: item,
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

function playlistShareLabel(playlist) {
  const info = playlistSync?.shareInfo(playlist.id);
  if (!info?.isShared) return null;
  if (info.role === 'viewer') return 'Shared · view only';
  if (info.role === 'editor') return 'Shared · you can edit';
  return `Shared with ${info.memberCount} ${info.memberCount === 1 ? 'person' : 'people'}`;
}

function playlistCard(playlist) {
  const shareLabel = playlistShareLabel(playlist);
  return h(
    'a',
    { class: 'song-card', href: `#/playlist/${encodeURIComponent(playlist.id)}` },
    h('span', { class: 'song-card-main' },
      h('span', { class: 'song-card-title', dir: 'auto' }, playlist.name || '(untitled playlist)'),
      h('span', { class: 'song-card-sub' },
        `${playlistSongCount(playlist.items)} song${playlistSongCount(playlist.items) === 1 ? '' : 's'}`
        + (shareLabel ? ` · ${shareLabel}` : ''))),
    shareLabel ? h('span', { class: 'badge badge-shared' }, 'Shared') : null,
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
        ? `Your playlists, synced to your account across your devices${playlistSync && syncStatusLabel(playlistSync.status, playlistSync.lastError) ? ` · ${syncStatusLabel(playlistSync.status, playlistSync.lastError)}` : ''}. They also work offline.`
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
  if (!localPlaylists.length) {
    wrap.append(h('p', { class: 'empty-note playlists-empty' },
      'No playlists yet — create one, or use the playlist button on any song.'));
  } else {
    const list = h('div', { class: 'song-list' });
    for (const playlist of localPlaylists) list.append(playlistCard(playlist));
    wrap.append(list);
  }
  return wrap;
}

/** Owner sharing dialog: invite by email (editor/viewer), see members
 *  and pending invites, change roles, remove/revoke. No toasts —
 *  status line inside the dialog. */
async function shareWithPeopleDialog(playlist) {
  const status = h('p', { class: 'hint', 'aria-live': 'polite' }, '');
  const listEl = h('div', { class: 'share-people-list' }, h('p', { class: 'hint' }, 'Loading…'));
  const emailInput = h('input', {
    class: 'field-input', type: 'email', autocomplete: 'email',
    placeholder: 'name@example.com', dir: 'ltr', inputmode: 'email',
    'aria-label': 'Email to share with',
  });
  const roleSelect = h('select', { class: 'field-input share-role-select', 'aria-label': 'Access level' },
    h('option', { value: 'editor' }, 'Can edit'),
    h('option', { value: 'viewer' }, 'View only'));

  const refreshList = async () => {
    try {
      const { members, invites } = await playlistSync.listSharing(playlist.id);
      const rows = [];
      for (const m of members) {
        const sel = h('select', { class: 'field-input share-role-select', 'aria-label': `Access for ${m.email || ''}` },
          h('option', { value: 'editor' }, 'Can edit'),
          h('option', { value: 'viewer' }, 'View only'));
        sel.value = m.role === 'viewer' ? 'viewer' : 'editor';
        sel.addEventListener('change', async () => {
          status.textContent = 'Saving…';
          try {
            await playlistSync.setMemberRole(playlist.id, m.user_id, sel.value);
            status.textContent = 'Access updated.';
          } catch { status.textContent = 'Could not update — check your connection.'; }
          render();
        });
        rows.push(h('div', { class: 'share-person-row' },
          h('span', { class: 'share-person-email', dir: 'ltr' }, m.email || '(member)'),
          sel,
          h('button', {
            type: 'button', class: 'btn btn-small btn-ghost',
            onclick: async () => {
              const ok = await confirmDialog({
                title: 'Remove person?',
                message: `Remove ${m.email || 'this person'} from “${playlist.name}”? They will no longer see it.`,
                confirmLabel: 'Remove', danger: true,
              });
              if (!ok) return;
              try {
                await playlistSync.removeMember(playlist.id, m.user_id);
                status.textContent = 'Removed.';
              } catch { status.textContent = 'Could not remove — check your connection.'; }
              await refreshList(); render();
            },
          }, 'Remove')));
      }
      for (const inv of invites) {
        rows.push(h('div', { class: 'share-person-row' },
          h('span', { class: 'share-person-email', dir: 'ltr' },
            `${inv.email} · invited (${inv.role === 'viewer' ? 'view only' : 'can edit'})`),
          h('button', {
            type: 'button', class: 'btn btn-small btn-ghost',
            onclick: async () => {
              try {
                await playlistSync.revokeInvite(playlist.id, inv.id);
                status.textContent = 'Invite cancelled.';
              } catch { status.textContent = 'Could not cancel — check your connection.'; }
              await refreshList(); render();
            },
          }, 'Cancel invite')));
      }
      listEl.replaceChildren(...(rows.length
        ? rows
        : [h('p', { class: 'hint' }, 'Not shared with anyone yet.')]));
    } catch (err) {
      listEl.replaceChildren(h('p', { class: 'hint' },
        `Sharing is unavailable right now (${err?.message || 'unknown error'}) — check your connection and try again.`));
    }
  };

  const inviteBtn = h('button', {
    type: 'button', class: 'btn btn-primary',
    onclick: async () => {
      const email = emailInput.value.trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        status.textContent = 'Enter a valid email address.';
        emailInput.focus();
        return;
      }
      inviteBtn.disabled = true;
      status.textContent = 'Sharing…';
      try {
        const res = await playlistSync.invite(playlist.id, email, roleSelect.value);
        status.textContent = res?.status === 'member'
          ? `Shared with ${email} — it will appear in their Playlists.`
          : `Invite saved for ${email} — they get access automatically when they sign in with that email.`;
        emailInput.value = '';
        await refreshList();
        if (!listEl.textContent.toLowerCase().includes(email.toLowerCase())) {
          // List query lagged the invite: show the person now and
          // re-check shortly so the dialog never claims unshared.
          const note = h('p', { class: 'hint' },
            `${email} · ${res?.status === 'member' ? 'shared' : 'invited'} (${roleSelect.value === 'viewer' ? 'view only' : 'can edit'})`);
          const empty = [...listEl.children].find(
            (el) => el.textContent.includes('Not shared with anyone'));
          if (empty) listEl.replaceChildren(note); else listEl.append(note);
          setTimeout(() => { void refreshList(); }, 1500);
        }
        render();
      } catch (err) {
        status.textContent = /owner/i.test(err?.message || '')
          ? 'Only the playlist owner can share it.'
          : 'Could not share — check your connection and try again.';
      } finally { inviteBtn.disabled = false; }
    },
  }, 'Invite');

  const body = h('div', { class: 'share-people-dialog' },
    h('p', { class: 'modal-message' },
      'People you share with see this playlist in their Playlists. '
      + '“Can edit” changes apply to everyone; “View only” cannot change it.'),
    h('div', { class: 'share-invite-row' }, emailInput, roleSelect, inviteBtn),
    status,
    h('h3', { class: 'share-people-heading' }, 'Shared with'),
    listEl);
  void refreshList();
  await openModal({
    title: `Share “${playlist.name}”`,
    body,
    actions: [{ label: 'Done', kind: 'primary', onClick: (close) => close(true) }],
  });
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
  const shareInfo = playlistSync?.shareInfo(playlist.id) || null;
  const signedIn = account?.state?.status === 'signed-in';
  const isOwner = !shareInfo || shareInfo.role === 'owner';
  const canEditPlaylist = !shareInfo || shareInfo.canEdit;
  const isMember = !!shareInfo && (shareInfo.role === 'editor' || shareInfo.role === 'viewer');
  const changed = () => {
    persistLocalPlaylists();
    render();
  };
  wrap.append(
    h('div', { class: 'song-topbar' },
      h('a', { class: 'btn btn-small btn-ghost back-link', href: '#/playlists' }, '‹ Playlists')),
    h('div', { class: 'playlist-title-row' },
      h('h1', { class: 'view-title playlist-title', dir: 'auto' }, playlist.name || '(untitled playlist)'),
      playlistMenu(playlist, ctx, {
        canRename: canEditPlaylist,
        canDelete: isOwner || shareInfo?.role === 'other',
        deleteMessage: shareInfo?.isShared
          ? `Delete “${playlist.name}” for everyone it is shared with? This cannot be undone.`
          : undefined,
      })),
  );
  if (shareInfo?.isShared) {
    wrap.append(h('p', { class: 'hint shared-playlist-info' },
      isMember
        ? `Shared playlist${shareInfo.ownerEmail ? ` · owner ${shareInfo.ownerEmail}` : ''}`
          + (shareInfo.role === 'viewer' ? ' · view only' : ' · changes apply to everyone')
        : `Shared with ${shareInfo.memberCount} ${shareInfo.memberCount === 1 ? 'person' : 'people'} · changes apply to everyone`));
  }
  // One tidy row: Add song / Add note, then Share + Print icon buttons.
  const sharePlaylist = () => {
    const { url, tooLong } = playlistShareUrl(location.href, playlist);
    showShareLinkDialog({
      title: 'Share playlist',
      url,
      tooLong,
      message: `Anyone opening this link can save “${playlist.name}” (${playlistSongCount(playlist.items)} songs) as a new playlist on their device.`,
    });
  };
  wrap.append(
    h('div', { class: 'playlist-actions-row' },
      canEditPlaylist ? playlistBar(playlist, ctx, scope) : null,
      signedIn && isOwner
        ? h('button', {
            type: 'button', class: 'btn btn-small',
            onclick: () => shareWithPeopleDialog(playlist),
          }, 'Share with people')
        : null,
      isMember
        ? h('button', {
            type: 'button', class: 'btn btn-small btn-ghost',
            onclick: async () => {
              const ok = await confirmDialog({
                title: 'Leave shared playlist?',
                message: `Leave “${playlist.name}”? It stays for everyone else; you will no longer see it.`,
                confirmLabel: 'Leave', danger: true,
              });
              if (!ok) return;
              location.hash = '#/playlists';
              await playlistSync.leave(playlist.id);
              render();
            },
          }, 'Leave')
        : null,
      h('button', {
        type: 'button', class: 'btn song-icon-btn playlist-action-icon-btn',
        'aria-label': 'Share link (copy of playlist)', title: 'Share link', onclick: sharePlaylist,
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
          canEditPlaylist ? playlistRemoveButton(playlist, i, ctx) : null,
          canEditPlaylist
            ? playlistNoteButton(playlist, i, ctx)
            : h('span', { class: 'playlist-note-text', dir: 'auto' }, item.text || ''),
          playlistNoteOpenButton(playlist, i),
          canEditPlaylist ? playlistDragHandle(playlist, i, ctx) : null),
      );
      return;
    }
    songNo += 1;
    const number = songNo;
    const song = songById(item.songId);
    if (!song) {
      list.append(
        h('div', { class: 'song-card song-card-missing playlist-item' },
          canEditPlaylist ? playlistRemoveButton(playlist, i, ctx, '(song no longer in library)') : null,
          h('span', { class: 'song-card-main playlist-item-title' },
            h('span', { class: 'song-card-title' }, '(song no longer in library)')),
          canEditPlaylist ? playlistDragHandle(playlist, i, ctx) : null),
      );
      return;
    }
    const dir = songDirection(song);
    // One clean line: remove, ‹ key › pill, tappable title, drag dots.
    const row = h(
      'div',
      { class: 'song-card playlist-item' },
      canEditPlaylist ? playlistRemoveButton(playlist, i, ctx, song.title || '(untitled)') : null,
      showChords() && canEditPlaylist ? playlistKeyPill(playlist, i, song, ctx) : null,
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
      canEditPlaylist ? playlistDragHandle(playlist, i, ctx) : null,
    );
    list.append(row);
  });
  wrap.append(list);
  return wrap;
}


// ---------------------------------------------------------------------------
// Admin tools: backup / import / restore (sidebar, admin only)
// ---------------------------------------------------------------------------

function pickJsonFile() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      if (!file) return resolve(null);
      try {
        resolve(JSON.parse(await file.text()));
      } catch {
        await openModal({
          title: 'Could not read file',
          body: h('p', { class: 'modal-message' }, 'That file is not valid JSON.'),
          actions: [{ label: 'OK', kind: 'primary', onClick: (close) => close(true) }],
        });
        resolve(null);
      }
    });
    input.click();
  });
}

async function importSongsFromFile() {
  const data = await pickJsonFile();
  if (data === null) return;
  const { ok, songs, errors } = validateImportedSongs(data);
  if (!ok || !songs.length) {
    await openModal({
      title: 'Import songs (JSON)',
      body: h('div', {},
        h('p', { class: 'modal-message' },
          ok ? 'No songs found in that file.' : 'That file could not be imported:'),
        ...(errors || []).map((e) => h('p', { class: 'hint' }, e))),
      actions: [{ label: 'OK', kind: 'primary', onClick: (close) => close(true) }],
    });
    return;
  }
  const plan = planSongImport(library.songs, songs);
  const { counts } = plan;
  const confirmed = await confirmDialog({
    title: 'Import songs?',
    message:
      `${counts.add} new song${counts.add === 1 ? '' : 's'} will be added, ` +
      `${counts.update} existing song${counts.update === 1 ? '' : 's'} updated (matched by id or title, content replaced), ` +
      `${counts.unchanged} unchanged` +
      (counts.skipped ? `, ${counts.skipped} skipped as duplicates in the file` : '') +
      '. This syncs like a normal edit.',
    confirmLabel: 'Import',
    cancelLabel: 'Cancel',
  });
  if (!confirmed) return;
  const result = applySongImport(library, plan);
  const upserts = [
    ...(plan.update || []).map((u) => library.songs.find((s) => sameId(s.id, u.existing?.id))).filter(Boolean),
    ...(result.added ? library.songs.slice(-result.added) : []),
  ];
  markDirty({ op: 'import-songs', payload: { songs: JSON.parse(JSON.stringify(upserts)) } });
  if (dirty) void saveChanges();
  saveStatus = `Imported: ${result.added} added, ${result.updated} updated`;
  render();
}

async function restoreBackupFromFile() {
  const data = await pickJsonFile();
  if (data === null) return;
  const { ok, library: restored, errors } = validateBackupLibrary(data);
  if (!ok) {
    await openModal({
      title: 'Restore backup',
      body: h('div', {},
        h('p', { class: 'modal-message' }, 'That file is not a valid Tarneema backup:'),
        ...(errors || []).map((e) => h('p', { class: 'hint' }, e))),
      actions: [{ label: 'OK', kind: 'primary', onClick: (close) => close(true) }],
    });
    return;
  }
  const confirmed = await confirmDialog({
    title: 'Restore backup?',
    message:
      `This replaces the whole library (${library.songs.length} songs) with the backup ` +
      `(${restored.songs.length} songs) and syncs it to everyone. ` +
      `Tip: download a fresh backup first (${backupFilename()}). Playlists on this device are not affected.`,
    confirmLabel: 'Restore',
    cancelLabel: 'Cancel',
    danger: true,
  });
  if (!confirmed) return;
  library = normalizeLibrary(restored);
  markDirty({ op: 'restore-library', payload: { library: JSON.parse(JSON.stringify(library)) } });
  if (dirty) void saveChanges();
  saveStatus = 'Backup restored';
  render();
}

// ---------------------------------------------------------------------------
// Review queue (admin only): step through needs-review songs one at a time
// ---------------------------------------------------------------------------

function reviewQueueView() {
  const wrap = h('div', { class: 'view review-queue-view' });
  const state = reviewQueueState(library.songs, reviewCurrentId);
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
  const nextId = advanceReviewQueue(library.songs, song.id, 1);
  const prevId = advanceReviewQueue(library.songs, song.id, -1);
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
        onclick: () => { reviewCurrentId = nextId; render(); },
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
  const main = document.getElementById('app');
  let view;
  if (parts[0] === 'song' && parts[1]) view = songViewEl(parts[1], params);
  else if (parts[0] === 'note') view = noteViewEl(params);
  else if (parts[0] === 'playlists') view = playlistsView();
  else if (parts[0] === 'playlist' && parts[1]) view = playlistView(parts[1]);
  else if (parts[0] === 'review' && canReview()) view = reviewQueueView();
  else if (parts[0] === 'people' && isRoleAdmin()) {
    view = peopleView({
      callOp: (op, payload) => account.callLibraryOp(op, payload),
      currentUserId: account?.state?.user?.id,
      rerender: () => render(),
    });
  } else if (parts[0] === 'activity' && roleCan(accountRole(), 'reviewQueue')) {
    view = activityView({
      callOp: (op, payload) => account.callLibraryOp(op, payload),
      canRevert: isRoleAdmin(),
      onReverted: () => reloadLibraryFromSource(),
    });
  }
  else if (parts[0] === 'import-playlist') view = importPlaylistView(params);
  else if (parts[0] === 'duplicates' && isAdmin()) {
    view = duplicatesView({
      library,
      localPlaylists,
      persistLocalPlaylists,
      markDirty,
      queueLibraryOp,
      // Decisions sync immediately, like Done editing (offline queues,
      // failure keeps the header Save for retry).
      saveNow: () => { if (dirty) void saveChanges(); },
      rerender: () => render(),
      groups: duplicateGroups,
      groupsLoaded: duplicatesLoaded,
    });
  } else view = libraryView();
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
    !targetHash.startsWith(`#/song/${encodeURIComponent(editingSongId)}`)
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
    guardBypassHash = targetHash;
    lastHash = targetHash;
    if (location.hash === targetHash) render();
    else location.hash = targetHash;
    return;
  } else {
    lastHash = targetHash;
    // Navigating away from the edited song with a clean draft (or to the
    // same song) ends the session silently.
    if (editingSongId && !targetHash.startsWith(`#/song/${encodeURIComponent(editingSongId)}`)) {
      discardEditorDraft();
      editingSongId = null;
    }
  }
  sidebarOpen = false;
  // Navigating (including reopening the same song from a playlist after
  // its playing key changed) re-initialises the song transpose from the
  // playlist item / URL instead of reusing the previous visit's key.
  songView.key = '';
  render();
  maybeReloadForUpdate();
});
window.addEventListener('online', () => { refreshLibraryIfChanged();
  renderHeader();
  syncQueued();
  playlistSync?.poke();
});
window.addEventListener('offline', renderHeader);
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
    if (hasUnsavedEditorChanges() || isModalOpen()) {
      updateReloadPending = true;
      saveStatus = 'Update ready — it will apply when you finish editing';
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
    if (updateReloadPending && !hasUnsavedEditorChanges() && !isModalOpen()) {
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
      checkForUpdate();
      setInterval(() => {
        if (document.visibilityState === 'visible' && navigator.onLine) checkForUpdate();
      }, 60000);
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
  navigator.serviceWorker.addEventListener('message', async (event) => {
    if (!event.data || event.data.type !== 'library-updated') return;
    if (dirty || editingSongId) return;
    const active = document.activeElement;
    if (active && /INPUT|TEXTAREA|SELECT/.test(active.tagName)) return;
    try {
      const fresh = normalizeLibrary(await fetchJSON('data/library.json'));
      library = fresh;
      idbSetLibrary(fresh);
      render();
    } catch {
      /* keep current copy */
    }
  });
}

// Instant updates without close/reopen: while the app is visible and
// online, poll the library (~25s; guarded + compare-before-render in
// refreshLibraryIfChanged) and poke playlist sync as a Realtime
// fallback. Pauses automatically when hidden/offline.
setInterval(() => {
  if (document.visibilityState !== 'visible' || !navigator.onLine) return;
  refreshLibraryIfChanged();
  playlistSync?.poke();
}, 25000);

loadAll();
