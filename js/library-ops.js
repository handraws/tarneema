// Role-based library operations (client side).
//
// The app never sends a whole library to the Edge Function for normal
// editing: each Done-editing / review / duplicates decision becomes one
// named operation, queued locally (offline-safe) and replayed in order
// to supabase/functions/library-ops, which re-checks the caller's role
// server-side before applying it to library.json on GitHub. Hiding a
// button here is only UX — enforcement lives in the function.

import { normalizeRole, roleRank } from './account.js';

/** Minimum role per operation. Mirrors the Edge Function's table. */
export const OP_MIN_ROLE = {
  'add-song': 'contributor',
  'edit-song': 'editor',
  'delete-song': 'admin',
  'review-tick': 'editor',
  'mark-ready': 'editor',
  'duplicates-resolve': 'admin',
  'import-songs': 'admin',
  'restore-library': 'admin',
  'set-role': 'admin',
  'delete-user': 'admin',
  'change-email': 'admin',
  'list-people': 'admin',
  'audit-list': 'editor', // editors see own entries; admin sees all
  'audit-revert': 'admin',
};

export function opMinRole(op) {
  return OP_MIN_ROLE[op] || null;
}

export function canPerformOp(role, op) {
  const min = opMinRole(op);
  if (!min || !role) return false;
  return roleRank(normalizeRole(role)) >= roleRank(min);
}

let opCounter = 0;

/** One queued operation. `id` makes replay idempotent-ish client-side. */
export function makeOp(op, payload = {}, now = Date.now()) {
  opCounter += 1;
  return {
    id: `op-${now}-${opCounter}-${Math.random().toString(36).slice(2, 8)}`,
    op,
    payload,
    queuedAt: new Date(now).toISOString(),
  };
}

// People admin ops are immediate-only: never queue them offline for
// a later replay (a queued delete/email change landing days later
// would be a nasty surprise). They are also not library ops.
export const NON_QUEUEABLE_OPS = new Set(['delete-user', 'change-email']);

/** Sanitise a persisted ops queue (array of makeOp entries). */
export function normalizeOpsQueue(data) {
  if (!Array.isArray(data)) return [];
  return data.filter(
    (entry) =>
      entry &&
      typeof entry === 'object' &&
      typeof entry.op === 'string' &&
      opMinRole(entry.op) &&
      !NON_QUEUEABLE_OPS.has(entry.op) &&
      entry.payload &&
      typeof entry.payload === 'object',
  ).map((entry) => ({
    id: String(entry.id || `op-${entry.op}`),
    op: entry.op,
    payload: entry.payload,
    queuedAt: entry.queuedAt || null,
  }));
}

/**
 * Replay queued ops in order through `send(op, payload)`.
 * Stops at the first failure (order matters: add then edit), returns
 * { sent, remaining, error } — remaining keeps the failed op first so
 * a later retry resumes exactly there. Network-shaped errors and
 * server errors both stop replay; the caller decides the message.
 */
export async function replayOps(queue, send) {
  const ops = normalizeOpsQueue(queue);
  let sent = 0;
  for (let i = 0; i < ops.length; i += 1) {
    try {
      await send(ops[i].op, ops[i].payload);
      sent += 1;
    } catch (error) {
      return { sent, remaining: ops.slice(i), error };
    }
  }
  return { sent, remaining: [], error: null };
}

/** Friendly save-status line for a failed op replay. */
export function opErrorMessage(error) {
  if (!error) return '';
  if (error.status === 403) {
    return 'Your account role does not allow that change — it is kept on this device.';
  }
  if (error.status === 409) {
    return `Save conflict: ${error.message} Your change is kept on this device — tap Save to retry.`;
  }
  if (error.status === 429) {
    return 'Daily limit reached for your role — changes are kept on this device.';
  }
  if (error instanceof TypeError) {
    return 'Could not reach the server — edits queued, will sync when online';
  }
  return `Save failed: ${error.message}`;
}
