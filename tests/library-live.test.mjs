// Live library updates: conditional poll, apply/defer decisions,
// stale-deploy guard, open-song diff, wiring.
// Run: node --test tests/library-live.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LIBRARY_POLL_MS, fetchLibraryConditional, checkLibraryHead,
  headValidatorsEqual, normalizeEtag, isPlausibleLibrary,
  ownSaveConfirmed, decideLibraryApply, reapplyPendingOps, isStaleDeploy, diffSong,
  hashLibraryText, pollSkipTicks, libraryUpdateNeedsRender,
} from '../js/library-live.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const libText = (title = 'Song', updatedAt = '2026-12-30T00:00:00.000Z') =>
  JSON.stringify({
    version: 1, updatedAt,
    songs: [{ id: 1, title, originalKey: 'Am', sections: [] }],
    playlists: [],
  });
const response = (status, body = '', headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => headers[name.toLowerCase()] || null },
  text: async () => body,
  body: { cancel: async () => {} },
});

test('conditional fetch: validators sent, 304 is unchanged', async () => {
  const calls = [];
  const result = await fetchLibraryConditional({
    prev: { etag: '"abc"', textHash: 'x' },
    fetchFn: async (url, opts) => {
      calls.push([url, opts]);
      return response(304, '', { etag: '"abc"' });
    },
  });
  assert.equal(result.changed, false);
  assert.equal(result.validators.etag, '"abc"');
  assert.equal(calls[0][0], 'data/library.json');
  assert.equal(calls[0][1].headers['If-None-Match'], '"abc"');
  assert.equal(calls[0][1].cache, 'no-store');
});

test('conditional fetch: changed library parses, captures validators', async () => {
  const result = await fetchLibraryConditional({
    prev: { etag: '"old"' },
    fetchFn: async () => response(200, libText('New title'), {
      etag: '"new"', 'last-modified': 'Wed, 30 Dec 2026 00:00:00 GMT',
    }),
  });
  assert.equal(result.changed, true);
  assert.equal(result.data.songs[0].title, 'New title');
  assert.equal(result.validators.etag, '"new"');
  assert.ok(result.validators.textHash);
});

test('conditional fetch: same ETag 200 and same hash 200 are unchanged', async () => {
  // Host/SW ignored If-None-Match but ETag matches: body unread.
  let bodyRead = false;
  const sameEtag = await fetchLibraryConditional({
    prev: { etag: '"abc"' },
    fetchFn: async () => ({
      ...response(200, libText(), { etag: '"abc"' }),
      text: async () => { bodyRead = true; return libText(); },
    }),
  });
  assert.equal(sameEtag.changed, false);
  assert.equal(bodyRead, false);
  // No ETag at all: identical content hash is unchanged.
  const text = libText();
  const sameHash = await fetchLibraryConditional({
    prev: { textHash: hashLibraryText(text) },
    fetchFn: async () => response(200, text),
  });
  assert.equal(sameHash.changed, false);
  // Different content with no validators is a change.
  const changed = await fetchLibraryConditional({
    prev: { textHash: hashLibraryText(text) },
    fetchFn: async () => response(200, libText('Other')),
  });
  assert.equal(changed.changed, true);
});

test('conditional fetch: HTTP and parse failures throw for backoff', async () => {
  await assert.rejects(fetchLibraryConditional({
    fetchFn: async () => response(500, 'err'),
  }), /HTTP 500/);
  await assert.rejects(fetchLibraryConditional({
    fetchFn: async () => response(200, 'not json'),
  }));
  await assert.rejects(fetchLibraryConditional({
    fetchFn: async () => { throw new TypeError('fetch failed'); },
  }), /fetch failed/);
});

