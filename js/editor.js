// Editing UI. Song editing is admin-only; playlists are "My playlists"
// on this device only for everyone (incl. admin) — never shared/synced.
//
// ctx supplied by app.js: { library, dirty, markDirty(),
//   rerender(), navigate(hash), openSong(id, {edit}), setEditing(on), save() }
//
// Song editing is DRAFT-ONLY: entering the editor deep-copies the song and
// every mutation (chords, lyrics, title, language, key, status, review
// reasons, sections, even Delete song) touches only that draft. Nothing
// is written to the library, marked dirty, autosaved or synced until
// "Done editing" commits the draft (commitEditorDraft, called by app.js).
// Leaving without Done editing discards the draft (app.js confirms first
// when it is dirty). A newly added song is draft-only too: it exists
// solely as a draft session (not in library.songs, so not in the library
// list, search or any save/sync) until Done editing inserts it.

import { h, uid, openModal, promptText, confirmDialog, field, textInput, selectInput } from './ui.js';
import { renderLine, songDirection, splitLineWords } from './render.js';
import {
  ALL_KEYS,
  transposeChord,
  transposeKey,
  semitonesBetween,
  isFlatKey,
  normalizeKey,
  normalizeChord,
  normalizeTranspose,
  parseKey,
  spokenKey,
  stepTranspose,
} from './music.js';
import { searchSongs, normalizeText } from './search.js';
import { isPlaylistNote, playlistSongCount, loadPrefs, savePrefs } from './store.js';

export const SECTION_PRESETS = ['مقطع 1', 'مقطع 2', 'مقطع 3', 'مقطع 4', 'قرار', 'جسر', 'مقدمة', 'خاتمة'];
export const SECTION_PRESETS_EN = ['Verse 1', 'Verse 2', 'Verse 3', 'Verse 4', 'Chorus', 'Bridge', 'Intro', 'Outro'];

/** Preset labels in the song's language. Pure so it can be unit-tested. */
export function sectionPresetsFor(language) {
  return String(language || '').toLowerCase().startsWith('en') ? SECTION_PRESETS_EN : SECTION_PRESETS;
}

/**
 * Split a section at `lineIndex`: lines before it keep the existing
 * section/label, that line onward move into a new section inserted
 * immediately after. Line/segment/chord objects are moved as-is, so
 * chords and anchoring are preserved exactly. Returns the new section,
 * or null when there is nothing to split (first line / out of range).
 * Pure (no DOM) so it can be unit-tested.
 */
export function splitSectionAtLine(song, sectionIndex, lineIndex, label = '') {
  const section = song?.sections?.[sectionIndex];
  if (!section || !Array.isArray(section.lines)) return null;
  if (!Number.isInteger(lineIndex) || lineIndex <= 0 || lineIndex >= section.lines.length) return null;
  const created = { label, lines: section.lines.splice(lineIndex) };
  song.sections.splice(sectionIndex + 1, 0, created);
  return created;
}

/**
 * Swap two chords' anchor slots: each chord text moves to the other's
 * segment/chord-index, so multi-chord segments swap the exact slot and
 * everything else (lyrics, other chords) stays put. Positions are
 * { s, l, seg, c }. Returns false for the same slot or out-of-range
 * positions. Pure (no DOM) so it can be unit-tested.
 */
export function swapChords(song, a, b) {
  if (!song || !a || !b) return false;
  if (a.s === b.s && a.l === b.l && a.seg === b.seg && a.c === b.c) return false;
  const segA = song.sections?.[a.s]?.lines?.[a.l]?.[a.seg];
  const segB = song.sections?.[b.s]?.lines?.[b.l]?.[b.seg];
  if (!segA || !segB) return false;
  if (!Array.isArray(segA.chords) || !Array.isArray(segB.chords)) return false;
  if (a.c < 0 || a.c >= segA.chords.length) return false;
  if (b.c < 0 || b.c >= segB.chords.length) return false;
  [segA.chords[a.c], segB.chords[b.c]] = [segB.chords[b.c], segA.chords[a.c]];
  return true;
}

/**
 * Move a chord onto another segment, APPENDING it after any chords
 * already there in logical/sung order. Rendered, the moved chord sits
 * in front of the existing ones: to their LEFT in Arabic (RTL) and to
 * their right in English (LTR) — so moving G then B7 onto one word
 * plays G -> B7. Tap-move and drag-move share this. Positions:
 * from { s, l, seg, c }, to { s, l, seg }. Pure for unit tests.
 */
export function moveChordToSegment(song, from, to) {
  if (!song || !from || !to) return false;
  if (from.s === to.s && from.l === to.l && from.seg === to.seg) return false;
  const fromSeg = song.sections?.[from.s]?.lines?.[from.l]?.[from.seg];
  const toSeg = song.sections?.[to.s]?.lines?.[to.l]?.[to.seg];
  if (!fromSeg || !toSeg) return false;
  if (!Array.isArray(fromSeg.chords) || !Array.isArray(toSeg.chords)) return false;
  if (from.c < 0 || from.c >= fromSeg.chords.length) return false;
  const [chord] = fromSeg.chords.splice(from.c, 1);
  toSeg.chords.push(chord);
  return true;
}

/** Append a new chord after existing chords on a segment (same order rule). */
export function appendChordToSegment(song, pos, chord) {
  const seg = song?.sections?.[pos?.s]?.lines?.[pos?.l]?.[pos?.seg];
  if (!seg || !chord) return false;
  if (!Array.isArray(seg.chords)) seg.chords = [];
  seg.chords.push(chord);
  return true;
}

/**
 * Merge section `sectionIndex` into the previous section: its lines are
 * appended to the previous section (keeping the previous label; the
 * merged section's label is discarded), reversing a split. Line/
 * segment/chord objects move as-is. Returns the previous section, or
 * null for the first section / out of range. Pure so it can be tested.
 */
export function mergeSectionWithPrevious(song, sectionIndex) {
  const sections = song?.sections;
  if (!Array.isArray(sections)) return null;
  if (!Number.isInteger(sectionIndex) || sectionIndex <= 0 || sectionIndex >= sections.length) return null;
  const previous = sections[sectionIndex - 1];
  const [merged] = sections.splice(sectionIndex, 1);
  previous.lines = [...(previous.lines || []), ...(merged.lines || [])];
  return previous;
}

// ---------------------------------------------------------------------------
// Undo history for one editing session.
//
// Nearly every editor mutation funnels through `changed()` in
// renderSongEditor (the exceptions — title, split, delete song — hook in
// explicitly), so snapshots are taken centrally there: `baseline` always
// holds the song as it was before the next mutation, and committing a
// mutation pushes that baseline onto the stack. Undo pops it back.
// History survives Save/autosave within the session; leaving/re-entering
// editing (or opening another song) resets it via resetEditorHistory().
// ---------------------------------------------------------------------------

export const UNDO_LIMIT = 50;

const cloneSong = (song) => JSON.parse(JSON.stringify(song));

/** Pure history state so it can be unit-tested. */
export function createUndoHistory(song, limit = UNDO_LIMIT) {
  return { limit, stack: [], baseline: cloneSong(song) };
}

/**
 * Record a committed mutation: the pre-mutation baseline becomes an
 * undo step (skipped when nothing actually changed), and the current
 * song becomes the new baseline.
 */
export function historyCommit(history, song) {
  if (!history) return false;
  const current = cloneSong(song);
  if (JSON.stringify(current) === JSON.stringify(history.baseline)) return false;
  history.stack.push(history.baseline);
  while (history.stack.length > history.limit) history.stack.shift();
  history.baseline = current;
  return true;
}

/** Pop the previous state, or null when there is nothing to undo. */
export function historyUndo(history) {
  if (!history || !history.stack.length) return null;
  const previous = history.stack.pop();
  history.baseline = cloneSong(previous);
  return cloneSong(previous);
}

let undoHistory = null;
let undoSongId = null;
let activeUndo = null;
let undoKeyHandlerInstalled = false;

export function resetEditorHistory() {
  undoHistory = null;
  undoSongId = null;
  activeUndo = null;
}

function installUndoKeyHandler() {
  if (undoKeyHandlerInstalled || typeof document === 'undefined') return;
  undoKeyHandlerInstalled = true;
  document.addEventListener('keydown', (e) => {
    if (!activeUndo) return;
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.key.toLowerCase() !== 'z') return;
    // Let native text undo work while typing; never undo behind a modal.
    if (e.target?.closest?.('input, textarea, select, [contenteditable]')) return;
    if (document.querySelector('.modal-backdrop')) return;
    e.preventDefault();
    activeUndo();
  });
}

// Currently selected chord { s, l, seg, c } — tap a chord, then tap a word.
// ---------------------------------------------------------------------------
// Draft-only editing session.
//
// A session wraps the library song (`original`, never mutated while
// editing) and a deep-copied `draft` the editor renders/mutates. The
// baseline snapshot is taken AFTER ensureSongShape normalisation, so
// merely opening the editor (word-level splitting) is not a change and
// Done editing with no edits saves nothing. `pendingDelete` defers song
// deletion to Done editing too — no editor path saves early.
// ---------------------------------------------------------------------------

