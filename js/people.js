// People (role management) + Activity (audit log) screens.
// Data is read directly from PostgREST (profiles / audit_log) under
// RLS — admin reads all profiles + audit, editors read own audit —
// so these screens work in staging where no library-ops Edge
// Function is deployed. Role + display-name changes go through the
// set_role / set_display_name RPCs (security definer, admin-checked;
// supabase/people.sql) with a direct profiles PATCH fallback (RLS +
// protect trigger enforce admin-only). Delete-user and change-email
// need the Auth Admin API, so they go through library-ops
// (admin-only ops); where that function is not deployed (staging)
// they fail with a clear message and nothing is changed locally.
// Admin accounts are protected: an admin cannot be deleted, have
// their email/access changed, or be renamed by someone else; your
// own row only allows a name change here (access/email via profile
// / Supabase dashboard). Revert still uses library-ops.
// No toasts — inline status lines only.

import { h, confirmDialog, openModal, field, overflowMenu } from './ui.js';
import { roleLabel, splitDisplayName, validateProfileInput } from './account.js';
import { avatarEl } from './live-set.js';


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
  const [profiles, audit, details] = await Promise.all([
    restProfiles(account),
    account.rest('/rest/v1/audit_log?select=actor_id,action,created_at&order=created_at.desc&limit=1000')
      .catch(() => []),
    account.rest('/rest/v1/rpc/people_admin_details', { method:'POST', body:{} }).catch(() => []),
  ]);
  const detailById = new Map((details||[]).map(r=>[String(r.id),r]));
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
    lastActiveAt: [counts.get(row.id)?.last, detailById.get(String(row.id))?.last_seen_at, row.updated_at].filter(Boolean).sort().at(-1),
    lastLoginAt: detailById.get(String(row.id))?.last_login_at || null,
    lastSeenAt: detailById.get(String(row.id))?.last_seen_at || null,
    isOnline: !!detailById.get(String(row.id))?.last_seen_at && Date.now()-Date.parse(detailById.get(String(row.id)).last_seen_at) < 75000,
    songsAdded: counts.get(row.id)?.added || 0,
    songsEdited: counts.get(row.id)?.edited || 0,
  }));
}

export async function setPersonRole(account, userId, role) {
  // RPC only: audited, admin-locked server-side. (Direct PATCH
  // fallback removed — column grants now forbid role PATCHes, and
  // people.sql is applied with the release.)
  await account.rest('/rest/v1/rpc/set_role', {
    method: 'POST', body: { target_id: userId, new_role: role },
  });
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Validate + normalise an email for change-email. */
export function validatePersonEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    return { ok: false, message: 'Enter a valid email address.' };
  }
  return { ok: true, email };
}

/**
 * Which ⋮ actions are allowed for a row. Admin rows are protected
 * (no delete / email / access change; another admin cannot be
 * renamed); your own row allows a name change only.
 */
export function personMenuState(person, currentUserId) {
  const isSelf = String(person?.id) === String(currentUserId);
  const isAdmin = person?.role === 'admin';
  return {
    isSelf,
    isAdmin,
    canChangeAccess: !isSelf && !isAdmin,
    canChangeName: isSelf || !isAdmin,
    canChangeEmail: !isSelf && !isAdmin,
    canDelete: !isSelf && !isAdmin,
  };
}

/**
 * Rename via the set_display_name RPC. First and last name are both
 * compulsory (same rule as the profile dialog); accepts either
 * { firstName, lastName } or a full-name string (split first/rest,
 * so a one-word string is rejected). Stored joined in display_name.
 */
export async function setPersonName(account, userId, rawName) {
  const checked = typeof rawName === 'string'
    ? validateProfileInput({ displayName: rawName })
    : validateProfileInput(rawName || {});
  if (!checked.ok) throw new Error(checked.message);
  const name = checked.displayName;
  await account.rest('/rest/v1/rpc/set_display_name', {
    method: 'POST', body: { target_id: userId, new_name: name },
  });
  return name;
}

