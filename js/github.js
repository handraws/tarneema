// Saving library.json back to the GitHub repo via the Contents API.
// The PAT is a fine-grained token scoped to this one repo with
// Contents: Read and write. It is only ever sent to api.github.com.

const API = 'https://api.github.com';

export function configReady(config) {
  return !!(config && config.owner && config.repo);
}

function headers(pat) {
  return {
    Authorization: `Bearer ${pat}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

function contentsUrl(config) {
  const path = (config.path || 'data/library.json').split('/').map(encodeURIComponent).join('/');
  return `${API}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/contents/${path}`;
}

/** UTF-8 safe base64 (library.json contains Arabic). */
export function encodeBase64Utf8(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

async function errorFromResponse(res, what) {
  let detail = '';
  try {
    const data = await res.json();
    detail = data && data.message ? ` — ${data.message}` : '';
  } catch { /* non-JSON error body */ }
  const err = new Error(`${what} failed (HTTP ${res.status})${detail}`);
  err.status = res.status;
  return err;
}

/** Check the token can see the repo. Throws with .status on failure. */
export async function validatePat(config, pat) {
  const res = await fetch(
    `${API}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`,
    { headers: headers(pat) },
  );
  if (!res.ok) throw await errorFromResponse(res, 'GitHub token check');
  return res.json();
}

/** Current blob sha of library.json, or null if the file doesn't exist yet. */
export async function getFileSha(config, pat) {
  const branch = config.branch || 'main';
  const res = await fetch(`${contentsUrl(config)}?ref=${encodeURIComponent(branch)}`, {
    headers: headers(pat),
    cache: 'no-store',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await errorFromResponse(res, 'Reading library.json from GitHub');
  const data = await res.json();
  return data.sha || null;
}

async function putLibrary(config, pat, library, sha) {
  const body = {
    message: `Update song library (${(library.songs || []).length} songs)`,
    content: encodeBase64Utf8(JSON.stringify(library) + '\n'),
    branch: config.branch || 'main',
  };
  if (sha) body.sha = sha;
  const res = await fetch(contentsUrl(config), {
    method: 'PUT',
    headers: { ...headers(pat), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await errorFromResponse(res, 'Saving to GitHub');
  return res.json();
}

/**
 * Commit the library. Fetches the current sha first; if the PUT conflicts
 * (someone else saved in between — HTTP 409/422), refetches the sha and
 * retries exactly once with our content.
 */
export async function saveLibraryToGitHub(config, pat, library) {
  let sha = await getFileSha(config, pat);
  try {
    return await putLibrary(config, pat, library, sha);
  } catch (err) {
    if (err.status !== 409 && err.status !== 422) throw err;
    sha = await getFileSha(config, pat);
    return putLibrary(config, pat, library, sha);
  }
}