export function createDraftSession(song, { isNew = false } = {}) {
  const draft = cloneSong(song);
  ensureSongShape(draft);
  return {
    songId: song.id,
    original: song,
    draft,
    originalSnapshot: cloneSong(draft),
    pendingDelete: false,
    // A brand-new song: `original` is a detached object that is NOT in
    // library.songs yet. It only joins the library when Done editing
    // commits (app.js inserts it); discarding drops it entirely.
    isNew: !!isNew,
  };
}

/** True when the draft differs from how the song was when editing began.
 *  A new-song draft is always dirty: leaving without Done editing would
 *  throw the whole song away, so it must confirm like any other edit. */
export function draftSessionIsDirty(session) {
  if (!session) return false;
  if (session.pendingDelete || session.isNew) return true;
  return JSON.stringify(session.draft) !== JSON.stringify(session.originalSnapshot);
}

/**
 * Apply a draft session to its library song (in place, so references
 * stay valid). Returns { changed, pendingDelete, isNew, song } — when
 * nothing changed the library song is left completely untouched. For a
 * new song, `song` is the detached original with the draft applied;
 * the caller inserts it into the library (once) and marks dirty.
 */
export function commitDraftSession(session) {
  if (!session) return { changed: false, pendingDelete: false, isNew: false, song: null };
  const changed = draftSessionIsDirty(session);
  if (changed && !session.pendingDelete) {
    const committed = cloneSong(session.draft);
    for (const key of Object.keys(session.original)) delete session.original[key];
    Object.assign(session.original, committed);
  }
  return {
    changed,
    pendingDelete: !!session.pendingDelete,
    isNew: !!session.isNew,
    song: session.original,
  };
}

/**
 * Done-editing title guard. Returns null when the draft title is fine,
 * otherwise { revertTitle } — the title to restore (the one editing
 * started with, '' if there never was one) so an empty title can never
 * be committed. Pure, for unit tests.
 */
export function draftTitleIssue(session) {
  if (!session || session.pendingDelete) return null;
  if (String(session.draft.title || '').trim()) return null;
  return { revertTitle: String(session.originalSnapshot.title || '').trim() };
}

let draftSession = null;

/**
 * Start a draft session for a brand-new song that is not in the library
 * yet. The song object stays detached (invisible to library/search/sync)
 * until Done editing commits it. Returns the draft.
 */
export function beginNewSongDraft(song) {
  draftSession = createDraftSession(song, { isNew: true });
  undoHistory = createUndoHistory(draftSession.draft);
  undoSongId = song.id;
  selected = null;
  return draftSession.draft;
}

/** The pending new-song draft, or null. Lets app.js render the editor
 *  route for a song that is deliberately not in library.songs yet. */
export function pendingNewSong() {
  return draftSession && draftSession.isNew ? draftSession.draft : null;
}

/** Start (or reuse) the draft session for a library song; returns the draft. */
export function beginEditorDraft(song) {
  if (!draftSession || String(draftSession.songId) !== String(song.id)) {
    draftSession = createDraftSession(song);
    undoHistory = createUndoHistory(draftSession.draft);
    undoSongId = song.id;
    selected = null;
  } else if (!undoHistory) {
    // Defensive: history was reset externally mid-session.
    undoHistory = createUndoHistory(draftSession.originalSnapshot);
    undoHistory.baseline = cloneSong(draftSession.draft);
    undoSongId = song.id;
  }
  return draftSession.draft;
}

export function editorDraftSession() {
  return draftSession;
}

export function hasUnsavedEditorChanges() {
  return draftSessionIsDirty(draftSession);
}

/** Throw the draft away without touching the library song. */
export function discardEditorDraft() {
  draftSession = null;
  resetEditorHistory();
  selected = null;
}

/** Commit the draft into the library song and end the session. */
export function commitEditorDraft() {
  const result = commitDraftSession(draftSession);
  draftSession = null;
  resetEditorHistory();
  selected = null;
  return result;
}

let selected = null;
let suppressChordClickUntil = 0;
export function resetEditorSelection() {
  selected = null;
}

function ensureSongShape(song) {
  song.sections = song.sections || [];
  song.reviewReasons = song.reviewReasons || [];
  for (const section of song.sections) {
    section.lines = section.lines || [];
    // Word-level editing: every word is its own segment/target. Phrase
    // segments split here; chords stay on the phrase's first word (their
    // existing anchor). Saved with the song on the next edit/save.
    section.lines = section.lines.map((line) => {
      const words = splitLineWords(line);
      return words.length ? words : [{ text: '', chords: [] }];
    });
  }
}

function lineFromText(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [{ text: '', chords: [] }];
  return words.map((word) => ({ text: word, chords: [] }));
}

function linesFromPaste(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map(lineFromText);
}

async function chordDialog(title, initial = '') {
  const input = textInput({ value: initial, placeholder: 'e.g. Am, G/B, D/F#, N.C.', dir: 'ltr' });
  const errorEl = h('p', { class: 'form-error', role: 'alert' });
  const body = h(
    'div',
    {},
    field('Chord', input),
    errorEl,
    h('p', { class: 'hint' }, 'Written in the original key. Slash chords like G/B work too.'),
  );
  input.addEventListener('input', () => {
    errorEl.textContent = '';
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      body.closest('.modal')?.querySelector('.btn-primary')?.click();
    }
  });
  return openModal({
    title,
    body,
    actions: [
      { label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) },
      {
        label: 'Save chord',
        kind: 'primary',
        onClick: (close) => {
          const value = input.value.trim();
          const normalized = normalizeChord(value);
          if (!normalized) {
            // Inline error, dialog stays open — invalid chords (XYZ!!,
            // H7, …) are never saved. Valid input is normalised
            // (am -> Am, FM7 -> Fmaj7, n.c. -> N.C.).
            errorEl.textContent = value
              ? `“${value}” isn’t a recognised chord — try e.g. Am, G/B, Fmaj7 or N.C.`
              : 'Type a chord first — e.g. Am, G/B, Fmaj7 or N.C.';
            input.focus();
            return false;
          }
          close(normalized);
        },
      },
    ],
  });
}

// ---------------------------------------------------------------------------
// Song editor
// ---------------------------------------------------------------------------


/**
 * Change an EXISTING section's label in place: preset chips (مقطع 1-4,
 * قرار, جسر, مقدمة, خاتمة), no label, or custom text. Resolves to the new
 * label string, or null if cancelled. Does not add a line/section.
 */
export async function sectionLabelDialog(currentLabel, language) {
  const custom = textInput({ value: currentLabel || '', placeholder: 'Custom label' });
  const body = h('div', { class: 'section-label-picker' });
  let closeModal = () => {};
  const presetRow = h('div', { class: 'preset-row section-label-presets' });
  for (const preset of sectionPresetsFor(language)) {
    presetRow.append(
      h('button', {
        type: 'button',
        class: `btn btn-small${preset === currentLabel ? ' btn-primary' : ''}`,
        onclick: () => closeModal(preset),
      }, preset),
    );
  }
  presetRow.append(
    h('button', {
      type: 'button',
      class: `btn btn-small${!currentLabel ? ' btn-primary' : ''}`,
      onclick: () => closeModal(''),
    }, 'No label'),
  );
  body.append(
    h('p', { class: 'hint' }, 'Choose a label for this section:'),
    presetRow,
    field('Custom label', custom),
  );
  return openModal({
    title: 'Section label',
    body,
    actions: [
      { label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) },
      { label: 'Save label', kind: 'primary', onClick: (close) => close(custom.value.trim()) },
    ],
    onOpen: (close) => { closeModal = close; },
  });
}

/**
 * How-to under the fields: every editor button, phone-friendly.
 * Collapsed by default behind a compact toggle bar so it doesn't take
 * up the screen; open/closed is remembered per device (prefs), which
 * also keeps it open across the editor's rerender-on-change cycle.
 */
