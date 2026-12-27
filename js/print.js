// Printing: build clean, light, paper-ready DOM for one song or a whole
// playlist, park it in a #print-root that only exists for the print job,
// and let css/print.css hide the app chrome under @media print.
//
// Importing this module is safe outside a browser (Node/tests): nothing
// touches document/window at module scope, and printNodes() no-ops
// (returns false) when there is no DOM to print from.

import { h } from './ui.js';
import { renderSections, songDirection, currentKeyOf } from './render.js';
import { normalizeTranspose } from './music.js';

/**
 * One song as a printable sheet:
 *   <article class="print-song" dir="rtl|ltr" lang="ar|en">
 *     <header> title (+ optional number) and a key line </header>
 *     …renderSections output…
 *   </article>
 * The key line reads "Key: Am", or "Key: Bm (original Am)" when the song
 * is transposed away from its original key. It is omitted entirely in
 * lyrics-only mode (showChords: false), where a key is meaningless.
 */
export function buildPrintSong(song, { transpose = 0, showChords = true, number = null } = {}) {
  const safeSong = song && typeof song === 'object' ? song : {};
  const t = normalizeTranspose(transpose);
  const dir = songDirection(safeSong);

  const title = h('h1', { class: 'print-song-title' });
  if (number !== null && number !== undefined && number !== '') {
    title.append(
      h('span', { class: 'print-song-number', dir: 'ltr' }, `${number}.`),
      ' ',
    );
  }
  title.append(String(safeSong.title || '(untitled song)'));

  const header = h('header', { class: 'print-song-header' }, title);
  if (showChords) {
    const key = currentKeyOf(safeSong, t);
    const originalKey = safeSong.originalKey || 'C';
    header.append(
      h(
        'p',
        { class: 'print-song-key', dir: 'ltr' },
        t ? `Key: ${key} (original ${originalKey})` : `Key: ${key}`,
      ),
    );
  }

  return h(
    'article',
    { class: 'print-song', dir, lang: dir === 'rtl' ? 'ar' : 'en' },
    header,
    renderSections(safeSong, { transpose: t, showChords }),
  );
}

/** Resolve a song id through a Map, a lookup function, or a plain object. */
function lookupSong(songsById, songId) {
  if (!songsById || songId === null || songId === undefined) return null;
  if (typeof songsById === 'function') return songsById(songId) || null;
  if (typeof songsById.get === 'function') {
    return songsById.get(songId) || songsById.get(String(songId)) || null;
  }
  return songsById[songId] || songsById[String(songId)] || null;
}

function playlistItems(playlist) {
  if (!playlist || typeof playlist !== 'object') return [];
  if (Array.isArray(playlist.items)) return playlist.items;
  // Export shape fallback: { entries|songs: [{ songId, position, … }] }.
  const raw = playlist.entries || playlist.songs;
  if (!Array.isArray(raw)) return [];
  return [...raw].sort((a, b) => (a?.position ?? 0) - (b?.position ?? 0));
}

/**
 * A whole playlist as printable sheets: a cover header (name + song
 * count), then every item in order — notes as .print-note blocks, songs
 * numbered in print order with their per-item transpose applied. Items
 * whose song no longer exists are skipped silently (and don't count
 * toward the cover total or the numbering). Every song after the first
 * carries .print-page-break so it starts on a fresh page.
 */
