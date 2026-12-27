// Admin-assigned locked (view-only) playlists.
//
// SAFETY MODEL (learned from the rolled-back shared playlists):
// assigned playlists are a SEPARATE read-only list fetched from the
// server via the library-ops Edge Function. They are never merged
// into the local playlist mirror, never written to device storage,
// and never touched by playlist-sync.js. Signing out / switching
// accounts simply clears this in-memory list.

import { normalizeTranspose } from './music.js';

export const ASSIGNED_PREFIX = 'assigned-';
export const isAssignedPlaylistId = (id) =>
  typeof id === 'string' && id.startsWith(ASSIGNED_PREFIX);

/** Server payload -> locked playlist objects in local playlist shape. */
export function normalizeAssignedPlaylists(data) {
  const rows = Array.isArray(data?.playlists) ? data.playlists : [];
  const out = [];
  for (const row of rows) {
    if (!row || !row.id) continue;
    const items = (Array.isArray(row.items) ? row.items : [])
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        if (item.kind === 'note' || item.type === 'note') {
          const text = String(item.text ?? item.note ?? '').trim();
          return text ? { type: 'note', id: `assigned-note-${out.length}-${text.length}`, text } : null;
        }
        if (item.songId === undefined || item.songId === null) return null;
        const raw = String(item.songId);
        return {
          songId: /^-?\d+$/.test(raw) ? Number(raw) : raw,
          transpose: normalizeTranspose(item.transpose ?? item.transposeOffset ?? 0),
        };
      })
      .filter(Boolean);
    out.push({
      id: `${ASSIGNED_PREFIX}${row.id}`,
      serverId: String(row.id),
      name: String(row.name ?? '(untitled playlist)'),
      locked: true,
      items,
    });
  }
  return out;
}

/** Fingerprint for change detection (poll re-render only on change). */
export function assignedContentKey(playlists) {
  return JSON.stringify((playlists || []).map((p) => [
    p.serverId, p.name,
    (p.items || []).map((i) =>
      i.type === 'note' ? ['note', i.text] : ['song', String(i.songId), i.transpose || 0]),
  ]));
}
