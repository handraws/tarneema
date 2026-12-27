import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRealtime, realtimeUrl, joinMessage, REALTIME_TABLES } from '../js/realtime.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('realtime url + join cover playlist tables with token', () => {
  assert.equal(
    realtimeUrl('https://abc.supabase.co', 'anon key'),
    'wss://abc.supabase.co/realtime/v1/websocket?apikey=anon%20key&vsn=1.0.0');
  assert.equal(realtimeUrl('', ''), null);
  const join = joinMessage('tok');
  assert.equal(join.event, 'phx_join');
  assert.equal(join.payload.access_token, 'tok');
  assert.deepEqual(
    join.payload.config.postgres_changes.map((c) => c.table), REALTIME_TABLES);
});

test('realtime events poke, reconnect backs off, stop unsubscribes', async () => {
  const sockets = [];
  class FakeWS {
    constructor(url) { this.url = url; this.sent = []; sockets.push(this); }
    send(m) { this.sent.push(JSON.parse(m)); }
    close() { this.onclose?.(); }
  }
  const timers = [];
  const events = [];
  const rt = createRealtime({
    getAccess: async () => ({ url: 'https://abc.supabase.co', anonKey: 'k', accessToken: 't' }),
    onEvent: (t) => events.push(t),
    WebSocketImpl: FakeWS,
    setTimeoutFn: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeoutFn: () => {},
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  rt.start();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sockets.length, 1);
  sockets[0].onopen();
  assert.equal(sockets[0].sent[0].event, 'phx_join');
  sockets[0].onmessage({ data: JSON.stringify({
    event: 'postgres_changes', payload: { data: { table: 'playlist_items' } },
  }) });
  assert.deepEqual(events, ['playlist_items']);
  sockets[0].onclose();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 1000);
  rt.stop();
  timers[0].fn();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sockets.length, 1, 'no reconnect after stop (sign-out)');
});

test('instant updates wiring: polling, SW checks, SQL publication', () => {
  const app = read('js/app.js');
  assert.match(app, /createRealtime/);
  assert.match(app, /25000/);
  assert.match(app, /refreshLibraryIfChanged\(\);\s*\n\s*playlistSync\?\.poke\(\)/);
  assert.match(app, /60000/);
  const sql = read('supabase/shared-playlists.sql');
  assert.match(sql, /list_playlist_sharing/);
  assert.match(sql, /supabase_realtime add table/);
  assert.match(sql, /replica identity full/);
  assert.match(sql, /Only the playlist owner can invite/);
  assert.match(read('supabase/schema.sql'), /list_playlist_sharing/);
  assert.match(read('sw.js'), /CACHE_VERSION = 'v67'/);
  assert.match(read('sw.js'), /js\/realtime\.js/);
});
