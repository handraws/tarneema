// Share links: a song (with its transpose) or a whole playlist encoded
// into the URL hash, so a link works with no server and no account.
//   Song:     #/song/:id?t=N
//   Playlist: #/import-playlist?d=<base64url payload>
// The playlist payload is compact JSON { v:1, n:name, i:[...] } where a
// song item is [songId, transpose] and a note is ['n', text], UTF-8
// encoded before base64url so Arabic names/notes survive.
//
// Pure helpers only at module level (no document/navigator access), so
// this imports cleanly in Node tests. The dialog touches browser globals
// lazily, inside the function.

import { h, openModal, uid } from './ui.js';
import { normalizeTranspose } from './music.js';

/** Links longer than this may break in some messaging apps. */
export const SHARE_URL_LIMIT = 6000;

// Hard caps for decoding untrusted payloads from a pasted/opened link.
const MAX_PAYLOAD_CHARS = 20000;
const MAX_PAYLOAD_ITEMS = 500;

// ---- base64url over UTF-8 bytes -------------------------------------------

function bytesToBase64Url(bytes) {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  const base64 = typeof globalThis.btoa === 'function'
    ? globalThis.btoa(binary)
    : Buffer.from(bytes).toString('base64');
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(str) {
  const base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  if (typeof globalThis.atob === 'function') {
    const binary = globalThis.atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

// ---- playlist payload ------------------------------------------------------

/**
 * Encode a playlist { name, items } as a base64url string for
 * #/import-playlist?d=… Song items keep their transpose always (even 0)
 * so the shape is consistent; empty notes and items without a songId
 * are dropped.
 */
export function encodePlaylistShare(playlist) {
  const items = [];
  for (const item of Array.isArray(playlist?.items) ? playlist.items : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'note') {
      const text = String(item.text ?? '').trim();
      if (text) items.push(['n', text]);
    } else if (item.songId !== undefined && item.songId !== null && String(item.songId).trim() !== '') {
      items.push([item.songId, normalizeTranspose(item.transpose ?? 0)]);
    }
  }
  const payload = { v: 1, n: String(playlist?.name ?? '').trim(), i: items };
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
}

/**
 * Decode a share payload back to { name, items } where items mix
 * { songId, transpose } and { type:'note', text } (no note ids yet —
 * materializeSharedPlaylist adds those). Returns null on anything
 * invalid or oversized: bad base64/UTF-8/JSON, wrong version/shape,
 * >20000 chars, >500 items. Names/notes are trimmed, empty notes
 * dropped, duplicate songs keep the first occurrence.
 */
export function decodePlaylistShare(str) {
  if (typeof str !== 'string') return null;
  const payload = str.trim();
  if (!payload || payload.length > MAX_PAYLOAD_CHARS) return null;
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(payload)) return null;

  let data;
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(base64UrlToBytes(payload));
    data = JSON.parse(json);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.v !== 1 || !Array.isArray(data.i)) return null;
  if (data.n !== undefined && typeof data.n !== 'string') return null;
  if (data.i.length > MAX_PAYLOAD_ITEMS) return null;

  const items = [];
  const seenSongs = new Set();
  for (const entry of data.i) {
    if (!Array.isArray(entry) || entry.length < 1 || entry.length > 2) return null;
    const [head, tail] = entry;
    if (head === 'n' && typeof tail === 'string') {
      const text = tail.trim();
      if (text) items.push({ type: 'note', text });
      continue;
    }
    const songIdOk = (typeof head === 'string' && head.trim() !== '')
      || (typeof head === 'number' && Number.isFinite(head));
    if (!songIdOk) return null;
    if (tail !== undefined && (typeof tail !== 'number' || !Number.isFinite(tail))) return null;
    const key = String(head);
    if (seenSongs.has(key)) continue;
    seenSongs.add(key);
    items.push({ songId: head, transpose: normalizeTranspose(tail ?? 0) });
  }
  return { name: String(data.n ?? '').trim(), items };
}

// ---- share URLs ------------------------------------------------------------

function baseWithoutHash(baseUrl) {
  // Strip query too: a ?code= auth callback must never leak
  // into a shared link.
  return String(baseUrl ?? '').split('#')[0].split('?')[0];
}

