// Admin tools: library backup download, song import (validate -> plan ->
// apply), whole-library restore validation, and the needs-review queue.
//
// Pure logic only — no DOM access at import time and no imports at all, so
// this module loads unchanged in Node for tests. The one browser touchpoint
// is downloadBackup(), which checks for document/Blob at call time.
//
// The coordinator (app.js) owns all UI and sync: after applySongImport(),
// tickOffReviewReason() or markSongReady() mutate the library, it calls
// markDirty() + saveChanges() itself. Nothing here saves or toasts.
//
// Song shape (see data/library.json):
//   { id, title, artist, language, originalKey, sourceFile,
//     status: 'ready' | 'needs-review', reviewReasons: [string],
//     sections: [{ label, lines: [[{ text, chords: [string] }]] }] }
// Songs may carry extra metadata (createdAt, edited, normalizedTitle, ...);
// validation preserves unknown fields so a backup round-trips faithfully.

export const MAX_IMPORT_SONGS = 5000;
const MAX_ERRORS = 20;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** Copy own enumerable fields, dropping keys that could pollute prototypes
 *  when the result is later Object.assign()ed onto a live song. */
function safeCopy(source) {
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (!UNSAFE_KEYS.has(key)) out[key] = value;
  }
  return out;
}

/** Stable stringify (sorted keys) for content comparison. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

// ---------------------------------------------------------------------------
// Backup filename / download
// ---------------------------------------------------------------------------

/** 'tarneema-library-YYYY-MM-DD.json' using the LOCAL calendar date. */
export function backupFilename(date = new Date()) {
  let d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `tarneema-library-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.json`;
}

/**
 * Download the whole library as pretty-printed JSON via Blob + anchor.
 * Returns the filename used. Throws a clear error outside a browser
 * (Node tests should use backupFilename + JSON.stringify directly).
 */
