// Instant song-edit propagation (Supabase Realtime Broadcast).
//
// Canonical path remains Done editing -> library-ops Edge Function ->
// GitHub commit -> Pages deploy -> 2.5s library poll (~45s). After a
// successful commit the Edge Function (server credentials only) also
// broadcasts the committed song on the PRIVATE channel below, so
// signed-in devices apply it immediately as a provisional overlay.
// The poll then confirms it when Pages serves a library whose
// updatedAt reaches the event's libraryUpdatedAt; unconfirmed
// provisionals revert after PROVISIONAL_TIMEOUT_MS.
//
// Security: clients get SELECT (receive) only via realtime.messages
// RLS (supabase/song-broadcast.sql); there is deliberately NO client
// INSERT policy, so viewers/editors cannot spoof song content — only
// the Edge Function's secret-key REST broadcast can publish. Guests
// keep the polling path. Payloads are still validated strictly here:
// a recipient could replay or hand-craft frames locally.

export const SONG_BROADCAST_TOPIC = 'library:songs';
export const SONG_BROADCAST_EVENT = 'song-updated';
export const SONG_BROADCAST_MAX_BYTES = 131072;
export const PROVISIONAL_TIMEOUT_MS = 180000;
const OPS = new Set(['add', 'edit', 'review', 'delete', 'refresh']);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function hasDangerousKey(value, depth = 0) {
  if (depth > 12) return true;
  if (Array.isArray(value)) return value.some((v) => hasDangerousKey(v, depth + 1));
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([k, v]) =>
      k === '__proto__' || k === 'constructor' || k === 'prototype' ||
      hasDangerousKey(v, depth + 1));
  }
  return false;
}

