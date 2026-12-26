// Full screen mode: an in-app overlay in the current orientation.
// Deliberately no native Fullscreen API and no orientation lock — rotating
// the device just reflows the overlay. Zoom 15–250% by pinch, slider or
// −/+ buttons; "Fit" scales the whole song onto one screen; tapping the
// song hides/shows the bars; optional Wake Lock keeps the screen on.

import { h } from './ui.js';
import { renderSections, transposePill, songDirection } from './render.js';

const MIN_ZOOM = 15;
const MAX_ZOOM = 250;
const clampZoom = (z) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(z)));

/**
 * Zoom (%) that fits content of contentH x contentW (measured at
 * currentZoom) into availH x availW. Pure, so it can be unit-tested with
 * long-song dimensions. Floor is MIN_ZOOM (15%) so very long songs fit.
 */
export function computeFitZoom(currentZoom, contentH, availH, contentW, availW) {
  if (!currentZoom || !contentH || !availH) return clampZoom(currentZoom || 100);
  let ratio = availH / contentH;
  // Width only constrains on real overflow (a block normally fills the
  // available width, which must not cap scaling a short song up).
  if (contentW && availW && contentW > availW) ratio = Math.min(ratio, availW / contentW);
  return clampZoom(currentZoom * ratio);
}

/**
 * openStage({ song, transpose, prefs, onPrefsChange, onTranspose,
 *             playlist: { label, index, total, onPrev, onNext } | null })
 * Returns a close() function. Only one stage overlay at a time.
 */