/** Delete + email go through library-ops (Auth Admin API, admin-only). */
export async function deletePerson(callOp, userId) {
  if (typeof callOp !== 'function') {
    const err = new Error('library-ops is not available here.');
    err.code = 'unknown-op';
    throw err;
  }
  return callOp('delete-user', { userId });
}

export async function changePersonEmail(callOp, userId, rawEmail) {
  const checked = validatePersonEmail(rawEmail);
  if (!checked.ok) throw new Error(checked.message);
  if (typeof callOp !== 'function') {
    const err = new Error('library-ops is not available here.');
    err.code = 'unknown-op';
    throw err;
  }
  return callOp('change-email', { userId, email: checked.email });
}

/**
 * Friendly failure for a People action. An old/missing library-ops
 * function (staging, or not redeployed yet) must read as "not
 * available", never as a fake success.
 */
export function peopleOpError(err, action) {
  if (err?.code === 'unknown-op' || err?.status === 404 || err?.status === 0 ||
      err instanceof TypeError) {
    return `Could not ${action}: the updated library-ops function is not ` +
      'deployed on this project yet (staging has no function). Nothing was changed.';
  }
  return `Could not ${action}: ${err?.message || 'something went wrong.'}`;
}

const REVERTIBLE_ACTIONS = new Set([
  'add-song', 'edit-song', 'delete-song', 'review-tick', 'mark-ready',
  'duplicates-resolve', 'import-songs', 'restore-library', 'set-role',
]);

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
    revertible: !!row.before && REVERTIBLE_ACTIONS.has(row.action),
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
 * People screen. ctx: { account, callOp(op, payload), currentUserId }
 * Lists accounts with role pickers + a ⋮ menu per person (change
 * access level / name / email, delete user). Admin rows are
 * protected and your own row is name-only (personMenuState).
 * Search filters by name/email.
 */

export function filterPeople(people, { query = '', access = 'all', sort = 'joined-desc' } = {}) {
  const q = String(query).trim().toLowerCase();
  const time = (v) => { const t = Date.parse(v || ''); return Number.isNaN(t) ? 0 : t; };
  const shown = (people || []).filter((person) =>
    (access === 'all' || person.role === access) &&
    (!q || String(person.displayName || '').toLowerCase().includes(q) ||
      String(person.email || '').toLowerCase().includes(q)));
  const byName = (a, b) => String(a.displayName || a.email || '')
    .localeCompare(String(b.displayName || b.email || ''), undefined, { sensitivity: 'base' });
  const sorters = {
    'joined-desc': (a, b) => time(b.joinedAt) - time(a.joinedAt) || byName(a, b),
    'joined-asc': (a, b) => time(a.joinedAt) - time(b.joinedAt) || byName(a, b),
    'active-desc': (a, b) => time(b.lastActiveAt) - time(a.lastActiveAt) || byName(a, b),
    'active-asc': (a, b) => time(a.lastActiveAt) - time(b.lastActiveAt) || byName(a, b),
    'name-asc': byName,
    'name-desc': (a, b) => byName(b, a),
  };
  return shown.sort(sorters[sort] || sorters['joined-desc']);
}