/** Strict song shape check (mirrors the Edge Function's caps). */
export function isValidBroadcastSong(song, songId) {
  if (!song || typeof song !== 'object' || Array.isArray(song)) return false;
  if (String(song.id) !== String(songId)) return false;
  if (typeof song.title !== 'string' || !song.title.trim() || song.title.length > 300) return false;
  if (song.originalKey && !/^[A-G](#|b)?(m|min|minor)?$/.test(String(song.originalKey).trim())) return false;
  if (song.status && !['ready', 'needs-review'].includes(song.status)) return false;
  if (!Array.isArray(song.sections) || song.sections.length > 100) return false;
  let segments = 0;
  for (const section of song.sections) {
    if (!section || typeof section !== 'object' || Array.isArray(section)) return false;
    if (!Array.isArray(section.lines) || section.lines.length > 500) return false;
    for (const line of section.lines) {
      if (!Array.isArray(line) || line.length > 200) return false;
      for (const segment of line) {
        segments += 1;
        if (segments > 20000 || !segment || typeof segment !== 'object') return false;
        if (String(segment.text ?? '').length > 2000) return false;
        if (!Array.isArray(segment.chords) || segment.chords.length > 10) return false;
        if (!segment.chords.every((c) => typeof c === 'string' && c.length <= 20)) return false;
      }
    }
  }
  return true;
}

/**
 * Validate + normalise one broadcast payload. Returns a clean event
 * { v, op, songId, song?, deleted?, commitSha, libraryUpdatedAt,
 *   libraryUpdatedAtMs, issuedAt, eventId } or null to ignore.
 */
export function validateSongBroadcast(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let bytes = 0;
  try { bytes = new TextEncoder().encode(JSON.stringify(raw)).length; } catch { return null; }
  if (!bytes || bytes > SONG_BROADCAST_MAX_BYTES || hasDangerousKey(raw)) return null;
  if (raw.v !== 1 || !OPS.has(raw.op)) return null;
  if (typeof raw.eventId !== 'string' || !/^[0-9a-f-]{16,64}$/i.test(raw.eventId)) return null;
  if (typeof raw.commitSha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(raw.commitSha)) return null;
  const libraryUpdatedAtMs = Date.parse(raw.libraryUpdatedAt || '');
  if (!Number.isFinite(libraryUpdatedAtMs)) return null;
  const event = {
    v: 1, op: raw.op, eventId: raw.eventId, commitSha: raw.commitSha,
    libraryUpdatedAt: new Date(libraryUpdatedAtMs).toISOString(),
    libraryUpdatedAtMs,
    issuedAt: typeof raw.issuedAt === 'string' ? raw.issuedAt : null,
    songId: null,
  };
  if (raw.op === 'refresh') return event;
  if ((typeof raw.songId !== 'string' && typeof raw.songId !== 'number') ||
      !String(raw.songId) || String(raw.songId).length > 64) return null;
  event.songId = raw.songId;
  if (raw.op === 'delete') {
    if (raw.song !== undefined) return null;
    event.deleted = true;
    return event;
  }
  if (raw.deleted !== undefined || !isValidBroadcastSong(raw.song, raw.songId)) return null;
  event.song = clone(raw.song);
  return event;
}

/** Apply one event to a cloned library; returns the clone. */
export function overlaySongEvent(library, event) {
  const fresh = clone(library) || { songs: [] };
  if (!Array.isArray(fresh.songs)) fresh.songs = [];
  if (event.op !== 'refresh') {
    const i = fresh.songs.findIndex((s) => String(s.id) === String(event.songId));
    if (event.deleted) {
      if (i >= 0) fresh.songs.splice(i, 1);
    } else if (i >= 0) fresh.songs[i] = clone(event.song);
    else fresh.songs.push(clone(event.song));
  }
  if (event.libraryUpdatedAtMs > (Date.parse(fresh.updatedAt || '') || 0)) {
    fresh.updatedAt = event.libraryUpdatedAt;
  }
  return fresh;
}

/**
 * Reconcile provisional entries against a canonical fetched library.
 * Entries at/before canonical updatedAt are confirmed (dropped);
 * newer ones overlay onto the canonical copy so a stale Pages deploy
 * can never revert an instant update. Mutates `entries` (Map).
 * Returns { library, confirmed: [songId], remaining: [songId] }.
 */
export function reconcileProvisionals(fresh, entries) {
  const canonicalMs = Date.parse(fresh?.updatedAt || '') || 0;
  let library = fresh;
  const confirmed = [];
  const remaining = [];
  for (const [songId, entry] of [...entries]) {
    if (entry.event.libraryUpdatedAtMs <= canonicalMs) {
      entries.delete(songId);
      confirmed.push(songId);
    } else {
      library = overlaySongEvent(library, entry.event);
      remaining.push(songId);
    }
  }
  return { library, confirmed, remaining, canonicalMs };
}

/** Stale/duplicate guard. canonicalMs = last confirmed library time. */
export function isStaleSongEvent(event, { canonicalMs = 0, seenEventIds, lastBySongMs } = {}) {
  if (seenEventIds?.has(event.eventId)) return true;
  if (event.libraryUpdatedAtMs <= canonicalMs) return true;
  if (event.songId !== null && event.songId !== undefined) {
    const last = lastBySongMs?.get(String(event.songId)) || 0;
    if (event.libraryUpdatedAtMs <= last) return true;
  }
  return false;
}

/**
 * Raw Phoenix WebSocket subscription to the private broadcast channel
 * (same pattern as Live Set presence; no supabase-js dependency).
 * Signed-in only: needs account.accessToken(). Returns close().
 * onEvent(rawPayload), onStatus('live'|'unavailable').
 */
export function connectSongBroadcast(account, { onEvent, onStatus = () => {} } = {}) {
  let closed = false;
  let ws = null;
  let heartbeatTimer = null;
  let tokenTimer = null;
  let reconnectTimer = null;
  let attempt = 0;
  let refCounter = 0;
  let joinRef = null;
  const topic = `realtime:${SONG_BROADCAST_TOPIC}`;
  const nextRef = () => String(++refCounter);
  const send = (event, payload, ref = nextRef()) => {
    if (!ws || ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify({ topic, event, payload, ref, join_ref: joinRef }));
    } catch { /* close handler reconnects */ }
  };

  async function start() {
    if (closed) return;
    const base = account?.supabaseUrl;
    const anonKey = account?.anonKey;
    if (!base || !anonKey || typeof WebSocket === 'undefined') {
      onStatus('unavailable');
      return;
    }
    let token = null;
    try { token = await account.accessToken(); } catch { /* below */ }
    if (closed) return;
    if (!token) { onStatus('unavailable'); return; }
    const url = `${base.replace(/^http/, 'ws')}/realtime/v1/websocket` +
      `?apikey=${encodeURIComponent(anonKey)}&vsn=1.0.0`;
    try { ws = new WebSocket(url); } catch { scheduleReconnect(); return; }

    ws.addEventListener('open', () => {
      attempt = 0;
      joinRef = nextRef();
      ws.send(JSON.stringify({
        topic,
        event: 'phx_join',
        payload: {
          config: {
            broadcast: { ack: false, self: true },
            presence: { key: '', enabled: false },
            private: true,
          },
          access_token: token,
        },
        ref: joinRef,
        join_ref: joinRef,
      }));
      clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (ws?.readyState === 1) {
          try {
            ws.send(JSON.stringify({
              topic: 'phoenix', event: 'heartbeat', payload: {},
              ref: nextRef(), join_ref: null,
            }));
          } catch { /* dying */ }
        }
      }, 25000);
      clearInterval(tokenTimer);
      tokenTimer = setInterval(async () => {
        try {
          const fresh = await account.accessToken();
          if (fresh && !closed) send('access_token', { access_token: fresh });
        } catch { /* reconnect re-auths */ }
      }, 30 * 60 * 1000);
    });

    ws.addEventListener('message', (event) => {
      let msg = null;
      try { msg = JSON.parse(String(event.data || '')); } catch { return; }
      if (!msg || msg.topic !== topic) return;
      if (msg.event === 'phx_reply' && msg.ref === joinRef) {
        // Denied (SQL not applied yet / signed out): polling carries on.
        onStatus(msg.payload?.status === 'ok' ? 'live' : 'unavailable');
        return;
      }
      if (msg.event === 'broadcast' || msg.event === SONG_BROADCAST_EVENT) {
        const payload = msg.payload?.payload ?? msg.payload;
        const name = msg.payload?.event || msg.event;
        if (name === SONG_BROADCAST_EVENT || msg.event === SONG_BROADCAST_EVENT) {
          onEvent(payload);
        }
      }
    });

    const onDead = () => {
      clearInterval(heartbeatTimer);
      clearInterval(tokenTimer);
      if (!closed) { onStatus('unavailable'); scheduleReconnect(); }
    };
    ws.addEventListener('error', () => { try { ws.close(); } catch { /* ignore */ } });
    ws.addEventListener('close', onDead);
  }

  function scheduleReconnect() {
    if (closed || reconnectTimer) return;
    attempt += 1;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(attempt, 5)) +
      Math.floor(Math.random() * 500);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; start(); }, delay);
  }

  start();
  return function close() {
    closed = true;
    clearInterval(heartbeatTimer);
    clearInterval(tokenTimer);
    clearTimeout(reconnectTimer);
    if (ws) {
      send('phx_leave', {});
      try { ws.close(); } catch { /* ignore */ }
      ws = null;
    }
  };
}