/** Full import link for a playlist, plus its length / too-long flag. */
export function playlistShareUrl(baseUrl, playlist) {
  const payload = encodePlaylistShare(playlist);
  const url = `${baseWithoutHash(baseUrl)}#/import-playlist?d=${payload}`;
  const itemCount = Array.isArray(playlist?.items) ? playlist.items.length : 0;
  return {
    url, length: url.length, tooLong: url.length > SHARE_URL_LIMIT,
    // Decoder hard caps: never hand out a link it will reject.
    tooLarge: payload.length > MAX_PAYLOAD_CHARS || itemCount > MAX_PAYLOAD_ITEMS,
  };
}

/** Full link to one song, carrying ?t=N only when transposed. */
export function songShareUrl(baseUrl, songId, transpose) {
  const t = normalizeTranspose(transpose ?? 0);
  const hash = `#/song/${encodeURIComponent(songId)}${t !== 0 ? `?t=${t}` : ''}`;
  return baseWithoutHash(baseUrl) + hash;
}

/**
 * Parse a song share link (full URL or bare hash) back to
 * { songId, transpose }, or null if it isn't a song route. Extra query
 * params (pl, i, …) are ignored; a malformed t falls back to 0.
 */
export function parseSongShareUrl(urlOrHash) {
  if (typeof urlOrHash !== 'string') return null;
  const hashIndex = urlOrHash.indexOf('#');
  const route = (hashIndex >= 0 ? urlOrHash.slice(hashIndex + 1) : urlOrHash).trim();
  const match = route.match(/^\/?song\/([^/?#]+)(?:\?([^#]*))?$/);
  if (!match) return null;
  let songId;
  try {
    songId = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (!songId) return null;
  const rawT = new URLSearchParams(match[2] || '').get('t');
  const transpose = rawT !== null && /^[+-]?\d+$/.test(rawT.trim())
    ? normalizeTranspose(Number(rawT.trim()))
    : 0;
  return { songId, transpose };
}

// ---- importing -------------------------------------------------------------

/**
 * `name` trimmed, or `name (2)`, `name (3)`, … until it doesn't clash
 * with existingNames (compared trimmed, case-insensitively). An empty
 * name falls back to 'Playlist'.
 */
export function uniquePlaylistName(name, existingNames) {
  const base = String(name ?? '').trim() || 'Playlist';
  const taken = new Set(
    (Array.isArray(existingNames) ? existingNames : [])
      .map((entry) => String(typeof entry === 'string' ? entry : entry?.name ?? '').trim().toLowerCase())
      .filter(Boolean),
  );
  if (!taken.has(base.toLowerCase())) return base;
  let n = 2;
  while (taken.has(`${base} (${n})`.toLowerCase())) n += 1;
  return `${base} (${n})`;
}

function knownSongIds(songs) {
  const ids = new Set();
  const add = (value) => {
    const id = value && typeof value === 'object' ? value.id : value;
    if (id !== undefined && id !== null) ids.add(String(id));
  };
  if (songs instanceof Map || songs instanceof Set) {
    for (const value of songs.keys()) add(value);
  } else if (Array.isArray(songs)) {
    for (const value of songs) add(value);
  }
  return ids;
}

/**
 * Turn a decoded share payload into a local playlist ready to save:
 * { id:'local-…', name (made unique), items } with note ids added.
 * Songs not in `songs` (array of song objects/ids, Map, or Set) are
 * skipped and reported in `missing`; order, notes and transposes are
 * preserved and duplicate songs keep the first. `idFactory`, when
 * given, mints the playlist id and note ids (a 'local-' prefix is
 * added to the playlist id if the factory doesn't provide one).
 * Returns null if `decoded` isn't a decoded payload.
 */
export function materializeSharedPlaylist(decoded, songs, existingNames, idFactory) {
  if (!decoded || typeof decoded !== 'object' || !Array.isArray(decoded.items)) return null;
  const mint = typeof idFactory === 'function' ? idFactory : null;

  let playlistId = String(mint ? mint() : uid('local')).trim() || uid('local');
  if (!playlistId.startsWith('local-')) playlistId = `local-${playlistId}`;

  const known = knownSongIds(songs);
  const items = [];
  const missing = [];
  const seenSongs = new Set();
  const seenNoteIds = new Set();
  let songCount = 0;
  let noteCount = 0;

  for (const item of decoded.items) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'note') {
      const text = String(item.text ?? '').trim();
      if (!text) continue;
      let noteId = String(mint ? mint() : uid('note')).trim() || uid('note');
      if (seenNoteIds.has(noteId)) {
        let n = 2;
        while (seenNoteIds.has(`${noteId}-${n}`)) n += 1;
        noteId = `${noteId}-${n}`;
      }
      seenNoteIds.add(noteId);
      items.push({ type: 'note', id: noteId, text });
      noteCount += 1;
      continue;
    }
    if (item.songId === undefined || item.songId === null) continue;
    const key = String(item.songId);
    if (seenSongs.has(key)) continue;
    seenSongs.add(key);
    if (!known.has(key)) {
      missing.push(item.songId);
      continue;
    }
    items.push({ songId: item.songId, transpose: normalizeTranspose(item.transpose ?? 0) });
    songCount += 1;
  }

  return {
    playlist: {
      id: playlistId,
      name: uniquePlaylistName(decoded.name, existingNames),
      items,
    },
    missing,
    songCount,
    noteCount,
  };
}

// ---- dialog ----------------------------------------------------------------

/**
 * Modal showing a share link: readonly input (selects on focus), a
 * 'Share…' action when the Web Share API is available, 'Copy link'
 * (clipboard API with select+execCommand fallback), and Close. Feedback
 * is inline status text in the dialog — no toasts. A too-long link
 * still copies, with a warning that some apps may mangle it.
 */
export async function showShareLinkDialog({ title, url, message, tooLong } = {}) {
  if (typeof document === 'undefined') return null;
  const link = String(url ?? '');

  const input = h('input', {
    class: 'field-input share-link-input',
    type: 'text',
    dir: 'ltr',
    readonly: true,
    spellcheck: 'false',
    autocomplete: 'off',
    'aria-label': 'Share link',
    value: link,
    onfocus: (e) => e.target.select(),
  });
  input.value = link;

  const status = h('p', { class: 'modal-message share-status', 'aria-live': 'polite' }, '');
  const setStatus = (text) => { status.textContent = text; };

  const body = h(
    'div',
    { class: 'share-dialog' },
    message ? h('p', { class: 'modal-message' }, message) : null,
    tooLong
      ? h('p', { class: 'modal-message share-warning' },
        'This link is very long and may not work in some apps. If it fails, share a smaller playlist.')
      : null,
    input,
    status,
  );

  const copyLink = async () => {
    try {
      if (globalThis.navigator?.clipboard?.writeText) {
        await globalThis.navigator.clipboard.writeText(link);
      } else {
        input.focus();
        input.select();
        if (typeof document.execCommand !== 'function' || !document.execCommand('copy')) {
          throw new Error('copy unsupported');
        }
      }
      setStatus('Link copied');
    } catch {
      input.focus();
      input.select();
      setStatus('Copy failed — the link is selected, copy it manually.');
    }
    return false; // keep the dialog open so the status can be read
  };

  const actions = [];
  if (typeof globalThis.navigator?.share === 'function') {
    actions.push({
      label: 'Share…',
      kind: 'primary',
      onClick: async () => {
        try {
          await globalThis.navigator.share({
            title: title || undefined,
            text: message || undefined,
            url: link,
          });
          setStatus('Shared');
        } catch (err) {
          // User dismissed the share sheet — not an error, stay silent.
          if (err?.name !== 'AbortError') {
            setStatus('Sharing failed — copy the link instead.');
          }
        }
        return false;
      },
    });
  }
  actions.push({
    label: 'Copy link',
    kind: actions.length ? undefined : 'primary',
    onClick: copyLink,
  });
  actions.push({ label: 'Close', kind: 'ghost' });

  return openModal({ title: title || 'Share link', body, actions });
}

/** Extract a playlist share payload from pasted text: a full shared
 *  link, a link inside a message, or the raw payload. Null if none. */
export function extractPlaylistSharePayload(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const fromLink = raw.match(/import-playlist\?d=([A-Za-z0-9_-]+={0,2})/);
  if (fromLink) return fromLink[1];
  if (/^[A-Za-z0-9_-]+={0,2}$/.test(raw)) return raw;
  return null;
}

/** Messenger/Facebook/Instagram etc. in-app browsers keep storage
 *  separate from the installed app, so a playlist saved there never
 *  appears in the app. Detect them to warn + offer copy-link. */
export function isInAppBrowser(ua = globalThis.navigator?.userAgent || '') {
  return /FBAN|FBAV|FB_IAB|Messenger|Instagram|Line\/|MicroMessenger|Snapchat|TikTok/i.test(String(ua));
}
