// Profile avatar: pure crop geometry + Supabase Storage upload.
//
// Crop model: a square viewport (CSS px) over the decoded image.
// The image is scaled to COVER the viewport at zoom 1
// (scale = viewport / min(imageWidth, imageHeight)) and zoom only
// ever magnifies from there, so the circle is always fully covered
// — no gaps, no letterboxing. offsetX/offsetY are the image's
// top-left corner relative to the viewport's top-left (always <= 0),
// clamped so the image edges never enter the viewport. All of this
// is pure and unit-tested (tests/avatar.test.mjs); app.js owns the
// DOM, pointer events and canvas rendering.

export const AVATAR_OUTPUT_SIZE = 256;
export const AVATAR_MIN_ZOOM = 1;
export const AVATAR_MAX_ZOOM = 4;

const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const positive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** Display scale (viewport px per image px) for a crop state. */
export function cropScale(state) {
  const viewport = positive(state?.viewport, 1);
  const side = Math.min(
    positive(state?.imageWidth, 1), positive(state?.imageHeight, 1));
  const zoom = clamp(
    Number(state?.zoom) || AVATAR_MIN_ZOOM,
    AVATAR_MIN_ZOOM, AVATAR_MAX_ZOOM);
  return (viewport / side) * zoom;
}

/**
 * Normalise a crop state: sane dimensions, zoom in range, offsets
 * clamped so the image always covers the viewport. Returns a new
 * state; never mutates the input.
 */
export function clampCropState(state) {
  const imageWidth = positive(state?.imageWidth, 1);
  const imageHeight = positive(state?.imageHeight, 1);
  const viewport = positive(state?.viewport, 1);
  const zoom = clamp(
    Number(state?.zoom) || AVATAR_MIN_ZOOM,
    AVATAR_MIN_ZOOM, AVATAR_MAX_ZOOM);
  const next = { imageWidth, imageHeight, viewport, zoom, offsetX: 0, offsetY: 0 };
  const scale = cropScale(next);
  next.offsetX = clamp(
    Number(state?.offsetX) || 0, viewport - imageWidth * scale, 0);
  next.offsetY = clamp(
    Number(state?.offsetY) || 0, viewport - imageHeight * scale, 0);
  return next;
}

/** Initial crop: cover-fit, centred (the old centre-crop default). */
export function createCropState(imageWidth, imageHeight, viewport) {
  const state = clampCropState({
    imageWidth, imageHeight, viewport, zoom: AVATAR_MIN_ZOOM,
    offsetX: 0, offsetY: 0,
  });
  const scale = cropScale(state);
  return clampCropState({
    ...state,
    offsetX: (state.viewport - state.imageWidth * scale) / 2,
    offsetY: (state.viewport - state.imageHeight * scale) / 2,
  });
}

/** Drag by (dx, dy) viewport px. */
export function moveCrop(state, dx, dy) {
  const s = clampCropState(state);
  return clampCropState({
    ...s,
    offsetX: s.offsetX + (Number(dx) || 0),
    offsetY: s.offsetY + (Number(dy) || 0),
  });
}

/**
 * Zoom to newZoom keeping the image point under the focal point
 * (fx, fy in viewport px; centre by default) fixed on screen,
 * then clamp. This is what makes pinch/slider zoom feel anchored
 * instead of jumping to a corner.
 */
export function zoomCropAt(state, newZoom, fx, fy) {
  const s = clampCropState(state);
  const zoom = clamp(
    Number(newZoom) || s.zoom, AVATAR_MIN_ZOOM, AVATAR_MAX_ZOOM);
  const focalX = Number.isFinite(Number(fx)) ? Number(fx) : s.viewport / 2;
  const focalY = Number.isFinite(Number(fy)) ? Number(fy) : s.viewport / 2;
  const oldScale = cropScale(s);
  const next = { ...s, zoom };
  const newScale = cropScale(next);
  // Image-space point currently under the focal point.
  const imageX = (focalX - s.offsetX) / oldScale;
  const imageY = (focalY - s.offsetY) / oldScale;
  return clampCropState({
    ...next,
    offsetX: focalX - imageX * newScale,
    offsetY: focalY - imageY * newScale,
  });
}

/**
 * Pinch: zoom by the finger-distance ratio around the pinch
 * midpoint, and follow the midpoint's movement (dx, dy) so a
 * two-finger drag pans while it zooms.
 */
export function pinchCrop(state, prevDistance, nextDistance, fx, fy, dx = 0, dy = 0) {
  const s = clampCropState(state);
  const prev = Number(prevDistance);
  const next = Number(nextDistance);
  const zoomed = prev > 0 && next > 0
    ? zoomCropAt(s, s.zoom * (next / prev), fx, fy)
    : s;
  return moveCrop(zoomed, dx, dy);
}

/** Same crop at a different viewport size (rotation / resize). */
export function resizeCropViewport(state, viewport) {
  const s = clampCropState(state);
  const nextViewport = positive(viewport, s.viewport);
  const ratio = nextViewport / s.viewport;
  return clampCropState({
    ...s,
    viewport: nextViewport,
    offsetX: s.offsetX * ratio,
    offsetY: s.offsetY * ratio,
  });
}

/**
 * The square of the source image inside the viewport, in image px:
 * drawImage(bitmap, x, y, size, size, 0, 0, 256, 256).
 * Always fully inside the image (offsets are clamped to cover).
 */
export function cropSourceRect(state) {
  const s = clampCropState(state);
  const scale = cropScale(s);
  const size = Math.min(s.viewport / scale, s.imageWidth, s.imageHeight);
  return {
    x: clamp(-s.offsetX / scale, 0, s.imageWidth - size),
    y: clamp(-s.offsetY / scale, 0, s.imageHeight - size),
    size,
  };
}