export function buildPrintPlaylist(playlist, songsById, { showChords = true } = {}) {
  const items = playlistItems(playlist);

  // Resolve first so the cover count and numbering only cover songs
  // that will actually print.
  const resolved = [];
  let songCount = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'note') {
      const text = String(item.text ?? '').trim();
      if (text) resolved.push({ kind: 'note', text });
      continue;
    }
    const song = lookupSong(songsById, item.songId);
    if (!song) continue; // missing song: skip
    songCount += 1;
    resolved.push({
      kind: 'song',
      song,
      transpose: normalizeTranspose(item.transpose ?? item.transposeOffset ?? 0),
      number: songCount,
    });
  }

  const root = h(
    'div',
    { class: 'print-playlist' },
    h(
      'header',
      { class: 'print-playlist-cover' },
      h(
        'h1',
        { class: 'print-playlist-title', dir: 'auto' },
        String(playlist?.name || '(untitled playlist)'),
      ),
      h(
        'p',
        { class: 'print-playlist-count' },
        `${songCount} song${songCount === 1 ? '' : 's'}`,
      ),
    ),
  );

  let songsPrinted = 0;
  for (const entry of resolved) {
    if (entry.kind === 'note') {
      root.append(h('div', { class: 'print-note', dir: 'auto' }, entry.text));
      continue;
    }
    const node = buildPrintSong(entry.song, {
      transpose: entry.transpose,
      showChords,
      number: entry.number,
    });
    if (songsPrinted > 0) node.classList.add('print-page-break');
    songsPrinted += 1;
    root.append(node);
  }

  return root;
}

// The in-flight print job, so a second printNodes() call can detach the
// previous job's cleanup instead of being wiped by it, and so cleanup
// only ever tears down its own job.
let activePrintJob = null;

/**
 * Put `nodes` (a node or array of nodes) into #print-root — created if
 * needed, reused and emptied otherwise — set document.title for the
 * print job (browsers use it as the default PDF filename), then print.
 * Cleanup (empty + remove #print-root, restore the title) runs on
 * afterprint, with a timeout fallback for browsers that never fire it.
 * Returns true if printing was triggered, false without a DOM.
 */
function hasDom() {
  return typeof document !== 'undefined' && typeof window !== 'undefined' && !!document.body;
}

export function printNodes(nodes, { title } = {}) {
  if (!hasDom()) return false;
  const list = (Array.isArray(nodes) ? nodes : [nodes]).filter(Boolean);
  if (!list.length) return false;

  // Supersede any previous job still waiting on afterprint: detach its
  // cleanup, but keep its saved title — the current document.title may
  // be that job's temporary one, not the app's real title.
  let originalTitle = document.title;
  if (activePrintJob) {
    originalTitle = activePrintJob.originalTitle;
    window.removeEventListener('afterprint', activePrintJob.cleanup);
    clearTimeout(activePrintJob.timer);
    activePrintJob = null;
  }

  let root = document.getElementById('print-root');
  if (!root) root = h('div', { id: 'print-root' });
  root.textContent = '';
  for (const node of list) root.append(node);
  if (!root.parentNode) document.body.append(root);

  if (title) document.title = String(title);

  const job = { originalTitle, timer: 0, cleanup: null };
  job.cleanup = () => {
    if (activePrintJob !== job) return; // superseded; leave the new job alone
    activePrintJob = null;
    window.removeEventListener('afterprint', job.cleanup);
    clearTimeout(job.timer);
    root.textContent = '';
    root.remove();
    document.title = originalTitle;
  };
  activePrintJob = job;
  window.addEventListener('afterprint', job.cleanup);
  // Fallback only: afterprint is the real signal. The delay is generous
  // because some browsers render the preview lazily — clearing the root
  // while the dialog is still open could blank the printout.
  job.timer = setTimeout(job.cleanup, 60000);

  try {
    window.print();
  } catch {
    job.cleanup();
    return false;
  }
  return true;
}

/** Print one song. opts: { transpose, showChords, number, title }. */
export function printSong(song, opts = {}) {
  if (!hasDom()) return false;
  const { title, ...buildOpts } = opts || {};
  return printNodes([buildPrintSong(song, buildOpts)], {
    title: title || song?.title || undefined,
  });
}

/** Print a whole playlist. opts: { showChords, title }. */
export function printPlaylist(playlist, songsById, opts = {}) {
  if (!hasDom()) return false;
  const { title, ...buildOpts } = opts || {};
  return printNodes([buildPrintPlaylist(playlist, songsById, buildOpts)], {
    title: title || playlist?.name || undefined,
  });
}
