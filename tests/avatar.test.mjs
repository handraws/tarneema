// Avatar crop geometry + Storage upload sequence + SQL/wiring.
// Run: node --test tests/avatar.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AVATAR_OUTPUT_SIZE, AVATAR_MIN_ZOOM, AVATAR_MAX_ZOOM,
  createCropState, clampCropState, moveCrop, zoomCropAt, pinchCrop,
  resizeCropViewport, cropScale, cropSourceRect,
  storageErrorMessage, parseStorageError, isAlreadyExistsError,
  uploadAvatarObject,
} from '../js/avatar.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

// ---------------------------------------------------------------------------
// Crop geometry
// ---------------------------------------------------------------------------

test('crop: initial state cover-fits and centres every aspect', () => {
  // Landscape 4000x3000 in a 280 viewport: height exactly covers,
  // width overflows symmetrically.
  const land = createCropState(4000, 3000, 280);
  assert.equal(land.zoom, 1);
  assert.ok(near(cropScale(land), 280 / 3000));
  assert.ok(near(land.offsetY, 0));
  assert.ok(near(land.offsetX, (280 - 4000 * 280 / 3000) / 2));
  // Portrait: the mirror image.
  const port = createCropState(3000, 4000, 280);
  assert.ok(near(port.offsetX, 0));
  assert.ok(near(port.offsetY, (280 - 4000 * 280 / 3000) / 2));
  // Square: no overflow at all.
  const square = createCropState(1000, 1000, 280);
  assert.deepEqual([square.offsetX, square.offsetY], [0, 0]);
  // Source rect is the centred square.
  const rect = cropSourceRect(land);
  assert.ok(near(rect.size, 3000));
  assert.ok(near(rect.x, 500));
  assert.ok(near(rect.y, 0));
});

test('crop: drag clamps at every edge, never reveals a gap', () => {
  const start = createCropState(4000, 3000, 280);
  const left = moveCrop(start, 10000, 0);
  assert.equal(left.offsetX, 0);
  const right = moveCrop(start, -10000, 0);
  assert.ok(near(right.offsetX, 280 - 4000 * cropScale(start)));
  // Short axis cannot move at zoom 1 (it exactly covers).
  assert.equal(moveCrop(start, 0, 500).offsetY, 0);
  assert.equal(moveCrop(start, 0, -500).offsetY, 0);
  // Zoomed in, both axes move but stay clamped.
  const zoomed = zoomCropAt(start, 2);
  const dragged = moveCrop(zoomed, 10000, 10000);
  assert.deepEqual([dragged.offsetX, dragged.offsetY], [0, 0]);
  const dragged2 = moveCrop(zoomed, -10000, -10000);
  const scale = cropScale(zoomed);
  assert.ok(near(dragged2.offsetX, 280 - 4000 * scale));
  assert.ok(near(dragged2.offsetY, 280 - 3000 * scale));
});

test('crop: zoom clamps to [1, 4] and anchors at the focal point', () => {
  const start = createCropState(4000, 3000, 280);
  assert.equal(zoomCropAt(start, 100).zoom, AVATAR_MAX_ZOOM);
  assert.equal(zoomCropAt(start, 0.01).zoom, AVATAR_MIN_ZOOM);
  assert.equal(zoomCropAt(start, NaN).zoom, 1);
  // Centre zoom keeps the centre image point fixed.
  const zoomed = zoomCropAt(start, 2);
  const centreBefore = {
    x: (140 - start.offsetX) / cropScale(start),
    y: (140 - start.offsetY) / cropScale(start),
  };
  assert.ok(near((140 - zoomed.offsetX) / cropScale(zoomed), centreBefore.x));
  assert.ok(near((140 - zoomed.offsetY) / cropScale(zoomed), centreBefore.y));
  // Off-centre focal point (pinch midpoint) stays anchored too.
  const focal = zoomCropAt(start, 3, 70, 210);
  assert.ok(near((70 - focal.offsetX) / cropScale(focal),
    (70 - start.offsetX) / cropScale(start)));
  assert.ok(near((210 - focal.offsetY) / cropScale(focal),
    (210 - start.offsetY) / cropScale(start)));
  // Zooming back out to 1 re-centres on the short axis exactly.
  const back = zoomCropAt(zoomed, 1);
  assert.ok(near(back.offsetY, 0));
});

test('crop: pinch zooms by distance ratio and pans with the midpoint', () => {
  const start = createCropState(3000, 3000, 280);
  const pinched = pinchCrop(start, 100, 200, 140, 140, 0, 0);
  assert.ok(near(pinched.zoom, 2));
  // Pinch in past the limit clamps; zero/garbage distances are safe.
  assert.equal(pinchCrop(start, 100, 10000, 140, 140).zoom, AVATAR_MAX_ZOOM);
  assert.equal(pinchCrop(start, 0, 100, 140, 140).zoom, 1);
  assert.equal(pinchCrop(start, 100, 0, 140, 140).zoom, 1);
  // Midpoint movement pans (clamped).
  const panned = pinchCrop(zoomCropAt(start, 2), 100, 100, 140, 140, 30, -20);
  const base = zoomCropAt(start, 2);
  assert.ok(near(panned.offsetX, base.offsetX + 30));
  assert.ok(near(panned.offsetY, base.offsetY - 20));
});

