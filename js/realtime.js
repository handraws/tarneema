// Supabase Realtime (Phoenix websocket) without vendoring supabase-js.
// Subscribes to postgres_changes on the playlist tables; RLS scopes
// which rows each signed-in user receives. Any event simply pokes
// playlist sync (debounced by the caller) — the sync engine remains
// the single source of truth, so a missed/duplicated event is safe.
// Reconnects with backoff; caller stops it on sign-out. Polling in
// app.js is the fallback if realtime is unavailable.

export const REALTIME_TABLES = [
  'playlists', 'playlist_items', 'playlist_members', 'playlist_invites',
];

export function realtimeUrl(supabaseUrl, anonKey) {
  const base = String(supabaseUrl || '').trim().replace(/\/+$/, '');
  if (!base || !anonKey) return null;
  const ws = base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
  return `${ws}/realtime/v1/websocket?apikey=${encodeURIComponent(anonKey)}&vsn=1.0.0`;
}

export function joinMessage(accessToken, ref = '1') {
  return {
    topic: 'realtime:tarneema-playlists',
    event: 'phx_join',
    payload: {
      config: {
        broadcast: { self: false },
        presence: { key: '' },
        postgres_changes: REALTIME_TABLES.map((table) => ({
          event: '*', schema: 'public', table,
        })),
      },
      access_token: accessToken,
    },
    ref,
  };
}

/**
 * deps: getAccess() -> Promise<{url, anonKey, accessToken}|null>,
 * onEvent(table), WebSocketImpl, setTimeoutFn/clearTimeoutFn,
 * setIntervalFn/clearIntervalFn (injectable for tests).
 */
export function createRealtime(deps) {
  const WS = deps.WebSocketImpl || globalThis.WebSocket;
  const setT = deps.setTimeoutFn || setTimeout;
  const clearT = deps.clearTimeoutFn || clearTimeout;
  const setI = deps.setIntervalFn || setInterval;
  const clearI = deps.clearIntervalFn || clearInterval;
  let ws = null;
  let stopped = true;
  let attempt = 0;
  let reconnectTimer = null;
  let heartbeat = null;
  let ref = 0;

  function cleanupSocket() {
    if (heartbeat) { clearI(heartbeat); heartbeat = null; }
    if (ws) {
      try { ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null; } catch { /* noop */ }
      try { ws.close(); } catch { /* noop */ }
      ws = null;
    }
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    const delay = Math.min(30000, 1000 * 2 ** attempt);
    attempt += 1;
    reconnectTimer = setT(() => { reconnectTimer = null; void connect(); }, delay);
  }

  async function connect() {
    if (stopped || ws) return;
    let access = null;
    try { access = await deps.getAccess(); } catch { access = null; }
    if (stopped) return;
    const url = access && realtimeUrl(access.url, access.anonKey);
    if (!url || !access.accessToken || !WS) { scheduleReconnect(); return; }
    let socket;
    try { socket = new WS(url); } catch { scheduleReconnect(); return; }
    ws = socket;
    socket.onopen = () => {
      attempt = 0;
      try { socket.send(JSON.stringify(joinMessage(access.accessToken, String(++ref)))); } catch { /* close handler retries */ }
      heartbeat = setI(() => {
        try {
          socket.send(JSON.stringify({
            topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(++ref),
          }));
        } catch { /* close handler retries */ }
      }, 25000);
    };
    socket.onmessage = (event) => {
      let msg = null;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg?.event === 'postgres_changes') {
        try { deps.onEvent?.(msg.payload?.data?.table || null); } catch { /* UI only */ }
      } else if (msg?.event === 'phx_error' || msg?.event === 'phx_close') {
        cleanupSocket();
        scheduleReconnect();
      }
    };
    socket.onclose = () => { if (ws === socket) { cleanupSocket(); scheduleReconnect(); } };
    socket.onerror = () => { try { socket.close(); } catch { /* noop */ } };
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      attempt = 0;
      void connect();
    },
    stop() {
      stopped = true;
      if (reconnectTimer) { clearT(reconnectTimer); reconnectTimer = null; }
      cleanupSocket();
    },
    /** Token refreshed / account changed: rejoin with fresh token. */
    restart() {
      cleanupSocket();
      if (reconnectTimer) { clearT(reconnectTimer); reconnectTimer = null; }
      if (!stopped) void connect();
    },
    get connected() { return !!ws; },
  };
}