export function editorInstructions() {
  const row = (term, text) =>
    h('li', {}, h('strong', {}, term), ` — ${text}`);
  let open = loadPrefs().editorHelpOpen === true;
  const bodyId = uid('editor-help');
  const chevron = h('span', { class: 'editor-instructions-chevron', 'aria-hidden': 'true' }, '▸');
  const body = h(
    'div',
    { class: 'editor-instructions-body', id: bodyId, hidden: !open },
    h(
      'p',
      { class: 'editor-instructions-save' },
      'Nothing is saved until you tap Done editing. ' +
        'Leaving without it discards your changes.',
    ),
    h(
      'ul',
      { class: 'editor-instructions-list' },
      row('Chords', 'tap a chord to select it, then tap a word to move it there (or drag it), ' +
        'or tap another chord to swap the two. Tap the selected chord again to edit it. ' +
        'Edit chord / Delete chord / Deselect float at the bottom while a chord is selected. ' +
        'Use + above a word to add a chord. Editing is in the original key.'),
      row('Lyrics', 'tap a word to edit it (Save, Add word after, or Delete word).'),
      row('↩ Undo', 'step back through your edits (Ctrl/Cmd+Z too).'),
      row('✂ Split here', 'start a new section at that line, then pick its label.'),
      row('⤴ Merge ↑', 'join a section back onto the one above it.'),
      row('Label ✎', 'rename a section (مقطع / قرار / جسر…). ↑ ↓ reorder sections, Delete removes one.'),
      row('Line controls', '+ word adds a word, + line inserts a line below, ✕ line deletes the line. ' +
        '+ Add line and the Add section presets are at the bottom of each section / the song.'),
      row('Fields above', 'Title, Language (RTL/LTR), Original key (changing it transposes every chord), ' +
        'and Status (Ready / Needs review, with its reasons when review is needed).'),
      row('Done editing', 'saves and syncs everything straight away (queued if offline). Delete song also only happens then.'),
    ),
  );
  const wrap = h('div', { class: `editor-instructions${open ? ' is-open' : ''}` });
  const toggle = h(
    'button',
    {
      type: 'button',
      class: 'editor-instructions-toggle',
      'aria-expanded': String(open),
      'aria-controls': bodyId,
      onclick: () => {
        open = !open;
        body.hidden = !open;
        toggle.setAttribute('aria-expanded', String(open));
        wrap.classList.toggle('is-open', open);
        savePrefs({ ...loadPrefs(), editorHelpOpen: open });
      },
    },
    h('span', { class: 'editor-instructions-title' }, 'ⓘ Editing help'),
    h(
      'span',
      { class: 'editor-instructions-hint' },
      'Nothing is saved until Done editing',
    ),
    chevron,
  );
  wrap.append(toggle, body);
  return wrap;
}