test('crop: source rect always inside the image; resize preserves framing', () => {
  for (const [w, h] of [[4000, 3000], [3000, 4000], [800, 800], [6000, 1000]]) {
    for (const zoom of [1, 1.5, 4]) {
      for (const [dx, dy] of [[0, 0], [9999, 9999], [-9999, -9999], [50, -80]]) {
        const state = moveCrop(zoomCropAt(createCropState(w, h, 260), zoom), dx, dy);
        const rect = cropSourceRect(state);
        assert.ok(rect.x >= 0 && rect.y >= 0, `${w}x${h} z${zoom}`);
        assert.ok(rect.x + rect.size <= w + 1e-6, `${w}x${h} z${zoom} x`);
        assert.ok(rect.y + rect.size <= h + 1e-6, `${w}x${h} z${zoom} y`);
        assert.ok(rect.size > 0);
      }
    }
  }
  // Rotation/resize: same zoom, same source rect.
  const before = moveCrop(zoomCropAt(createCropState(4000, 3000, 280), 2), -40, 25);
  const after = resizeCropViewport(before, 200);
  assert.equal(after.viewport, 200);
  assert.equal(after.zoom, before.zoom);
  const r1 = cropSourceRect(before);
  const r2 = cropSourceRect(after);
  assert.ok(near(r1.x, r2.x, 1e-6) && near(r1.y, r2.y, 1e-6) &&
    near(r1.size, r2.size, 1e-6));
  // Garbage input normalises instead of producing NaN geometry.
  const junk = clampCropState({ imageWidth: 0, imageHeight: NaN, viewport: -5, zoom: 'x' });
  assert.ok(Number.isFinite(junk.offsetX) && Number.isFinite(cropScale(junk)));
  assert.equal(AVATAR_OUTPUT_SIZE, 256);
});

// ---------------------------------------------------------------------------
// Upload sequence
// ---------------------------------------------------------------------------

const uploadArgs = (fetchFn) => ({
  supabaseUrl: 'https://example.supabase.co/',
  anonKey: 'anon-key',
  accessToken: 'user-jwt',
  userId: 'user-123',
  blob: { size: 10 },
  fetchFn,
  now: () => 12345,
  timeoutMs: 0,
});
const response = (status, body = '') => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => body,
});

test('upload: upsert succeeds first try after the SELECT policy lands', async () => {
  const calls = [];
  const url = await uploadAvatarObject(uploadArgs(async (u, opts) => {
    calls.push([u, opts]);
    return response(200, '{}');
  }));
  assert.equal(url,
    'https://example.supabase.co/storage/v1/object/public/avatars/user-123/avatar.jpg?v=12345');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0],
    'https://example.supabase.co/storage/v1/object/avatars/user-123/avatar.jpg');
  assert.equal(calls[0][1].method, 'POST');
  assert.equal(calls[0][1].headers['x-upsert'], 'true');
  assert.equal(calls[0][1].headers.Authorization, 'Bearer user-jwt');
  assert.equal(calls[0][1].headers['Content-Type'], 'image/jpeg');
});

test('upload: pre-SQL first upload falls back to insert-only POST', async () => {
  const calls = [];
  const url = await uploadAvatarObject(uploadArgs(async (u, opts) => {
    calls.push([opts.method, opts.headers['x-upsert'] || null]);
    // Upsert fails RLS (no SELECT policy yet); insert-only succeeds.
    return calls.length === 1
      ? response(403, JSON.stringify({
          statusCode: '403', error: 'Unauthorized',
          message: 'new row violates row-level security policy',
        }))
      : response(200, '{}');
  }));
  assert.match(url, /avatar\.jpg\?v=12345$/);
  assert.deepEqual(calls, [['POST', 'true'], ['POST', null]]);
});

test('upload: existing object falls through duplicate to PUT update', async () => {
  const calls = [];
  const replies = [
    response(403, '{"message":"new row violates row-level security policy"}'),
    response(400, '{"statusCode":"409","error":"Duplicate","message":"The resource already exists"}'),
    response(200, '{}'),
  ];
  const url = await uploadAvatarObject(uploadArgs(async (u, opts) => {
    calls.push(opts.method);
    return replies[calls.length - 1];
  }));
  assert.match(url, /avatar\.jpg/);
  assert.deepEqual(calls, ['POST', 'POST', 'PUT']);
});

test('upload: server message is surfaced when every attempt fails', async () => {
  const replies = [
    response(403, '{"message":"new row violates row-level security policy"}'),
    response(400, '{"message":"The resource already exists"}'),
    response(403, '{"message":"new row violates row-level security policy"}'),
  ];
  let n = 0;
  await assert.rejects(
    uploadAvatarObject(uploadArgs(async () => replies[n++])),
    /photo upload failed \(403\): new row violates row-level security policy/);
  // Non-duplicate insert failure surfaces its own message, no PUT.
  const calls = [];
  await assert.rejects(
    uploadAvatarObject(uploadArgs(async (u, opts) => {
      calls.push(opts.method);
      return calls.length === 1
        ? response(400, '{"message":"upsert exploded"}')
        : response(400, '{"message":"mime type not supported"}');
    })),
    /mime type not supported/);
  assert.deepEqual(calls, ['POST', 'POST']);
});

