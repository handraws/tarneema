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

/**
 * Spoken form of a key for aria-labels: "F#m" -> "F sharp minor",
 * "Bb" -> "B flat major", "Am" -> "A minor", "C" -> "C major".
 * (Screen readers otherwise read F#m as "Fm".) Unknown input passes
 * through unchanged.
 */
export function spokenKey(key) {
  const m = String(key || '').trim().match(/^([A-Ga-g])(#|b)?(m|min|minor)?$/);
  if (!m) return String(key || '');
  const accidental = m[2] === '#' ? ' sharp' : m[2] === 'b' ? ' flat' : '';
  return `${m[1].toUpperCase()}${accidental} ${m[3] ? 'minor' : 'major'}`;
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

/**
 * Wrap a transpose offset into -6..+6 semitones (the range every
 * transpose control uses: +6 stepping up wraps to -5, -6 stepping down
 * wraps to +5). Non-finite / non-numeric input becomes 0; fractional
 * input truncates toward zero. 13 -> 1, -13 -> -1, 12 -> 0.
 */
export function normalizeTranspose(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  let t = Math.trunc(n) % 12;
  if (t > 6) t -= 12;
  if (t < -6) t += 12;
  return t;
}

/** Step a transpose by semitones, wrapped to -6..+6. */
export function stepTranspose(transpose, delta) {
  return normalizeTranspose(normalizeTranspose(transpose) + (Number(delta) || 0));
}

/**
 * Validate a transpose coming from a URL param / stored data.
 * Accepts only integer strings/numbers (wrapped to -6..+6); anything
 * else (abc, 2.5, null, '') returns `fallback` (itself normalised).
 */
export function parseTranspose(value, fallback = 0) {
  if (typeof value === 'number' && Number.isInteger(value)) return normalizeTranspose(value);
  if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) {
    return normalizeTranspose(Number(value.trim()));
  }
  return normalizeTranspose(fallback);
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

// ---------------------------------------------------------------------------
// Chord validation / normalisation for the editor.
//
// Grammar (root and slash-bass are A-G with an optional #/b):
//   quality:  m | min | minor | M | maj | dim | aug   (mmaj7 = m + maj)
//   then, in either order around the extension number: sus / sus2 / sus4
//   extension: 2 5 6 7 9 11 13 … (1-2 digits)
//   then optional addN and/or an alteration (#9, b5, b13 …)
// Case matters only for m vs M: "am" -> Am, "FM7" -> Fmaj7, "Fm7" stays
// Fm7. The word qualities (min/maj/dim/aug/sus/add) are case-insensitive.
// "N.C." (any casing, dots optional) is the one non-chord allowed.
// Every chord token in the shipped library (270 distinct) is accepted;
// FM7 is the only one whose spelling changes (to Fmaj7).
// ---------------------------------------------------------------------------

const CHORD_SUFFIX_RE = new RegExp(
  '^(?:' +
    '(m|[Mm][Ii][Nn](?:[Oo][Rr])?)([Mm][Aa][Jj]|M)?' + // minor, optionally minor-major
    '|([Mm][Aa][Jj]|M)' + // major (M / maj)
    '|([Dd][Ii][Mm]|[Aa][Uu][Gg])' + // dim / aug
    ')?' +
    '([Ss][Uu][Ss][24]?)?' + // sus before the number (sus4, sus7)
    '(\\d{1,2})?' + // extension number
    '([Ss][Uu][Ss][24])?' + // sus after the number (7sus4)
    '([Aa][Dd][Dd]\\d{1,2})?' + // add9, 6add11
    '([#b]\\d{1,2})?$', // alteration: #9, b5, b13
);

function normalizeChordPart(rootLetter, accidental, suffix) {
  const m = suffix.match(CHORD_SUFFIX_RE);
  if (!m) return null;
  const [, minor, minorMaj, major, dimAug, susBefore, num, susAfter, add, alteration] = m;
  let quality = '';
  if (minor) quality = 'm' + (minorMaj ? 'maj' : '');
  else if (major) quality = 'maj';
  else if (dimAug) quality = dimAug.toLowerCase();
  const sus = (s) => (s ? s.toLowerCase() : '');
  return (
    rootLetter.toUpperCase() +
    (accidental || '') +
    quality +
    sus(susBefore) +
    (num || '') +
    sus(susAfter) +
    (add ? add.toLowerCase() : '') +
    (alteration || '')
  );
}

/**
 * Canonical chord symbol, or null if the input is not a chord we accept.
 * "am" -> "Am", "g/b" -> "G/B", "FM7" -> "Fmaj7", "n.c" -> "N.C.",
 * "XYZ!!" / "H7" / "Axyz" -> null.
 */
export function normalizeChord(input) {
  if (typeof input !== 'string') return null;
  const raw = input.trim().replace(/♯/g, '#').replace(/♭/g, 'b');
  if (!raw) return null;
  if (/^n\.?c\.?$/i.test(raw)) return 'N.C.';
  // Allow a parenthesised alteration: A7(#9) -> A7#9.
  const cleaned = raw.replace(/\(([#b]\d{1,2})\)/, '$1');
  const m = cleaned.match(/^([A-Ga-g])(#|b)?([^/]*)(?:\/([A-Ga-g])(#|b)?)?$/);
  if (!m) return null;
  const main = normalizeChordPart(m[1], m[2], m[3] || '');
  if (!main) return null;
  if (!m[4]) return main;
  return `${main}/${m[4].toUpperCase()}${m[5] || ''}`;
}

/** True if the editor should accept this chord input. */
export function isValidChord(input) {
  return normalizeChord(input) !== null;
}
