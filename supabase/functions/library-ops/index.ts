// Tarneema library-ops Edge Function (role-based editing, Option B).
//
// Single-file, paste-deployable in the Supabase dashboard:
//   Edge Functions -> Deploy a new function -> name: library-ops
//   -> paste this file -> Deploy. Set "Verify JWT" OFF — this function verifies
//   every JWT itself, and ON would block browser CORS preflight.
//   Then Edge Functions -> Secrets -> add GITHUB_TOKEN = Andrew's
//   fine-grained PAT (Contents: Read and write on handraws/tarneema),
//   entered in the dashboard only, never in chat or the app.
//
// Every request: verify the caller's JWT with Supabase Auth, look up
// their role in public.profiles with the service role (client-supplied
// roles are never trusted), check the permission matrix, then apply
// ONE operation to the latest data/library.json on GitHub (fetch ->
// validate -> apply -> commit, retrying on commit conflict). Every
// write is audit-logged with before/after for one-tap revert.
//
// Roles: viewer < contributor (add) < editor (add+edit+review)
//        < admin (delete, duplicates, import/restore, roles, revert).

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
// Newer projects inject the secret key as SUPABASE_SECRET_KEY, or as a
// JSON map in SUPABASE_SECRET_KEYS; older ones use the legacy
// SUPABASE_SERVICE_ROLE_KEY JWT. Accept all three.
function resolveServiceKey(): string {
  const direct = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ??
    Deno.env.get("SUPABASE_SECRET_KEY") ?? "";
  if (direct) return direct;
  try {
    const map = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    return String(map.default ?? Object.values(map)[0] ?? "");
  } catch {
    return "";
  }
}
const SERVICE_KEY = resolveServiceKey();

/**
 * Headers for service-role REST/Auth calls. New sb_secret_ keys are
 * opaque, not JWTs: they belong in the apikey header ONLY (sending one
 * as Authorization: Bearer can be rejected as an invalid JWT). Legacy
 * service_role JWTs go in both headers, as before.
 */
function serviceHeaders(): Record<string, string> {
  return SERVICE_KEY.startsWith("sb_")
    ? { apikey: SERVICE_KEY }
    : { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` };
}
const GITHUB_TOKEN = Deno.env.get("GITHUB_TOKEN") ?? "";
const GH_OWNER = Deno.env.get("GITHUB_OWNER") ?? "handraws";
const GH_REPO = Deno.env.get("GITHUB_REPO") ?? "tarneema";
const GH_BRANCH = Deno.env.get("GITHUB_BRANCH") ?? "main";
const GH_PATH = Deno.env.get("GITHUB_LIBRARY_PATH") ?? "data/library.json";

const ALLOWED_ORIGINS = new Set([
  "https://handraws.github.io",
  "https://tarneema-staging.pages.dev",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
]);
// Cloudflare Pages branch/commit previews for the staging project only,
// e.g. https://live-set.tarneema-staging.pages.dev. Anchored, single
// label, https only — lookalikes (evil-tarneema-staging.pages.dev,
// x.tarneema-staging.pages.dev.evil.com, nested labels) do not match.
const STAGING_PREVIEW_ORIGIN =
  /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.tarneema-staging\.pages\.dev$/;

function isAllowedOrigin(origin: string): boolean {
  return ALLOWED_ORIGINS.has(origin) || STAGING_PREVIEW_ORIGIN.test(origin);
}

const ROLES = ["viewer", "contributor", "editor", "admin"];
const OP_MIN_ROLE: Record<string, string> = {
  "add-song": "contributor",
  "edit-song": "editor",
  "delete-song": "admin",
  "review-tick": "editor",
  "mark-ready": "editor",
  "duplicates-resolve": "admin",
  "import-songs": "admin",
  "restore-library": "admin",
  "set-role": "admin",
  // People ⋮ admin ops (Auth Admin API; never queued client-side).
  "delete-user": "admin",
  "change-email": "admin",
  "list-people": "admin",
  "audit-list": "editor",
  "audit-revert": "admin",
  // Admin-assigned locked playlists: admin assigns, any signed-in
  // member reads only their own assignments.
  "list-my-assigned": "viewer",
  "list-assignments": "admin",
  "assign-playlist": "admin",
  "unassign-playlist": "admin",
};
const LIBRARY_OPS = new Set([
  "add-song", "edit-song", "delete-song", "review-tick", "mark-ready",
  "duplicates-resolve", "import-songs", "restore-library", "audit-revert",
]);

type Json = Record<string, unknown>;

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") ?? "";
  return {
    "Access-Control-Allow-Origin": isAllowedOrigin(origin)
      ? origin
      : "https://handraws.github.io",
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function reply(req: Request, status: number, body: Json): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(req), "Content-Type": "application/json" },
  });
}

class OpError extends Error {
  status: number;
  code: string;
  extra: Json;
  constructor(status: number, code: string, message: string, extra: Json = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

// ---------------------------------------------------------------------------
// Supabase REST helpers (service role — bypasses RLS; only used after the
// caller's JWT + role have been verified)
// ---------------------------------------------------------------------------

async function db(path: string, init: RequestInit = {}): Promise<unknown> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      ...serviceHeaders(),
      "Content-Type": "application/json",
      Prefer: "return=representation",
      ...(init.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    // Surface the real PostgREST error (e.g. 42501 permission denied
    // for table audit_log) so admin screens show the actual cause
    // instead of a bare HTTP status.
    const detail = [data?.code, data?.message, data?.hint]
      .filter(Boolean).join(" — ");
    throw new OpError(
      502, "db-error",
      `Database request failed (HTTP ${res.status})${detail ? `: ${detail}` : ""}`,
      { dbStatus: res.status, dbCode: data?.code ?? null, dbHint: data?.hint ?? null },
    );
  }
  return data;
}

async function verifyCaller(req: Request): Promise<{ id: string; email: string; role: string }> {
  const auth = req.headers.get("authorization") ?? "";
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!token) throw new OpError(401, "no-token", "Sign in first.");
  const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${token}` },
  });
  if (!userRes.ok) throw new OpError(401, "bad-token", "Session expired — sign in again.");
  const user = await userRes.json();
  const rows = await db(
    `profiles?id=eq.${encodeURIComponent(user.id)}&select=id,email,display_name,role`,
  ) as Json[];
  const profile = Array.isArray(rows) ? rows[0] : null;
  if (!profile) throw new OpError(403, "no-profile", "No profile for this account yet.");
  const role = ROLES.includes(String(profile.role)) ? String(profile.role) : "viewer";
  return { id: String(user.id), email: String(profile.email ?? user.email ?? ""), role };
}

/**
 * Audit is a record, never a gate: it runs AFTER the GitHub commit (or
 * role change) has already succeeded, so a failure here must not fail
 * the operation — otherwise the client keeps the op queued and a retry
 * could double-apply it. Returns false so the caller can warn.
 */