test('upload: actionable primary error not buried by generic insert error', async () => {
  const replies = [
    response(403, '{"message":"new row violates row-level security policy"}'),
    response(400, '{"message":"bad request"}'),
  ];
  let n = 0;
  await assert.rejects(
    uploadAvatarObject(uploadArgs(async () => replies[n++])),
    /row-level security/);
});

test('upload: no fallback on auth/size/network failures', async () => {
  for (const status of [401, 413, 415, 500]) {
    let calls = 0;
    await assert.rejects(
      uploadAvatarObject(uploadArgs(async () => {
        calls += 1;
        return response(status, '{"message":"nope"}');
      })),
      new RegExp(`photo upload failed \\(${status}\\): nope`));
    assert.equal(calls, 1, `status ${status}`);
  }
  let calls = 0;
  await assert.rejects(
    uploadAvatarObject(uploadArgs(async () => {
      calls += 1;
      throw new TypeError('fetch failed');
    })),
    /fetch failed/);
  assert.equal(calls, 1);
});

test('upload: error body parsing (JSON, wrapped code, text, HTML, empty)', () => {
  assert.equal(storageErrorMessage('{"message":"  boom  "}'), 'boom');
  assert.equal(storageErrorMessage('{"error":"Duplicate"}'), 'Duplicate');
  assert.deepEqual(
    parseStorageError('{"statusCode":"409","message":"already exists"}'),
    { message: 'already exists', statusCode: 409 });
  assert.equal(storageErrorMessage('plain failure'), 'plain failure');
  assert.equal(storageErrorMessage('<html>proxy error</html>'), '');
  assert.equal(storageErrorMessage(''), '');
  assert.equal(storageErrorMessage(null), '');
  assert.equal(storageErrorMessage('x'.repeat(1000)).length, 300);
  assert.equal(isAlreadyExistsError(409, ''), true);
  assert.equal(isAlreadyExistsError(400, '', 409), true);
  assert.equal(isAlreadyExistsError(400, 'The resource already exists'), true);
  assert.equal(isAlreadyExistsError(403, 'row-level security'), false);
});

// ---------------------------------------------------------------------------
// SQL + wiring
// ---------------------------------------------------------------------------

test('sql: own-only SELECT policy in live-set.sql and avatar-fix.sql', () => {
  for (const rel of ['supabase/live-set.sql', 'supabase/avatar-fix.sql']) {
    const sql = read(rel);
    assert.match(sql, /drop policy if exists avatars_own_select on storage\.objects;/, rel);
    assert.match(sql, new RegExp(
      'create policy avatars_own_select on storage\\.objects\\s+' +
      "for select to authenticated\\s+" +
      "using \\(bucket_id = 'avatars'\\s+" +
      "and name = auth\\.uid\\(\\)::text \\|\\| '/avatar\\.jpg'\\);"), rel);
    // Still no public/anon read: bucket cannot be enumerated.
    assert.doesNotMatch(sql, /avatars_public_read on storage\.objects\s+for select/, rel);
    assert.doesNotMatch(sql, /for select to (anon|public)/, rel);
    for (const verb of ['insert', 'update', 'delete']) {
      assert.match(sql, new RegExp(`avatars_own_${verb}`), `${rel} ${verb}`);
    }
  }
  const fix = read('supabase/avatar-fix.sql');
  assert.match(fix, /^begin;/m);
  assert.match(fix, /^commit;/m);
  assert.match(fix, /STAGING first/);
});

test('wiring: crop UI, EXIF decode, SW v94 precaches avatar.js', () => {
  const app = read('js/app.js');
  const sw = read('sw.js');
  const css = read('css/app.css');
  assert.match(app, /from '\.\/avatar\.js'/);
  assert.match(app, /createImageBitmap\(file, \{ imageOrientation: 'from-image' \}\)/);
  assert.match(app, /avatar-crop-stage/);
  assert.match(app, /pinchCrop\(/);
  assert.match(app, /zoomSlider/);
  assert.match(app, /Use photo/);
  assert.match(app, /Cancel crop/);
  assert.match(app, /Use or cancel the photo crop first/);
  assert.match(app, /encodeAvatarCrop/);
  assert.match(app, /uploadAvatarObject\(/);
  assert.doesNotMatch(app, /x-upsert/); // lives in avatar.js now
  assert.match(sw, /CACHE_VERSION = 'v94'/);
  assert.match(sw, /'js\/avatar\.js'/);
  assert.match(css, /\.avatar-crop-stage\{[^}]*touch-action:none/);
  assert.match(css, /\.avatar-crop-mask\{[^}]*border-radius:50%/);
});
