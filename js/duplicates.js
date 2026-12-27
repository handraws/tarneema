// Tarneema — admin-only Duplicates review screen.
//
// Groups come from data/duplicates.json (generated from the 2026-12-27
// chord-order audit: 55 groups / 127 songs). The screen is only routed
// and only linked from the sidebar when admin is unlocked; public
// viewers never see it.
//
// Decisions sync through the library object itself:
//   - "Keep both" adds the group key to library.duplicatesResolved,
//     which rides along in the normal GitHub save (like Done editing).
//   - "Keep this one" deletes the other copy/copies from
//     library.songs and remaps playlist entries loser -> keeper.
// Both mark dirty and save immediately (queued offline, Save stays for
// retry on failure — same semantics as Done editing). No toasts.
//
// Undo is session-only: the last action (deleted song snapshots,
// playlist remaps, resolved key) can be reversed from the top of the
// screen; undoing after a save simply syncs the reversal as a new save.

import { h, confirmDialog } from './ui.js';
import { songDirection } from './render.js';
import { normalizeTranspose, semitonesBetween } from './music.js';

const sameId = (a, b) => String(a) === String(b);

/** Stable key for a group: its member ids, sorted. */
export function duplicateGroupKey(members) {
  return [...(members || [])].map(String).sort((a, b) => Number(a) - Number(b) || a.localeCompare(b)).join('-');
}

// High confidence first; Andrew's earlier keep-both ("decided") groups
// last — shown with a badge so he can re-decide, not hidden.
const CONFIDENCE_RANK = { high: 0, medium: 1, low: 2, decided: 3 };
export const confidenceRank = (c) => CONFIDENCE_RANK[c] ?? 2;

export function songStats(song) {
  let lines = 0;
  let chords = 0;
  for (const section of song?.sections || []) {
    for (const line of section.lines || []) {
      lines += 1;
      for (const segment of line || []) chords += (segment.chords || []).length;
    }
  }
  return { sections: (song?.sections || []).length, lines, chords };
}

/** First n lyric lines as plain text (segments joined in sung order). */
export function firstLyricLines(song, n = 3) {
  const out = [];
  for (const section of song?.sections || []) {
    for (const line of section.lines || []) {
      const text = (line || []).map((s) => s.text || '').join(' ').replace(/\s+/g, ' ').trim();
      if (text) out.push(text);
      if (out.length >= n) return out;
    }
  }
  return out;
}

/**
 * Groups still needing a decision: not in duplicatesResolved, and at
 * least two member songs still in the library (a group whose copies
 * were deleted elsewhere resolves itself). Members missing from the
 * library are trimmed. Sorted high -> medium -> low -> decided, then
 * strongest lyric similarity first.
 */
export function visibleDuplicateGroups(groups, songs, resolvedKeys) {
  const resolved = new Set((resolvedKeys || []).map(String));
  const byId = new Map((songs || []).map((s) => [String(s.id), s]));
  const out = [];
  for (const group of groups || []) {
    const key = group.key || duplicateGroupKey(group.members);
    if (resolved.has(key)) continue;
    const existing = (group.members || []).filter((id) => byId.has(String(id)));
    if (existing.length < 2) continue;
    out.push({
      ...group,
      key,
      members: existing,
      songs: existing.map((id) => byId.get(String(id))),
    });
  }
  out.sort(
    (a, b) =>
      confidenceRank(a.confidence) - confidenceRank(b.confidence) ||
      (b.maxJaccard ?? 0) - (a.maxJaccard ?? 0) ||
      (b.maxContainment ?? 0) - (a.maxContainment ?? 0),
  );
  return out;
}

/** Record a resolved group key on the library (synced on save). */
export function resolveDuplicateGroup(library, key) {
  if (!Array.isArray(library.duplicatesResolved)) library.duplicatesResolved = [];
  if (!library.duplicatesResolved.map(String).includes(String(key))) {
    library.duplicatesResolved.push(key);
    return true;
  }
  return false;
}

export function unresolveDuplicateGroup(library, key) {
  if (!Array.isArray(library.duplicatesResolved)) return false;
  const before = library.duplicatesResolved.length;
  library.duplicatesResolved = library.duplicatesResolved.filter((k) => String(k) !== String(key));
  return library.duplicatesResolved.length !== before;
}

/**
 * Remap playlist entries pointing at a deleted song to the keeper.
 * If the keeper is already in that playlist, the loser entry is
 * dropped (keeper keeps its position/key). Otherwise the entry's
 * songId becomes the keeper and its transpose is adjusted by
 * transposeAdjust so the playing key stays the same. Notes untouched.
 * Mutates playlists; returns undo records.
 */
