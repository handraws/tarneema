// People (role management) + Activity (audit log) screens.
// Admin-only routes (#/people, #/activity); data comes from the
// library-ops Edge Function, which re-checks the admin role
// server-side on every call. No toasts — inline status lines only.

import { h, confirmDialog } from './ui.js';
import { roleLabel } from './account.js';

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
 * Locked-playlist assignment (admin only, enforced server-side):
 * pick one of your playlists, tick who it shows up for. Assigned
 * people see it locked/view-only in their Playlists; your edits
 * reflect for them. Untick to remove it from their account.
 */
function assignmentSection(ctx, getPeople) {
  const status = h('p', { class: 'hint people-status', 'aria-live': 'polite' }, 'Loading your playlists…');
  const select = h('select', { class: 'filter-select', 'aria-label': 'Playlist to assign' });
  const checks = h('div', { class: 'assign-checks' });
  const wrap = h('section', { class: 'assign-section' },
    h('h2', { class: 'view-title assign-title' }, '🔒 Locked playlists'),
    h('p', { class: 'hint' },
      'Pick one of your playlists and tick who it shows up for. ' +
      'They see it locked — view only, no edits — and your changes update for them.'),
    select, checks, status);
  let playlists = [];
  let assignments = [];
  const renderChecks = () => {
    const playlistId = select.value;
    checks.replaceChildren(...getPeople()
      .filter((p) => String(p.id) !== String(ctx.currentUserId))
      .map((person) => {
        const assigned = assignments.some((a) =>
          String(a.playlistId) === String(playlistId) && String(a.userId) === String(person.id));
        const box = h('input', { type: 'checkbox', checked: assigned });
        box.addEventListener('change', async () => {
          box.disabled = true;
          status.textContent = box.checked ? 'Assigning…' : 'Removing…';
          try {
            await ctx.callOp(box.checked ? 'assign-playlist' : 'unassign-playlist',
              { playlistId, userId: person.id });
            assignments = box.checked
              ? [...assignments, { playlistId, userId: person.id }]
              : assignments.filter((a) => !(String(a.playlistId) === String(playlistId) &&
                  String(a.userId) === String(person.id)));
            const name = playlists.find((p) => String(p.id) === String(playlistId))?.name || 'Playlist';
            status.textContent = box.checked
              ? `“${name}” now shows locked for ${person.displayName || person.email}.`
              : `“${name}” removed from ${person.displayName || person.email}.`;
          } catch (err) {
            box.checked = !box.checked;
            status.textContent = `Could not update: ${err.message}`;
          } finally { box.disabled = false; }
        });
        return h('label', { class: 'assign-check' }, box,
          h('span', { dir: 'auto' }, person.displayName || person.email));
      }));
    if (!checks.children.length) {
      checks.append(h('p', { class: 'empty-note' }, 'No other accounts yet.'));
    }
  };
  select.addEventListener('change', renderChecks);
  ctx.callOp('list-assignments', {})
    .then((data) => {
      playlists = Array.isArray(data.playlists) ? data.playlists : [];
      assignments = Array.isArray(data.assignments) ? data.assignments : [];
      select.replaceChildren(...playlists.map((p) =>
        h('option', { value: p.id }, p.name || '(untitled playlist)')));
      status.textContent = playlists.length
        ? 'Tick a person to show this playlist locked on their account.'
        : 'You have no synced playlists yet — sign in and open Playlists first.';
      renderChecks();
    })
    .catch((err) => {
      status.textContent = `Locked playlists unavailable: ${err.message} ` +
        '(the assigned-playlists SQL + updated library-ops function may still need deploying)';
    });
  return { wrap, refresh: renderChecks };
}

/**
 * People screen. ctx: { callOp(op, payload), rerender(), currentUserId }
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
      'Only you (Admin) can delete, change roles, or assign locked playlists.'),
    h('div', { class: 'library-controls' }, h('div', { class: 'search-wrap' }, searchInput)),
    statusEl,
    listEl,
  );

  let people = [];
  const assign = assignmentSection(ctx, () => people);
  wrap.append(assign.wrap);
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
          await ctx.callOp('set-role', { userId: person.id, role: nextRole });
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

  ctx.callOp('list-people', {})
    .then((data) => {
      people = Array.isArray(data.people) ? data.people : [];
      statusEl.textContent = `${people.length} account${people.length === 1 ? '' : 's'}`;
      renderList();
      assign.refresh();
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
  'assign-playlist': 'assigned locked playlist',
  'unassign-playlist': 'unassigned locked playlist',
};

/**
 * Activity screen. ctx: { callOp(op, payload), onReverted() }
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
    ctx.callOp('audit-list', { limit: 100 })
      .then((data) => {
        const entries = Array.isArray(data.entries) ? data.entries : [];
        statusEl.textContent = entries.length
          ? `${entries.length} recent change${entries.length === 1 ? '' : 's'}`
          : 'No changes recorded yet.';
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
