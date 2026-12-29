// People (role management) + Activity (audit log) screens.
// Data is read directly from PostgREST (profiles / audit_log) under
// RLS — admin reads all profiles + audit, editors read own audit —
// so these screens work in staging where no library-ops Edge
// Function is deployed. Role changes go through the set_role RPC
// (security definer, admin-checked; supabase/people.sql) with a
// direct profiles PATCH fallback (RLS + protect trigger enforce
// admin-only). Revert still uses library-ops (production).
// No toasts — inline status lines only.

import { h, confirmDialog } from './ui.js';
import { roleLabel } from './account.js';


async function restProfiles(account) {
  try {
    return await account.rest(
      '/rest/v1/profiles?select=id,email,display_name,role,avatar_url,created_at,updated_at&order=created_at.asc');
  } catch (err) {
    // avatar_url arrives with live-set.sql; retry without it.
    if (err.status === 400) {
      return account.rest(
        '/rest/v1/profiles?select=id,email,display_name,role,created_at,updated_at&order=created_at.asc');
    }
    throw err;
  }
}

export async function loadPeople(account) {
  const [profiles, audit] = await Promise.all([
    restProfiles(account),
    account.rest('/rest/v1/audit_log?select=actor_id,action,created_at&order=created_at.desc&limit=1000')
      .catch(() => []),
  ]);
  const counts = new Map();
  for (const row of audit || []) {
    if (!row.actor_id) continue;
    const c = counts.get(row.actor_id) || { added: 0, edited: 0, last: null };
    if (row.action === 'add-song') c.added += 1;
    if (row.action === 'edit-song') c.edited += 1;
    if (!c.last) c.last = row.created_at;
    counts.set(row.actor_id, c);
  }
  return (profiles || []).map((row) => ({
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    avatarUrl: row.avatar_url || null,
    joinedAt: row.created_at,
    lastActiveAt: counts.get(row.id)?.last || row.updated_at,
    songsAdded: counts.get(row.id)?.added || 0,
    songsEdited: counts.get(row.id)?.edited || 0,
  }));
}

export async function setPersonRole(account, userId, role) {
  try {
    await account.rest('/rest/v1/rpc/set_role', {
      method: 'POST', body: { target_id: userId, new_role: role },
    });
  } catch (err) {
    // RPC not applied yet (older prod): direct PATCH, still guarded
    // by profiles RLS (admin all) + protect_profile_role trigger.
    if (err.status !== 404 && err.code !== 'PGRST202') throw err;
    await account.rest(`/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`, {
      method: 'PATCH', body: { role },
      headers: { Prefer: 'return=minimal' },
    });
  }
}

export async function loadActivity(account) {
  const [entries, profiles] = await Promise.all([
    account.rest('/rest/v1/audit_log?select=id,actor_id,role_at_time,action,song_id,song_title,before,created_at&order=created_at.desc&limit=100'),
    restProfiles(account).catch(() => []),
  ]);
  const names = new Map((profiles || []).map((row) =>
    [row.id, row.display_name || row.email || 'Someone']));
  return (entries || []).map((row) => ({
    id: row.id,
    actorName: names.get(row.actor_id) || 'Someone',
    roleAtTime: row.role_at_time,
    action: row.action,
    songTitle: row.song_title,
    createdAt: row.created_at,
    revertible: !!row.before,
  }));
}

const ASSIGNABLE_ROLES = ['viewer', 'contributor', 'editor'];

function fmtDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime())
    ? '—'
    : d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
}

function fmtDateTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime())
    ? '—'
    : d.toLocaleString([], {
        day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
      });
}

/**
 * People screen. ctx: { account, rerender(), currentUserId }
 * Lists accounts with role pickers (viewer/contributor/editor); the
 * admin row is locked. Search filters by name/email.
 */