export function renderSongEditor(librarySong, ctx) {
  // Draft-only: `song` below is the draft copy; the library song is not
  // touched until Done editing commits (see commitEditorDraft).
  const song = beginEditorDraft(librarySong);
  const session = draftSession;
  installUndoKeyHandler();
  const wrap = h('div', { class: selected ? 'editor editor-has-selected-chord' : 'editor' });
  // Central snapshot hook: every mutation that calls changed() becomes
  // one undo step. Mutations that bypass changed() (title, split) call
  // commitChange() themselves once the mutation is complete.
  const commitChange = () => historyCommit(undoHistory, song);
  const changed = () => {
    commitChange();
    // Draft only — no markDirty/autosave until Done editing.
    ctx.rerender();
  };
  const doUndo = () => {
    // Only while this song's editor is actually on screen.
    const hashSong = /^#\/song\/([^/?]+)/.exec(location.hash);
    if (!hashSong || String(decodeURIComponent(hashSong[1])) !== String(song.id)) return;
    const y = window.scrollY;
    if (session.pendingDelete) {
      // Undoing a pending deletion just cancels it.
      session.pendingDelete = false;
      selected = null;
      ctx.rerender();
      window.scrollTo(0, y);
      return;
    }
    const previous = historyUndo(undoHistory);
    if (!previous) return;
    // Restore the draft in place (the library song is never touched here).
    for (const key of Object.keys(song)) delete song[key];
    Object.assign(song, previous);
    selected = null;
    ctx.rerender();
    window.scrollTo(0, y);
    requestAnimationFrame(() => window.scrollTo(0, y));
  };
  activeUndo = doUndo;
  const segAt = (s, l, seg) => song.sections[s]?.lines[l]?.[seg];
  if (selected && !segAt(selected.s, selected.l, selected.seg)?.chords[selected.c]) {
    selected = null;
  }

  // --- Toolbar -------------------------------------------------------------
  wrap.append(
    h(
      'div',
      { class: 'editor-toolbar' },
      h('span', { class: 'badge badge-editing' }, 'Editing'),
      h('span', { class: 'editor-toolbar-spacer' }),
      h(
        'button',
        {
          type: 'button',
          class: 'btn undo-btn',
          disabled: !undoHistory.stack.length && !session.pendingDelete,
          title: 'Undo last edit (Ctrl+Z)',
          'aria-label': 'Undo last edit',
          onclick: doUndo,
        },
        '↩ Undo',
      ),
    ),
  );
  if (session.pendingDelete) {
    wrap.append(
      h(
        'p',
        { class: 'editor-note editor-pending-delete', role: 'alert' },
        'This song will be deleted when you tap Done editing. ' +
          'Tap ↩ Undo (or leave without Done editing) to keep it.',
      ),
    );
  }

  // --- Song fields ---------------------------------------------------------
  const titleInput = textInput({ value: song.title || '' });
  titleInput.addEventListener('change', () => {
    song.title = titleInput.value.trim();
    commitChange();
    // Draft only until Done editing; header/title update on commit.
    // No full rerender here (keeps focus), so refresh the Undo pill state.
    const undoBtn = wrap.querySelector('.undo-btn');
    if (undoBtn) undoBtn.disabled = !undoHistory.stack.length && !session.pendingDelete;
  });
  const langOptions = [
    { value: 'ar', label: 'Arabic (RTL)' },
    { value: 'en', label: 'English (LTR)' },
  ];
  if (song.language && !['ar', 'en'].includes(song.language)) {
    langOptions.push({ value: song.language, label: song.language });
  }
  const langSelect = selectInput(langOptions, song.language || 'ar');
  langSelect.addEventListener('change', () => {
    song.language = langSelect.value;
    changed();
  });

  const keySelect = selectInput(ALL_KEYS, normalizeKey(song.originalKey || 'C'));
  keySelect.addEventListener('change', async () => {
    const oldKey = normalizeKey(song.originalKey || 'C');
    const newKey = keySelect.value;
    if (newKey === oldKey) return;
    const delta = semitonesBetween(oldKey, newKey);
    const ok = await confirmDialog({
      title: `Change key ${oldKey} → ${newKey}?`,
      message: `Every chord in the song will be transposed by ${delta > 0 ? '+' : ''}${delta} semitone${Math.abs(delta) === 1 ? '' : 's'}.`,
      confirmLabel: 'Transpose all chords',
    });
    if (!ok) {
      keySelect.value = oldKey;
      return;
    }
    const preferFlats = isFlatKey(newKey);
    for (const section of song.sections) {
      for (const line of section.lines) {
        for (const seg of line) {
          seg.chords = seg.chords.map((c) => transposeChord(c, delta, preferFlats));
        }
      }
    }
    song.originalKey = newKey;
    changed();
  });

  const statusOptions = [
    { value: 'ready', label: 'Ready' },
    { value: 'needs-review', label: 'Needs review' },
  ];
  if (song.status && !statusOptions.some((o) => o.value === song.status)) {
    statusOptions.push({ value: song.status, label: song.status });
  }
  const statusSelect = selectInput(statusOptions, song.status || 'ready');
  statusSelect.addEventListener('change', () => {
    song.status = statusSelect.value;
    if (song.status === 'ready') song.reviewReasons = [];
    changed();
  });

  wrap.append(
    h(
      'div',
      { class: 'editor-fields' },
      field('Title', titleInput),
      field('Language', langSelect),
      field('Original key', keySelect),
      field('Status', statusSelect),
    ),
  );

  // --- Review reasons (only when review is actually needed) ----------------
  // Ready songs show no review panel and are never asked for a reason.
  if (song.status === 'needs-review') {
  const reviewBox = h('div', { class: 'editor-box' }, h('h3', {}, 'What needs reviewing'));
  if (!song.reviewReasons.length) {
    reviewBox.append(h('p', { class: 'hint' }, 'No outstanding reasons.'));
  }
  song.reviewReasons.forEach((reason, i) => {
    const tick = h('input', { type: 'checkbox', 'aria-label': `Mark resolved: ${reason}` });
    tick.addEventListener('change', () => {
      // Ticking a reason marks it resolved and removes it.
      song.reviewReasons.splice(i, 1);
      if (!song.reviewReasons.length && song.status === 'needs-review') song.status = 'ready';
      changed();
    });
    reviewBox.append(
      h(
        'div',
        { class: 'review-reason-row' },
        tick,
        h('span', { class: 'review-reason-text', dir: 'auto' }, reason),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-small btn-ghost',
            onclick: async () => {
              const next = await promptText({ title: 'Edit review reason', label: 'Reason', value: reason });
              if (next !== null && next.trim()) {
                song.reviewReasons[i] = next.trim();
                changed();
              }
            },
          },
          'Edit',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-small btn-ghost',
            'aria-label': 'Delete reason',
            onclick: () => {
              song.reviewReasons.splice(i, 1);
              // Same as ticking it off: no reasons left -> ready.
              if (!song.reviewReasons.length && song.status === 'needs-review') song.status = 'ready';
              changed();
            },
          },
          '✕',
        ),
      ),
    );
  });
  const newReason = textInput({ placeholder: 'Add a review reason…' });
  reviewBox.append(
    h(
      'div',
      { class: 'inline-form' },
      newReason,
      h(
        'button',
        {
          type: 'button',
          class: 'btn btn-small',
          onclick: () => {
            const value = newReason.value.trim();
            if (!value) return;
            song.reviewReasons.push(value);
            if (song.status === 'ready') song.status = 'needs-review';
            changed();
          },
        },
        'Add reason',
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'btn btn-small btn-primary',
          onclick: () => {
            song.reviewReasons = [];
            song.status = 'ready';
            changed();
          },
        },
        'Mark ready',
      ),
    ),
  );
  wrap.append(reviewBox);
  }

  // --- Chord editing hint + selected-chord toolbar -------------------------
  wrap.append(editorInstructions());
  if (selected) {
    const chord = segAt(selected.s, selected.l, selected.seg).chords[selected.c];
    wrap.append(
      h(
        'div',
        { class: 'selected-chord-bar', role: 'toolbar', 'aria-label': `Selected chord ${chord}` },
        h(
          'span',
          { class: 'selected-chord-label' },
          'Selected ',
          h('strong', { dir: 'ltr' }, chord),
          h('span', { class: 'selected-chord-hint' }, ' — tap a word to move it, or another chord to swap'),
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-small selected-chord-btn',
            onclick: async () => {
              const next = await chordDialog('Edit chord', chord);
              if (next) {
                segAt(selected.s, selected.l, selected.seg).chords[selected.c] = next;
                selected = null; // Save chord auto-deselects (Andrew)
                changed();
              }
            },
          },
          'Edit chord',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-small btn-danger selected-chord-btn',
            onclick: () => {
              segAt(selected.s, selected.l, selected.seg).chords.splice(selected.c, 1);
              selected = null;
              changed();
            },
          },
          'Delete chord',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-small btn-ghost selected-chord-btn',
            onclick: () => {
              selected = null;
              ctx.rerender();
            },
          },
          'Deselect',
        ),
      ),
    );
  }

  // --- Editable sections ---------------------------------------------------
  const sectionsWrap = h('div', {
    class: 'song-sections editor-sections',
    dir: songDirection(song),
    lang: songDirection(song) === 'rtl' ? 'ar' : 'en',
  });

  const moveSelectedTo = (s, l, seg) => {
    if (!selected) return false;
    if (selected.s === s && selected.l === l && selected.seg === seg) {
      selected = null;
      ctx.rerender();
      return true;
    }
    if (!moveChordToSegment(song, selected, { s, l, seg })) return false;
    selected = null;
    changed();
    return true;
  };

  const onChordTap = async (s, l, seg, c, e) => {
    // A chord tap never falls through to the word/segment handlers.
    e?.stopPropagation?.();
    if (Date.now() < suppressChordClickUntil) return;
    if (selected && selected.s === s && selected.l === l && selected.seg === seg && selected.c === c) {
      // Tap the selected chord again: edit it (same as Edit chord pill).
      const chord = segAt(s, l, seg)?.chords[c];
      if (chord === undefined) return;
      const next = await chordDialog('Edit chord', chord);
      if (next) {
        segAt(s, l, seg).chords[c] = next;
        selected = null; // Save chord auto-deselects (Andrew)
        changed();
      }
      return;
    }
    if (selected) {
      // Tap a different chord: swap the two anchor slots, then deselect.
      // One changed() call = one undo step, draft-only until Done editing.
      if (swapChords(song, selected, { s, l, seg, c })) {
        selected = null;
        changed();
        return;
      }
      // Stale selection (chord gone): fall through and select this one.
      selected = null;
    }
    selected = { s, l, seg, c };
    ctx.rerender();
  };

  const onSegmentTap = async (s, l, seg) => {
    if (selected) {
      moveSelectedTo(s, l, seg);
      return;
    }
    const segment = segAt(s, l, seg);
    const input = textInput({ value: segment.text || '' });
    const chordsHere = segment.chords || [];
    const warningEl = h('p', { class: 'form-error', role: 'alert' });
    const body = h(
      'div',
      {},
      field('Word / lyric segment', input),
      chordsHere.length
        ? h(
            'p',
            { class: 'hint' },
            `This word has chord${chordsHere.length === 1 ? '' : 's'} ${chordsHere.join(', ')} ` +
              'above it — deleting the word deletes them too.',
          )
        : null,
      warningEl,
    );
    let deleteArmed = false;
    await openModal({
      title: 'Edit lyric',
      body,
      actions: [
        { label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) },
        {
          label: chordsHere.length ? 'Delete word + chords' : 'Delete word',
          kind: 'danger',
          onClick: (close) => {
            if (chordsHere.length && !deleteArmed) {
              // Warn first, delete on the second tap — chords above a
              // word must never vanish silently with it.
              deleteArmed = true;
              warningEl.textContent =
                `Tap “Delete word + chords” again to delete this word and ` +
                `${chordsHere.join(', ')}.`;
              return false;
            }
            song.sections[s].lines[l].splice(seg, 1);
            close('deleted');
            changed();
          },
        },
        {
          label: 'Add word after',
          onClick: (close) => {
            const words = splitLineWords([{ ...segment, text: input.value }]);
            song.sections[s].lines[l].splice(seg, 1, ...words, { text: '', chords: [] });
            close('added');
            changed();
          },
        },
        {
          label: 'Save',
          kind: 'primary',
          onClick: (close) => {
            const words = splitLineWords([{ ...segment, text: input.value }]);
            song.sections[s].lines[l].splice(seg, 1, ...words);
            close('saved');
            changed();
          },
        },
      ],
    });
  };

  const onAddChord = async (s, l, seg) => {
    const chord = await chordDialog('Add chord');
    if (chord && appendChordToSegment(song, { s, l, seg }, chord)) {
      changed();
    }
  };

  song.sections.forEach((section, s) => {
    const sec = h('section', { class: 'song-section editor-section' });
    sec.append(
      h(
        'div',
        { class: 'editor-section-header', dir: 'ltr' },
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-small section-label-btn',
            title: 'Change this section’s label',
            'aria-label': `Change section label (currently ${section.label || 'no label'})`,
            onclick: async () => {
              const next = await sectionLabelDialog(section.label || '', song.language);
              if (next !== null && next !== (section.label || '')) {
                section.label = next;
                selected = null;
                changed();
              }
            },
          },
          h('span', { dir: 'auto' }, `Label: ${section.label || '(no label)'}`),
          ' ✎',
        ),
        h('span', { class: 'editor-toolbar-spacer' }),
        s > 0
          ? h(
              'button',
              {
                type: 'button',
                class: 'btn btn-small btn-ghost merge-section-btn',
                title: 'Merge with previous section',
                'aria-label': 'Merge with previous section',
                onclick: () => {
                  const y = window.scrollY;
                  if (!mergeSectionWithPrevious(song, s)) return;
                  selected = null;
                  changed(); // one undo step; keeps previous label
                  window.scrollTo(0, y);
                  requestAnimationFrame(() => window.scrollTo(0, y));
                },
              },
              '⤴ Merge ↑',
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-small btn-ghost',
            'aria-label': 'Move section up',
            disabled: s === 0,
            onclick: () => {
              [song.sections[s - 1], song.sections[s]] = [song.sections[s], song.sections[s - 1]];
              selected = null;
              changed();
            },
          },
          '↑',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-small btn-ghost',
            'aria-label': 'Move section down',
            disabled: s === song.sections.length - 1,
            onclick: () => {
              [song.sections[s + 1], song.sections[s]] = [song.sections[s], song.sections[s + 1]];
              selected = null;
              changed();
            },
          },
          '↓',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-small btn-ghost btn-danger-text',
            // A song always keeps at least one section.
            disabled: song.sections.length <= 1,
            title: song.sections.length <= 1 ? 'A song needs at least one section' : 'Delete section',
            onclick: async () => {
              if (song.sections.length <= 1) return;
              const ok = await confirmDialog({
                title: 'Delete section?',
                message: `Delete “${section.label || 'this section'}” and all its lines?`,
                confirmLabel: 'Delete section',
                danger: true,
              });
              if (ok && song.sections.length > 1) {
                song.sections.splice(s, 1);
                selected = null;
                changed();
              }
            },
          },
          'Delete',
        ),
      ),
    );

    section.lines.forEach((line, l) => {
      const lineWrap = h('div', { class: 'editor-line' });
      lineWrap.append(
        renderLine(line, {
          transpose: 0,
          editing: true,
          direction: songDirection(song),
          selected,
          sectionIndex: s,
          lineIndex: l,
          onChordTap,
          onSegmentTap,
          onAddChord,
        }),
      );
      lineWrap.append(
        h(
          'div',
          { class: 'editor-line-controls', dir: 'ltr' },
          l > 0
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small btn-ghost split-line-btn',
                  title: 'Start a new section at this line',
                  'aria-label': 'Split section here: start a new section at this line',
                  onclick: async () => {
                    const y = window.scrollY;
                    const created = splitSectionAtLine(song, s, l);
                    if (!created) return;
                    selected = null;
                    ctx.rerender(); // draft only until Done editing
                    // Keep the scroll position; nudge only if the new
                    // section header landed off-screen.
                    const revealNewSection = () => {
                      window.scrollTo(0, y);
                      const el = document.querySelectorAll('.editor-section')[s + 1];
                      if (!el) return;
                      const top = el.getBoundingClientRect().top;
                      if (top < 72) window.scrollBy(0, top - 72);
                      else if (top > window.innerHeight - 140) {
                        window.scrollBy(0, top - (window.innerHeight - 180));
                      }
                    };
                    revealNewSection();
                    const label = await sectionLabelDialog('', song.language);
                    // Cancel/close leaves the split in place with no
                    // label (editable later via its Label button);
                    // 'No label' in the picker does the same on purpose.
                    // Either way split+label commit as ONE undo step:
                    // the history baseline is still the pre-split song.
                    if (label !== null) {
                      created.label = label;
                      changed();
                    } else {
                      commitChange();
                      ctx.rerender();
                    }
                    revealNewSection();
                  },
                },
                '✂ Split here',
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-small btn-ghost',
              title: 'Add a word at the end of this line',
              onclick: () => {
                line.push({ text: '', chords: [] });
                changed();
              },
            },
            '+ word',
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-small btn-ghost',
              title: 'Insert a line below',
              onclick: async () => {
                const text = await promptText({
                  title: 'Add line',
                  label: 'Lyric line (words are split automatically)',
                  placeholder: 'Type or paste the line…',
                });
                if (text !== null && text.trim()) {
                  section.lines.splice(l + 1, 0, lineFromText(text));
                  selected = null;
                  changed();
                }
              },
            },
            '+ line',
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-small btn-ghost btn-danger-text',
              title: 'Delete this line',
              'aria-label': 'Delete line',
              onclick: async () => {
                const ok = await confirmDialog({
                  title: 'Delete line?',
                  message: 'Delete this line and its chords?',
                  confirmLabel: 'Delete line',
                  danger: true,
                });
                if (ok) {
                  section.lines.splice(l, 1);
                  selected = null;
                  changed();
                }
              },
            },
            '✕ line',
          ),
        ),
      );
      sec.append(lineWrap);
    });

    sec.append(
      h(
        'div',
        { class: 'editor-section-footer', dir: 'ltr' },
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-small',
            onclick: async () => {
              const text = await promptText({
                title: 'Add line',
                label: 'Lyric line (words are split automatically)',
                placeholder: 'Type or paste the line…',
              });
              if (text !== null && text.trim()) {
                section.lines.push(lineFromText(text));
                changed();
              }
            },
          },
          '+ Add line',
        ),
      ),
    );
    sectionsWrap.append(sec);
  });
  wrap.append(sectionsWrap);

  // Drag a chord onto another word (pointer-based; tap-select still works
  // for plain taps because a drag needs >12px of movement).
  attachChordDrag(sectionsWrap, (from, to) => {
    selected = from;
    moveSelectedTo(to.s, to.l, to.seg);
  });

  // --- Add section ---------------------------------------------------------
  const addSection = async (presetLabel) => {
    const labelInput = textInput({ value: presetLabel || '', placeholder: 'Section label' });
    const paste = h('textarea', {
      class: 'field-input',
      rows: 6,
      dir: 'auto',
      placeholder: 'Paste lyric lines here (optional), one line per row…',
    });
    const body = h('div', {}, field('Label', labelInput), field('Lyrics', paste));
    const result = await openModal({
      title: 'Add section',
      body,
      actions: [
        { label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) },
        {
          label: 'Add section',
          kind: 'primary',
          onClick: (close) => close({ label: labelInput.value.trim(), text: paste.value }),
        },
      ],
    });
    if (result) {
      const lines = linesFromPaste(result.text);
      song.sections.push({ label: result.label, lines: lines.length ? lines : [lineFromText('')] });
      changed();
    }
  };
  const presetRow = h('div', { class: 'preset-row' }, h('span', { class: 'hint' }, 'Add section:'));
  for (const preset of sectionPresetsFor(song.language)) {
    presetRow.append(
      h('button', { type: 'button', class: 'btn btn-small', onclick: () => addSection(preset) }, preset),
    );
  }
  presetRow.append(
    h('button', { type: 'button', class: 'btn btn-small', onclick: () => addSection('') }, 'Custom…'),
  );
  wrap.append(presetRow);

  // --- Delete song (admin only; a new-song draft can always be
  // discarded by its contributor/editor creator) ---------------------------
  if (ctx.canDeleteSongs || session.isNew) wrap.append(
    h(
      'div',
      { class: 'editor-danger' },
      h(
        'button',
        {
          type: 'button',
          class: 'btn btn-danger',
          onclick: async () => {
            if (session.pendingDelete) {
              session.pendingDelete = false;
              ctx.rerender();
              return;
            }
            const ok = await confirmDialog({
              title: 'Delete song?',
              message:
                `Delete “${song.title || 'this song'}” from the library? ` +
                'Nothing is deleted until you tap Done editing — leaving without it keeps the song. ' +
                'Playlists referencing it will skip it.',
              confirmLabel: 'Delete on Done editing',
              danger: true,
            });
            if (ok) {
              // Deferred: applied only when Done editing commits the draft.
              session.pendingDelete = true;
              selected = null;
              ctx.rerender();
              window.scrollTo(0, 0);
            }
          },
        },
        session.pendingDelete ? 'Keep song (cancel delete)' : 'Delete song',
      ),
    ),
  );

  return wrap;
}

