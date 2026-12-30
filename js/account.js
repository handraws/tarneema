// Tarneema accounts (Phase 1 scaffold): optional Supabase sign-in.
//
// Design rules from the accounts plan:
// - Guest mode is first-class and unchanged. Accounts only ADD sync
//   (later phase); nothing here may block first paint or song viewing.
// - Disabled unless config.json carries supabaseUrl + supabaseAnonKey.
//   With either empty, accountsEnabled() is false, no UI renders, and
//   no network call is ever made — the app is byte-for-byte today's.
// - Staging override: on a *.pages.dev hostname (Cloudflare Pages),
//   resolveConfig() swaps in the staging Supabase project below so a
//   staging deploy can never read/write production data. Every other
//   hostname — production handraws.github.io included — gets the
//   config.json values untouched.
// - Backend paused/unreachable degrades quietly: a small "Sync
//   unavailable" note in the sidebar Account section, no toasts, and
//   the library/playlists keep working from local storage.
// - Minimal fetch client instead of vendoring supabase-js: the auth
//   surface we need (Google OAuth, magic link, refresh, sign out,
//   profile read) is a handful of REST calls, and PKCE keeps the
//   OAuth callback in the query string (?code=…) so it never collides
//   with the app's hash routing. No build step, nothing to precache.

export const ROLES = ['viewer', 'contributor', 'editor', 'admin'];

const SESSION_KEY = 'tarneema.account.session';
const VERIFIER_KEY = 'tarneema.account.pkce-verifier';

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

/**
 * Staging Supabase project (publishable key — public by design, same
 * as the production one in config.json; RLS is the real gate). Only
 * ever used on *.pages.dev hostnames; see resolveConfig().
 */
export const STAGING_SUPABASE = Object.freeze({
  supabaseUrl: 'https://jpakrrkzpmervlbjnftb.supabase.co',
  supabaseAnonKey: 'sb_publishable_4mA1S2ImdHCIZ6H5ymt98Q_rqEmBUu2',
});

/** True only for Cloudflare Pages hostnames (e.g. tarneema.pages.dev,
 *  abc123.tarneema.pages.dev). Lookalikes do not match: bare
 *  'pages.dev', 'evilpages.dev', 'x.pages.dev.evil.com'. */
export function isStagingHostname(hostname) {
  return (
    typeof hostname === 'string' &&
    hostname.toLowerCase().replace(/\.$/, '').endsWith('.pages.dev')
  );
}

/**
 * Pure config resolution. Staging hostnames get the staging Supabase
 * project (plus environment:'staging' for the UI marker) layered over
 * the fetched config, so staging works even if config.json failed to
 * load. Any other hostname returns the config object itself,
 * unchanged — production behaviour is identical to before.
 */
const PRODUCTION_HOSTNAMES = new Set(['handraws.github.io', 'localhost', '127.0.0.1']);

export function resolveConfig(config, hostname) {
  if (isStagingHostname(hostname)) {
    return { ...(config || {}), ...STAGING_SUPABASE, environment: 'staging' };
  }
  const host = typeof hostname === 'string' ? hostname.toLowerCase().replace(/\.$/, '') : '';
  if (PRODUCTION_HOSTNAMES.has(host)) return config;
  // Fail closed (ChatGPT/Gemini review): an unrecognised host — e.g. a
  // future custom staging domain — must never silently use production
  // Supabase. Accounts disabled; library/playlists work locally.
  return { ...(config || {}), supabaseUrl: '', supabaseAnonKey: '', environment: 'unknown' };
}

/** Accounts are on only when both public config values are present. */
export function accountsEnabled(config) {
  return Boolean(
    config &&
      typeof config.supabaseUrl === 'string' &&
      config.supabaseUrl.trim() &&
      typeof config.supabaseAnonKey === 'string' &&
      config.supabaseAnonKey.trim(),
  );
}

export function normalizeRole(role) {
  return ROLES.includes(role) ? role : 'viewer';
}