export function peopleView(ctx) {
  const wrap = h('div', { class: 'view people-view' });
  const statusEl = h('p', { class: 'hint people-status', 'aria-live': 'polite' }, 'Loading people…');
  const listEl = h('div', { class: 'song-list people-list' });
  const searchInput = h('input', {
    class: 'search-input', type: 'search', placeholder: 'Search name or email…',
    'aria-label': 'Search people by name or email', dir: 'ltr',
  });
  wrap.append(
    h('h1', { class: 'view-title' }, 'People'),
    h('p', { class: 'hint' },
      'Viewers can view songs. Contributors can add new songs. ' +
      'Editors can add and edit songs and work the review queue. ' +
      'Only you (Admin) can delete songs or change roles.'),
    h('div', { class: 'library-controls' }, h('div', { class: 'search-wrap' }, searchInput)),
    statusEl,
    listEl,
  );

  let people = [];
  const renderList = () => {
    const query = searchInput.value.trim().toLowerCase();
    const shown = people.filter((person) =>
      !query ||
      String(person.displayName || '').toLowerCase().includes(query) ||
      String(person.email || '').toLowerCase().includes(query));
    listEl.replaceChildren(...shown.map((person) => {
      const isSelf = String(person.id) === String(ctx.currentUserId);
      const locked = person.role === 'admin';
      const select = h('select', {
        class: 'filter-select people-role-select',
        'aria-label': `Role for ${person.displayName || person.email}`,
        disabled: locked,
      });
      if (locked) {
        select.append(h('option', { value: 'admin', selected: true }, 'Admin'));
      } else {
        for (const role of ASSIGNABLE_ROLES) {
          const option = h('option', { value: role }, roleLabel(role));
          if (person.role === role) option.selected = true;
          select.append(option);
        }
      }
      select.addEventListener('change', async () => {
        const nextRole = select.value;
        const previousRole = person.role;
        const ok = await confirmDialog({
          title: 'Change role?',
          message:
            `Make ${person.displayName || person.email} a ${roleLabel(nextRole)}? ` +
            'It takes effect on their next save.',
          confirmLabel: `Make ${roleLabel(nextRole)}`,
          cancelLabel: 'Cancel',
        });
        if (!ok) {
          select.value = previousRole;
          return;
        }
        statusEl.textContent = 'Saving role…';
        try {
          await setPersonRole(ctx.account, person.id, nextRole);
          person.role = nextRole;
          statusEl.textContent =
            `${person.displayName || person.email} is now ${roleLabel(nextRole)}.`;
        } catch (err) {
          select.value = previousRole;
          statusEl.textContent = `Could not change role: ${err.message}`;
        }
      });
      return h('div', { class: 'song-card people-card' },
        h('span', { class: 'song-card-main' },
          h('span', { class: 'song-card-title', dir: 'auto' },
            person.displayName || person.email || '(no name)'),
          h('span', { class: 'song-card-sub' },
            [
              person.displayName && person.email ? person.email : null,
              isSelf ? 'you' : null,
              `joined ${fmtDate(person.joinedAt)}`,
              `last active ${fmtDate(person.lastActiveAt)}`,
              `${person.songsAdded || 0} added · ${person.songsEdited || 0} edited`,
            ].filter(Boolean).join(' · '))),
        h('span', { class: 'badge badge-role' }, roleLabel(person.role)),
        select,
      );
    }));
    if (!shown.length) {
      listEl.append(h('p', { class: 'empty-note' },
        people.length ? 'No one matches that search.' : 'No accounts yet.'));
    }
  };
  searchInput.addEventListener('input', renderList);

  loadPeople(ctx.account)
    .then((rows) => {
      people = rows;
      statusEl.textContent = `${people.length} account${people.length === 1 ? '' : 's'}`;
      renderList();
    })
    .catch((err) => {
      statusEl.textContent = err.status === 403
        ? 'Only Admin can see People.'
        : `Could not load people: ${err.message}`;
    });
  return wrap;
}

const ACTION_LABELS = {
  'add-song': 'added',
  'edit-song': 'edited',
  'delete-song': 'deleted',
  'review-tick': 'ticked review on',
  'mark-ready': 'marked ready',
  'duplicates-resolve': 'resolved duplicates',
  'import-songs': 'imported',
  'restore-library': 'restored',
  'set-role': 'changed role for',
  'audit-revert': 'reverted a change to',
  'live-set-create': 'created live set',
  'live-set-add': 'added to live set',
  'live-set-remove': 'removed from live set',
  'live-set-key': 'changed key in live set',
};

/**
 * Activity screen. ctx: { account, callOp(op, payload), onReverted() }
 * Admin sees everyone; editors see their own (server-filtered).
 * Revert buttons are admin-only (ctx.canRevert).
 */
export function activityView(ctx) {
  const wrap = h('div', { class: 'view activity-view' });
  const statusEl = h('p', { class: 'hint people-status', 'aria-live': 'polite' }, 'Loading activity…');
  const listEl = h('div', { class: 'song-list activity-list' });
  wrap.append(
    h('h1', { class: 'view-title' }, 'Activity'),
    h('p', { class: 'hint' },
      'Every add, edit, delete and role change, newest first.' +
      (ctx.canRevert ? ' Revert puts a song back how it was.' : '')),
    statusEl,
    listEl,
  );

  const load = () => {
    loadActivity(ctx.account)
      .then((entries) => {
        statusEl.textContent = entries.length
          ? `${entries.length} recent change${entries.length === 1 ? '' : 's'}`
          : 'No changes recorded yet — song edits, role changes and live-set changes will appear here. (Staging starts empty; that is normal.)';
        listEl.replaceChildren(...entries.map((entry) => {
          const verb = ACTION_LABELS[entry.action] || entry.action;
          return h('div', { class: 'song-card activity-card' },
            h('span', { class: 'song-card-main' },
              h('span', { class: 'song-card-title', dir: 'auto' },
                `${entry.actorName} ${verb} ${entry.songTitle ? `«${entry.songTitle}»` : ''}`.trim()),
              h('span', { class: 'song-card-sub' },
                `${fmtDateTime(entry.createdAt)} · ${roleLabel(entry.roleAtTime)}`)),
            ctx.canRevert && entry.revertible
              ? h('button', {
                  type: 'button', class: 'btn btn-small',
                  onclick: async () => {
                    const ok = await confirmDialog({
                      title: 'Revert this change?',
                      message:
                        `Undo “${entry.actorName} ${verb} ${entry.songTitle ? `«${entry.songTitle}»` : ''}”? ` +
                        'The library goes back to how it was before that change.',
                      confirmLabel: 'Revert',
                      cancelLabel: 'Cancel',
                      danger: true,
                    });
                    if (!ok) return;
                    statusEl.textContent = 'Reverting…';
                    try {
                      await ctx.callOp('audit-revert', { auditId: entry.id });
                      statusEl.textContent = 'Reverted ✓ Reloading activity…';
                      if (ctx.onReverted) ctx.onReverted();
                      load();
                    } catch (err) {
                      statusEl.textContent = `Could not revert: ${err.message}`;
                    }
                  },
                }, '↩ Revert')
              : null,
          );
        }));
      })
      .catch((err) => {
        statusEl.textContent = `Could not load activity: ${err.message}`;
      });
  };
  load();
  return wrap;
}