function attachChordDrag(container, onDrop) {
  let drag = null;
  container.addEventListener('pointerdown', (e) => {
    const chip = e.target.closest('.chord-editable');
    if (!chip) return;
    drag = {
      from: {
        s: Number(chip.dataset.s),
        l: Number(chip.dataset.l),
        seg: Number(chip.dataset.seg),
        c: Number(chip.dataset.c),
      },
      startX: e.clientX,
      startY: e.clientY,
      ghost: null,
      label: chip.textContent,
    };
  });
  container.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.ghost) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 12) return;
      drag.ghost = h('div', { class: 'chord-drag-ghost', dir: 'ltr' }, drag.label);
      document.body.append(drag.ghost);
    }
    drag.ghost.style.left = `${e.clientX}px`;
    drag.ghost.style.top = `${e.clientY}px`;
    const target = document.elementFromPoint(e.clientX, e.clientY)?.closest('.segment');
    container.querySelectorAll('.segment-drop-target').forEach((n) => n.classList.remove('segment-drop-target'));
    if (target) target.classList.add('segment-drop-target');
  });
  const finish = (e, commit) => {
    if (!drag) return;
    const wasDragging = !!drag.ghost;
    if (drag.ghost) drag.ghost.remove();
    container.querySelectorAll('.segment-drop-target').forEach((n) => n.classList.remove('segment-drop-target'));
    if (wasDragging) {
      suppressChordClickUntil = Date.now() + 350;
      if (commit) {
        const target = document.elementFromPoint(e.clientX, e.clientY)?.closest('.segment');
        if (target) {
          onDrop(drag.from, {
            s: Number(target.dataset.s),
            l: Number(target.dataset.l),
            seg: Number(target.dataset.seg),
          });
        }
      }
    }
    drag = null;
  };
  container.addEventListener('pointerup', (e) => finish(e, true));
  container.addEventListener('pointercancel', (e) => finish(e, false));
}

// ---------------------------------------------------------------------------
// Add song
// ---------------------------------------------------------------------------

/** Existing song with the same normalised title, or null. Pure. */
export function findDuplicateTitle(songs, title) {
  const wanted = normalizeText(title);
  if (!wanted) return null;
  return (songs || []).find((song) => normalizeText(song.title) === wanted) || null;
}

export async function addSongDialog(ctx) {
  const title = textInput({ placeholder: 'Song title' });
  const key = selectInput(ALL_KEYS, 'Am');
  const lang = selectInput(
    [
      { value: 'ar', label: 'Arabic (RTL)' },
      { value: 'en', label: 'English (LTR)' },
    ],
    'ar',
  );
  const paste = h('textarea', {
    class: 'field-input',
    rows: 6,
    dir: 'auto',
    placeholder: 'Paste lyric lines (optional)…',
  });
  const body = h(
    'div',
    {},
    field('Title', title),
    h('div', { class: 'editor-fields' }, field('Original key', key), field('Language', lang)),
    field('Lyrics (first section)', paste),
    h(
      'p',
      { class: 'hint' },
      'The new song opens in the editor as a draft — it is not added to ' +
        'the library or saved anywhere until you tap Done editing.',
    ),
  );
  // Loop so declining the duplicate warning returns to this dialog
  // (inputs preserved) instead of losing the typed title/lyrics.
  for (;;) {
    const result = await openModal({
      title: 'Add song',
      body,
      actions: [
        { label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) },
        {
          label: 'Add song',
          kind: 'primary',
          onClick: (close) => {
            if (!title.value.trim()) {
              title.focus();
              return false;
            }
            close(true);
          },
        },
      ],
    });
    if (!result) return;
    const duplicate = findDuplicateTitle(ctx.library.songs, title.value);
    if (duplicate) {
      const anyway = await confirmDialog({
        title: 'Song already exists',
        message: `“${duplicate.title}” already exists in the library. Add another song with this title anyway?`,
        confirmLabel: 'Add anyway',
        cancelLabel: 'Go back',
      });
      if (!anyway) continue;
    }
    break;
  }
  const lines = linesFromPaste(paste.value);
  const song = {
    id: uid('song'),
    title: title.value.trim(),
    artist: '',
    originalKey: key.value,
    language: lang.value,
    status: 'ready',
    reviewReasons: [],
    sections: [{ label: lang.value === 'ar' ? 'مقطع 1' : 'Verse 1', lines: lines.length ? lines : [lineFromText('')] }],
  };
  // Draft only: NOT pushed into library.songs and NOT marked dirty, so
  // it cannot appear in the library/search or be autosaved/synced.
  // Done editing inserts it (app.js); discarding drops it entirely.
  beginNewSongDraft(song);
  ctx.openSong(song.id, { edit: true });
}