async function writeAudit(entry: Json): Promise<boolean> {
  try {
    await db("audit_log", { method: "POST", body: JSON.stringify(entry) });
    return true;
  } catch (err) {
    console.error("audit_log insert failed (operation still succeeded):", err);
    return false;
  }
}

async function checkRateLimit(caller: { id: string; role: string }, op: string): Promise<void> {
  if (caller.role === "admin") return;
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  let actions: string[] | null = null;
  let limit = 0;
  if (caller.role === "contributor" && op === "add-song") {
    actions = ["add-song"];
    limit = 20;
  } else if (caller.role === "editor") {
    actions = ["add-song", "edit-song", "review-tick", "mark-ready"];
    limit = 100;
  }
  if (!actions) return;
  let rows: unknown[];
  try {
    rows = await db(
      `audit_log?actor_id=eq.${caller.id}&created_at=gte.${encodeURIComponent(since)}` +
        `&action=in.(${actions.join(",")})&select=id`,
    ) as unknown[];
  } catch (err) {
    // Counting reads the audit log; if that read is broken, do not
    // block legitimate saves on it (the write path will surface the
    // real error). Log and fail open.
    console.error("rate-limit count failed, allowing op:", err);
    return;
  }
  if (Array.isArray(rows) && rows.length >= limit) {
    throw new OpError(429, "rate-limit", `Daily limit of ${limit} reached for your role.`);
  }
}

// ---------------------------------------------------------------------------
// Song validation (mirrors js/music.js chord rules + editor shape)
// ---------------------------------------------------------------------------

const CHORD_SUFFIX_RE = new RegExp(
  "^(?:" +
    "(m|[Mm][Ii][Nn](?:[Oo][Rr])?)([Mm][Aa][Jj]|M)?" +
    "|([Mm][Aa][Jj]|M)" +
    "|([Dd][Ii][Mm]|[Aa][Uu][Gg])" +
    ")?" +
    "([Ss][Uu][Ss][24]?)?" +
    "(\\d{1,2})?" +
    "([Ss][Uu][Ss][24])?" +
    "([Aa][Dd][Dd]\\d{1,2})?" +
    "([#b]\\d{1,2})?$",
);