test('HEAD check: unchanged validators, changed etag, unsupported', async () => {
  const head = (etag) => async (url, opts) => {
    assert.equal(opts.method, 'HEAD');
    return response(200, '', { etag, 'content-length': '2246297' });
  };
  const first = await checkLibraryHead({ fetchFn: head('"abc"') });
  assert.equal(first.changed, true); // no baseline yet
  const same = await checkLibraryHead({
    prev: first.validators, fetchFn: head('W/"abc"'), // weak form
  });
  assert.equal(same.changed, false);
  const moved = await checkLibraryHead({
    prev: first.validators, fetchFn: head('"def"'),
  });
  assert.equal(moved.changed, true);
  await assert.rejects(checkLibraryHead({
    fetchFn: async () => response(405),
  }), (err) => err.status === 405);
  assert.equal(normalizeEtag('W/"x"'), '"x"');
  assert.equal(headValidatorsEqual(
    { lastModified: 'A', contentLength: '10' },
    { lastModified: 'A', contentLength: 10 }), true);
  assert.equal(headValidatorsEqual(null, { etag: '"x"' }), false);
});

test('plausible library gate: junk never replaces the library', () => {
  assert.equal(isPlausibleLibrary(JSON.parse(libText())), true);
  assert.equal(isPlausibleLibrary({ songs: [] }), false);
  assert.equal(isPlausibleLibrary({}), false);
  assert.equal(isPlausibleLibrary(null), false);
  assert.equal(isPlausibleLibrary({ songs: [{ title: 'no id' }] }), false);
});

test('own-save confirmation: absorbed edit/delete vs stale copy', () => {
  const fresh = JSON.parse(libText('New title'));
  const checks = [{ songId: 1, songJson: JSON.stringify(fresh.songs[0]) }];
  assert.equal(ownSaveConfirmed(fresh, checks), true);
  assert.equal(ownSaveConfirmed(JSON.parse(libText('Old')), checks), false);
  assert.equal(ownSaveConfirmed({ songs: [] },
    [{ songId: 1, deleted: true }]), true);
  assert.equal(ownSaveConfirmed(fresh, []), true);
  // Stale guard: unconfirmed own save blocks older copy well past
  // 3 minutes; confirmed copy applies regardless of timestamps.
  const base = {
    currentUpdatedAt: '2026-12-30T01:00:00.000Z',
    freshUpdatedAt: '2026-12-30T00:00:00.000Z',
    msSinceOwnSave: 10 * 60 * 1000,
    ownSaveChecks: checks,
  };
  assert.equal(isStaleDeploy({ ...base, freshLibrary: JSON.parse(libText('Old')) }), true);
  assert.equal(isStaleDeploy({ ...base, freshLibrary: fresh }), false);
  assert.equal(isStaleDeploy({
    ...base, msSinceOwnSave: 31 * 60 * 1000,
    freshLibrary: JSON.parse(libText('Old')),
  }), false);
});

test('render gating: unrelated edit does not rebuild open song', () => {
  assert.equal(libraryUpdateNeedsRender({ route: 'song', openSongChanged: false }), false);
  assert.equal(libraryUpdateNeedsRender({ route: 'song', openSongChanged: true }), true);
  assert.equal(libraryUpdateNeedsRender({ route: 'live', openSongChanged: true }), false);
  assert.equal(libraryUpdateNeedsRender({ route: 'playlist' }), true);
  assert.equal(libraryUpdateNeedsRender({ route: '' }), true);
});

test('decide apply: never clobber local work, editor, modal, typing, drag', () => {
  assert.equal(decideLibraryApply({}), 'apply');
  for (const blocked of [
    { saving: true },
    { editing: true }, { modalOpen: true }, { typing: true },
    { dragging: true },
  ]) {
    assert.equal(decideLibraryApply(blocked), 'defer', JSON.stringify(blocked));
  }
});

test('stale deploy guard: own recent save is never reverted', () => {
  const current = '2026-12-30T01:00:00.000Z';
  const older = '2026-12-30T00:00:00.000Z';
  const newer = '2026-12-30T02:00:00.000Z';
  assert.equal(isStaleDeploy({
    currentUpdatedAt: current, freshUpdatedAt: older, msSinceOwnSave: 5000,
  }), true);
  // No recent own save: an older copy is a genuine rollback.
  assert.equal(isStaleDeploy({
    currentUpdatedAt: current, freshUpdatedAt: older,
    msSinceOwnSave: 10 * 60 * 1000,
  }), false);
  assert.equal(isStaleDeploy({
    currentUpdatedAt: current, freshUpdatedAt: newer, msSinceOwnSave: 0,
  }), false);
  assert.equal(isStaleDeploy({
    currentUpdatedAt: null, freshUpdatedAt: older, msSinceOwnSave: 0,
  }), false);
});

