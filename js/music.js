// Chord / key theory: parsing, transposition, key lists. No DOM here.

const SHARPS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLATS = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const NOTE_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

// Keys offered in pickers, in a musician-friendly order (circle-ish, easy first
// within each group is not attempted — plain chromatic order, common spellings).
export const MAJOR_KEYS = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
export const MINOR_KEYS = ['Cm', 'C#m', 'Dm', 'Ebm', 'Em', 'Fm', 'F#m', 'Gm', 'G#m', 'Am', 'Bbm', 'Bm'];
export const ALL_KEYS = [...MAJOR_KEYS, ...MINOR_KEYS];

// Keys whose chord spellings conventionally use flats.
const FLAT_KEYS = new Set(['F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb', 'Dm', 'Gm', 'Cm', 'Fm', 'Bbm', 'Ebm']);

/** Parse "Am", "F#m", "Bb", "G" -> { pc, minor } or null. */
export function parseKey(key) {
  if (!key || typeof key !== 'string') return null;
  const m = key.trim().match(/^([A-Ga-g])(#|b)?(m|min|minor)?$/);
  if (!m) return null;
  let pc = NOTE_PC[m[1].toUpperCase()];
  if (m[2] === '#') pc += 1;
  if (m[2] === 'b') pc -= 1;
  return { pc: ((pc % 12) + 12) % 12, minor: !!m[3] };
}

export function isFlatKey(key) {
  return FLAT_KEYS.has(key);
}

/** Canonical spelling of a key, e.g. "a#" minor -> "Bbm", "db" -> "Db". */
export function normalizeKey(key) {
  const p = parseKey(key);
  if (!p) return key || '';
  const table = p.minor ? MINOR_KEYS : MAJOR_KEYS;
  // MAJOR_KEYS/MINOR_KEYS are listed chromatically starting at C, so pc indexes directly.
  return table[p.pc];
}

/** Transpose a key name by semitones, keeping major/minor. */
export function transposeKey(key, semitones) {
  const p = parseKey(key);
  if (!p) return key || '';
  const table = p.minor ? MINOR_KEYS : MAJOR_KEYS;
  return table[(((p.pc + semitones) % 12) + 12) % 12];
}

/** Semitones from one key to another (shortest signed distance, -6..+6). */
export function semitonesBetween(fromKey, toKey) {
  const a = parseKey(fromKey);
  const b = parseKey(toKey);
  if (!a || !b) return 0;
  let d = ((b.pc - a.pc) % 12 + 12) % 12;
  if (d > 6) d -= 12;
  return d;
}

const CHORD_RE = /^([A-G])(#|b)?([^/]*?)(?:\/([A-G])(#|b)?)?$/;

function pcOf(letter, accidental) {
  let pc = NOTE_PC[letter];
  if (accidental === '#') pc += 1;
  if (accidental === 'b') pc -= 1;
  return ((pc % 12) + 12) % 12;
}

/**
 * Transpose one chord symbol ("Am7", "G/B", "D/F#", "Bb/D", "Asus4").
 * Non-chords ("N.C.", "x", "") pass through unchanged.
 * preferFlats chooses Db-style spellings over C#-style.
 */
export function transposeChord(chord, semitones, preferFlats = false) {
  if (!chord || typeof chord !== 'string') return chord;
  const trimmed = chord.trim();
  if (!semitones) return trimmed;
  const m = trimmed.match(CHORD_RE);
  if (!m) return trimmed;
  const table = preferFlats ? FLATS : SHARPS;
  const root = table[(((pcOf(m[1], m[2]) + semitones) % 12) + 12) % 12];
  let out = root + (m[3] || '');
  if (m[4]) {
    out += '/' + table[(((pcOf(m[4], m[5]) + semitones) % 12) + 12) % 12];
  }
  return out;
}

/** True if the string looks like a chord symbol we can transpose. */
export function looksLikeChord(chord) {
  return typeof chord === 'string' && CHORD_RE.test(chord.trim());
}