function normalizeChord(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const raw = input.trim().replace(/♯/g, "#").replace(/♭/g, "b");
  if (!raw) return null;
  if (/^n\.?c\.?$/i.test(raw)) return "N.C.";
  const cleaned = raw.replace(/\(([#b]\d{1,2})\)/, "$1");
  const m = cleaned.match(/^([A-Ga-g])(#|b)?([^/]*)(?:\/([A-Ga-g])(#|b)?)?$/);
  if (!m) return null;
  const part = (letter: string, accidental: string | undefined, suffix: string) => {
    const sm = suffix.match(CHORD_SUFFIX_RE);
    if (!sm) return null;
    const [, minor, minorMaj, major, dimAug, susBefore, num, susAfter, add, alteration] = sm;
    let quality = "";
    if (minor) quality = "m" + (minorMaj ? "maj" : "");
    else if (major) quality = "maj";
    else if (dimAug) quality = dimAug.toLowerCase();
    const sus = (s: string | undefined) => (s ? s.toLowerCase() : "");
    return letter.toUpperCase() + (accidental || "") + quality +
      sus(susBefore) + (num || "") + sus(susAfter) +
      (add ? add.toLowerCase() : "") + (alteration || "");
  };
  const main = part(m[1], m[2], m[3] || "");
  if (!main) return null;
  return m[4] ? `${main}/${m[4].toUpperCase()}${m[5] || ""}` : main;
}

function rejectDangerousKeys(value: unknown, depth = 0): void {
  if (depth > 12) throw new OpError(400, "too-deep", "Song data is nested too deeply.");
  if (Array.isArray(value)) {
    for (const item of value) rejectDangerousKeys(item, depth + 1);
  } else if (value && typeof value === "object") {
    for (const key of Object.keys(value as Json)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new OpError(400, "bad-key", "Song data contains a forbidden field.");
      }
      rejectDangerousKeys((value as Json)[key], depth + 1);
    }
  }
}

const KEY_RE = /^[A-G](#|b)?(m|min|minor)?$/;

/** Validate + normalise one song. Throws OpError(400) with a clear reason. */
function validateSong(raw: unknown): Json {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new OpError(400, "bad-song", "Song must be an object.");
  }
  rejectDangerousKeys(raw);
  const song = structuredClone(raw) as Json;
  const bytes = new TextEncoder().encode(JSON.stringify(song)).length;
  if (bytes > 512 * 1024) throw new OpError(400, "song-too-big", "Song is too large.");
  const title = String(song.title ?? "").trim();
  if (!title) throw new OpError(400, "no-title", "Song title is required.");
  if (title.length > 300) throw new OpError(400, "title-too-long", "Song title is too long.");
  song.title = title;
  if (song.id !== undefined && song.id !== null) {
    if (typeof song.id !== "string" && typeof song.id !== "number") {
      throw new OpError(400, "bad-id", "Song id must be text or a number.");
    }
    if (String(song.id).length > 64) throw new OpError(400, "bad-id", "Song id is too long.");
  }
  if (song.originalKey && !KEY_RE.test(String(song.originalKey).trim())) {
    throw new OpError(400, "bad-key", `Original key “${song.originalKey}” is not a key.`);
  }
  if (song.language && String(song.language).length > 12) {
    throw new OpError(400, "bad-language", "Language value is too long.");
  }
  if (song.status && !["ready", "needs-review"].includes(String(song.status))) {
    throw new OpError(400, "bad-status", "Status must be ready or needs-review.");
  }
  if (!Array.isArray(song.reviewReasons)) song.reviewReasons = [];
  if ((song.reviewReasons as unknown[]).length > 50) {
    throw new OpError(400, "too-many-reasons", "Too many review reasons.");
  }
  song.reviewReasons = (song.reviewReasons as unknown[]).map((r) => {
    const text = String(r ?? "").trim();
    if (text.length > 500) throw new OpError(400, "reason-too-long", "A review reason is too long.");
    return text;
  }).filter(Boolean);
  if (song.status === "ready") song.reviewReasons = [];
  if (!Array.isArray(song.sections)) {
    throw new OpError(400, "bad-sections", "Song sections must be a list.");
  }
  const sections = song.sections as Json[];
  if (sections.length > 100) throw new OpError(400, "too-many-sections", "Too many sections.");
  let segments = 0;
  for (const section of sections) {
    if (!section || typeof section !== "object") {
      throw new OpError(400, "bad-section", "A section is malformed.");
    }
    if (section.label && String(section.label).length > 100) {
      throw new OpError(400, "label-too-long", "A section label is too long.");
    }
    if (!Array.isArray(section.lines)) section.lines = [];
    const lines = section.lines as unknown[][];
    if (lines.length > 500) throw new OpError(400, "too-many-lines", "A section has too many lines.");
    for (const line of lines) {
      if (!Array.isArray(line)) throw new OpError(400, "bad-line", "A lyric line is malformed.");
      if (line.length > 200) throw new OpError(400, "line-too-long", "A lyric line has too many words.");
      for (const segment of line as Json[]) {
        segments += 1;
        if (segments > 20000) throw new OpError(400, "song-too-big", "Song has too many words.");
        if (!segment || typeof segment !== "object") {
          throw new OpError(400, "bad-segment", "A lyric word is malformed.");
        }
        if (String(segment.text ?? "").length > 2000) {
          throw new OpError(400, "text-too-long", "A lyric word is too long.");
        }
        if (!Array.isArray(segment.chords)) segment.chords = [];
        const chords = segment.chords as unknown[];
        if (chords.length > 10) throw new OpError(400, "too-many-chords", "Too many chords on one word.");
        segment.chords = chords.map((chord) => {
          const normalized = normalizeChord(chord);
          if (!normalized) {
            throw new OpError(400, "bad-chord", `“${String(chord)}” is not a recognised chord.`);
          }
          return normalized;
        });
      }
    }
  }
  return song;
}

/** Arabic-aware title normalisation for duplicate detection. */
function normalizeTitle(title: unknown): string {
  return String(title ?? "")
    .normalize("NFKC")
    .replace(/[ً-ٰٟ]/g, "") // diacritics
    .replace(/ـ/g, "") // tatweel
    .replace(/[إأآا]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .toLowerCase();
}

// ---------------------------------------------------------------------------
// GitHub library fetch / commit
// ---------------------------------------------------------------------------

function ghHeaders(): Record<string, string> {
  return {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "tarneema-library-ops",
  };
}

function contentsUrl(): string {
  const path = GH_PATH.split("/").map(encodeURIComponent).join("/");
  return `https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${path}`;
}

async function fetchLibrary(): Promise<{ library: Json; sha: string }> {
  const metaRes = await fetch(`${contentsUrl()}?ref=${encodeURIComponent(GH_BRANCH)}`, {
    headers: ghHeaders(),
  });
  if (!metaRes.ok) {
    throw new OpError(502, "github-read", `Reading library from GitHub failed (HTTP ${metaRes.status}).`);
  }
  const meta = await metaRes.json();
  // library.json is >1 MB, so the Contents API returns a download_url
  // instead of inline base64.
  let text: string;
  if (meta.content) {
    const binary = atob(String(meta.content).replace(/\n/g, ""));
    text = new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
  } else if (meta.sha) {
    // Pin content to the blob SHA from the metadata. meta.download_url
    // points at raw.githubusercontent.com/<branch>/..., whose CDN can
    // serve the PREVIOUS commit for a while after a save; applying an
    // op to that stale library and PUTting with the fresh sha silently
    // reverted the previous edit (2026-12-30 lost-edits incident).
    const rawRes = await fetch(
      `https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/git/blobs/${meta.sha}`,
      { headers: { ...ghHeaders(), Accept: "application/vnd.github.raw+json" } },
    );
    if (!rawRes.ok) throw new OpError(502, "github-read", "Downloading library from GitHub failed.");
    text = await rawRes.text();
  } else {
    throw new OpError(502, "github-read", "GitHub returned no library content.");
  }
  const library = JSON.parse(text) as Json;
  if (!Array.isArray(library.songs)) library.songs = [];
  if (!Array.isArray(library.duplicatesResolved)) library.duplicatesResolved = [];
  return { library, sha: String(meta.sha) };
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

async function commitLibrary(
  library: Json,
  sha: string,
  message: string,
): Promise<string> {
  // Strictly monotonic: broadcast stale guards + canonical
  // confirmation compare libraryUpdatedAt, so same-ms commits must
  // still order. updatedAt inside the committed file is the version.
  const prevMs = Date.parse(String(library.updatedAt ?? "")) || 0;
  library.updatedAt = new Date(Math.max(Date.now(), prevMs + 1)).toISOString();
  const res = await fetch(contentsUrl(), {
    method: "PUT",
    headers: { ...ghHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({
      message,
      content: encodeBase64Utf8(JSON.stringify(library) + "\n"),
      branch: GH_BRANCH,
      sha,
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new OpError(
      res.status === 409 || res.status === 422 ? 409 : 502,
      "github-commit",
      `Saving to GitHub failed (HTTP ${res.status})${data?.message ? ` — ${data.message}` : ""}.`,
    );
    throw err;
  }
  return String(data?.commit?.sha ?? "");
}


// ---------------------------------------------------------------------------
// Instant song-edit broadcast (Supabase Realtime, server-only publish)
// After a successful GitHub commit, broadcast the committed song on
// the PRIVATE topic library:songs so signed-in devices apply it in
// ~1s instead of waiting for the Pages deploy + poll (~45s). Clients
// have SELECT-only realtime.messages RLS (supabase/song-broadcast.sql)
// and no INSERT policy, so nobody can spoof song content; only this
// function's secret key can publish. Best-effort: a broadcast failure
// never fails the save — polling remains canonical reconciliation.
// ---------------------------------------------------------------------------

const SONG_BROADCAST_TOPIC = "library:songs";
const SONG_BROADCAST_MAX_BYTES = 131072;

function songBroadcastPayload(
  op: string, applied: Json, library: Json, commitSha: string,
): Json {
  const base: Json = {
    v: 1,
    eventId: crypto.randomUUID(),
    commitSha,
    libraryUpdatedAt: String(library.updatedAt ?? ""),
    issuedAt: new Date().toISOString(),
  };
  const songId = applied.songId;
  const song = songId === null || songId === undefined
    ? null
    : songsOf(library).find((x) => sameId(x.id, songId)) ?? null;
  const opMap: Record<string, string> = {
    "add-song": "add", "edit-song": "edit", "review-tick": "review",
    "mark-ready": "review", "delete-song": "delete",
  };
  // Audit revert of a single song broadcasts as that song's new state
  // (or its deletion); bulk ops fall through to refresh.
  let kind = opMap[op] ?? null;
  if (op === "audit-revert" && songId !== null && songId !== undefined) {
    kind = song ? "edit" : "delete";
  }
  if (!kind || (kind !== "delete" && !song)) {
    return { ...base, op: "refresh" };
  }
  const payload: Json = { ...base, op: kind, songId };
  if (kind === "delete") payload.deleted = true;
  else payload.song = song;
  if (new TextEncoder().encode(JSON.stringify(payload)).length >
      SONG_BROADCAST_MAX_BYTES) {
    return { ...base, op: "refresh" };
  }
  return payload;
}

async function broadcastSongUpdate(payload: Json): Promise<boolean> {
  if (!SUPABASE_URL || !SERVICE_KEY) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(`${SUPABASE_URL}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: { ...serviceHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{
          topic: SONG_BROADCAST_TOPIC,
          event: "song-updated",
          payload,
          private: true,
        }],
      }),
      signal: controller.signal,
    });
    const ok = res.status === 200 || res.status === 202;
    if (!ok) console.error(`song broadcast failed: HTTP ${res.status}`);
    return ok;
  } catch (err) {
    console.error(`song broadcast failed: ${err instanceof Error ? err.message : err}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Library operations: apply(library, payload) -> { before, after, songId,
// songTitle, result } — pure against the fetched library, so a commit
// conflict can safely re-fetch and re-apply.
// ---------------------------------------------------------------------------

const sameId = (a: unknown, b: unknown) => String(a) === String(b);

/** Key-order-insensitive deep equality, for idempotent retries. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Json)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
const deepEqual = (a: unknown, b: unknown) => stableStringify(a) === stableStringify(b);
const songsOf = (library: Json) => library.songs as Json[];

function findSong(library: Json, id: unknown): { song: Json; index: number } {
  const index = songsOf(library).findIndex((s) => sameId(s.id, id));
  if (index < 0) throw new OpError(404, "song-not-found", "That song is no longer in the library.");
  return { song: songsOf(library)[index], index };
}

function applyLibraryOp(library: Json, op: string, payload: Json): Json {
  const songs = songsOf(library);
  switch (op) {
    case "add-song": {
      const song = validateSong(payload.song);
      if (song.id === undefined || song.id === null || song.id === "") {
        song.id = `song-${crypto.randomUUID()}`;
      }
      const existing = songs.find((s) => sameId(s.id, song.id));
      if (existing) {
        // Idempotent retry: this exact song already landed (e.g. the
        // first attempt committed but the response/audit failed).
        if (normalizeTitle(existing.title) === normalizeTitle(song.title) &&
            deepEqual(existing.sections, song.sections)) {
          return {
            before: existing, after: existing, songId: String(song.id),
            songTitle: song.title, noChange: true,
            result: { songId: song.id, alreadySaved: true },
          };
        }
        throw new OpError(409, "id-exists", "A song with this id already exists — it may already be saved.");
      }
      const duplicate = songs.find(
        (s) => normalizeTitle(s.title) === normalizeTitle(song.title),
      );
      if (duplicate && payload.allowDuplicate !== true) {
        throw new OpError(
          409,
          "duplicate-title",
          `“${duplicate.title}” already exists in the library.`,
          { existingId: duplicate.id, existingTitle: duplicate.title },
        );
      }
      songs.push(song);
      return {
        before: null, after: song, songId: String(song.id), songTitle: song.title,
        result: { songId: song.id, duplicateWarning: duplicate ? duplicate.title : null },
      };
    }
    case "edit-song": {
      const song = validateSong(payload.song);
      const { song: before, index } = findSong(library, song.id);
      if (deepEqual(before, song)) {
        return {
          before, after: before, songId: String(song.id), songTitle: song.title,
          noChange: true, result: { songId: song.id, alreadySaved: true },
        };
      }
      songs[index] = song;
      return {
        before, after: song, songId: String(song.id), songTitle: song.title,
        result: { songId: song.id },
      };
    }
    case "delete-song": {
      const index0 = songs.findIndex((s) => sameId(s.id, payload.songId));
      if (index0 < 0) {
        // Already deleted (retry after a committed first attempt).
        return {
          before: null, after: null, songId: String(payload.songId),
          songTitle: null, noChange: true,
          result: { songId: payload.songId, alreadySaved: true },
        };
      }
      const { song, index } = findSong(library, payload.songId);
      songs.splice(index, 1);
      return {
        before: song, after: { deletedIndex: index },
        songId: String(song.id), songTitle: song.title, result: { songId: song.id },
      };
    }
    case "review-tick": {
      const { song, index } = findSong(library, payload.songId);
      const before = structuredClone(song);
      const reasons = Array.isArray(song.reviewReasons) ? [...song.reviewReasons as string[]] : [];
      let at = typeof payload.reason === "string" ? reasons.indexOf(payload.reason) : -1;
      if (at < 0 && Number.isInteger(payload.reasonIndex)) at = Number(payload.reasonIndex);
      if (at < 0 || at >= reasons.length) {
        // Reason already ticked off (retry) — nothing to change.
        return {
          before, after: before, songId: String(song.id), songTitle: song.title,
          noChange: true,
          result: { songId: song.id, nowReady: song.status === "ready", alreadySaved: true },
        };
      }
      reasons.splice(at, 1);
      song.reviewReasons = reasons;
      if (!reasons.length) song.status = "ready";
      songs[index] = song;
      return {
        before, after: song, songId: String(song.id), songTitle: song.title,
        result: { songId: song.id, nowReady: song.status === "ready" },
      };
    }
    case "mark-ready": {
      const { song, index } = findSong(library, payload.songId);
      const before = structuredClone(song);
      if (song.status === "ready" &&
          !(Array.isArray(song.reviewReasons) && song.reviewReasons.length)) {
        return {
          before, after: before, songId: String(song.id), songTitle: song.title,
          noChange: true,
          result: { songId: song.id, nowReady: true, alreadySaved: true },
        };
      }
      song.reviewReasons = [];
      song.status = "ready";
      songs[index] = song;
      return {
        before, after: song, songId: String(song.id), songTitle: song.title,
        result: { songId: song.id, nowReady: true },
      };
    }
    case "duplicates-resolve": {
      const beforeResolved = [...(library.duplicatesResolved as string[])];
      const deleted: { song: Json; index: number }[] = [];
      const deleteIds = Array.isArray(payload.deleteIds) ? payload.deleteIds : [];
      // Delete from the end so recorded indices stay meaningful.
      const targets = deleteIds
        .map((id) => ({ id, index: songs.findIndex((s) => sameId(s.id, id)) }))
        .filter((t) => t.index >= 0)
        .sort((a, b) => b.index - a.index);
      for (const target of targets) {
        deleted.push({ song: songs[target.index], index: target.index });
        songs.splice(target.index, 1);
      }
      deleted.reverse();
      // Undo path: restore previously deleted copies at their indices.
      const restored: string[] = [];
      if (Array.isArray(payload.restoreSongs)) {
        const entries = [...payload.restoreSongs as Json[]]
          .sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0));
        for (const entry of entries) {
          const song = validateSong(entry.song);
          if (songs.some((s) => sameId(s.id, song.id))) continue;
          const at = Math.max(0, Math.min(Number(entry.index ?? songs.length), songs.length));
          songs.splice(at, 0, song);
          restored.push(String(song.id));
        }
      }
      const resolved = library.duplicatesResolved as string[];
      if (payload.resolvedKey && !resolved.map(String).includes(String(payload.resolvedKey))) {
        resolved.push(String(payload.resolvedKey));
      }
      if (payload.unresolveKey) {
        library.duplicatesResolved = resolved.filter(
          (k) => String(k) !== String(payload.unresolveKey),
        );
      }
      if (!deleted.length && !restored.length &&
          deepEqual(beforeResolved, library.duplicatesResolved)) {
        return {
          before: null, after: null, songId: null, songTitle: "Duplicates",
          noChange: true, result: { deleted: 0, restored: 0, alreadySaved: true },
        };
      }
      return {
        before: { deletedSongs: deleted, duplicatesResolved: beforeResolved },
        after: {
          deleteIds, restoredIds: restored,
          duplicatesResolved: library.duplicatesResolved,
        },
        songId: deleteIds.length ? String(deleteIds[0]) : null,
        songTitle: deleted[0]?.song.title ?? "Duplicates",
        result: { deleted: deleted.length, restored: restored.length },
      };
    }
    case "import-songs": {
      const incoming = payload.songs;
      if (!Array.isArray(incoming) || !incoming.length) {
        throw new OpError(400, "no-songs", "Import needs at least one song.");
      }
      if (incoming.length > 5000) throw new OpError(400, "too-many", "Import is capped at 5000 songs.");
      const addedIds: string[] = [];
      const updatedBefore: Json[] = [];
      for (const raw of incoming) {
        const song = validateSong(raw);
        let index = song.id !== undefined && song.id !== null
          ? songs.findIndex((s) => sameId(s.id, song.id))
          : -1;
        if (index < 0) {
          index = songs.findIndex(
            (s) => normalizeTitle(s.title) === normalizeTitle(song.title),
          );
        }
        if (index >= 0) {
          updatedBefore.push(structuredClone(songs[index]));
          song.id = songs[index].id; // keep the existing id stable
          songs[index] = song;
        } else {
          if (song.id === undefined || song.id === null || song.id === "") {
            song.id = `song-${crypto.randomUUID()}`;
          }
          songs.push(song);
          addedIds.push(String(song.id));
        }
      }
      return {
        before: { addedIds, updatedBefore },
        after: { added: addedIds.length, updated: updatedBefore.length },
        songId: null, songTitle: `Import (${incoming.length} songs)`,
        result: { added: addedIds.length, updated: updatedBefore.length },
      };
    }
    case "restore-library": {
      const restored = payload.library as Json;
      if (!restored || typeof restored !== "object" || !Array.isArray(restored.songs)) {
        throw new OpError(400, "bad-backup", "Backup must contain a songs list.");
      }
      rejectDangerousKeys(restored);
      const seen = new Set<string>();
      const validated = (restored.songs as unknown[]).map((raw) => {
        const song = validateSong(raw);
        const key = String(song.id ?? "");
        if (!key || seen.has(key)) {
          throw new OpError(400, "bad-backup", "Backup songs need unique ids.");
        }
        seen.add(key);
        return song;
      });
      const before = structuredClone(library);
      for (const key of Object.keys(library)) delete library[key];
      Object.assign(library, structuredClone(restored), { songs: validated });
      if (!Array.isArray(library.duplicatesResolved)) library.duplicatesResolved = [];
      return {
        before, after: { songCount: validated.length },
        songId: null, songTitle: `Restore backup (${validated.length} songs)`,
        result: { songCount: validated.length },
      };
    }
    default:
      throw new OpError(400, "unknown-op", `Unknown operation “${op}”.`);
  }
}

/** Inverse of a previous audit entry, applied to the fetched library. */
function applyRevert(library: Json, entry: Json): Json {
  const songs = songsOf(library);
  const action = String(entry.action);
  const before = entry.before as Json | null;
  const after = entry.after as Json | null;
  switch (action) {
    case "add-song": {
      const id = (after as Json)?.id ?? entry.song_id;
      const index = songs.findIndex((s) => sameId(s.id, id));
      const removed = index >= 0 ? songs.splice(index, 1)[0] : null;
      return { before: removed, after: null, songId: String(id), songTitle: entry.song_title };
    }
    case "edit-song":
    case "review-tick":
    case "mark-ready": {
      if (!before) throw new OpError(400, "not-revertible", "This entry has no previous state.");
      const { index } = findSong(library, entry.song_id);
      const current = songs[index];
      songs[index] = validateSong(before);
      return { before: current, after: songs[index], songId: String(entry.song_id), songTitle: entry.song_title };
    }
    case "delete-song": {
      if (!before) throw new OpError(400, "not-revertible", "This entry has no previous state.");
      if (songs.some((s) => sameId(s.id, entry.song_id))) {
        throw new OpError(409, "already-exists", "That song is already back in the library.");
      }
      const at = Math.max(0, Math.min(Number(after?.deletedIndex ?? songs.length), songs.length));
      songs.splice(at, 0, validateSong(before));
      return { before: null, after: songs[at], songId: String(entry.song_id), songTitle: entry.song_title };
    }
    case "duplicates-resolve": {
      const deletedSongs = (before?.deletedSongs ?? []) as { song: Json; index: number }[];
      for (const { song, index } of [...deletedSongs].sort((a, b) => a.index - b.index)) {
        if (songs.some((s) => sameId(s.id, song.id))) continue;
        songs.splice(Math.min(index, songs.length), 0, validateSong(song));
      }
      const restoredIds = (after?.restoredIds ?? []) as string[];
      for (const id of restoredIds) {
        const index = songs.findIndex((s) => sameId(s.id, id));
        if (index >= 0) songs.splice(index, 1);
      }
      if (Array.isArray(before?.duplicatesResolved)) {
        library.duplicatesResolved = before.duplicatesResolved;
      }
      return { before: after, after: before, songId: entry.song_id, songTitle: entry.song_title };
    }
    case "import-songs": {
      for (const id of (before?.addedIds ?? []) as string[]) {
        const index = songs.findIndex((s) => sameId(s.id, id));
        if (index >= 0) songs.splice(index, 1);
      }
      for (const song of (before?.updatedBefore ?? []) as Json[]) {
        const index = songs.findIndex((s) => sameId(s.id, song.id));
        if (index >= 0) songs[index] = validateSong(song);
      }
      return { before: after, after: before, songId: null, songTitle: entry.song_title };
    }
    case "restore-library": {
      if (!before || !Array.isArray(before.songs)) {
        throw new OpError(400, "not-revertible", "This entry has no previous library.");
      }
      const current = structuredClone(library);
      for (const key of Object.keys(library)) delete library[key];
      Object.assign(library, structuredClone(before));
      return { before: current, after: { songCount: songsOf(library).length }, songId: null, songTitle: entry.song_title };
    }
    default:
      throw new OpError(400, "not-revertible", `“${action}” cannot be reverted from Activity.`);
  }
}

// ---------------------------------------------------------------------------
// Non-library operations
// ---------------------------------------------------------------------------

async function setRole(caller: { id: string; email: string; role: string }, payload: Json): Promise<Json> {
  const userId = String(payload.userId ?? "");
  const role = String(payload.role ?? "");
  // Aligned with the set_role RPC / People UI admin lock: nobody
  // is promoted TO admin here, admin accounts are never touched,
  // and you cannot change your own role. (Admin is granted only
  // in the Supabase dashboard / SQL editor.)
  if (!userId || !["viewer", "contributor", "editor"].includes(role)) {
    throw new OpError(400, "bad-role", "Pick a person and a valid role.");
  }
  if (userId === caller.id) {
    throw new OpError(403, "self-protected", "You cannot change your own role.");
  }
  const rows = await db(
    `profiles?id=eq.${encodeURIComponent(userId)}&select=id,email,display_name,role`,
  ) as Json[];
  const target = Array.isArray(rows) ? rows[0] : null;
  if (!target) throw new OpError(404, "no-person", "That person was not found.");
  if (target.role === "admin") {
    throw new OpError(403, "admin-protected", "Admin accounts are protected.");
  }
  if (target.role === role) return { userId, role, alreadySaved: true };
  await db(`profiles?id=eq.${encodeURIComponent(userId)}`, {
    method: "PATCH",
    body: JSON.stringify({ role }),
  });
  const auditOk = await writeAudit({
    actor_id: caller.id, role_at_time: caller.role, action: "set-role",
    song_id: null, song_title: String(target.email ?? userId),
    before: { userId, role: target.role }, after: { userId, role },
  });
  return { userId, role, ...(auditOk ? {} : { auditWarning: true }) };
}

async function listPeople(): Promise<Json> {
  const profiles = await db(
    "profiles?select=id,email,display_name,role,created_at,updated_at&order=created_at.asc",
  ) as Json[];
  const audit = await db("audit_log?select=actor_id,action&limit=10000") as Json[];
  const counts = new Map<string, { added: number; edited: number }>();
  for (const row of Array.isArray(audit) ? audit : []) {
    const key = String(row.actor_id ?? "");
    if (!counts.has(key)) counts.set(key, { added: 0, edited: 0 });
    const entry = counts.get(key)!;
    if (row.action === "add-song") entry.added += 1;
    if (["edit-song", "review-tick", "mark-ready"].includes(String(row.action))) entry.edited += 1;
  }
  // Last sign-in from Auth (best effort — People still works without it).
  const lastSignIn = new Map<string, string>();
  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/admin/users?per_page=1000`, {
      headers: serviceHeaders(),
    });
    if (res.ok) {
      const data = await res.json();
      for (const user of data.users ?? []) {
        if (user.last_sign_in_at) lastSignIn.set(String(user.id), String(user.last_sign_in_at));
      }
    }
  } catch { /* ignore */ }
  return {
    people: (Array.isArray(profiles) ? profiles : []).map((p) => ({
      id: p.id, email: p.email, displayName: p.display_name, role: p.role,
      joinedAt: p.created_at, lastActiveAt: lastSignIn.get(String(p.id)) ?? p.updated_at,
      songsAdded: counts.get(String(p.id))?.added ?? 0,
      songsEdited: counts.get(String(p.id))?.edited ?? 0,
    })),
  };
}

async function auditList(caller: { id: string; role: string }, payload: Json): Promise<Json> {
  const limit = Math.max(1, Math.min(Number(payload.limit ?? 100) || 100, 200));
  const filter = caller.role === "admin" ? "" : `actor_id=eq.${caller.id}&`;
  const rows = await db(
    `audit_log?${filter}select=id,actor_id,role_at_time,action,song_id,song_title,created_at` +
      `&order=created_at.desc&limit=${limit}`,
  ) as Json[];
  const profiles = await db("profiles?select=id,email,display_name") as Json[];
  const names = new Map(
    (Array.isArray(profiles) ? profiles : []).map((p) => [
      String(p.id), String(p.display_name || p.email || "Unknown"),
    ]),
  );
  return {
    entries: (Array.isArray(rows) ? rows : []).map((row) => ({
      id: row.id, actorId: row.actor_id,
      actorName: names.get(String(row.actor_id)) ?? "Unknown",
      roleAtTime: row.role_at_time, action: row.action,
      songId: row.song_id, songTitle: row.song_title, createdAt: row.created_at,
      revertible: [
        "add-song", "edit-song", "delete-song", "review-tick", "mark-ready",
        "duplicates-resolve", "import-songs", "restore-library", "set-role",
      ].includes(String(row.action)),
    })),
  };
}


// ---------------------------------------------------------------------------
// Admin-assigned locked playlists (view-only for members).
// Table public.assigned_playlists is service-role only (RLS, no
// policies); every access goes through here after JWT+role checks.
// Members can only ever read playlists assigned to themselves; only
// admin can assign/unassign, and only playlists the admin owns.
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function listMyAssigned(caller: { id: string }): Promise<Json> {
  const assignments = await db(
    `assigned_playlists?user_id=eq.${caller.id}&select=playlist_id`,
  ) as Json[];
  const ids = (Array.isArray(assignments) ? assignments : [])
    .map((a) => String(a.playlist_id)).filter((id) => UUID_RE.test(id));
  if (!ids.length) return { playlists: [] };
  const playlists = await db(
    `playlists?id=in.(${ids.join(",")})&deleted_at=is.null&select=id,name,owner_id`,
  ) as Json[];
  const live = (Array.isArray(playlists) ? playlists : [])
    .filter((p) => String(p.owner_id) !== caller.id); // own playlists already sync normally
  if (!live.length) return { playlists: [] };
  const liveIds = live.map((p) => String(p.id));
  const items = await db(
    `playlist_items?playlist_id=in.(${liveIds.join(",")})&deleted_at=is.null` +
      `&select=playlist_id,position,kind,song_id,transpose_offset,note&order=position.asc`,
  ) as Json[];
  return {
    playlists: live.map((p) => ({
      id: p.id,
      name: p.name,
      items: (Array.isArray(items) ? items : [])
        .filter((i) => String(i.playlist_id) === String(p.id))
        .map((i) => i.kind === "note"
          ? { kind: "note", text: String(i.note ?? "") }
          : { kind: "song", songId: i.song_id, transpose: i.transpose_offset ?? 0 }),
    })),
  };
}

async function listAssignments(caller: { id: string }): Promise<Json> {
  const playlists = await db(
    `playlists?owner_id=eq.${caller.id}&deleted_at=is.null&select=id,name&order=name.asc`,
  ) as Json[];
  const mine = Array.isArray(playlists) ? playlists : [];
  const ids = mine.map((p) => String(p.id)).filter((id) => UUID_RE.test(id));
  const assignments = ids.length
    ? await db(`assigned_playlists?playlist_id=in.(${ids.join(",")})&select=playlist_id,user_id`) as Json[]
    : [];
  return {
    playlists: mine.map((p) => ({ id: p.id, name: p.name })),
    assignments: (Array.isArray(assignments) ? assignments : [])
      .map((a) => ({ playlistId: a.playlist_id, userId: a.user_id })),
  };
}

async function assignPlaylist(
  caller: { id: string; role: string }, payload: Json, assign: boolean,
): Promise<Json> {
  const playlistId = String(payload.playlistId ?? "");
  const userId = String(payload.userId ?? "");
  if (!UUID_RE.test(playlistId) || !UUID_RE.test(userId)) {
    throw new OpError(400, "bad-assignment", "Pick a playlist and a person.");
  }
  if (userId === caller.id) {
    throw new OpError(400, "self-assign", "That playlist is already yours.");
  }
  const owned = await db(
    `playlists?id=eq.${playlistId}&owner_id=eq.${caller.id}&deleted_at=is.null&select=id,name`,
  ) as Json[];
  if (!Array.isArray(owned) || !owned.length) {
    throw new OpError(404, "no-playlist", "That playlist was not found in your account.");
  }
  const people = await db(`profiles?id=eq.${userId}&select=id,email`) as Json[];
  if (!Array.isArray(people) || !people.length) {
    throw new OpError(404, "no-person", "That person was not found.");
  }
  if (assign) {
    await db("assigned_playlists?on_conflict=playlist_id,user_id", {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify({ playlist_id: playlistId, user_id: userId, assigned_by: caller.id }),
    });
  } else {
    await db(`assigned_playlists?playlist_id=eq.${playlistId}&user_id=eq.${userId}`, {
      method: "DELETE",
    });
  }
  await writeAudit({
    actor_id: caller.id, role_at_time: caller.role,
    action: assign ? "assign-playlist" : "unassign-playlist",
    song_id: null, song_title: String(owned[0].name ?? playlistId),
    before: null, after: { playlistId, userId },
  });
  return { playlistId, userId, assigned: assign };
}

// ---------------------------------------------------------------------------
// People admin ops: delete-user / change-email via the Auth Admin API
// (service role). Admin-only (OP_MIN_ROLE + verifyCaller); admin
// accounts and the caller themself are protected server-side, so a
// crafted request cannot delete/demote/lock out an admin. Deleting
// the auth user cascades profiles -> playlists, favourites, assigned
// playlists, live-set ownership/memberships (schema FKs); audit rows
// keep the record with actor set null where the actor was deleted.
// ---------------------------------------------------------------------------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function authAdmin(path: string, init: RequestInit = {}): Promise<Json> {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/admin/${path}`, {
    ...init,
    headers: {
      ...serviceHeaders(),
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => null) as Json | null;
  if (!res.ok) {
    const detail = String(
      data?.msg ?? data?.message ?? data?.error_description ?? data?.error ?? "",
    );
    if (res.status === 404) {
      throw new OpError(404, "no-auth-user", "That account was not found in Auth.");
    }
    if (/already.*(registered|exists)|duplicate|unique/i.test(detail)) {
      throw new OpError(409, "email-exists", "Another account already uses that email.");
    }
    throw new OpError(
      502, "auth-admin",
      `Auth Admin request failed (HTTP ${res.status})${detail ? `: ${detail}` : ""}`,
    );
  }
  return (data ?? {}) as Json;
}

async function peopleTarget(caller: { id: string }, payload: Json): Promise<Json> {
  const userId = String(payload.userId ?? "");
  if (!UUID_RE.test(userId)) {
    throw new OpError(400, "bad-user", "Pick a person.");
  }
  if (userId === caller.id) {
    throw new OpError(403, "self-protected", "You cannot do that to your own account here.");
  }
  const rows = await db(
    `profiles?id=eq.${encodeURIComponent(userId)}&select=id,email,display_name,role`,
  ) as Json[];
  const target = Array.isArray(rows) ? rows[0] : null;
  if (!target) throw new OpError(404, "no-person", "That person was not found.");
  if (target.role === "admin") {
    throw new OpError(403, "admin-protected", "Admin accounts are protected.");
  }
  return target;
}

async function changeEmail(
  caller: { id: string; role: string }, payload: Json,
): Promise<Json> {
  const email = String(payload.email ?? "").trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    throw new OpError(400, "bad-email", "Enter a valid email address.");
  }
  const target = await peopleTarget(caller, payload);
  const oldEmail = String(target.email ?? "").toLowerCase();
  if (email === oldEmail) {
    throw new OpError(400, "same-email", "That is already their email.");
  }
  const dupes = await db(
    `profiles?email=ilike.${encodeURIComponent(email)}&select=id,email`,
  ) as Json[];
  if ((Array.isArray(dupes) ? dupes : []).some(
    (row) => String(row.id) !== String(target.id) &&
      String(row.email ?? "").toLowerCase() === email,
  )) {
    throw new OpError(409, "email-exists", "Another account already uses that email.");
  }
  // Auth first (email_confirm: admin-set, no confirmation mail; they
  // sign in with the new email and request a code there), then mirror
  // into profiles. If the mirror fails, roll Auth back so the two
  // never disagree silently.
  await authAdmin(`users/${encodeURIComponent(String(target.id))}`, {
    method: "PUT",
    body: JSON.stringify({ email, email_confirm: true }),
  });
  try {
    await db(`profiles?id=eq.${encodeURIComponent(String(target.id))}`, {
      method: "PATCH",
      body: JSON.stringify({ email }),
    });
  } catch (err) {
    let rolledBack = true;
    try {
      await authAdmin(`users/${encodeURIComponent(String(target.id))}`, {
        method: "PUT",
        body: JSON.stringify({ email: oldEmail, email_confirm: true }),
      });
    } catch { rolledBack = false; }
    throw new OpError(
      502, "email-mirror",
      rolledBack
        ? "Email change failed and was rolled back — nothing changed."
        : "Auth email changed but the profile copy failed and rollback " +
          "also failed — check this account in the Supabase dashboard.",
    );
  }
  const auditOk = await writeAudit({
    actor_id: caller.id, role_at_time: caller.role, action: "change-email",
    song_id: null,
    song_title: `${String(target.display_name || oldEmail)} (${oldEmail} -> ${email})`,
    before: { userId: target.id, email: oldEmail },
    after: { userId: target.id, email },
  });
  return { userId: target.id, email, ...(auditOk ? {} : { auditWarning: true }) };
}

async function deleteUser(
  caller: { id: string; role: string }, payload: Json,
): Promise<Json> {
  const target = await peopleTarget(caller, payload);
  // Last-admin is already covered (admin targets are refused), but
  // keep the explicit invariant if roles ever change shape.
  const admins = await db("profiles?role=eq.admin&select=id") as unknown[];
  if (!Array.isArray(admins) || admins.length < 1) {
    throw new OpError(403, "last-admin", "The last admin cannot be deleted.");
  }
  await authAdmin(`users/${encodeURIComponent(String(target.id))}`, {
    method: "DELETE",
  });
  // Remove their profile photo too: the public avatar URL must not
  // outlive the account. Best-effort (already-deleted is fine).
  try {
    await fetch(
      `${SUPABASE_URL}/storage/v1/object/avatars/` +
        `${encodeURIComponent(String(target.id))}/avatar.jpg`,
      { method: "DELETE", headers: serviceHeaders() },
    );
  } catch { /* photo cleanup is best-effort */ }
  const auditOk = await writeAudit({
    actor_id: caller.id, role_at_time: caller.role, action: "delete-user",
    song_id: null,
    song_title: String(target.display_name || target.email || target.id),
    before: {
      userId: target.id, email: target.email,
      displayName: target.display_name, role: target.role,
    },
    after: null,
  });
  return { userId: target.id, deleted: true, ...(auditOk ? {} : { auditWarning: true }) };
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== "POST") return reply(req, 405, { ok: false, error: "POST only." });
  try {
    if (!SUPABASE_URL || !SERVICE_KEY) {
      throw new OpError(500, "not-configured", "Supabase environment is not configured.");
    }
    const raw = await req.text();
    if (raw.length > 12 * 1024 * 1024) {
      throw new OpError(413, "too-big", "Request is too large.");
    }
    let body: Json;
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      throw new OpError(400, "bad-json", "Request body must be JSON.");
    }
    const op = String(body.op ?? "");
    const payload = (body.payload && typeof body.payload === "object"
      ? body.payload
      : {}) as Json;
    const minRole = OP_MIN_ROLE[op];
    if (!minRole) throw new OpError(400, "unknown-op", `Unknown operation “${op}”.`);
    if (op !== "restore-library" && op !== "import-songs" && raw.length > 1024 * 1024) {
      throw new OpError(413, "too-big", "Request is too large.");
    }

    const caller = await verifyCaller(req);
    if (ROLES.indexOf(caller.role) < ROLES.indexOf(minRole)) {
      throw new OpError(
        403, "forbidden",
        `Your role (${caller.role}) cannot do that — ${minRole} or higher is needed.`,
      );
    }

    if (op === "list-people") return reply(req, 200, { ok: true, op, ...(await listPeople()) });
    if (op === "audit-list") return reply(req, 200, { ok: true, op, ...(await auditList(caller, payload)) });
    if (op === "set-role") return reply(req, 200, { ok: true, op, ...(await setRole(caller, payload)) });
    if (op === "change-email") return reply(req, 200, { ok: true, op, ...(await changeEmail(caller, payload)) });
    if (op === "delete-user") return reply(req, 200, { ok: true, op, ...(await deleteUser(caller, payload)) });
    if (op === "list-my-assigned") return reply(req, 200, { ok: true, op, ...(await listMyAssigned(caller)) });
    if (op === "list-assignments") return reply(req, 200, { ok: true, op, ...(await listAssignments(caller)) });
    if (op === "assign-playlist") return reply(req, 200, { ok: true, op, ...(await assignPlaylist(caller, payload, true)) });
    if (op === "unassign-playlist") return reply(req, 200, { ok: true, op, ...(await assignPlaylist(caller, payload, false)) });

    if (!GITHUB_TOKEN) {
      throw new OpError(500, "no-github-token", "GITHUB_TOKEN secret is not set on the function.");
    }
    await checkRateLimit(caller, op);

    // Revert needs the audit entry first (also for set-role entries,
    // which are handled without a library commit).
    let revertEntry: Json | null = null;
    if (op === "audit-revert") {
      const rows = await db(
        `audit_log?id=eq.${encodeURIComponent(String(payload.auditId ?? ""))}` +
          "&select=id,actor_id,role_at_time,action,song_id,song_title,before,after,created_at",
      ) as Json[];
      revertEntry = Array.isArray(rows) ? rows[0] ?? null : null;
      if (!revertEntry) throw new OpError(404, "no-entry", "That activity entry was not found.");
      if (revertEntry.action === "set-role") {
        const before = revertEntry.before as Json;
        const result = await setRole(caller, { userId: before.userId, role: before.role });
        return reply(req, 200, { ok: true, op, ...result });
      }
      if (revertEntry.action === "audit-revert") {
        throw new OpError(400, "not-revertible", "A revert cannot itself be reverted.");
      }
    }

    // Fetch -> apply -> commit, retrying the whole cycle on conflict so
    // simultaneous editors serialise instead of clobbering each other.
    let lastConflict: OpError | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { library, sha } = await fetchLibrary();
      const applied = op === "audit-revert"
        ? applyRevert(library, revertEntry!)
        : applyLibraryOp(library, op, payload);
      if (applied.noChange) {
        // Idempotent retry of an op that already landed: succeed
        // without a second commit or audit entry.
        return reply(req, 200, {
          ok: true, op, noChange: true,
          ...((applied.result as Json) ?? {}),
        });
      }
      const title = String(applied.songTitle ?? "").replace(/\s+/g, " ").slice(0, 80);
      const message =
        `Tarneema: ${op}${title ? ` «${title}»` : ""} by ${caller.email || caller.id} (${caller.role})`;
      try {
        const commitSha = await commitLibrary(library, sha, message);
        const broadcastPayload = songBroadcastPayload(op, applied, library, commitSha);
        const broadcastSent = await broadcastSongUpdate(broadcastPayload);
        const auditOk = await writeAudit({
          actor_id: caller.id, role_at_time: caller.role, action: op,
          song_id: applied.songId ? String(applied.songId) : null,
          song_title: applied.songTitle ? String(applied.songTitle) : null,
          before: applied.before ?? null, after: applied.after ?? null,
        });
        return reply(req, 200, {
          ok: true, op, commitSha, broadcastSent,
          libraryUpdatedAt: String(library.updatedAt ?? ""),
          broadcastEventId: String(broadcastPayload.eventId ?? ""),
          ...(auditOk ? {} : { auditWarning: true }),
          ...((applied.result as Json) ?? {}),
        });
      } catch (err) {
        if (err instanceof OpError && err.status === 409 && err.code === "github-commit") {
          lastConflict = err;
          continue;
        }
        throw err;
      }
    }
    throw new OpError(
      409, "commit-conflict",
      "Someone else saved at the same time — tap Save to retry.",
      { detail: lastConflict?.message ?? null },
    );
  } catch (err) {
    if (err instanceof OpError) {
      return reply(req, err.status, { ok: false, code: err.code, error: err.message, ...err.extra });
    }
    return reply(req, 500, {
      ok: false, code: "internal",
      error: err instanceof Error ? err.message : "Unexpected error.",
    });
  }
});