export function remapPlaylists(playlists, deletedId, keeperId, transposeAdjust = 0) {
  const remaps = [];
  for (const playlist of playlists || []) {
    if (!Array.isArray(playlist.items)) continue;
    const hasKeeper = playlist.items.some(
      (item) => item && item.type !== 'note' && sameId(item.songId, keeperId),
    );
    for (let i = playlist.items.length - 1; i >= 0; i -= 1) {
      const item = playlist.items[i];
      if (!item || item.type === 'note' || !sameId(item.songId, deletedId)) continue;
      if (hasKeeper) {
        remaps.push({ playlistId: playlist.id, index: i, action: 'dropped', item: { ...item } });
        playlist.items.splice(i, 1);
      } else {
        remaps.push({ playlistId: playlist.id, index: i, action: 'replaced', item: { ...item } });
        item.songId = keeperId;
        item.transpose = normalizeTranspose((item.transpose || 0) + transposeAdjust);
      }
    }
  }
  return remaps;
}

/** Reverse remapPlaylists records (best effort, index-based). */
export function undoRemaps(playlists, remaps) {
  // Reverse order so dropped entries reinsert at their original index.
  for (const remap of [...(remaps || [])].reverse()) {
    const playlist = (playlists || []).find((p) => sameId(p.id, remap.playlistId));
    if (!playlist || !Array.isArray(playlist.items)) continue;
    if (remap.action === 'dropped') {
      playlist.items.splice(Math.min(remap.index, playlist.items.length), 0, { ...remap.item });
    } else if (playlist.items[remap.index]) {
      playlist.items[remap.index] = { ...remap.item };
    }
  }
}

/**
 * Delete deleteIds from the library, remapping playlists to keeperId
 * (local playlists + the legacy shared list in the library object).
 * Marks the group resolved when resolveKey is given. Returns an undo
 * record with full song snapshots.
 */
export function applyDeleteCopies({ library, localPlaylists, keeperId, deleteIds, resolveKey = null }) {
  const keeper = library.songs.find((s) => sameId(s.id, keeperId));
  const deleted = [];
  const remaps = [];
  for (const deleteId of deleteIds) {
    const index = library.songs.findIndex((s) => sameId(s.id, deleteId));
    if (index < 0) continue;
    const [song] = library.songs.splice(index, 1);
    deleted.push({ song, index });
    if (keeper) {
      // Keep the playlist playing key identical after the swap.
      const adjust = semitonesBetween(keeper.originalKey || '', song.originalKey || '');
      for (const [scope, playlists] of [['local', localPlaylists], ['library', library.playlists]]) {
        for (const remap of remapPlaylists(playlists, deleteId, keeperId, adjust)) {
          remaps.push({ scope, ...remap });
        }
      }
    }
  }
  const resolvedAdded = resolveKey ? resolveDuplicateGroup(library, resolveKey) : false;
  return { type: 'delete', deleted, remaps, resolvedKey: resolvedAdded ? resolveKey : null };
}

/** Reverse an applyDeleteCopies / keep-both record. */
export function undoDuplicateAction({ library, localPlaylists, record }) {
  if (!record) return;
  if (record.type === 'keep-both') {
    unresolveDuplicateGroup(library, record.resolvedKey);
    return;
  }
  // Restore songs at their original positions (ascending index order).
  for (const { song, index } of [...record.deleted].sort((a, b) => a.index - b.index)) {
    if (!library.songs.some((s) => sameId(s.id, song.id))) {
      library.songs.splice(Math.min(index, library.songs.length), 0, song);
    }
  }
  undoRemaps(localPlaylists, record.remaps.filter((r) => r.scope === 'local'));
  undoRemaps(library.playlists, record.remaps.filter((r) => r.scope === 'library'));
  if (record.resolvedKey) unresolveDuplicateGroup(library, record.resolvedKey);
}

// ---------------------------------------------------------------------------
// Screen
// ---------------------------------------------------------------------------

// Session undo stack + scroll position when opening a full song.
const undoStack = [];
let savedScrollY = null;

const CONFIDENCE_LABEL = {
  high: 'Likely duplicate',
  medium: 'Possible duplicate',
  low: 'Similar title',
  decided: 'Previously: keep both',
};
const SOURCE_LABEL = {
  'my-chords': 'My Chords (yours)',
  'white-taranim': 'White sheet (taranimarabia)',
  black: 'Black sheet',
  other: 'Other sheet',
  unknown: 'Unknown source',
};