export function downloadBackup(library, date = new Date()) {
  if (
    typeof document === 'undefined' ||
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    throw new Error('downloadBackup is only available in a browser');
  }
  const filename = backupFilename(date);
  const blob = new Blob([JSON.stringify(library, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Revoking synchronously can cancel the download in some browsers.
  if (typeof setTimeout === 'function') setTimeout(() => URL.revokeObjectURL(url), 1000);
  else URL.revokeObjectURL(url);
  return filename;
}

// ---------------------------------------------------------------------------
// Title normalisation for import matching
// ---------------------------------------------------------------------------

/**
 * Normalise a title for import matching, Arabic-insensitive-ish (mirrors
 * search.js normalizeText, plus Latin diacritic folding):
 * - strip Arabic diacritics (tashkeel), superscript alef and tatweel
 * - hamza forms أ إ آ ٱ -> ا, ؤ -> و, ئ -> ي
 * - ة -> ه, ى -> ي (very common typing variants)
 * - lowercase, fold Latin accents (é -> e), punctuation -> space,
 *   collapse whitespace, trim
 */
export function normalizeTitleForImport(title) {
  if (title === null || title === undefined) return '';
  return String(title)
    .normalize('NFD')
    .replace(/[\u0300-\u036F\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// Import validation
// ---------------------------------------------------------------------------

function capErrors(errors) {
  if (errors.length <= MAX_ERRORS) return errors;
  return [
    ...errors.slice(0, MAX_ERRORS - 1),
    `…and ${errors.length - (MAX_ERRORS - 1)} more errors`,
  ];
}

function optionalString(song, field, where, errors) {
  const value = song[field];
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    errors.push(`${where}: "${field}" must be a string`);
    return '';
  }
  return value.trim();
}

function validateSections(rawSections, where, errors) {
  if (!Array.isArray(rawSections)) {
    errors.push(`${where}: "sections" must be an array`);
    return null;
  }
  const sections = [];
  rawSections.forEach((section, si) => {
    const at = `${where}, section ${si + 1}`;
    if (!isPlainObject(section)) {
      errors.push(`${at}: section must be an object`);
      return;
    }
    let label = '';
    if (section.label !== undefined && section.label !== null) {
      if (typeof section.label !== 'string') {
        errors.push(`${at}: "label" must be a string`);
      } else {
        label = section.label;
      }
    }
    if (!Array.isArray(section.lines)) {
      errors.push(`${at}: "lines" must be an array`);
      return;
    }
    const lines = [];
    section.lines.forEach((line, li) => {
      const lineAt = `${at}, line ${li + 1}`;
      if (!Array.isArray(line)) {
        errors.push(`${lineAt}: line must be an array of segments`);
        return;
      }
      const segments = [];
      line.forEach((segment, gi) => {
        const segAt = `${lineAt}, segment ${gi + 1}`;
        if (!isPlainObject(segment)) {
          errors.push(`${segAt}: segment must be an object like { text, chords }`);
          return;
        }
        if (typeof segment.text !== 'string') {
          errors.push(`${segAt}: "text" must be a string`);
          return;
        }
        let chords = [];
        if (segment.chords !== undefined && segment.chords !== null) {
          if (!Array.isArray(segment.chords) || segment.chords.some((c) => typeof c !== 'string')) {
            errors.push(`${segAt}: "chords" must be an array of strings`);
            return;
          }
          chords = [...segment.chords];
        }
        segments.push({ ...safeCopy(clone(segment)), text: segment.text, chords });
      });
      lines.push(segments);
    });
    sections.push({ ...safeCopy(clone(section)), label, lines });
  });
  return sections;
}

/** Normalise one raw song; pushes problems into `errors`, returns song|null. */
function validateSong(raw, index, errors) {
  const where = `Song ${index + 1}${isPlainObject(raw) && typeof raw.title === 'string' && raw.title.trim() ? ` ("${raw.title.trim()}")` : ''}`;
  if (!isPlainObject(raw)) {
    errors.push(`${where}: song must be an object`);
    return null;
  }
  if (typeof raw.title !== 'string' || !raw.title.trim()) {
    errors.push(`${where}: "title" must be a non-empty string`);
    return null;
  }

  const status = raw.status === 'needs-review' ? 'needs-review' : 'ready';
  let reviewReasons = [];
  if (raw.reviewReasons !== undefined && raw.reviewReasons !== null) {
    if (!Array.isArray(raw.reviewReasons) || raw.reviewReasons.some((r) => typeof r !== 'string')) {
      errors.push(`${where}: "reviewReasons" must be an array of strings`);
    } else {
      reviewReasons = [...raw.reviewReasons];
    }
  }
  if (status === 'ready') reviewReasons = [];

  const sections = validateSections(raw.sections, where, errors);
  if (sections === null) return null;

  const song = {
    ...safeCopy(clone(raw)),
    title: raw.title.trim(),
    artist: optionalString(raw, 'artist', where, errors),
    language: optionalString(raw, 'language', where, errors),
    originalKey: optionalString(raw, 'originalKey', where, errors),
    sourceFile: optionalString(raw, 'sourceFile', where, errors),
    status,
    reviewReasons,
    sections,
  };
  // Keep a usable id (finite number or non-empty string) for matching;
  // drop anything else so planSongImport treats the song as new.
  const idOk =
    (typeof raw.id === 'number' && Number.isFinite(raw.id)) ||
    (typeof raw.id === 'string' && raw.id.trim() !== '');
  if (idOk) song.id = raw.id;
  else delete song.id;
  return song;
}

/**
 * Validate an imported songs file. Accepts:
 *   - an array of songs
 *   - { songs: [...] }
 *   - a full library { songs, playlists, ... } (only songs are read here;
 *     use validateBackupLibrary() for a whole-library restore)
 * Every song needs a non-empty string title and a sections array (which may
 * be empty — a title-only draft is fine) of lines of { text, chords[] }
 * segments. Defaults are normalised (status 'ready' unless 'needs-review',
 * reviewReasons cleared when ready, string fields default '').
 * The whole file is rejected if anything is malformed: { ok:false, songs:[],
 * errors:[...] } with the error list capped. An empty song list is valid
 * (ok:true, songs:[]) — the coordinator decides whether to warn.
 */
export function validateImportedSongs(data) {
  let rawSongs = null;
  if (Array.isArray(data)) rawSongs = data;
  else if (isPlainObject(data) && Array.isArray(data.songs)) rawSongs = data.songs;
  else {
    return {
      ok: false,
      songs: [],
      errors: ['File must be a list of songs, or an object with a "songs" list'],
    };
  }
  if (rawSongs.length > MAX_IMPORT_SONGS) {
    return {
      ok: false,
      songs: [],
      errors: [`Too many songs: ${rawSongs.length} (limit ${MAX_IMPORT_SONGS})`],
    };
  }
  const errors = [];
  const songs = [];
  rawSongs.forEach((raw, i) => {
    const song = validateSong(raw, i, errors);
    if (song) songs.push(song);
  });
  if (errors.length) return { ok: false, songs: [], errors: capErrors(errors) };
  return { ok: true, songs, errors: [] };
}

// ---------------------------------------------------------------------------
// Import planning / applying
// ---------------------------------------------------------------------------

/** The fields that decide whether a matched song actually changed.
 *  Metadata (createdAt, edited, normalizedTitle, ...) is ignored, so
 *  re-importing the same file reports "unchanged" instead of "update". */
function songContent(song) {
  return {
    title: typeof song.title === 'string' ? song.title.trim() : '',
    artist: song.artist || '',
    language: song.language || '',
    originalKey: song.originalKey || '',
    sourceFile: song.sourceFile || '',
    status: song.status === 'needs-review' ? 'needs-review' : 'ready',
    reviewReasons:
      song.status === 'needs-review' && Array.isArray(song.reviewReasons)
        ? song.reviewReasons
        : [],
    sections: Array.isArray(song.sections) ? song.sections : [],
  };
}

function nextNumericId(existingSongs, taken) {
  let max = 0;
  for (const song of existingSongs) {
    const n = typeof song?.id === 'number' ? song.id : Number(song?.id);
    if (Number.isFinite(n) && n > max) max = Math.floor(n);
  }
  let next = max + 1;
  while (taken.has(String(next))) next += 1;
  return next;
}

/**
 * Plan a merge of validated incoming songs into the existing library.
 * Pure: neither list is mutated.
 *
 * Matching: by id first (incoming id found in the library), else by
 * normalised title (see normalizeTitleForImport; first library song with
 * that title wins). Matched songs are updates — content is replaced
 * wholesale, the existing id is kept, so fields missing from the file
 * fall back to their normalised defaults (e.g. artist ''). Unmatched
 * songs are adds and always get a fresh numeric id (max existing + 1,
 * incrementing), so incoming ids can never collide with the library;
 * re-importing the same file then matches those songs by title.
 *
 * A matched song whose content is already identical counts as unchanged
 * and is not in `update`. Duplicate incoming songs — same id, same
 * normalised title, or two entries resolving to the same library song —
 * keep the first and skip the rest (listed in `skipped` with a reason),
 * except that two same-title entries id-matched to two different library
 * songs both update (the library legitimately holds duplicate titles).
 *
 * Returns { add, update: [{ existing, incoming }], unchanged, skipped,
 *           counts: { add, update, unchanged, skipped, total } }.
 * `add` songs already carry their new ids; `incoming` in an update
 * already carries the existing song's id.
 */
export function planSongImport(existingSongs, incomingSongs) {
  const existing = Array.isArray(existingSongs) ? existingSongs : [];
  const incoming = Array.isArray(incomingSongs) ? incomingSongs : [];

  const byId = new Map();
  const byTitle = new Map();
  for (const song of existing) {
    if (!isPlainObject(song)) continue;
    if (song.id !== undefined && song.id !== null && !byId.has(String(song.id))) {
      byId.set(String(song.id), song);
    }
    const key = normalizeTitleForImport(song.title);
    if (key && !byTitle.has(key)) byTitle.set(key, song);
  }

  const add = [];
  const update = [];
  const skipped = [];
  let unchanged = 0;

  const seenIncomingIds = new Set();
  const seenIncomingTitles = new Map(); // normalised title -> matched existing song|null
  const claimedExisting = new Set(); // library songs already targeted
  const takenIds = new Set(existing.map((s) => String(s?.id)));
  let nextId = nextNumericId(existing, takenIds);

  for (const raw of incoming) {
    if (!isPlainObject(raw) || typeof raw.title !== 'string' || !raw.title.trim()) {
      skipped.push({ song: raw, reason: 'invalid song (missing title)' });
      continue;
    }
    const titleKey = normalizeTitleForImport(raw.title);
    const hasId = raw.id !== undefined && raw.id !== null && String(raw.id) !== '';
    if (hasId && seenIncomingIds.has(String(raw.id))) {
      skipped.push({ song: raw, reason: `duplicate id ${raw.id} in file` });
      continue;
    }

    const idMatch = hasId ? byId.get(String(raw.id)) : undefined;
    const matched = idMatch || (titleKey ? byTitle.get(titleKey) : undefined);

    if (titleKey && seenIncomingTitles.has(titleKey)) {
      const firstMatched = seenIncomingTitles.get(titleKey);
      const distinctIdMatch = idMatch && firstMatched && idMatch !== firstMatched;
      if (!distinctIdMatch) {
        skipped.push({ song: raw, reason: 'duplicate title in file' });
        continue;
      }
    }
    if (matched && claimedExisting.has(matched)) {
      skipped.push({ song: raw, reason: 'another song in the file already updates this song' });
      continue;
    }

    if (hasId) seenIncomingIds.add(String(raw.id));
    if (titleKey && !seenIncomingTitles.has(titleKey)) {
      seenIncomingTitles.set(titleKey, matched || null);
    }

    if (!matched) {
      while (takenIds.has(String(nextId))) nextId += 1;
      const song = { ...safeCopy(clone(raw)), id: nextId };
      takenIds.add(String(nextId));
      nextId += 1;
      add.push(song);
      continue;
    }

    claimedExisting.add(matched);
    if (canonical(songContent(matched)) === canonical(songContent(raw))) {
      unchanged += 1;
      continue;
    }
    update.push({ existing: matched, incoming: { ...safeCopy(clone(raw)), id: matched.id } });
  }

  return {
    add,
    update,
    unchanged,
    skipped,
    counts: {
      add: add.length,
      update: update.length,
      unchanged,
      skipped: skipped.length,
      total: incoming.length,
    },
  };
}

/**
 * Apply a plan from planSongImport() to the live library. Updates mutate
 * the existing song objects in place (identity and library order are
 * preserved; content is replaced wholesale, id kept), adds are appended.
 * Ids are re-checked against the library as it stands now, in case it
 * changed between planning and applying. Returns { added, updated,
 * unchanged, skipped } counts. Caller marks dirty / saves.
 */
export function applySongImport(library, plan) {
  if (!isPlainObject(library)) throw new Error('applySongImport needs a library object');
  if (!Array.isArray(library.songs)) library.songs = [];
  const safePlan = isPlainObject(plan) ? plan : {};
  let added = 0;
  let updated = 0;

  for (const entry of Array.isArray(safePlan.update) ? safePlan.update : []) {
    if (!isPlainObject(entry) || !isPlainObject(entry.incoming)) continue;
    // Resolve against the current library (the planned reference may be
    // stale if the library was reloaded); fall back to the reference
    // itself only if it is still in the library.
    let target = library.songs.find(
      (s) => isPlainObject(s) && String(s.id) === String(entry.existing?.id),
    );
    if (!target && library.songs.includes(entry.existing)) target = entry.existing;
    if (!target) continue;
    const keepId = target.id;
    for (const key of Object.keys(target)) {
      if (key !== 'id') delete target[key];
    }
    Object.assign(target, safeCopy(clone(entry.incoming)));
    target.id = keepId;
    updated += 1;
  }

  const takenIds = new Set(library.songs.map((s) => String(s?.id)));
  for (const raw of Array.isArray(safePlan.add) ? safePlan.add : []) {
    if (!isPlainObject(raw)) continue;
    const song = safeCopy(clone(raw));
    if (song.id === undefined || song.id === null || takenIds.has(String(song.id))) {
      song.id = nextNumericId(library.songs, takenIds);
    }
    takenIds.add(String(song.id));
    library.songs.push(song);
    added += 1;
  }

  return {
    added,
    updated,
    unchanged: Number(safePlan.unchanged) || 0,
    skipped: Array.isArray(safePlan.skipped) ? safePlan.skipped.length : 0,
  };
}

// ---------------------------------------------------------------------------
// Whole-library restore validation
// ---------------------------------------------------------------------------

/**
 * Validate a full library backup for restore. Must be an object whose
 * songs pass validateImportedSongs(); playlists and duplicatesResolved,
 * when present, must be arrays (playlists of objects; duplicatesResolved
 * entries are coerced to strings, as app.js does). Duplicate song ids are
 * rejected; songs without an id are given fresh numeric ids so the
 * restored library is always internally consistent. Unknown top-level
 * fields are preserved. Returns { ok, library, errors } — on failure
 * library is null and nothing should be restored.
 */
export function validateBackupLibrary(data) {
  if (!isPlainObject(data)) {
    return { ok: false, library: null, errors: ['Backup must be a library object'] };
  }
  if (!Array.isArray(data.songs)) {
    return { ok: false, library: null, errors: ['Backup has no "songs" list'] };
  }
  const errors = [];

  if (data.playlists !== undefined && data.playlists !== null) {
    if (!Array.isArray(data.playlists)) {
      errors.push('"playlists" must be a list');
    } else {
      data.playlists.forEach((playlist, i) => {
        if (!isPlainObject(playlist)) {
          errors.push(`Playlist ${i + 1}: must be an object`);
          return;
        }
        for (const field of ['items', 'entries', 'songs']) {
          if (
            playlist[field] !== undefined &&
            playlist[field] !== null &&
            !Array.isArray(playlist[field])
          ) {
            errors.push(`Playlist ${i + 1}: "${field}" must be a list`);
          }
        }
      });
    }
  }
  if (
    data.duplicatesResolved !== undefined &&
    data.duplicatesResolved !== null &&
    !Array.isArray(data.duplicatesResolved)
  ) {
    errors.push('"duplicatesResolved" must be a list');
  }
  if (data.version !== undefined && data.version !== null && typeof data.version !== 'number') {
    errors.push('"version" must be a number');
  }

  const songsResult = validateImportedSongs(data);
  if (!songsResult.ok) errors.push(...songsResult.errors);
  if (errors.length) return { ok: false, library: null, errors: capErrors(errors) };

  const songs = songsResult.songs;
  const seenIds = new Set();
  for (const song of songs) {
    if (song.id === undefined) continue;
    if (seenIds.has(String(song.id))) {
      return {
        ok: false,
        library: null,
        errors: [`Duplicate song id ${song.id} in backup ("${song.title}")`],
      };
    }
    seenIds.add(String(song.id));
  }
  let nextId = nextNumericId(songs, seenIds);
  for (const song of songs) {
    if (song.id === undefined) {
      while (seenIds.has(String(nextId))) nextId += 1;
      song.id = nextId;
      seenIds.add(String(nextId));
      nextId += 1;
    }
  }

  return {
    ok: true,
    errors: [],
    library: {
      ...safeCopy(clone(data)),
      version: typeof data.version === 'number' ? data.version : 1,
      updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
      songs,
      playlists: Array.isArray(data.playlists) ? clone(data.playlists) : [],
      duplicatesResolved: Array.isArray(data.duplicatesResolved)
        ? data.duplicatesResolved.map(String)
        : [],
    },
  };
}

// ---------------------------------------------------------------------------
// Needs-review queue
// ---------------------------------------------------------------------------

/** Songs awaiting review, in library order. */
export function reviewQueueSongs(songs) {
  return (Array.isArray(songs) ? songs : []).filter(
    (song) => isPlainObject(song) && song.status === 'needs-review',
  );
}

/**
 * Where currentId sits in the review queue:
 * { queue, index, song, total, position } — index is the 0-based position
 * of currentId, or 0 when it is not in the queue (e.g. just ticked off);
 * index -1 / song null / position 0 when the queue is empty. position is
 * the 1-based "3 of 12" number.
 */
export function reviewQueueState(songs, currentId) {
  const queue = reviewQueueSongs(songs);
  if (!queue.length) return { queue, index: -1, song: null, total: 0, position: 0 };
  const found = queue.findIndex((song) => String(song.id) === String(currentId));
  const index = found === -1 ? 0 : found;
  return { queue, index, song: queue[index], total: queue.length, position: index + 1 };
}

/**
 * Index of the next/previous queue entry from currentId, or -1 at the
 * ends (clamped, never wraps) and when currentId is not in the queue.
 * direction: >0 next, <0 previous.
 */
export function nextReviewIndex(queue, currentId, direction) {
  const list = Array.isArray(queue) ? queue : [];
  const step = direction < 0 ? -1 : 1;
  const index = list.findIndex((song) => String(song?.id) === String(currentId));
  if (index === -1) return -1;
  const next = index + step;
  return next >= 0 && next < list.length ? next : -1;
}

/**
 * Id of the next/previous needs-review song from currentId, or null at
 * the ends (no wrap) / when currentId is not in the queue. Capture the
 * next id BEFORE ticking off the last reason or marking ready — once a
 * song leaves the queue there is no position to advance from.
 */
export function advanceReviewQueue(songs, currentId, direction) {
  const queue = reviewQueueSongs(songs);
  const index = nextReviewIndex(queue, currentId, direction);
  return index === -1 ? null : queue[index].id;
}

/**
 * Tick off one review reason. Mutates the song: removes the reason, and
 * when none are left the song becomes 'ready'. Returns
 * { removed, nowReady, remaining } — removed is the reason text, or null
 * for an out-of-range index (song untouched); nowReady is whether the
 * song is 'ready' after the call. Caller marks dirty / saves.
 */
export function tickOffReviewReason(song, reasonIndex) {
  if (!isPlainObject(song)) return { removed: null, nowReady: false, remaining: 0 };
  if (!Array.isArray(song.reviewReasons)) song.reviewReasons = [];
  const index = Number(reasonIndex);
  if (!Number.isInteger(index) || index < 0 || index >= song.reviewReasons.length) {
    return {
      removed: null,
      nowReady: song.status === 'ready',
      remaining: song.reviewReasons.length,
    };
  }
  const [removed] = song.reviewReasons.splice(index, 1);
  if (!song.reviewReasons.length) song.status = 'ready';
  return {
    removed,
    nowReady: song.status === 'ready',
    remaining: song.reviewReasons.length,
  };
}

/** Mark a song ready outright: clears reasons, sets status. Returns the
 *  song. Caller marks dirty / saves. */
export function markSongReady(song) {
  if (!isPlainObject(song)) return song;
  song.reviewReasons = [];
  song.status = 'ready';
  return song;
}