test('diffSong: changed / title / key / deleted / untouched', () => {
  const before = JSON.parse(libText('Old'));
  const renamed = JSON.parse(libText('New'));
  const rekeyed = JSON.parse(libText('Old'));
  rekeyed.songs[0].originalKey = 'Bm';
  const deleted = { version: 1, songs: [], playlists: [] };
  assert.equal(diffSong(before, renamed, 1).changed, true);
  assert.equal(diffSong(before, renamed, 1).titleChanged, true);
  assert.equal(diffSong(before, rekeyed, '1').keyChanged, true);
  const gone = diffSong(before, deleted, 1);
  assert.deepEqual([gone.deleted, gone.exists], [true, false]);
  assert.equal(diffSong(before, before, 1).changed, false);
  assert.equal(diffSong(before, renamed, null).changed, false);
  assert.equal(diffSong(before, renamed, 999).deleted, false);
});

test('poll backoff: failures slow the poll, success resets', () => {
  assert.equal(LIBRARY_POLL_MS, 2500);
  assert.equal(pollSkipTicks(0), 0);
  assert.equal(pollSkipTicks(1), 1);
  assert.equal(pollSkipTicks(2), 3);
  assert.equal(pollSkipTicks(3), 7);
  assert.equal(pollSkipTicks(9), 11);
});

test('wiring: 2.5s visible poll, defer/notify, stage update, SW 304', () => {
  const app = read('js/app.js');
  const sw = read('sw.js');
  const stage = read('js/stage.js');
  const liveSet = read('js/live-set.js');
  assert.match(app, /from '\.\/library-live\.js'/);
  assert.match(app, /\}, LIBRARY_POLL_MS\);/);
  assert.match(app, /visibilityState !== 'visible'/);
  assert.match(app, /maybeApplyPendingLibrary\(\);/);
  assert.match(app, /pendingLibraryUpdate = fresh;/);
  assert.match(app, /updated elsewhere — it will apply when you finish editing/);
  assert.match(app, /closeStage\.update\?\.\(stageDiff\.song\)/);
  assert.match(app, /This song was deleted from the library/);
  assert.match(app, /tarneema:library-updated/);
  // In-place mutation keeps Live Set ctx.library current.
  assert.match(app, /Object\.assign\(library, fresh\)/);
  // Scroll preserved across the re-render.
  assert.match(app, /const y = window\.scrollY;\s+render\(\);\s+window\.scrollTo\(0, y\);/);
  assert.match(stage, /close\.update = \(newSong\) => \{/);
  assert.match(stage, /close\.markDeleted = \(\) => \{/);
  assert.match(app, /checkLibraryHead\(/);
  assert.match(app, /isPlausibleLibrary\(result\.data\)/);
  assert.match(liveSet, /addEventListener\('tarneema:library-updated', onLibraryUpdated\)/);
  assert.match(sw, /response\.status === 304\) return response;/);
  assert.match(sw, /'js\/library-live\.js'/);
});

test('dirty/queued save does not freeze live updates; ops re-apply on top', () => {
  assert.equal(decideLibraryApply({ dirty: true, pendingOps: 2 }), 'apply');
  const fresh = { songs: [{ id: 1, title: 'TEST — live edit proof' }, { id: 2, title: 'Old' }] };
  reapplyPendingOps(fresh, [{ op: 'edit-song', payload: { song: { id: 2, title: 'My queued edit' } } }]);
  assert.equal(fresh.songs[0].title, 'TEST — live edit proof');
  assert.equal(fresh.songs[1].title, 'My queued edit');
});