function compareCard(group, song, ctx, { onKeep, onDeleteThis }) {
  const stats = songStats(song);
  const dir = songDirection(song);
  const recommended = sameId(group.recommendedKeepId, song.id);
  const sourceClass = group.sourceClassById?.[String(song.id)] || '';
  const meta = [
    song.originalKey ? `Key ${song.originalKey}` : 'No key',
    `${stats.sections} sections`,
    `${stats.lines} lines`,
    `${stats.chords} chords`,
    song.status === 'needs-review' ? 'Needs review' : 'Ready',
  ].join(' · ');
  return h(
    'div',
    { class: `dup-card${recommended ? ' dup-card-recommended' : ''}` },
    recommended ? h('span', { class: 'badge badge-recommended' }, '★ Recommended keeper') : null,
    h(
      'a',
      {
        class: 'dup-card-title',
        href: `#/song/${encodeURIComponent(song.id)}`,
        dir: 'auto',
        onclick: () => { savedScrollY = window.scrollY; },
        'aria-label': `Open full song: ${song.title || '(untitled)'}`,
      },
      song.title || '(untitled)',
    ),
    h('p', { class: 'dup-card-meta' }, meta),
    sourceClass || song.sourceFile
      ? h('p', { class: 'dup-card-source' },
          [SOURCE_LABEL[sourceClass] || sourceClass, song.sourceFile].filter(Boolean).join(' — '))
      : null,
    h(
      'div',
      { class: 'dup-card-preview', dir, lang: dir === 'rtl' ? 'ar' : 'en' },
      firstLyricLines(song, 3).map((line) => h('p', {}, line)),
    ),
    h(
      'div',
      { class: 'dup-card-actions' },
      h('button', { type: 'button', class: 'btn btn-small btn-primary', onclick: onKeep },
        group.members.length > 2 ? 'Keep this, delete others' : 'Keep this one'),
      group.members.length > 2
        ? h('button', { type: 'button', class: 'btn btn-small btn-danger-text', onclick: onDeleteThis },
            'Delete this copy only')
        : null,
    ),
  );
}

/**
 * Duplicates review view. ctx: { library, localPlaylists,
 * persistLocalPlaylists, markDirty, saveNow, rerender, groups,
 * groupsLoaded } — groups is the raw data/duplicates.json list.
 */