// ---------------------------------------------------------------------------
// Playlists — per-device only ("My playlists") for everyone, incl. admin.
// Stored via ctx.localPlaylists / ctx.persistLocalPlaylists; never committed
// to GitHub or merged into library.json. Any shared playlist data left in
// library.json is untouched and unused. (Accounts/sync may come later.)
// ---------------------------------------------------------------------------

export function playlistScopeLabel() {
  return 'My playlists';
}

/**
 * Picker targets for "Add to playlist": local playlists only, for viewer
 * and admin alike. Pure (no DOM) so it can be unit-tested. Extra args are
 * accepted for call-site compatibility and ignored.
 */
export function pickerTargets({ local = [] } = {}) {
  return [
    {
      scope: 'local',
      label: 'My playlists',
      hint: 'Only on this device — not shared or synced',
      playlists: local,
      createLabel: '+ New playlist',
    },
  ];
}

/** Playing keys always persist locally (playlists are this-device only). */
export function canSavePlayingKey() {
  return true;
}

function playlistChanged(ctx) {
  // Local only: persist on this device; never mark the library dirty, so
  // playlist changes can never trigger a GitHub save.
  ctx.persistLocalPlaylists();
}

function playlistList(ctx) {
  return ctx.localPlaylists;
}

export async function newPlaylistDialog(ctx) {
  const name = await promptText({
    title: 'New playlist',
    label: 'Playlist name',
    placeholder: 'e.g. Sunday morning',
  });
  if (!name || !name.trim()) return null;
  const playlist = {
    id: uid('local-playlist'),
    name: name.trim(),
    items: [],
  };
  playlistList(ctx).push(playlist);
  playlistChanged(ctx);
  ctx.navigate(`#/playlist/${encodeURIComponent(playlist.id)}`);
  return playlist;
}

export function playlistBar(playlist, ctx) {
  return h(
    'div',
    { class: 'editor-toolbar' },
    h(
      'button',
      { type: 'button', class: 'btn btn-small btn-primary', onclick: () => addSongToPlaylistDialog(playlist, ctx) },
      '+ Add song',
    ),
    h(
      'button',
      { type: 'button', class: 'btn btn-small', onclick: () => playlistNoteDialog(playlist, ctx) },
      '+ Add note',
    ),
  );
}

/**
 * Add a note between songs, or edit an existing one. Notes are appended
 * to the end; drag them into place with the dots handle. Empty notes
 * are never saved.
 */
export async function playlistNoteDialog(playlist, ctx, existing = null) {
  const input = h('textarea', {
    class: 'field-input playlist-note-input',
    rows: 5,
    dir: 'auto',
    placeholder: 'e.g. Prayer, then key change…',
  });
  input.value = existing ? existing.text || '' : '';
  await openModal({
    title: existing ? 'Edit note' : 'Add note',
    body: h('div', {}, field('Note', input)),
    actions: [
      { label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) },
      {
        label: 'Save',
        kind: 'primary',
        onClick: (close) => {
          const text = input.value.trim();
          if (!text) return false; // keep the dialog open; nothing to save
          if (existing) existing.text = text;
          else playlist.items.push({ type: 'note', id: uid('note'), text });
          playlistChanged(ctx);
          ctx.rerender();
          close(text);
        },
      },
    ],
  });
}

/** Note icon (sticky note with folded corner), inline SVG.
 *  Exported so live-set note rows show the identical icon. */
export function playlistNoteIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'playlist-note-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '20');
  svg.setAttribute('height', '20');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of ['M5 3h11l3 3v15H5z', 'M16 3v3h3', 'M8.5 11h7', 'M8.5 15h5']) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/** Tappable note text in a playlist row — tap to edit the note. */
export function playlistNoteButton(playlist, index, ctx) {
  const item = playlist.items[index];
  return h(
    'button',
    {
      type: 'button',
      class: 'playlist-note-btn',
      dir: 'auto',
      'aria-label': 'Edit note',
      title: 'Tap to edit note',
      onclick: () => playlistNoteDialog(playlist, ctx, item),
    },
    playlistNoteIcon(),
    h('span', { class: 'playlist-note-text', dir: 'auto' }, item.text || ''),
  );
}

/**
 * Open/preview button on a playlist note row: goes to the note page
 * (where Full screen lives), so a note — including a note-only
 * playlist — is reachable without stepping through songs. Tapping the
 * note text itself still edits it (playlistNoteButton).
 */
export function playlistNoteOpenButton(playlist, index) {
  return h(
    'a',
    {
      class: 'btn btn-small playlist-note-open-btn',
      href: `#/note?pl=${encodeURIComponent(playlist.id)}&i=${index}`,
      'aria-label': 'Open note',
      title: 'Open note',
    },
    'Open ›',
  );
}

/** ⋮ menu next to the playlist name: Rename / Delete playlist. */
export function playlistMenu(playlist, ctx) {
  const menu = h('div', { class: 'playlist-menu', role: 'menu', hidden: true });
  const close = () => {
    menu.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
  };
  const onOutside = (e) => { if (!wrap.contains(e.target)) close(); };
  const onKey = (e) => { if (e.key === 'Escape') { close(); toggle.focus(); } };
  const item = (label, danger, onclick) => h('button', {
    type: 'button',
    class: `playlist-menu-item${danger ? ' playlist-menu-item-danger' : ''}`,
    role: 'menuitem',
    onclick: async () => { close(); await onclick(); },
  }, label);
  menu.append(
    item('Rename', false, async () => {
      const name = await promptText({ title: 'Rename playlist', label: 'Playlist name', value: playlist.name });
      if (name && name.trim()) {
        playlist.name = name.trim();
        playlistChanged(ctx);
        ctx.rerender();
      }
    }),
    item('Delete playlist', true, async () => {
      const ok = await confirmDialog({
        title: 'Delete playlist?',
        message: `Delete “${playlist.name}” from this device? The songs themselves stay in the library.`,
        confirmLabel: 'Delete playlist',
        danger: true,
      });
      if (ok) {
        const list = playlistList(ctx);
        const at = list.findIndex((p) => String(p.id) === String(playlist.id));
        if (at >= 0) list.splice(at, 1);
        playlistChanged(ctx);
        ctx.navigate('#/playlists');
      }
    }),
  );
  const toggle = h('button', {
    type: 'button',
    class: 'btn btn-ghost playlist-menu-toggle',
    'aria-label': 'Playlist options',
    'aria-haspopup': 'menu',
    'aria-expanded': 'false',
    onclick: () => {
      if (menu.hidden) {
        menu.hidden = false;
        toggle.setAttribute('aria-expanded', 'true');
        document.addEventListener('pointerdown', onOutside, true);
        document.addEventListener('keydown', onKey, true);
      } else close();
    },
  }, '⋮');
  const wrap = h('div', { class: 'playlist-menu-wrap' }, toggle, menu);
  return wrap;
}

/** Move an item within a playlist. Pure so it can be unit-tested. */
export function movePlaylistItem(items, from, to) {
  if (!Array.isArray(items) || !items.length) return items;
  const clamp = (n) => Math.max(0, Math.min(items.length - 1, n));
  const f = clamp(from);
  const t = clamp(to);
  if (f === t) return items;
  const [moved] = items.splice(f, 1);
  items.splice(t, 0, moved);
  return items;
}

/**
 * Drop index for a dragged row whose centre is at `draggedCentre`, given
 * the original centres of every row. Pure so it can be unit-tested.
 *
 * Equality is directional: dragging DOWN onto a row's centre counts as
 * having passed it (centre <= draggedCentre for rows below the start),
 * while dragging UP onto a centre lands on that row. Without this the
 * last position was unreachable — the drag clamp stops the dragged
 * centre exactly at the last row's centre, which the old strict `<`
 * never counted as passed. Dragging up to the first centre already
 * landed on index 0, hence the asymmetry.
 */
export function dragTargetIndex(centres, draggedCentre, from) {
  let target = 0;
  centres.forEach((centre, i) => {
    if (i === from) return;
    const passed = i > from ? centre <= draggedCentre : centre < draggedCentre;
    if (passed) target += 1;
  });
  return Math.max(0, Math.min(centres.length - 1, target));
}

/**
 * Clamp a drag offset so the dragged centre can travel from the first
 * row's centre to the last row's centre, plus `overshoot` beyond each
 * end (half a row by default in the handle) so the end positions are
 * comfortably reachable instead of needing pixel-perfect equality.
 * Pure so it can be unit-tested.
 */
export function clampDragOffset(dy, centres, from, overshoot = 0) {
  if (!centres.length) return 0;
  const minDy = centres[0] - centres[from] - Math.max(0, overshoot);
  const maxDy = centres[centres.length - 1] - centres[from] + Math.max(0, overshoot);
  return Math.max(minDy, Math.min(maxDy, dy));
}

