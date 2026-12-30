// Queued-save auto-retry: a transient fetch failure (TypeError, no
// HTTP status — server healthy, connection dropped mid-save) must
// retry the queued ops automatically with backoff, preserving queue
// order and idempotency, instead of sitting queued until a manual
// Retry tap. HTTP failures (4xx role/conflict/limit, 5xx) never
// auto-retry on a timer.
// Run: node --test tests/

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SAVE_RETRY_DELAYS_MS, isNetworkSaveError, saveRetryDelayMs,
  makeOp, replayOps, opErrorMessage,
} from '../js/library-ops.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const app = read('js/app.js');

test('retry schedule is 2s/5s/15s then exhausted', () => {
  assert.deepEqual(SAVE_RETRY_DELAYS_MS, [2000, 5000, 15000]);
  assert.equal(saveRetryDelayMs(0), 2000);
  assert.equal(saveRetryDelayMs(1), 5000);
  assert.equal(saveRetryDelayMs(2), 15000);
  assert.equal(saveRetryDelayMs(3), null, 'schedule exhausted');
  assert.equal(saveRetryDelayMs(-1), null);
  assert.equal(saveRetryDelayMs(1.5), null);
  assert.equal(saveRetryDelayMs('0'), null);
});

test('only network TypeErrors are auto-retryable, never HTTP failures', () => {
  assert.equal(isNetworkSaveError(new TypeError('Failed to fetch')), true);
  for (const status of [400, 401, 403, 404, 409, 429, 500, 502, 503]) {
    const err = new Error(`HTTP ${status}`);
    err.status = status;
    assert.equal(isNetworkSaveError(err), false, `${status} must not auto-retry`);
    // Even a TypeError carrying an HTTP status is a server answer.
    const typed = new TypeError(`HTTP ${status}`);
    typed.status = status;
    assert.equal(isNetworkSaveError(typed), false, `typed ${status}`);
  }
  assert.equal(isNetworkSaveError(new Error('boom')), false);
  assert.equal(isNetworkSaveError(null), false);
  assert.equal(isNetworkSaveError(undefined), false);
  assert.match(opErrorMessage(new TypeError('Failed to fetch')),
    /retrying automatically/);
});

test('replay after transient failure preserves order and resumes at failed op', async () => {
  const queue = [
    makeOp('edit-song', { n: 1 }), makeOp('review-tick', { n: 2 }),
    makeOp('mark-ready', { n: 3 }),
  ];
  const sent = [];
  let dropOnce = true;
  const send = async (op, payload) => {
    if (payload.n === 2 && dropOnce) {
      dropOnce = false;
      throw new TypeError('Failed to fetch'); // response lost mid-queue
    }
    sent.push(payload.n);
  };
  const first = await replayOps(queue, send);
  assert.equal(first.sent, 1);
  assert.deepEqual(first.remaining.map((e) => e.payload.n), [2, 3],
    'failed op stays first, order preserved');
  assert.ok(isNetworkSaveError(first.error));
  // The auto-retry replays exactly the remainder, same ids (the
  // server ops are idempotent, so a lost-response op cannot land
  // twice), and drains the queue.
  const retry = await replayOps(first.remaining, send);
  assert.deepEqual(sent, [1, 2, 3]);
  assert.equal(retry.sent, 2);
  assert.deepEqual(retry.remaining, []);
  assert.equal(retry.error, null);
  assert.deepEqual(first.remaining.map((e) => e.id),
    queue.slice(1).map((e) => e.id), 'op ids unchanged across retry');
});

test('wiring: network failure schedules backoff, success clears status', () => {
  // Catch branch: TypeError -> schedule; anything else -> no timer.
  assert.match(app, /if \(isNetworkSaveError\(err\)\) \{[\s\S]*?saveRetryPending = true;[\s\S]*?const scheduled = scheduleSaveRetry\(\);/);
  assert.match(app, /retrying automatically…/);
  assert.match(app, /\} else \{\s*\/\/ HTTP failure[\s\S]*?resetSaveRetry\(\);/);
  // Scheduler uses the shared backoff table and bounds attempts.
  assert.match(app, /function scheduleSaveRetry\(\) \{[\s\S]*?saveRetryDelayMs\(saveRetryAttempt\)/);
  assert.match(app, /if \(delay === null\) return false;/);
  // A fresh attempt supersedes a pending timer; success and discard
  // clear timer + queued status; account change resets it too.
  assert.match(app, /clearSaveRetryTimer\(\);\s*\n\s*syncPlaylistMirrors\(\);/);
  assert.match(app, /resetSaveRetry\(\); \/\/ landed/);
  assert.match(app, /pendingOps = \[\];\s*\n\s*resetSaveRetry\(\);/);
  assert.match(app, /setSaveStatus\(''\); saveError = ''; resetSaveRetry\(\);/);
  // Held-for-role queue is not network-retried.
  assert.match(app, /resetSaveRetry\(\); \/\/ waiting on sign-in\/role/);
});

test('wiring: online and visibility return retry a network-queued save', () => {
  assert.match(app, /function retryQueuedSaveNow\(\) \{[\s\S]*?if \(!saveRetryPending \|\| !pendingOps\.length \|\| !navigator\.onLine\) return;/);
  assert.match(app, /window\.addEventListener\('online',[\s\S]*?if \(saveRetryPending\) retryQueuedSaveNow\(\);/);
  assert.match(app, /document\.addEventListener\('visibilitychange', \(\) => \{\s*\n\s*if \(document\.visibilityState === 'visible'\) retryQueuedSaveNow\(\);/);
  // Offline-queued saves also arm the pending flag for reconnect.
  assert.match(app, /saveRetryPending = true; \/\/ online\/visibility return retries it/);
  // Timer firing while offline does not burn the attempt.
  assert.match(app, /saveRetryAttempt = Math\.max\(0, saveRetryAttempt - 1\);/);
  // Offline at schedule time: no timer, wait-for-connection status.
  assert.match(app, /if \(!saveRetryPending \|\| !pendingOps\.length \|\| !navigator\.onLine\) return false;/);
  // New op supersedes a pending timer and re-arms the full schedule.
  assert.match(app, /clearSaveRetryTimer\(\);\s*\n\s*saveRetryAttempt = 0;\s*\n\}/);
  // In-flight guard: foreground retry cannot overlap an active save.
  assert.match(app, /async function syncQueued\(\) \{\s*\n\s*if \(saving \|\| !canSave\(\)\) return;/);
  // Account switch mid-save: stale catch cannot arm retry/status.
  assert.match(app, /accountNow !== saveAccountId/);
  // Cold start with a persisted sync-pending queue arms foreground retry.
  assert.match(app, /if \(pendingOps\.length && queue\?\.syncPending\) saveRetryPending = true;/);
  // Exhausted-while-online status offers the manual path.
  assert.match(app, /tap Retry save to try again/);
});

test('sw bumped for the shell change', () => {
  assert.match(read('sw.js'), /CACHE_VERSION = 'v98'/);
});