// ---------------------------------------------------------------------------
// Upload (Supabase Storage REST, raw fetch — no supabase-js in this app)
// ---------------------------------------------------------------------------

/**
 * Human message from a Storage error response body. Storage returns
 * JSON like { statusCode, error, message }; older/other failures may
 * be plain text. Capped so a huge HTML error page cannot flood the
 * dialog. Returns '' when the body carries nothing useful.
 */
export function storageErrorMessage(bodyText) {
  return parseStorageError(bodyText).message;
}

/**
 * Parse a Storage error body into { message, statusCode }. Storage
 * sometimes wraps the real code in the body (HTTP 400 carrying
 * statusCode "403"/"409"), so callers should consider both.
 */
export function parseStorageError(bodyText) {
  const text = String(bodyText || '').trim();
  if (!text) return { message: '', statusCode: 0 };
  try {
    const parsed = JSON.parse(text);
    const message = parsed?.message || parsed?.error_description ||
      parsed?.error || '';
    return {
      message: typeof message === 'string'
        ? message.trim().slice(0, 300) : '',
      statusCode: Number(parsed?.statusCode) || 0,
    };
  } catch { /* not JSON — fall through to plain text */ }
  // Plain text only if it does not look like an HTML error page.
  if (text.startsWith('<')) return { message: '', statusCode: 0 };
  return { message: text.slice(0, 300), statusCode: 0 };
}

/** True when a Storage failure means "that object already exists". */
export function isAlreadyExistsError(status, message, bodyStatusCode = 0) {
  return status === 409 || bodyStatusCode === 409 ||
    /already exists|duplicate/i.test(String(message || ''));
}

/**
 * Upload the avatar JPEG to avatars/<user-id>/avatar.jpg and return
 * its public URL (cache-busted). fetchFn/token are injected so the
 * sequence is unit-testable.
 *
 * Why three attempts: an upsert upload (x-upsert: true) runs as
 * INSERT ... ON CONFLICT ... RETURNING *, so Supabase additionally
 * requires a SELECT RLS policy covering the object (and UPDATE when
 * overwriting). The avatars bucket originally had insert/update/
 * delete own-object policies but deliberately no SELECT (anti-
 * listing), so every upsert failed RLS even though the write
 * policies were correct. supabase/avatar-fix.sql adds an own-only
 * SELECT policy, after which the primary upsert just works. Until
 * that SQL is applied everywhere, fall back: insert-only POST
 * (needs only the INSERT policy; succeeds for a first upload), and
 * if the object already exists, PUT update. No fallback on network
 * errors or auth/size/type rejections — retrying those cannot help
 * and would only mask the real error, which is surfaced with the
 * server's own message either way. The fallback is temporary
 * insurance until avatar-fix.sql is confirmed applied on staging
 * and production; after that it can be removed in a follow-up.
 */
export async function uploadAvatarObject({
  supabaseUrl, anonKey, accessToken, userId, blob,
  fetchFn = (...args) => fetch(...args),
  now = () => Date.now(),
  timeoutMs = 30000,
} = {}) {
  const base = String(supabaseUrl || '').replace(/\/+$/, '');
  const path = `${encodeURIComponent(userId)}/avatar.jpg`;
  const url = `${base}/storage/v1/object/avatars/${path}`;
  const attempt = async (method, upsert) => {
    // A hung upload must not leave the dialog spinning forever.
    const controller = timeoutMs > 0 && typeof AbortController === 'function'
      ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(), timeoutMs) : null;
    let res;
    try {
      res = await fetchFn(url, {
        method,
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'image/jpeg',
          ...(upsert ? { 'x-upsert': 'true' } : {}),
        },
        body: blob,
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new Error(
          'photo upload timed out — check your connection and try again');
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (res.ok) return { ok: true, status: res.status, message: '' };
    let bodyText = '';
    try { bodyText = await res.text(); } catch { /* body unreadable */ }
    const parsed = parseStorageError(bodyText);
    return {
      ok: false,
      status: res.status,
      message: parsed.message,
      bodyStatusCode: parsed.statusCode,
    };
  };
  const fail = ({ status, message }) => new Error(
    `photo upload failed (${status})${message ? `: ${message}` : ''}`);

  const primary = await attempt('POST', true);
  if (primary.ok) {
    return `${base}/storage/v1/object/public/avatars/${path}?v=${now()}`;
  }
  if (![400, 403, 409].includes(primary.status) &&
      ![400, 403, 409].includes(primary.bodyStatusCode)) {
    throw fail(primary);
  }

  const insert = await attempt('POST', false);
  if (insert.ok) {
    return `${base}/storage/v1/object/public/avatars/${path}?v=${now()}`;
  }
  if (!isAlreadyExistsError(insert.status, insert.message, insert.bodyStatusCode)) {
    // Error selection: an auth/RLS message from either attempt is
    // the actionable diagnosis and must not be buried behind a
    // generic secondary error; otherwise prefer the insert-only
    // attempt (it needs the fewest policies, so its failure is the
    // more specific one).
    const actionable = /row-level security|unauthorized|jwt|expired/i;
    if (actionable.test(primary.message) && !actionable.test(insert.message)) {
      throw fail(primary);
    }
    throw fail(insert.message ? insert : primary);
  }
  const update = await attempt('PUT', false);
  if (update.ok) {
    return `${base}/storage/v1/object/public/avatars/${path}?v=${now()}`;
  }
  throw fail(update.message ? update : insert);
}
