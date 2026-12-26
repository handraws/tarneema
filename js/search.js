// Title-first fuzzy search with Arabic-aware normalisation, then a
// lyrics fallback. Pure functions, no DOM.

/**
 * Normalise for comparison:
 * - strip Arabic diacritics (tashkeel) and tatweel
 * - hamza forms أ إ آ ٱ -> ا, ؤ -> و, ئ -> ي
 * - ة -> ه, ى -> ي (very common typing variants)
 * - lowercase Latin, drop punctuation, collapse whitespace
 */
export function normalizeText(s) {
  if (!s) return '';
  return String(s)
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '') // diacritics + superscript alef + tatweel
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

function tokens(s) {
  return s ? s.split(' ').filter(Boolean) : [];
}

/** Levenshtein distance, bailing out above `max` (returns max+1). */
export function editDistance(a, b, max = 3) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

function fuzzyTokenMatch(queryTokens, titleTokens) {
  // Every query token must be within a small edit distance of some title token
  // (or a prefix of one, for half-typed words).
  return queryTokens.every((qt) => {
    const limit = qt.length <= 4 ? 1 : 2;
    return titleTokens.some(
      (tt) => tt.startsWith(qt) || qt.startsWith(tt) || editDistance(qt, tt, limit) <= limit,
    );
  });
}

// Cache normalised lyrics per song object so repeated searches stay cheap
// even with ~1,500 songs. Keyed by object identity; a reloaded library
// simply builds a fresh cache.
const lyricsCache = new WeakMap();

function songLines(song) {
  let cached = lyricsCache.get(song);
  if (cached) return cached;
  const lines = [];
  for (const section of song.sections || []) {
    for (const line of section.lines || []) {
      const text = (line || []).map((seg) => seg.text || '').join(' ').trim();
      if (text) lines.push({ text, norm: normalizeText(text) });
    }
  }
  lyricsCache.set(song, lines);
  return lines;
}

function lyricsSnippet(song, queryNorm, queryTokens) {
  for (const line of songLines(song)) {
    if (line.norm.includes(queryNorm) || queryTokens.every((t) => line.norm.includes(t))) {
      return line.text.length > 90 ? line.text.slice(0, 90).trimEnd() + '…' : line.text;
    }
  }
  return null;
}

/**
 * Search songs by title first:
 *   rank 0 exact title, 1 title starts with query, 2 title contains query,
 *   3 all query tokens appear in title, 4 fuzzy (edit distance) title,
 *   5 artist match, 6 lyrics match (labelled, with snippet).
 * Returns [{ song, rank, matchType: 'title'|'artist'|'lyrics', snippet? }]
 * sorted by rank, then title. Empty query returns every song in title order.
 */
export function searchSongs(songs, query) {
  const q = normalizeText(query);
  const byTitle = (a, b) => String(a.song.title || '').localeCompare(String(b.song.title || ''), 'ar');
  if (!q) {
    return songs.map((song) => ({ song, rank: 0, matchType: 'title' })).sort(byTitle);
  }
  const qTokens = tokens(q);
  const results = [];
  for (const song of songs) {
    const title = normalizeText(song.title);
    let rank = null;
    let matchType = 'title';
    let snippet;
    if (title === q) rank = 0;
    else if (title.startsWith(q)) rank = 1;
    else if (title.includes(q)) rank = 2;
    else if (qTokens.every((t) => title.includes(t))) rank = 3;
    else if (fuzzyTokenMatch(qTokens, tokens(title))) rank = 4;
    else if (song.artist && normalizeText(song.artist).includes(q)) {
      rank = 5;
      matchType = 'artist';
    } else {
      snippet = lyricsSnippet(song, q, qTokens);
      if (snippet) {
        rank = 6;
        matchType = 'lyrics';
      }
    }
    if (rank !== null) results.push({ song, rank, matchType, snippet });
  }
  return results.sort((a, b) => a.rank - b.rank || byTitle(a, b));
}