/**
 * Dots handle: hold and drag (touch/mouse/pen) to reorder a row.
 * Only the handle starts a drag, so the title link and the
 * key/remove controls are never triggered by it. ArrowUp/ArrowDown on
 * the focused handle move the row one step (keyboard fallback).
 *
 * Shared core for private playlist rows and live-set rows (identical
 * look, touch, keyboard and CSS classes): the caller owns what a
 * move means via onMove(from, to) — persist locally, or sync through
 * the version-checked reorder RPC. onMove should re-render the list
 * synchronously (optimistically, for live sets) so keyboard focus
 * can land on the moved row's new handle. onDragStateChange(active)
 * lets a live view defer re-renders that would tear the dragged row
 * out of the DOM mid-drag. Rows are the `.playlist-item` children of
 * the handle's row's parent, in DOM order.
 */
export function dragHandle({ index, count, disabled = false, onMove, onDragStateChange } = {}) {
  const dots = h('span', { class: 'drag-dots', 'aria-hidden': 'true' },
    ...Array.from({ length: 6 }, () => h('span', { class: 'drag-dot' })));
  const handle = h('button', {
    type: 'button',
    class: 'btn btn-ghost playlist-drag-handle',
    disabled: Boolean(disabled),
    'aria-label': 'Hold and drag to reorder',
    title: 'Hold and drag to reorder',
  }, dots);

  let drag = null;

  const cleanup = () => {
    if (!drag) return;
    const wasActive = drag.active;
    if (drag.raf) cancelAnimationFrame(drag.raf);
    document.removeEventListener('keydown', onKey, true);
    for (const row of drag.rows) {
      row.style.transform = '';
      row.classList.remove('playlist-dragging', 'playlist-shift');
    }
    drag.list.classList.remove('playlist-dragging-list');
    handle.classList.remove('dragging');
    handle.removeAttribute('aria-grabbed');
    drag = null;
    if (wasActive && onDragStateChange) onDragStateChange(false);
  };

  const update = () => {
    if (!drag || !drag.active) return;
    const rawDy = drag.lastY - drag.startY + (window.scrollY - drag.startScroll);
    // Overshoot half a row past each end so first/last are reachable
    // without pixel-perfect positioning (see dragTargetIndex).
    const dy = clampDragOffset(rawDy, drag.centres, drag.from, (drag.height + drag.gap) / 2);
    drag.target = dragTargetIndex(drag.centres, drag.centres[drag.from] + dy, drag.from);
    drag.row.style.transform = `translateY(${dy}px) scale(1.02)`;
    // Siblings slide out of the way, showing exactly where it will land.
    const shift = drag.height + drag.gap;
    drag.rows.forEach((row, i) => {
      if (i === drag.from) return;
      let offset = 0;
      if (drag.from < drag.target && i > drag.from && i <= drag.target) offset = -shift;
      else if (drag.target < drag.from && i >= drag.target && i < drag.from) offset = shift;
      row.style.transform = offset ? `translateY(${offset}px)` : '';
    });
  };

  const autoScroll = () => {
    if (!drag || !drag.active) return;
    const edge = 76;
    let step = 0;
    if (drag.lastY < edge) step = -Math.ceil((edge - drag.lastY) / 4);
    else if (drag.lastY > window.innerHeight - edge) {
      step = Math.ceil((drag.lastY - (window.innerHeight - edge)) / 4);
    }
    if (step) window.scrollBy(0, step);
    update();
    drag.raf = requestAnimationFrame(autoScroll);
  };

  const activate = () => {
    drag.active = true;
    if (onDragStateChange) onDragStateChange(true);
    drag.row.classList.add('playlist-dragging');
    drag.rows.forEach((row, i) => { if (i !== drag.from) row.classList.add('playlist-shift'); });
    drag.list.classList.add('playlist-dragging-list');
    handle.classList.add('dragging');
    handle.setAttribute('aria-grabbed', 'true');
    update();
    drag.raf = requestAnimationFrame(autoScroll);
  };

  function onKey(e) {
    if (e.key === 'Escape' && drag) {
      e.preventDefault();
      const pointerId = drag.pointerId;
      cleanup(); // cancel: restore original order/positions
      try { handle.releasePointerCapture(pointerId); } catch { /* already released */ }
    }
  }

  handle.addEventListener('pointerdown', (e) => {
    if (disabled || drag || e.isPrimary === false || (e.button !== undefined && e.button !== 0)) return;
    const row = handle.closest('.playlist-item');
    const list = row && row.parentElement;
    if (!row || !list) return;
    const rows = [...list.children].filter((el) => el.classList.contains('playlist-item'));
    const from = rows.indexOf(row);
    if (from < 0 || rows.length < 2) return;
    e.preventDefault(); // no text selection / click-through / long-press menu
    handle.focus();
    const rects = rows.map((el) => el.getBoundingClientRect());
    const gap = rects.length > 1
      ? Math.max(0, rects[1].top - rects[0].bottom)
      : 0;
    drag = {
      pointerId: e.pointerId,
      startY: e.clientY,
      lastY: e.clientY,
      startScroll: window.scrollY,
      active: false,
      row,
      rows,
      list,
      from,
      target: from,
      height: rects[from].height,
      gap,
      centres: rects.map((r) => r.top + r.height / 2 + window.scrollY),
      raf: 0,
    };
    // Centres are in document coordinates; convert the dragged centre
    // the same way in update() via startScroll, so keep them relative:
    drag.centres = drag.centres.map((c) => c - window.scrollY);
    try { handle.setPointerCapture(e.pointerId); } catch { /* capture optional */ }
    document.addEventListener('keydown', onKey, true);
  });

  handle.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.lastY = e.clientY;
    if (!drag.active) {
      if (Math.abs(e.clientY - drag.startY) < 6) return; // tap does nothing
      activate();
    }
    e.preventDefault();
    update();
  });

  const finish = (commit) => (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const { active, from, target } = drag;
    if (active) e.preventDefault();
    cleanup();
    if (commit && active && target !== from) {
      const moved = onMove(from, target) !== false;
      // The list re-rendered synchronously in onMove; keep focus on
      // the moved row's handle instead of dropping it to <body>
      // (or back on this row when the move was refused, e.g. a
      // live set already saving another change).
      const handles = document.querySelectorAll('.playlist-drag-handle');
      const focusAt = moved ? target : from;
      if (handles[focusAt]) handles[focusAt].focus();
    }
  };
  handle.addEventListener('pointerup', finish(true));
  handle.addEventListener('pointercancel', finish(false));
  handle.addEventListener('contextmenu', (e) => e.preventDefault());

  handle.addEventListener('keydown', (e) => {
    if (disabled || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    const to = index + (e.key === 'ArrowUp' ? -1 : 1);
    if (to < 0 || to >= count) return;
    const moved = onMove(index, to) !== false;
    const handles = document.querySelectorAll('.playlist-drag-handle');
    const focusAt = moved ? to : index;
    if (handles[focusAt]) handles[focusAt].focus();
  });

  return handle;
}

/** Private-playlist drag handle: move + persist on this device. */
export function playlistDragHandle(playlist, index, ctx) {
  return dragHandle({
    index,
    count: playlist.items.length,
    onMove: (from, to) => {
      movePlaylistItem(playlist.items, from, to);
      playlistChanged(ctx); // persist on this device
      ctx.rerender(); // fresh numbers/order
    },
  });
}

/** Step a playlist transpose by semitones, wrapped to -6..+6.
 *  (Canonical implementation in music.js; re-exported for callers/tests.
 *  Stored values outside the range normalise first: stepTranspose(13,-1)
 *  is 0, never 12.) */
export { stepTranspose };

/**
 * Highlighted playing-key pill with ‹ › arrows: tap an arrow to lower/
 * raise the playlist key a semitone, tap the key itself to reset to the
 * song's original key. One pill, no separate dropdown.
 */
export function playlistKeyPill(playlist, index, song, ctx) {
  const item = playlist.items[index];
  const changed = () => { playlistChanged(ctx); ctx.rerender(); };
  const transpose = normalizeTranspose(item.transpose);
  const playingKey = transposeKey(song.originalKey || 'C', transpose);
  const offsetLabel = transpose === 0 ? 'Original' : (transpose > 0 ? `+${transpose}` : `${transpose}`);
  const step = (delta) => () => {
    item.transpose = stepTranspose(item.transpose, delta);
    changed();
  };
  return h('span', { class: 'playlist-key-pill', role: 'group', 'aria-label': `Playing key ${spokenKey(playingKey)}, ${offsetLabel}` },
    h('button', { type: 'button', class: 'key-pill-arrow', 'aria-label': 'Lower key', title: 'Lower key', onclick: step(-1) }, '‹'),
    h('button', {
      type: 'button', class: 'key-pill-value',
      'aria-label': `Playing key ${spokenKey(playingKey)}, ${transpose === 0 ? 'original key' : `${offsetLabel} semitone${Math.abs(transpose) === 1 ? '' : 's'}`}. Tap to reset to original key ${spokenKey(normalizeKey(song.originalKey || 'C'))}`,
      title: 'Tap to reset to original key',
      onclick: () => { if (item.transpose) { item.transpose = 0; changed(); } },
    },
      h('span', { class: 'key-pill-name' }, playingKey),
      h('span', { class: 'key-pill-sub' }, offsetLabel)),
    h('button', { type: 'button', class: 'key-pill-arrow', 'aria-label': 'Raise key', title: 'Raise key', onclick: step(1) }, '›'),
  );
}

