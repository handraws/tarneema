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

/**
 * Fuzzy title match score, or null when it does not match. Every query
 * token must be within a small edit distance of some title token (or a
 * prefix of one, for half-typed words). The score is the summed best
 * edit distance per query token — lower is a closer typo match — so
 * rank-4 results can sort closest-first instead of alphabetically
 * (e.g. صالحح ranks صالح, distance 1, ahead of longer titles that also
 * contain صالح). Prefix matches are capped at the limit so a half-typed
 * long word is not penalised for its missing tail.
 */
export function fuzzyTitleScore(queryTokens, titleTokens) {
  let total = 0;
  for (const qt of queryTokens) {
    const limit = qt.length <= 4 ? 1 : 2;
    let best = Infinity;
    for (const tt of titleTokens) {
      if (tt.startsWith(qt) || qt.startsWith(tt)) {
        best = Math.min(best, Math.min(editDistance(qt, tt, 10), limit));
      } else {
        const d = editDistance(qt, tt, limit);
        if (d <= limit) best = Math.min(best, d);
      }
    }
    if (best === Infinity) return null;
    total += best;
  }
  return total;
}

// Cache normalised lyrics per song object so repeated searches stay cheap
// even with ~1,500 songs. Keyed by object identity; a reloaded library
// simply builds a fresh cache.
const lyricsCache = new WeakMap();

function songLyrics(song) {
  // Editor commits mutate the song in place, so identity alone
  // goes stale: fingerprint by section/line counts + title.
  const fingerprint = `${song.title || ''}|${(song.sections || [])
    .map((sec) => (sec.lines || []).length).join(',')}|${
    (song.sections || []).reduce((n, sec) => n + (sec.lines || [])
      .reduce((m, line) => m + (line || []).reduce(
        (k, seg) => k + String(seg.text || '').length, 0), 0), 0)}`;
  let cached = lyricsCache.get(song);
  if (cached && cached.fingerprint === fingerprint) return cached;
  const lines = [];
  for (const section of song.sections || []) {
    for (const line of section.lines || []) {
      const text = (line || []).map((seg) => seg.text || '').join(' ').trim();
      if (text) lines.push({ text, norm: normalizeText(text) });
    }
  }
  // Whole-song lyric tokens, so a multi-word query whose words are split
  // across lines ("Lord" / "I lift Your name…") still matches.
  const tokenSet = new Set(lines.flatMap((line) => tokens(line.norm)));
  cached = { lines, tokenSet, fingerprint };
  lyricsCache.set(song, cached);
  return cached;
}

const trimSnippet = (text) => (text.length > 90 ? text.slice(0, 90).trimEnd() + '…' : text);

function lyricsSnippet(song, queryNorm, queryTokens) {
  const { lines, tokenSet } = songLyrics(song);
  for (const line of lines) {
    if (line.norm.includes(queryNorm) || queryTokens.every((t) => line.norm.includes(t))) {
      return trimSnippet(line.text);
    }
  }
  // Multi-word fallback: every query token appears somewhere in the
  // lyrics (exact token, or a half-typed prefix of one). Token-level —
  // not substring — so a one-letter word like "I" in "Lord I Lift"
  // cannot match every song containing the letter i.
  const tokenMatches = (qt) => {
    if (tokenSet.has(qt)) return true;
    for (const tt of tokenSet) if (tt.startsWith(qt)) return true;
    return false;
  };
  if (!queryTokens.every(tokenMatches)) return null;
  // Snippet: the line containing the most query tokens (first such line).
  let best = null;
  let bestCount = -1;
  for (const line of lines) {
    const lineTokens = new Set(tokens(line.norm));
    const count = queryTokens.filter(
      (qt) => lineTokens.has(qt) || [...lineTokens].some((tt) => tt.startsWith(qt)),
    ).length;
    if (count > bestCount) {
      best = line;
      bestCount = count;
    }
  }
  return best ? trimSnippet(best.text) : null;
}

/**
 * Search songs by title first:
 *   rank 0 exact title, 1 title starts with query, 2 title contains query,
 *   3 all query tokens appear in title, 4 fuzzy (edit distance) title,
 *   5 lyrics match (labelled, with snippet).
 * Returns [{ song, rank, matchType: 'title'|'lyrics', snippet? }]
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
    let fuzzyScore;
    if (title === q) rank = 0;
    else if (title.startsWith(q)) rank = 1;
    else if (title.includes(q)) rank = 2;
    // Multi-word: every query word appears in the title, in any order
    // ("Lord Lift" finds "Lord I Lift Your Name on High"). Deliberately
    // substring-only: a title word that is merely a prefix of the query
    // word (صالح for صالحح) is a typo, and belongs in the fuzzy rank
    // below where edit-distance ordering puts the closest title first.
    else if (qTokens.every((t) => title.includes(t))) rank = 3;
    else {
      fuzzyScore = fuzzyTitleScore(qTokens, tokens(title));
      if (fuzzyScore !== null) rank = 4;
      else {
        snippet = lyricsSnippet(song, q, qTokens);
        if (snippet) {
          rank = 5;
          matchType = 'lyrics';
        }
      }
    }
    if (rank !== null) {
      results.push({ song, rank, matchType, snippet, fuzzyScore, titleLength: title.length });
    }
  }
  // Exact/partial/lyrics ranks keep their alphabetical order; only the
  // fuzzy rank re-sorts, by edit distance then shorter title, so the
  // song the typo most likely meant comes first.
  return results.sort(
    (a, b) =>
      a.rank - b.rank ||
      (a.rank === 4
        ? a.fuzzyScore - b.fuzzyScore || a.titleLength - b.titleLength
        : 0) ||
      byTitle(a, b),
  );
}
