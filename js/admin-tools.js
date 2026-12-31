// Needs-review queue helpers (pure logic, Node-testable).
// Admin Tools (backup/import/restore) removed 30 Dec 2026 at Andrew's request.

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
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
export function reviewQueueState(songs, currentId, skippedIds = []) {
  const all = reviewQueueSongs(songs);
  const skipped = new Set((skippedIds||[]).map(String));
  const queue = [...all.filter(x=>!skipped.has(String(x.id))), ...all.filter(x=>skipped.has(String(x.id)))];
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
export function advanceReviewQueue(songs, currentId, direction, skippedIds = []) {
  const queue = reviewQueueState(songs, currentId, skippedIds).queue;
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