export function peopleView(ctx) {
  const wrap = h('div', { class: 'view people-view' });
  const statusEl = h('p', { class: 'hint people-status', 'aria-live': 'polite' }, 'Loading people…');
  const listEl = h('div', { class: 'song-list people-list' });
  const searchInput = h('input', {
    class: 'search-input', type: 'search', placeholder: 'Search name or email…',
    'aria-label': 'Search people by name or email', dir: 'ltr',
  });
  const accessSelect = h('select', { class: 'filter-select people-filter', 'aria-label': 'Filter by access level' },
    h('option', { value: 'all' }, 'All access'),
    h('option', { value: 'viewer' }, 'Viewers'),
    h('option', { value: 'contributor' }, 'Contributors'),
    h('option', { value: 'editor' }, 'Editors'),
    h('option', { value: 'admin' }, 'Admins'));
  const sortSelect = h('select', { class: 'filter-select people-filter', 'aria-label': 'Sort people' },
    h('option', { value: 'joined-desc' }, 'Joined: newest'),
    h('option', { value: 'joined-asc' }, 'Joined: oldest'),
    h('option', { value: 'active-desc' }, 'Last active: recent'),
    h('option', { value: 'active-asc' }, 'Last active: oldest'),
    h('option', { value: 'name-asc' }, 'Name A–Z'),
    h('option', { value: 'name-desc' }, 'Name Z–A'));
  wrap.append(
    h('h1', { class: 'view-title' }, 'People'),
    h('p', { class: 'hint' },
      'Viewers can view songs. Contributors can add new songs. ' +
      'Editors can add and edit songs and work the review queue. ' +
      'Only you (Admin) can delete songs or change roles. ' +
      'Tap ⋮ on a person to change their name or email, or delete them.'),
    h('div', { class: 'library-controls' }, h('div', { class: 'search-wrap' }, searchInput)),
    h('div', { class: 'people-filters' }, accessSelect, sortSelect),
    statusEl,
    listEl,
  );

  let people = [];
  let busy = false;
  const label = (person) => person.displayName || person.email || '(no name)';

  async function applyRole(person, nextRole) {
    statusEl.textContent = 'Saving role…';
    await setPersonRole(ctx.account, person.id, nextRole);
    person.role = nextRole;
    statusEl.textContent = `${label(person)} is now ${roleLabel(nextRole)}.`;
    renderList();
  }

  async function changeAccess(person) {
    const select = h('select', {
      class: 'field-input', 'aria-label': `Access level for ${label(person)}`,
    });
    for (const role of ASSIGNABLE_ROLES) {
      const option = h('option', { value: role }, roleLabel(role));
      if (person.role === role) option.selected = true;
      select.append(option);
    }
    const errorEl = h('p', { class: 'hint people-dialog-error', 'aria-live': 'polite' });
    await openModal({
      title: 'Change access level',
      body: h('div', { class: 'people-dialog' },
        h('p', { class: 'modal-message' },
          `${label(person)} is currently ${roleLabel(person.role)}. ` +
          'A new level takes effect on their next save.'),
        field('Access level', select),
        errorEl),
      actions: [
        { label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) },
        {
          label: 'Save access level', kind: 'primary',
          onClick: async (close) => {
            if (select.value === person.role) { close(null); return; }
            try {
              await applyRole(person, select.value);
              close(true);
            } catch (err) {
              errorEl.textContent = peopleOpError(err, 'change access level');
              return false;
            }
          },
        },
      ],
    });
  }

  async function changeName(person) {
    // First + last name, both compulsory — same split/join rule as
    // the profile dialog. A legacy one-word name pre-fills first
    // name only, so the admin must add the last name to save.
    const existing = splitDisplayName(person.displayName || '');
    const firstInput = h('input', {
      class: 'field-input', type: 'text', dir: 'auto', maxlength: 100,
      autocomplete: 'given-name', required: true,
      value: existing.firstName,
      'aria-label': `First name for ${label(person)}`,
    });
    const lastInput = h('input', {
      class: 'field-input', type: 'text', dir: 'auto', maxlength: 100,
      autocomplete: 'family-name', required: true,
      value: existing.lastName,
      'aria-label': `Last name for ${label(person)}`,
    });
    const errorEl = h('p', { class: 'hint people-dialog-error', 'aria-live': 'polite' });
    await openModal({
      title: 'Change name',
      onOpen: () => {
        if (existing.firstName && !existing.lastName) {
          requestAnimationFrame(() => lastInput.focus());
        }
      },
      body: h('div', { class: 'people-dialog' },
        h('p', { class: 'modal-message' },
          'This is the full name the band sees for this person. ' +
          'First and last name are both required.'),
        field('First name (required)', firstInput),
        field('Last name (required)', lastInput),
        errorEl),
      actions: [
        { label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) },
        {
          label: 'Save name', kind: 'primary',
          onClick: async (close) => {
            const checked = validateProfileInput({
              firstName: firstInput.value, lastName: lastInput.value,
            });
            if (!checked.ok) {
              errorEl.textContent = checked.message;
              (checked.field === 'lastName' ? lastInput : firstInput).focus();
              return false;
            }
            if (checked.displayName === (person.displayName || '')) {
              close(null); return;
            }
            try {
              statusEl.textContent = 'Saving name…';
              person.displayName = await setPersonName(ctx.account, person.id, {
                firstName: checked.firstName, lastName: checked.lastName,
              });
              statusEl.textContent = `Name changed to ${person.displayName}.`;
              renderList();
              close(true);
            } catch (err) {
              errorEl.textContent = peopleOpError(err, 'change name');
              return false;
            }
          },
        },
      ],
    });
  }

  async function changeEmail(person) {
    const input = h('input', {
      class: 'field-input', type: 'email', dir: 'ltr', autocomplete: 'off',
      value: person.email || '', 'aria-label': `New email for ${label(person)}`,
    });
    const errorEl = h('p', { class: 'hint people-dialog-error', 'aria-live': 'polite' });
    await openModal({
      title: 'Change email',
      body: h('div', { class: 'people-dialog' },
        h('p', { class: 'modal-message' },
          `${label(person)} will sign in with the new email from now on — ` +
          'sign-in codes go to the new address and the old email stops working. ' +
          'Their playlists and access level stay the same.'),
        field('New email', input),
        errorEl),
      actions: [
        { label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) },
        {
          label: 'Change email', kind: 'primary',
          onClick: async (close) => {
            const checked = validatePersonEmail(input.value);
            if (!checked.ok) { errorEl.textContent = checked.message; return false; }
            if (checked.email === String(person.email || '').toLowerCase()) {
              errorEl.textContent = 'That is already their email.';
              return false;
            }
            const ok = await confirmDialog({
              title: 'Change email?',
              message:
                `Change ${label(person)} from ${person.email} to ${checked.email}? ` +
                'They will need the new email to sign in.',
              confirmLabel: 'Yes, change email',
              cancelLabel: 'Cancel',
            });
            if (!ok) return false;
            try {
              statusEl.textContent = 'Changing email…';
              await changePersonEmail(ctx.callOp, person.id, checked.email);
              person.email = checked.email;
              statusEl.textContent =
                `${label(person)} will now sign in as ${checked.email}.`;
              renderList();
              close(true);
            } catch (err) {
              statusEl.textContent = peopleOpError(err, 'change email');
              errorEl.textContent = statusEl.textContent;
              return false;
            }
          },
        },
      ],
    });
  }

  async function deleteUser(person) {
    const input = h('input', {
      class: 'field-input', type: 'text', dir: 'ltr', autocomplete: 'off',
      placeholder: 'DELETE', 'aria-label': 'Type DELETE to confirm',
    });
    const errorEl = h('p', { class: 'hint people-dialog-error', 'aria-live': 'polite' });
    await openModal({
      title: 'Delete user?',
      body: h('div', { class: 'people-dialog' },
        h('p', { class: 'modal-message' },
          `Permanently delete ${label(person)} (${person.email || 'no email'})? ` +
          'Their account, playlists, favourites, live-set memberships and ' +
          'any live sets they own are removed. Songs they added or edited ' +
          'stay in the library. This cannot be undone.'),
        field('Type DELETE to confirm', input),
        errorEl),
      actions: [
        { label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) },
        {
          label: 'Delete user', kind: 'danger',
          onClick: async (close) => {
            if (input.value.trim() !== 'DELETE') {
              errorEl.textContent = 'Type DELETE to confirm, or Cancel.';
              return false;
            }
            try {
              statusEl.textContent = 'Deleting user…';
              await deletePerson(ctx.callOp, person.id);
              people = people.filter((row) => String(row.id) !== String(person.id));
              statusEl.textContent = `${label(person)} deleted. ` +
                `${people.length} account${people.length === 1 ? '' : 's'} left.`;
              renderList();
              close(true);
            } catch (err) {
              statusEl.textContent = peopleOpError(err, 'delete user');
              errorEl.textContent = statusEl.textContent;
              return false;
            }
          },
        },
      ],
    });
  }

  const guarded = (fn) => async (person) => {
    if (busy) return;
    busy = true;
    try { await fn(person); } finally { busy = false; }
  };

  const showProfile = (person) => openModal({
    title: label(person),
    body: h('div', { class:'people-profile-popup' },
      avatarEl({display_name:person.displayName,email:person.email,avatar_url:person.avatarUrl}, `live-avatar live-avatar-large people-avatar${person.isOnline?' people-online':''}`),
      h('dl',{class:'people-profile-fields'},
        h('dt',{},'Full name'),h('dd',{},label(person)),
        h('dt',{},'Email'),h('dd',{dir:'ltr'},person.email||'—'),
        h('dt',{},'Access'),h('dd',{},roleLabel(person.role)),
        h('dt',{},'Date joined'),h('dd',{},fmtDateTime(person.joinedAt)),
        h('dt',{},'Last login'),h('dd',{},fmtDateTime(person.lastLoginAt)),
        h('dt',{},'Last active'),h('dd',{},fmtDateTime(person.lastActiveAt)),
        h('dt',{},'Songs added'),h('dd',{},String(person.songsAdded||0)),
        h('dt',{},'Songs edited'),h('dd',{},String(person.songsEdited||0)))),
    actions:[{label:'Close',kind:'primary',onClick:(close)=>close(true)}],
  });
  const renderList = () => {
    const shown = filterPeople(people, {
      query: searchInput.value, access: accessSelect.value, sort: sortSelect.value,
    });
    if (people.length) {
      const counts = {};
      for (const person of people) counts[person.role] = (counts[person.role] || 0) + 1;
      statusEl.textContent =
        `Showing ${shown.length} of ${people.length} · ` +
        ['viewer', 'contributor', 'editor', 'admin']
          .filter((role) => counts[role])
          .map((role) => `${counts[role]} ${roleLabel(role).toLowerCase()}${counts[role] === 1 ? '' : 's'}`)
          .join(' · ');
    }
    listEl.replaceChildren(...shown.map((person) => {
      const menu = personMenuState(person, ctx.currentUserId);
      const protectedReason = menu.isSelf
        ? 'You cannot do this to your own account here'
        : 'Admin accounts are protected';
      const actions = overflowMenu([
        {
          label: 'Change access level',
          ariaLabel: `Change access level for ${label(person)}`,
          disabled: !menu.canChangeAccess,
          title: menu.canChangeAccess ? '' : protectedReason,
          onClick: () => guarded(changeAccess)(person),
        },
        {
          label: 'Change name',
          ariaLabel: `Change name for ${label(person)}`,
          disabled: !menu.canChangeName,
          title: menu.canChangeName ? '' : protectedReason,
          onClick: () => guarded(changeName)(person),
        },
        {
          label: 'Change email',
          ariaLabel: `Change email for ${label(person)}`,
          disabled: !menu.canChangeEmail,
          title: menu.canChangeEmail ? '' : protectedReason,
          onClick: () => guarded(changeEmail)(person),
        },
        {
          label: 'Delete user',
          ariaLabel: `Delete ${label(person)}`,
          danger: true,
          disabled: !menu.canDelete,
          title: menu.canDelete ? '' : protectedReason,
          onClick: () => guarded(deleteUser)(person),
        },
      ], { ariaLabel: `Options for ${label(person)}` });
      return h('div', { class: 'song-card people-card' },
        avatarEl({ display_name: person.displayName, email: person.email, avatar_url: person.avatarUrl }, `live-avatar people-avatar${person.isOnline?' people-online':''}`),
        h('button', { type:'button', class:'people-profile-open', onclick:()=>showProfile(person), 'aria-label':`View profile for ${label(person)}` },
          h('span', { class: 'song-card-title people-name', dir: 'auto' }, label(person)),
          h('span', { class: 'people-meta' }, `Last active ${fmtDateTime(person.lastActiveAt)}`)),
        actions,
      );
    }));
    if (!shown.length) {
      listEl.append(h('p', { class: 'empty-note' },
        people.length ? 'No one matches those filters.' : 'No accounts yet.'));
    }
  };
  searchInput.addEventListener('input', renderList);
  accessSelect.addEventListener('change', renderList);
  sortSelect.addEventListener('change', renderList);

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
  'set-name': 'changed name for',
  'change-email': 'changed email for',
  'delete-user': 'deleted user',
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