/** Bigger, clearer remove-from-playlist button, with a confirmation
 *  pop-up so an accidental tap can't delete a song from the playlist. */
export function playlistRemoveButton(playlist, index, ctx, songTitle) {
  return h('button', {
    type: 'button',
    class: 'playlist-remove-btn',
    'aria-label': 'Remove from playlist',
    title: 'Remove from playlist',
    onclick: async () => {
      const item = playlist.items[index];
      if (!item) return;
      const note = isPlaylistNote(item);
      const ok = await confirmDialog({
        title: note ? 'Remove note?' : 'Remove song?',
        message: note
          ? `Remove this note from “${playlist.name || '(untitled playlist)'}”?`
          : `Remove «${songTitle || '(untitled)'}» from “${playlist.name || '(untitled playlist)'}”?`,
        confirmLabel: 'Remove',
        danger: true,
      });
      if (!ok) return;
      const at = playlist.items.indexOf(item);
      if (at < 0) return;
      playlist.items.splice(at, 1);
      playlistChanged(ctx);
      ctx.rerender();
    },
  }, '✕');
}

export async function addSongToPlaylistDialog(playlist, ctx) {
  const search = textInput({ placeholder: 'Search title or lyrics…' });
  const list = h('div', { class: 'picker-list' });
  let closeModal = () => {};
  const renderList = () => {
    const all = searchSongs(ctx.library.songs, search.value);
    const results = all.slice(0, 30);
    list.replaceChildren(
      ...results.map(({ song }) => {
        const already = playlist.items.some((item) => !isPlaylistNote(item) && String(item.songId) === String(song.id));
        return h(
          'button',
          {
            type: 'button',
            class: 'picker-item',
            disabled: already,
            onclick: () => {
              if (already) return;
              playlist.items.push({ songId: song.id, transpose: 0 });
              playlistChanged(ctx);
              closeModal(null);
              ctx.rerender();
            },
          },
          h('span', { class: 'picker-item-title', dir: 'auto' }, song.title || '(untitled)'),
          already
            ? h('span', { class: 'hint picker-item-meta' }, '✓ Already in playlist')
            : ctx.showChords === false || !parseKey(song.originalKey || '')
              ? null
              : h('span', { class: 'key-chip', 'aria-label': `Key ${spokenKey(normalizeKey(song.originalKey))}` },
                  normalizeKey(song.originalKey)),
        );
      }),
    );
    if (!results.length) list.append(h('p', { class: 'hint' }, 'No songs match.'));
    if (all.length > results.length) {
      list.append(
        h('p', { class: 'hint picker-cap-hint' },
          search.value.trim()
            ? `Showing first ${results.length} of ${all.length} — keep typing to narrow it down`
            : `Showing first ${results.length} — type to search`),
      );
    }
  };
  search.addEventListener('input', renderList);
  renderList();
  await openModal({
    title: `Add song to “${playlist.name}”`,
    body: h(
      'div',
      {},
      field('Search', search),
      list,
    ),
    actions: [{ label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) }],
    onOpen: (close) => {
      closeModal = close;
    },
  });
}

/**
 * "Add to playlist" from library card / song page — available to
 * everyone, into this device's own playlists (admin included). When
 * signed in, app.js also supplies ctx.liveSetPicker and a "Live
 * Sets" section lists the sets the user is a member of (tap adds
 * the song for the whole band). Signed out there is no live
 * section and nothing is fetched. The picker provider (live-set.js,
 * wired in app.js so this module never imports it) owns the REST
 * calls, duplicate detection and friendly errors; this dialog only
 * renders rows and inline status — no toasts.
 */
export async function addToPlaylistDialog(song, ctx) {
  const groups = pickerTargets({ local: ctx.visibleLocalPlaylists || ctx.localPlaylists || [] });
  const livePicker = ctx.liveSetPicker || null;
  let closeModal = () => {};
  let modalClosed = false;

  const createAndAdd = async () => {
    closeModal(null);
    const name = await promptText({
      title: 'New playlist',
      label: 'Playlist name',
      placeholder: 'e.g. Sunday morning',
    });
    if (!name || !name.trim()) return;
    playlistList(ctx).push({
      id: uid('local-playlist'),
      name: name.trim(),
      items: [{ songId: song.id, transpose: 0 }],
    });
    playlistChanged(ctx);
    ctx.rerender();
  };

  const body = h('div', {}, h('p', { class: 'hint' }, `Add “${song.title}” to:`));
  for (const group of groups) {
    const list = h('div', { class: 'picker-list' });
    if (!group.playlists.length) {
      list.append(h('p', { class: 'hint picker-empty' }, 'No playlists on this device yet.'));
    }
    for (const playlist of group.playlists) {
      const already = playlist.items.some((item) => !isPlaylistNote(item) && String(item.songId) === String(song.id));
      list.append(
        h(
          'button',
          {
            type: 'button',
            class: 'picker-item',
            disabled: already,
            onclick: () => {
              if (already) return;
              playlist.items.push({ songId: song.id, transpose: 0 });
              playlistChanged(ctx);
              closeModal(null);
              ctx.rerender();
            },
          },
          h('span', { class: 'picker-item-title', dir: 'auto' }, playlist.name),
          h('span', { class: 'hint picker-item-meta' }, already ? '✓ Already added' : `${playlistSongCount(playlist.items)} song${playlistSongCount(playlist.items) === 1 ? '' : 's'}`),
        ),
      );
    }
    list.append(
      h(
        'button',
        {
          type: 'button',
          class: 'picker-item picker-create',
          onclick: () => createAndAdd(),
        },
        h('span', { class: 'picker-item-title' }, group.createLabel),
      ),
    );
    body.append(
      h(
        'div',
        { class: 'picker-group' },
        h('h3', { class: 'picker-group-title' }, group.label),
        h('p', { class: 'hint picker-group-hint' }, group.hint),
        list,
      ),
    );
  }

  if (livePicker) {
    const liveList = h('div', { class: 'picker-list' },
      h('p', { class: 'hint picker-empty' }, 'Loading live sets…'));
    const liveStatus = h('p', {
      class: 'hint picker-live-status', 'aria-live': 'polite',
    });
    let liveSets = null; // null = still loading
    let addingId = null;
    const renderLiveSets = () => {
      if (!liveSets) return;
      if (!liveSets.length) {
        liveList.replaceChildren(h('p', { class: 'hint picker-empty' },
          'No live sets yet — create one from Live Sets in the menu.'));
        return;
      }
      liveList.replaceChildren(...liveSets.map((set) => {
        const already = Boolean(set.alreadyInSet);
        const adding = addingId !== null && String(addingId) === String(set.id);
        return h(
          'button',
          {
            type: 'button',
            class: 'picker-item',
            disabled: already || addingId !== null,
            onclick: async () => {
              if (already || addingId !== null) return;
              addingId = set.id;
              liveStatus.textContent = `Adding to “${set.name}”…`;
              renderLiveSets();
              try {
                await livePicker.add(set, song);
                if (modalClosed) return;
                closeModal(null);
                ctx.rerender();
              } catch (err) {
                if (modalClosed) return;
                addingId = null;
                if (err?.code === 'already_in_live_set') {
                  set.alreadyInSet = true;
                  liveStatus.textContent =
                    `That song is already in “${set.name}”.`;
                } else {
                  liveStatus.textContent = String(err?.message || '') ||
                    'Could not add to that live set — try again.';
                }
                renderLiveSets();
              }
            },
          },
          h('span', { class: 'picker-item-title', dir: 'auto' }, set.name),
          h('span', { class: 'hint picker-item-meta' },
            already
              ? '✓ Already in set'
              : adding
                ? 'Adding…'
                : `${set.songCount} song${set.songCount === 1 ? '' : 's'}`),
        );
      }));
    };
    body.append(
      h(
        'div',
        { class: 'picker-group picker-live-group' },
        h('h3', { class: 'picker-group-title' }, 'Live Sets'),
        h('p', { class: 'hint picker-group-hint' },
          'Shared with the band — everyone in the set can edit it'),
        liveList,
        liveStatus,
      ),
    );
    livePicker.list(song).then((sets) => {
      if (modalClosed) return;
      liveSets = Array.isArray(sets) ? sets : [];
      renderLiveSets();
    }).catch(() => {
      if (modalClosed) return;
      liveSets = [];
      liveList.replaceChildren(h('p', { class: 'hint picker-empty' },
        'Could not load live sets — check your connection and try again.'));
    });
  }

  await openModal({
    title: 'Add to playlist',
    body,
    actions: [{ label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) }],
    onOpen: (close) => {
      closeModal = close;
    },
  });
  modalClosed = true;
}