export function duplicatesView(ctx) {
  const { library } = ctx;
  const wrap = h('div', { class: 'view duplicates-view' });
  wrap.append(h('h1', { class: 'view-title' }, 'Duplicates'));

  if (!ctx.groupsLoaded) {
    wrap.append(h('p', { class: 'empty-note' }, 'Loading duplicate groups…'));
    return wrap;
  }

  const visible = visibleDuplicateGroups(ctx.groups, library.songs, library.duplicatesResolved);
  wrap.append(
    h('p', { class: 'result-count', 'aria-live': 'polite' },
      visible.length
        ? `${visible.length} group${visible.length === 1 ? '' : 's'} left to review`
        : 'All duplicate groups reviewed 🎉'),
  );

  if (undoStack.length) {
    const last = undoStack[undoStack.length - 1];
    wrap.append(
      h('div', { class: 'dup-undo-bar' },
        h('span', {}, last.label),
        h('button', {
          type: 'button',
          class: 'btn btn-small',
          onclick: async () => {
            undoStack.pop();
            undoDuplicateAction({ library, localPlaylists: ctx.localPlaylists, record: last.record });
            await ctx.persistLocalPlaylists();
            ctx.markDirty({
              op: 'duplicates-resolve',
              payload: last.record.type === 'keep-both'
                ? { deleteIds: [], unresolveKey: last.record.resolvedKey }
                : {
                    deleteIds: [],
                    restoreSongs: (last.record.deleted || []).map(({ song, index }) => ({
                      song: JSON.parse(JSON.stringify(song)), index,
                    })),
                    unresolveKey: last.record.resolvedKey || undefined,
                  },
            });
            ctx.saveNow();
            ctx.rerender();
          },
        }, '↩ Undo'),
      ),
    );
  }

  const finish = async (record, label, opEntry = null) => {
    undoStack.push({ record, label });
    await ctx.persistLocalPlaylists();
    ctx.markDirty(opEntry);
    ctx.saveNow(); // sync immediately, like Done editing
    ctx.rerender();
  };

  const decidedPairWarning = (group, deleteIds) => {
    for (const pair of group.decidedKeepBothPairs || []) {
      if (pair.some((id) => deleteIds.some((d) => sameId(d, id)))) {
        return ' Note: you previously decided to keep both copies of one pair in this group — this reverses that.';
      }
    }
    return '';
  };

  const confirmDelete = async (group, keeper, losers) => {
    const names = losers.map((s) => `«${s.title || '(untitled)'}»`).join(', ');
    const playlistRefs = (ctx.localPlaylists || []).filter((p) =>
      (p.items || []).some((item) => item && item.type !== 'note' &&
        losers.some((s) => sameId(s.id, item.songId)))).length;
    return confirmDialog({
      title: losers.length > 1 ? 'Delete these copies?' : 'Delete this copy?',
      message:
        `Keep «${keeper.title || '(untitled)'}» and delete ${names} from the library?` +
        (playlistRefs
          ? ` Playlist entries on this device pointing at the deleted ${losers.length > 1 ? 'copies' : 'copy'} will switch to the keeper.`
          : '') +
        decidedPairWarning(group, losers.map((s) => s.id)) +
        ' You can undo straight after.',
      confirmLabel: 'Delete',
      cancelLabel: 'Cancel',
      danger: true,
    });
  };

  for (const group of visible) {
    const previouslyKeepBoth =
      group.confidence === 'decided' || (group.decidedKeepBothPairs || []).length > 0;
    const section = h('section', { class: 'dup-group' });
    section.append(
      h('div', { class: 'dup-group-head' },
        h('span', { class: `badge badge-confidence-${group.confidence}` },
          CONFIDENCE_LABEL[group.confidence] || group.confidence),
        previouslyKeepBoth && group.confidence !== 'decided'
          ? h('span', { class: 'badge badge-decided' }, 'Contains a keep-both pair')
          : null,
        group.maxJaccard != null
          ? h('span', { class: 'dup-group-sim' },
              `${Math.round(group.maxJaccard * 100)}% same lyrics`)
          : null,
      ),
    );
    for (const warning of group.warnings || []) {
      section.append(h('p', { class: 'dup-group-warning' }, `⚠ ${warning}`));
    }

    const cards = h('div', { class: 'dup-cards' });
    for (const song of group.songs) {
      cards.append(
        compareCard(group, song, ctx, {
          onKeep: async () => {
            const losers = group.songs.filter((s) => !sameId(s.id, song.id));
            if (!(await confirmDelete(group, song, losers))) return;
            const record = applyDeleteCopies({
              library,
              localPlaylists: ctx.localPlaylists,
              keeperId: song.id,
              deleteIds: losers.map((s) => s.id),
              resolveKey: group.key,
            });
            await finish(record,
              `Kept «${song.title || '(untitled)'}», deleted ${losers.length} cop${losers.length === 1 ? 'y' : 'ies'}.`,
              { op: 'duplicates-resolve', payload: { deleteIds: losers.map((x) => x.id), resolvedKey: group.key } });
          },
          onDeleteThis: async () => {
            // Delete just this copy; the rest of the group stays queued.
            const keeper = group.songs.find((s) => sameId(s.id, group.recommendedKeepId) && !sameId(s.id, song.id))
              || group.songs.find((s) => !sameId(s.id, song.id));
            if (!(await confirmDelete(group, keeper, [song]))) return;
            const record = applyDeleteCopies({
              library,
              localPlaylists: ctx.localPlaylists,
              keeperId: keeper.id,
              deleteIds: [song.id],
            });
            await finish(record, `Deleted «${song.title || '(untitled)'}».`,
              { op: 'duplicates-resolve', payload: { deleteIds: [song.id] } });
          },
        }),
      );
    }
    section.append(cards);
    section.append(
      h('div', { class: 'dup-group-actions' },
        h('button', {
          type: 'button',
          class: 'btn btn-small',
          onclick: async () => {
            resolveDuplicateGroup(library, group.key);
            await finish(
              { type: 'keep-both', resolvedKey: group.key },
              `Keeping ${group.members.length === 2 ? 'both' : `all ${group.members.length}`} copies.`,
              { op: 'duplicates-resolve', payload: { deleteIds: [], resolvedKey: group.key } },
            );
          },
        }, group.members.length === 2 ? 'Keep both' : `Keep all ${group.members.length}`),
      ),
    );
    wrap.append(section);
  }

  if (savedScrollY != null) {
    const y = savedScrollY;
    savedScrollY = null;
    requestAnimationFrame(() => window.scrollTo(0, y));
  }
  return wrap;
}