export function roleRank(role) {
  return ROLES.indexOf(normalizeRole(role));
}

/**
 * Permission matrix (plan §3.4). Client-side gating only decides what
 * UI to show — real enforcement is server-side (RLS + Edge Function).
 * Guests (role null) get viewer-equivalent viewing with local data.
 */
export function can(role, action) {
  const rank = roleRank(role);
  switch (action) {
    case 'view':
    case 'ownPlaylists':
    case 'share':
    case 'print':
      return true;
    case 'addSong': // contributor and up; publishes directly (decided)
      return rank >= roleRank('contributor');
    case 'editSong':
    case 'reviewQueue':
      return rank >= roleRank('editor');
    case 'deleteSong':
    case 'duplicates':
    case 'importRestore':
    case 'manageRoles':
    case 'database':
      return rank >= roleRank('admin');
    default:
      return false;
  }
}

export const canAdd = (role) => can(role, 'addSong');
/** Queue/save status is editor-workflow state: viewers and guests
 *  never see it (it may be stale from a previous account). */
export const canSeeSaveStatus = (role) => can(role, 'addSong');
/** One-off confirmations expire; waiting/error states persist. */
export const isTransientSaveStatus = (text) =>
  /^(Saved ✓|Queued changes discarded|Song updated|This song was deleted)/.test(text || '');
export const canEdit = (role) => can(role, 'editSong');
export const isAdminRole = (role) => can(role, 'manageRoles');

export function roleLabel(role) {
  switch (normalizeRole(role)) {
    case 'admin': return 'Admin';
    case 'editor': return 'Editor';
    case 'contributor': return 'Contributor';
    default: return 'Viewer';
  }
}

/** Session is usable until shortly before its access token expires. */
export function sessionFresh(session, nowSeconds = Date.now() / 1000) {
  return Boolean(
    session &&
      session.access_token &&
      session.refresh_token &&
      Number(session.expires_at) > nowSeconds + 30,
  );
}

/**
 * Split a stored display_name into first/last name. Storage stays a
 * single display_name column (the full name the band sees); the
 * profile form edits it as two compulsory fields. First word is the
 * first name, everything after it is the last name ("Mary Jane
 * Watson" -> Mary / Jane Watson), so existing multi-word names
 * round-trip unchanged. A one-word name has no last name yet.
 */
// Bidi controls / BOM / zero-width space have no place in a name
// and can make the displayed full name render misleadingly.
// (ZWNJ/ZWJ are kept: they are meaningful in Arabic-script names.)
const NAME_JUNK_RE = /[\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const cleanNamePart = (value) =>
  String(value || '').replace(NAME_JUNK_RE, '').trim().replace(/\s+/g, ' ');

export function splitDisplayName(displayName) {
  const parts = cleanNamePart(displayName).split(/\s+/).filter(Boolean);
  return {
    firstName: parts[0] || '',
    lastName: parts.slice(1).join(' '),
  };
}

/** Join first/last into the stored/displayed full name. */
export function joinDisplayName(firstName, lastName) {
  return [firstName, lastName]
    .map(cleanNamePart)
    .filter(Boolean)
    .join(' ');
}

/**
 * True only when a signed-in user's loaded profile is missing a
 * first OR last name — the one case app.js must prompt (the band
 * sees full names/avatars in Live Set presence and member lists).
 * This includes legacy one-word names: those users are prompted to
 * add their last name. Guests/disabled never prompt, and neither
 * does 'unavailable' or a missing profile row: the name is simply
 * unknown then, and prompting could trap the user behind a save
 * that cannot land (offline, or no profile row to PATCH).
 */
export function needsDisplayName(state) {
  if (!state || state.status !== 'signed-in' || !state.profile) {
    return false;
  }
  const { firstName, lastName } = splitDisplayName(state.profile.display_name);
  return !firstName || !lastName;
}

/**
 * Profile form validation (sidebar Profile dialog + the required
 * name prompt share it): first and last name are both compulsory;
 * avatarUrl is the public URL of an uploaded photo (mirrors the
 * avatar_url check constraint in supabase/live-set.sql). Accepts
 * either { firstName, lastName } or a legacy { displayName } (split
 * first/rest — a one-word displayName fails for missing last name).
 * Returns the trimmed values to save (displayName is the joined
 * full name for the display_name column), or a friendly message
 * with `field` naming the input to focus.
 */
export function validateProfileInput({ firstName, lastName, displayName, avatarUrl } = {}) {
  let first = cleanNamePart(firstName);
  let last = cleanNamePart(lastName);
  if (!first && !last && displayName !== undefined) {
    ({ firstName: first, lastName: last } = splitDisplayName(displayName));
  }
  if (!first) {
    return {
      ok: false, field: 'firstName',
      message: 'Enter your first name — the band will see it.',
    };
  }
  if (!last) {
    return {
      ok: false, field: 'lastName',
      message: 'Enter your last name — the band will see your full name.',
    };
  }
  const name = joinDisplayName(first, last);
  if (name.length > 100) {
    return {
      ok: false, field: 'lastName',
      message: 'That name is too long (100 characters max).',
    };
  }
  const avatar = String(avatarUrl || '').trim();
  if (avatar && !(/^https?:\/\/\S+$/.test(avatar) && avatar.length <= 2048)) {
    return {
      ok: false,
      message: 'That photo could not be saved.',
    };
  }
  return {
    ok: true, firstName: first, lastName: last,
    displayName: name, avatarUrl: avatar,
  };
}

export function parseStoredSession(raw) {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw);
    if (!s || typeof s !== 'object' || !s.access_token || !s.refresh_token) return null;
    return s;
  } catch {
    return null;
  }
}