export function openStage(opts) {
  const { song, prefs, onPrefsChange, onTranspose, playlist } = opts;
  let transpose = opts.transpose || 0;
  let zoom = clampZoom(prefs.stageZoom || 100);
  let barsHidden = false;
  let wakeLockSentinel = null;
  let closed = false;

  const root = document.getElementById('stage-root');
  root.replaceChildren();

  const content = h('div', { class: 'stage-content' });
  const scroll = h('div', { class: 'stage-scroll' }, content);
  const titleEl = h('div', { class: 'stage-title', dir: songDirection(song) }, song.title || '');
  const zoomLabel = h('span', { class: 'stage-zoom-label', 'aria-live': 'off' }, `${zoom}%`);
  const slider = h('input', {
    type: 'range',
    class: 'stage-slider',
    min: MIN_ZOOM,
    max: MAX_ZOOM,
    step: 1,
    value: zoom,
    'aria-label': 'Zoom',
  });
  const pillSlot = h('span', { class: 'stage-pill-slot' });
  const wakeBtn = h(
    'button',
    { type: 'button', class: 'stage-btn', 'aria-pressed': String(!!prefs.wakeLock) },
    'Wake lock',
  );

  const topBar = h(
    'div',
    { class: 'stage-bar stage-bar-top' },
    h('button', { type: 'button', class: 'stage-btn', onclick: () => close() }, '✕ Close'),
    titleEl,
    pillSlot,
  );
  const bottomBar = h(
    'div',
    { class: 'stage-bar stage-bar-bottom' },
    playlist
      ? h(
          'button',
          {
            type: 'button',
            class: 'stage-btn',
            disabled: playlist.index <= 0,
            onclick: () => playlist.onPrev && playlist.onPrev(),
          },
          '‹ Prev',
        )
      : null,
    h('button', { type: 'button', class: 'stage-btn', 'aria-label': 'Zoom out', onclick: () => setZoom(zoom - 10) }, '−'),
    slider,
    h('button', { type: 'button', class: 'stage-btn', 'aria-label': 'Zoom in', onclick: () => setZoom(zoom + 10) }, '+'),
    zoomLabel,
    h('button', { type: 'button', class: 'stage-btn', onclick: fitWholeSong }, 'Fit'),
    wakeBtn,
    playlist
      ? h(
          'button',
          {
            type: 'button',
            class: 'stage-btn',
            disabled: playlist.index >= playlist.total - 1,
            onclick: () => playlist.onNext && playlist.onNext(),
          },
          'Next ›',
        )
      : null,
  );
  const overlay = h('div', { class: 'stage-overlay', role: 'dialog', 'aria-label': `Full screen: ${song.title || ''}` }, topBar, scroll, bottomBar);
  root.append(overlay);
  document.body.classList.add('stage-open');

  function renderContent() {
    content.replaceChildren(renderSections(song, { transpose }));
    pillSlot.replaceChildren(
      transposePill(song, transpose, {
        compact: true,
        onChange: (t) => {
          transpose = t;
          renderContent();
          if (onTranspose) onTranspose(t);
        },
      }),
    );
    applyZoom();
  }

  function applyZoom() {
    // Scale type via CSS variables; layout reflows so chords stay attached.
    content.style.setProperty('--lyric-size', `${(prefs.lyricSize * zoom) / 100}px`);
    content.style.setProperty('--chord-size', `${(prefs.chordSize * zoom) / 100}px`);
    zoomLabel.textContent = `${zoom}%`;
    slider.value = zoom;
  }

  function setZoom(z, { persist = true } = {}) {
    zoom = clampZoom(z);
    applyZoom();
    if (persist && onPrefsChange) onPrefsChange({ stageZoom: zoom });
  }

  function fitWholeSong() {
    // Scale so the ENTIRE song fits one screen. Font-size scaling reflows
    // wrapping, so measure -> rescale -> re-measure until it truly fits
    // (or hits the 15% floor). Bars stay visible, so fit within the
    // scroll area between them, minus its top padding.
    const style = getComputedStyle(scroll);
    const padTop = parseFloat(style.paddingTop) || 0;
    const padLeft = parseFloat(style.paddingLeft) || 0;
    const padRight = parseFloat(style.paddingRight) || 0;
    const availH = scroll.clientHeight - padTop - 8;
    const availW = scroll.clientWidth - padLeft - padRight;
    if (availH <= 0 || availW <= 0) return;
    for (let i = 0; i < 8; i += 1) {
      const contentH = content.scrollHeight;
      const contentW = content.scrollWidth;
      if (!contentH) return;
      const next = computeFitZoom(zoom, contentH, availH, contentW, availW);
      if (next === zoom) break;
      zoom = next;
      applyZoom(); // synchronous reflow; next loop re-measures
      if (zoom === MIN_ZOOM && content.scrollHeight > availH) break;
    }
    if (onPrefsChange) onPrefsChange({ stageZoom: zoom });
    scroll.scrollTop = 0;
    scroll.scrollLeft = 0;
  }

  slider.addEventListener('input', () => setZoom(Number(slider.value)));

  // Tap the song (not a control) to hide/show the bars.
  let tapStart = null;
  scroll.addEventListener('pointerdown', (e) => {
    tapStart = { x: e.clientX, y: e.clientY, t: Date.now() };
  });
  scroll.addEventListener('pointerup', (e) => {
    if (!tapStart) return;
    const moved = Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y);
    const quick = Date.now() - tapStart.t < 400;
    tapStart = null;
    if (moved < 10 && quick && pointers.size < 2) {
      barsHidden = !barsHidden;
      overlay.classList.toggle('bars-hidden', barsHidden);
    }
  });

  // Pinch to zoom (two pointers). touch-action:none on the scroll area in
  // CSS stops the browser zooming the page instead.
  const pointers = new Map();
  let pinchStartDist = 0;
  let pinchStartZoom = zoom;
  scroll.addEventListener('pointerdown', (e) => {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchStartDist = Math.hypot(a.x - b.x, a.y - b.y);
      pinchStartZoom = zoom;
    }
  });
  scroll.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2 && pinchStartDist > 0) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      setZoom((pinchStartZoom * dist) / pinchStartDist, { persist: false });
    }
  });
  const endPointer = (e) => {
    if (pointers.size === 2 && onPrefsChange) onPrefsChange({ stageZoom: zoom });
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinchStartDist = 0;
  };
  scroll.addEventListener('pointerup', endPointer);
  scroll.addEventListener('pointercancel', endPointer);

  // Wake lock (optional, remembered). Released automatically by the browser
  // when the tab hides; re-requested when it becomes visible again.
  async function requestWakeLock() {
    if (!('wakeLock' in navigator) || closed) return;
    try {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
    } catch {
      wakeLockSentinel = null; // e.g. low battery — full screen still works
    }
  }
  async function releaseWakeLock() {
    try {
      if (wakeLockSentinel) await wakeLockSentinel.release();
    } catch { /* already released */ }
    wakeLockSentinel = null;
  }
  function syncWakeButton() {
    wakeBtn.setAttribute('aria-pressed', String(!!prefs.wakeLock));
    wakeBtn.classList.toggle('stage-btn-on', !!prefs.wakeLock);
    wakeBtn.disabled = !('wakeLock' in navigator);
    wakeBtn.title = 'wakeLock' in navigator ? 'Keep the screen awake' : 'Wake lock not supported here';
  }
  wakeBtn.addEventListener('click', async () => {
    const on = !prefs.wakeLock;
    if (onPrefsChange) onPrefsChange({ wakeLock: on });
    prefs.wakeLock = on;
    syncWakeButton();
    if (on) await requestWakeLock();
    else await releaseWakeLock();
  });
  const onVisibility = () => {
    if (document.visibilityState === 'visible' && prefs.wakeLock && !closed) requestWakeLock();
  };
  document.addEventListener('visibilitychange', onVisibility);
  syncWakeButton();
  if (prefs.wakeLock) requestWakeLock();

  const onKey = (e) => {
    if (e.key === 'Escape') close();
    else if (e.key === '+' || e.key === '=') setZoom(zoom + 10);
    else if (e.key === '-') setZoom(zoom - 10);
    else if (playlist && e.key === 'ArrowLeft' && playlist.onPrev) playlist.onPrev();
    else if (playlist && e.key === 'ArrowRight' && playlist.onNext) playlist.onNext();
  };
  document.addEventListener('keydown', onKey);

  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', onVisibility);
    releaseWakeLock();
    overlay.remove();
    document.body.classList.remove('stage-open');
  }

  renderContent();
  return close;
}