function base64Url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function makeCodeVerifier(randomBytes) {
  return base64Url(randomBytes(32));
}

export async function codeChallengeS256(verifier, subtle = globalThis.crypto?.subtle) {
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/**
 * deps are injectable for tests: fetchFn, storage (localStorage-like),
 * locationLike ({ origin, pathname, search, hash }), navigate(url).
 */
export function createAccountClient(config, deps = {}) {
  const enabled = accountsEnabled(config);
  const base = enabled ? config.supabaseUrl.trim().replace(/\/+$/, '') : '';
  const anonKey = enabled ? config.supabaseAnonKey.trim() : '';
  const fetchFn = deps.fetchFn || ((...a) => globalThis.fetch(...a));
  const storage = deps.storage || globalThis.localStorage;
  const loc = deps.locationLike || globalThis.location;
  const navigate = deps.navigate || ((url) => { globalThis.location.href = url; });
  const listeners = new Set();

  // status: 'disabled' | 'guest' | 'signed-in' | 'unavailable'
  let state = { status: enabled ? 'guest' : 'disabled', user: null, profile: null };

  function setState(next) {
    state = { ...state, ...next };
    for (const fn of listeners) {
      try { fn(state); } catch { /* listener errors never break auth */ }
    }
  }

  function redirectTo() {
    // Return to the app root; the hash route the user was on is kept
    // because the callback lands on origin+pathname and we restore it.
    return `${loc.origin}${loc.pathname}`;
  }

  async function authFetch(path, { method = 'GET', body, token } = {}) {
    const res = await fetchFn(`${base}${path}`, {
      method,
      headers: {
        apikey: anonKey,
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const err = new Error(data?.msg || data?.message || data?.error_description || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data?.error_code || data?.code || null;
      throw err;
    }
    return data;
  }

  function storeSession(session) {
    try {
      if (session) storage.setItem(SESSION_KEY, JSON.stringify(session));
      else storage.removeItem(SESSION_KEY);
    } catch { /* private mode etc. — session just won't persist */ }
  }

  function loadSession() {
    try { return parseStoredSession(storage.getItem(SESSION_KEY)); }
    catch { return null; }
  }

  async function fetchProfile(session) {
    const id = encodeURIComponent(session.user?.id || '');
    try {
      const rows = await authFetch(
        `/rest/v1/profiles?id=eq.${id}&select=id,email,display_name,role,avatar_url`,
        { token: session.access_token },
      );
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    } catch {
      // avatar_url arrives with supabase/live-set.sql; before that SQL
      // is applied the column does not exist, and sign-in must keep
      // working exactly as before (profile without an avatar).
      const rows = await authFetch(
        `/rest/v1/profiles?id=eq.${id}&select=id,email,display_name,role`,
        { token: session.access_token },
      );
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    }
  }

  async function adoptSession(session) {
    storeSession(session);
    let profile = null;
    try {
      profile = await fetchProfile(session);
    } catch {
      // Signed in but profile unreadable (paused backend, schema not
      // pasted yet): stay signed in as viewer, flag sync unavailable.
      setState({ status: 'unavailable', user: session.user, profile: null });
      return state;
    }
    setState({ status: 'signed-in', user: session.user, profile });
    return state;
  }

  let refreshInFlight = null;
  async function refreshSession(session) {
    // Single-flight: parallel rest() calls with a stale token
    // must share ONE refresh — Supabase rotates refresh tokens
    // and reuse can revoke the whole session family.
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = doRefreshSession(session)
      .finally(() => { refreshInFlight = null; });
    return refreshInFlight;
  }
  async function doRefreshSession(session) {
    const data = await authFetch('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      body: { refresh_token: session.refresh_token },
    });
    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600),
      user: data.user,
    };
  }

  async function beginPkce() {
    const verifier = makeCodeVerifier((n) => globalThis.crypto.getRandomValues(new Uint8Array(n)));
    try { storage.setItem(VERIFIER_KEY, verifier); } catch { /* ignore */ }
    return codeChallengeS256(verifier);
  }

  return {
    get enabled() { return enabled; },
    get state() { return state; },
    get role() { return state.profile ? normalizeRole(state.profile.role) : null; },
    userId() { return state.user?.id || state.profile?.id || null; },
    // Live Set realtime (raw Phoenix WebSocket in live-set.js) needs
    // the project URL + publishable key to build its socket URL.
    get supabaseUrl() { return base; },
    get anonKey() { return anonKey; },
    /** Fresh access token for the realtime join, refreshing if stale.
     *  Resolves null when signed out / accounts disabled. */
    async accessToken() {
      if (!enabled) return null;
      let session = loadSession();
      if (!session) return null;
      if (!sessionFresh(session)) {
        try {
          session = await refreshSession(session);
          storeSession(session);
        } catch {
          return session.access_token || null;
        }
      }
      return session.access_token || null;
    },
    /** Merge a profile edit into local state without notifying
     *  listeners (a notify re-renders the whole route; the profile
     *  dialog re-renders the header/sidebar itself). Also what stops
     *  the required-name prompt reappearing after a save:
     *  needsDisplayName(state) sees the new name immediately. */
    setProfileLocal(patch) {
      if (!patch || typeof patch !== 'object') return;
      if (state.profile) {
        state = { ...state, profile: { ...state.profile, ...patch } };
      } else if (patch.id && state.user?.id
          && String(patch.id) === String(state.user.id)) {
        // Profile row was not loaded (unavailable at sign-in) but a
        // save just landed server-side: adopt the saved fields for
        // THIS user so the sidebar shows the name without a reload.
        // Role stays absent (= viewer) until a real profile fetch.
        state = { ...state, profile: { ...patch } };
      }
    },

    /**
     * Authenticated PostgREST call (playlist sync). Refreshes a stale
     * session first; RLS scopes every row to the signed-in user.
     * Throws Error with .status on HTTP failure, TypeError offline.
     */
    async rest(path, { method = 'GET', body, headers = {} } = {}) {
      if (!enabled) {
        const err = new Error('Accounts are not set up yet.');
        err.status = 0;
        throw err;
      }
      let session = loadSession();
      if (!session) {
        const err = new Error('Sign in first.');
        err.status = 401;
        throw err;
      }
      if (!sessionFresh(session)) {
        session = await refreshSession(session);
        storeSession(session);
      }
      const res = await fetchFn(`${base}${path}`, {
        method,
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const err = new Error(data?.message || data?.msg || `HTTP ${res.status}`);
        err.status = res.status;
        err.code = data?.code || null;
        throw err;
      }
      return data;
    },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    canAdd() { return canAdd(this.role); },
    canEdit() { return canEdit(this.role); },
    isAdmin() { return isAdminRole(this.role); },

    /**
     * Call once after config loads. Handles the ?code= OAuth/magic-link
     * callback, restores a persisted session (refreshing if stale), and
     * never throws — failures land in 'guest'/'unavailable'.
     */
    async init() {
      if (!enabled) return state;
      try {
        // Implicit-flow callbacks (older magic links) land tokens in
        // the hash, which would collide with hash routing — pick them
        // up first, then clean the URL back to the library route.
        const hashParams = new URLSearchParams((loc.hash || '').replace(/^#/, ''));
        if (hashParams.get('access_token') && hashParams.get('refresh_token')) {
          if (deps.replaceUrl) deps.replaceUrl(`${loc.pathname}#/`);
          else globalThis.history?.replaceState(null, '', `${loc.pathname}#/`);
          const userRes = await authFetch('/auth/v1/user', {
            token: hashParams.get('access_token'),
          }).catch(() => null);
          return adoptSession({
            access_token: hashParams.get('access_token'),
            refresh_token: hashParams.get('refresh_token'),
            expires_at: Number(hashParams.get('expires_at'))
              || Math.floor(Date.now() / 1000) + Number(hashParams.get('expires_in') || 3600),
            user: userRes,
          });
        }
        const params = new URLSearchParams(loc.search || '');
        const code = params.get('code');
        if (code) {
          let verifier = null;
          try { verifier = storage.getItem(VERIFIER_KEY); } catch { /* ignore */ }
          const data = await authFetch('/auth/v1/token?grant_type=pkce', {
            method: 'POST',
            body: { auth_code: code, code_verifier: verifier },
          });
          try { storage.removeItem(VERIFIER_KEY); } catch { /* ignore */ }
          // Strip ?code= so a reload doesn't replay it; keep hash route.
          if (deps.replaceUrl) deps.replaceUrl(`${loc.pathname}${loc.hash || ''}`);
          else globalThis.history?.replaceState(null, '', `${loc.pathname}${loc.hash || ''}`);
          return adoptSession({
            access_token: data.access_token,
            refresh_token: data.refresh_token,
            expires_at: Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600),
            user: data.user,
          });
        }
        const session = loadSession();
        if (!session) { setState({ status: 'guest', user: null, profile: null }); return state; }
        if (sessionFresh(session)) return adoptSession(session);
        try {
          return adoptSession(await refreshSession(session));
        } catch (err) {
          if (err.status === 400 || err.status === 401) {
            // Refresh token dead (revoked/expired): back to guest.
            storeSession(null);
            setState({ status: 'guest', user: null, profile: null });
          } else {
            // Backend paused/unreachable: keep the session for later,
            // show who they are, flag sync unavailable.
            setState({ status: 'unavailable', user: session.user || null, profile: null });
          }
          return state;
        }
      } catch {
        setState({ status: 'unavailable', user: state.user, profile: state.profile });
        return state;
      }
    },

    async signInWithGoogle() {
      if (!enabled) return;
      const challenge = await beginPkce();
      const url = new URL(`${base}/auth/v1/authorize`);
      url.searchParams.set('provider', 'google');
      url.searchParams.set('redirect_to', redirectTo());
      url.searchParams.set('code_challenge', challenge);
      url.searchParams.set('code_challenge_method', 's256');
      navigate(url.toString());
    },

    /** Resolves { ok } or { ok:false, message } — friendly, no raw errors. */
    async sendMagicLink(email) {
      if (!enabled) return { ok: false, message: 'Accounts are not set up yet.' };
      const clean = String(email || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
        return { ok: false, message: 'Enter a valid email address.' };
      }
      try {
        const challenge = await beginPkce();
        await authFetch(`/auth/v1/otp?redirect_to=${encodeURIComponent(redirectTo())}`, {
          method: 'POST',
          body: {
            email: clean,
            create_user: true,
            code_challenge: challenge,
            code_challenge_method: 's256',
          },
        });
        return { ok: true };
      } catch {
        return { ok: false, message: "Couldn't send the link — check the email and try again." };
      }
    },

    /** Email a sign-in code (for installed PWAs, where a magic
     * link would sign into the browser instead of the app). */
    async sendEmailCode(email) {
      if (!enabled) return { ok: false, message: 'Accounts are not set up yet.' };
      const clean = String(email || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
        return { ok: false, message: 'Enter a valid email address.' };
      }
      try {
        await authFetch('/auth/v1/otp', {
          method: 'POST',
          body: { email: clean, create_user: true },
        });
        return { ok: true };
      } catch (err) {
        return { ok: false, message: err.status === 429
          ? 'Too many codes requested — wait a minute and try again.'
          : "Couldn't send the code — check the email and try again." };
      }
    },

    /** Verify the emailed code; adopts + persists the session in this
     * app's own storage, loads profile/role, notifies listeners. */
    async verifyEmailCode(email, code) {
      if (!enabled) return { ok: false, message: 'Accounts are not set up yet.' };
      const clean = String(email || '').trim();
      const token = String(code || '').replace(/\D/g, '');
      if (token.length < 6 || token.length > 10) return { ok: false, message: 'Enter the code from your email.' };
      try {
        const data = await authFetch('/auth/v1/verify', {
          method: 'POST',
          body: { type: 'email', email: clean, token },
        });
        if (!data?.access_token || !data?.refresh_token) {
          return { ok: false, message: 'That code is wrong or has expired — request a new code.' };
        }
        await adoptSession({
          access_token: data.access_token,
          refresh_token: data.refresh_token,
          expires_at: Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600),
          user: data.user,
        });
        return { ok: true };
      } catch (err) {
        if (err.status === 429) return { ok: false, message: 'Too many attempts — wait a minute and try again.' };
        if (err.status === 400 || err.status === 401 || err.status === 403
            || /expired|invalid|otp/i.test(`${err.code || ''} ${err.message || ''}`)) {
          return { ok: false, message: 'That code is wrong or has expired — check it or request a new code.' };
        }
        return { ok: false, message: "Couldn't verify the code — check your connection and try again." };
      }
    },

    /**
     * Call the library-ops Edge Function with the session JWT. The
     * function verifies the token and the caller's role server-side;
     * the client role is never sent. Resolves the function's JSON,
     * throws an Error with .status/.code on failure (403 role,
     * 409 conflict/duplicate, 429 rate limit, TypeError offline).
     */
    async callLibraryOp(op, payload = {}) {
      if (!enabled) {
        const err = new Error('Accounts are not set up yet.');
        err.status = 0;
        throw err;
      }
      let session = loadSession();
      if (!session) {
        const err = new Error('Sign in first.');
        err.status = 401;
        throw err;
      }
      if (!sessionFresh(session)) {
        session = await refreshSession(session);
        storeSession(session);
      }
      const res = await fetchFn(`${base}/functions/v1/library-ops`, {
        method: 'POST',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ op, payload }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.ok === false) {
        const err = new Error(data?.error || `HTTP ${res.status}`);
        err.status = res.status;
        err.code = data?.code || null;
        err.data = data;
        throw err;
      }
      return data;
    },

    async signOut() {
      const session = loadSession();
      storeSession(null);
      setState({ status: enabled ? 'guest' : 'disabled', user: null, profile: null });
      if (enabled && session?.access_token) {
        // Best effort server-side; local sign-out already done.
        try {
          await authFetch('/auth/v1/logout', { method: 'POST', token: session.access_token });
        } catch { /* offline/paused — local session is gone either way */ }
      }
    },
  };
}
