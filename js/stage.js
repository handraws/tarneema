// Full screen mode: an in-app overlay in the current orientation.
// Deliberately no native Fullscreen API and no orientation lock — rotating
// the device just reflows the overlay. Zoom 15–250% by pinch, slider or
// −/+ buttons; "Fit" scales the whole song onto one screen; tapping the
// song hides/shows the bars; optional Wake Lock keeps the screen on.

import { h } from './ui.js';
import { renderSections, transposePill, songDirection } from './render.js';
import { normalizeTranspose } from './music.js';

const MIN_ZOOM = 15;
const MAX_ZOOM = 250;
// Layout: single column flowing down is the default everywhere. Full
// screen only splits side-by-side (with a centre divider) when fitting
// the whole song in one column would shrink text below
// SINGLE_COLUMN_MIN_FIT (60% of the chosen lyric size is about the
// smallest comfortably readable on stage) AND two columns give a
// materially larger measured fit. That includes portrait phones: a long
// song whose lines are short fits far larger split in two (e.g. 36%
// single -> 50%+ two-column) than squeezed into one narrow column with
// the other half of the screen empty. The measured-gain check is what
// protects songs with long lines, where halving the column width just
// wraps every line and gains nothing. The viewport floor only rules out
// absurdly narrow windows where two columns could not be read at all.
export const SINGLE_COLUMN_MIN_FIT = 60;
export const TWO_COLUMN_MIN_VIEWPORT = 320;
export const TWO_COLUMN_MIN_GAIN = 10; // percentage points
export const TWO_COLUMN_MIN_RATIO = 1.2;

/**
 * Decide Full screen layout. Pure, for unit tests.
 * Returns 'single' | 'two'.
 */
export function decideLayout({ singleFitZoom, twoFitZoom, viewportWidth }) {
  if (!singleFitZoom || singleFitZoom >= SINGLE_COLUMN_MIN_FIT) return 'single';
  if (!viewportWidth || viewportWidth < TWO_COLUMN_MIN_VIEWPORT) return 'single';
  if (!twoFitZoom) return 'single';
  const materiallyLarger =
    twoFitZoom >= singleFitZoom + TWO_COLUMN_MIN_GAIN &&
    twoFitZoom >= singleFitZoom * TWO_COLUMN_MIN_RATIO;
  return materiallyLarger ? 'two' : 'single';
}
const clampZoom = (z) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(z)));

/**
 * Zoom (%) that fits content of contentH x contentW (measured at
 * currentZoom) into availH x availW. Pure, so it can be unit-tested with
 * long-song dimensions. Floor is MIN_ZOOM (15%) so very long songs fit.
 * Kept for compatibility; Fit itself uses fitZoomSearch below.
 */
export function computeFitZoom(currentZoom, contentH, availH, contentW, availW) {
  if (!currentZoom || !contentH || !availH) return clampZoom(currentZoom || 100);
  let ratio = availH / contentH;
  if (contentW && availW && contentW > availW) ratio = Math.min(ratio, availW / contentW);
  return clampZoom(currentZoom * ratio);
}

/**
 * Largest integer zoom in [min, max] for which measure(zoom) returns true
 * (content fits), assuming fit is monotonic in zoom. Pure + deterministic:
 * same measure function -> same answer every time, so repeated Fit taps
 * are idempotent. measure() is called with candidate zooms only; callers
 * apply the returned zoom once at the end (no visible oscillation).
 */
export function fitZoomSearch(measure, min = MIN_ZOOM, max = MAX_ZOOM) {
  let lo = min;
  let hi = max;
  let ans = min;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (measure(mid)) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * openStage({ song | note, transpose, prefs, onPrefsChange, onTranspose,
 *             playlist: { hasPrev, hasNext, onPrev, onNext } | null })
 * A playlist note opens as a text-only stage (no transpose/Fit/zoom).
 * Returns a close() function with close.update(newSong) for live
 * edits. Only one stage overlay at a time.
 */
export function openStage(opts) {
  const { note, prefs, onPrefsChange, onTranspose, playlist, onClose } = opts;
  let song = opts.song; // replaceable via close.update() on live edits
  const isNote = !!note;
  let transpose = normalizeTranspose(opts.transpose);
  let zoom = clampZoom(prefs.stageZoom || 100);
  let barsHidden = false;
  let lastFit = null; // { key, zoom, mode } — repeated Fit taps are a no-op
  let layoutMode = 'single'; // 'single' | 'two' — see decideLayout
  let fitActive = false; // last zoom change was Fit (resize re-fits)
  let wakeLockSentinel = null;
  let closed = false;

  const root = document.getElementById('stage-root');
  root.replaceChildren();

  const content = h('div', { class: 'stage-content' });
  const scroll = h('div', { class: 'stage-scroll' }, content);
  const titleEl = h('div', { class: 'stage-title', dir: isNote ? 'auto' : songDirection(song) },
    isNote ? 'Note' : song.title || '');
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
            disabled: playlist.hasPrev === false,
            onclick: () => playlist.onPrev && playlist.onPrev(),
          },
          '‹ Prev',
        )
      : null,
    ...(isNote
      ? [h('span', { class: 'stage-note-spacer' })]
      : [
          h('button', { type: 'button', class: 'stage-btn', 'aria-label': 'Zoom out', onclick: () => setZoom(zoom - 10) }, '−'),
          slider,
          h('button', { type: 'button', class: 'stage-btn', 'aria-label': 'Zoom in', onclick: () => setZoom(zoom + 10) }, '+'),
          zoomLabel,
          h('button', { type: 'button', class: 'stage-btn', onclick: fitWholeSong }, 'Fit'),
        ]),
    wakeBtn,
    playlist
      ? h(
          'button',
          {
            type: 'button',
            class: 'stage-btn',
            disabled: playlist.hasNext === false,
            onclick: () => playlist.onNext && playlist.onNext(),
          },
          'Next ›',
        )
      : null,
  );
  const deletedBanner = h('div', {
    class: 'stage-deleted-banner', role: 'alert', hidden: true,
  }, 'This song was deleted from the library — lyrics kept until you close Full screen.');
  const overlay = h('div', { class: 'stage-overlay', role: 'dialog', 'aria-label': isNote ? 'Full screen: Note' : `Full screen: ${song.title || ''}` }, topBar, deletedBanner, scroll, bottomBar);
  root.append(overlay);
  document.body.classList.add('stage-open');

  function renderContent() {
    if (isNote) {
      content.classList.remove('stage-two-column');
      content.replaceChildren(
        h('div', { class: 'stage-note-text', dir: 'auto' }, note.text || ''),
      );
      pillSlot.replaceChildren();
      applyZoom();
      return;
    }
    const chordsOn = prefs.showChords !== false;
    content.classList.toggle('stage-two-column', layoutMode === 'two');
    content.replaceChildren(
      renderSections(song, {
        transpose,
        columns: layoutMode === 'two' ? 2 : 1,
        showChords: chordsOn,
      }),
    );
    // Vocalist mode: no key/transpose pill in Full screen either.
    pillSlot.replaceChildren(
      ...(chordsOn
        ? [
            transposePill(song, transpose, {
              compact: true,
              onChange: (t) => {
                transpose = normalizeTranspose(t);
                renderContent();
                if (onTranspose) onTranspose(transpose);
              },
            }),
          ]
        : []),
    );
    applyZoom();
  }

  function applyZoom() {
    // Scale type via CSS variables; layout reflows so chords stay attached.
    // Notes ignore the song zoom (a Fit-shrunk zoom must not shrink a note).
    content.style.setProperty('--lyric-size', `${isNote ? prefs.lyricSize : (prefs.lyricSize * zoom) / 100}px`);
    content.style.setProperty('--chord-size', `${(prefs.chordSize * zoom) / 100}px`);
    // Chord colour chosen in View must carry into Full screen too
    // (the stage lives outside the song container that sets it).
    if (prefs.chordColor) content.style.setProperty('--chord-color', prefs.chordColor);
    else content.style.removeProperty('--chord-color');
    zoomLabel.textContent = `${zoom}%`;
    slider.value = zoom;
  }

  function setZoom(z, { persist = true } = {}) {
    if (isNote) return;
    // Manual zoom never flips the layout back and forth.
    fitActive = false;
    zoom = clampZoom(z);
    applyZoom();
    if (persist && onPrefsChange) onPrefsChange({ stageZoom: zoom });
  }

  function availableHeight() {
    const style = getComputedStyle(scroll);
    const padTop = parseFloat(style.paddingTop) || 0;
    return scroll.clientHeight - padTop - 8;
  }

  function setLayoutMode(mode) {
    if (layoutMode === mode) return;
    layoutMode = mode;
    renderContent();
  }

  // Largest zoom at which the whole song fits in the given layout.
  // Measures synchronously (no paint between candidates), restores the
  // previous layout/zoom afterwards.
  function measureFitZoom(mode, availH) {
    const prevMode = layoutMode;
    const prevZoom = zoom;
    setLayoutMode(mode);
    const fitsAt = (z) => {
      zoom = z;
      applyZoom();
      const hgt = content.getBoundingClientRect().height;
      const widthOverflow = content.scrollWidth > content.clientWidth + 1;
      return hgt <= availH + 1 && !widthOverflow;
    };
    const fitted = fitZoomSearch(fitsAt);
    setLayoutMode(prevMode);
    zoom = prevZoom;
    applyZoom();
    return fitted;
  }

  // Decide single vs two columns from fit zooms. Returns { mode, zoom }
  // where zoom is the fit zoom for the chosen layout.
  function evaluateLayout(availH) {
    const singleFitZoom = measureFitZoom('single', availH);
    let mode = 'single';
    let fitted = singleFitZoom;
    if (
      singleFitZoom < SINGLE_COLUMN_MIN_FIT &&
      scroll.clientWidth >= TWO_COLUMN_MIN_VIEWPORT
    ) {
      const twoFitZoom = measureFitZoom('two', availH);
      mode = decideLayout({
        singleFitZoom,
        twoFitZoom,
        viewportWidth: scroll.clientWidth,
      });
      if (mode === 'two') fitted = twoFitZoom;
    }
    return { mode, zoom: fitted };
  }

  function fitWholeSong({ force = false } = {}) {
    if (isNote) return;
    // Fit the ENTIRE song on one screen, stably, in one column unless
    // the song is too large to read that way (see decideLayout).
    // Stability: scrollbar-gutter:stable keeps width constant, the
    // binary search measures synchronously with no paint in between,
    // the final layout/zoom is applied once, and the result is cached
    // per song/transpose/viewport — tapping Fit again is a no-op.
    const fitKey = [
      song.id, transpose, scroll.clientWidth, scroll.clientHeight, barsHidden,
      prefs.lyricSize, prefs.chordSize, prefs.showChords !== false,
    ].join('|');
    if (!force && lastFit && lastFit.key === fitKey && zoom === lastFit.zoom && layoutMode === lastFit.mode) {
      fitActive = true;
      return;
    }
    const availH = availableHeight();
    if (availH <= 0) return;
    scroll.scrollTop = 0;
    scroll.scrollLeft = 0;
    const { mode, zoom: fitted } = evaluateLayout(availH);
    setLayoutMode(mode);
    zoom = fitted;
    applyZoom();
    fitActive = true;
    lastFit = { key: fitKey, zoom: fitted, mode };
    if (onPrefsChange) onPrefsChange({ stageZoom: zoom });
    scroll.scrollTop = 0;
    scroll.scrollLeft = 0;
  }

  // On entering Full screen / rotating / resizing: re-decide the layout
  // (keeping the user's zoom unless Fit was the last action, in which
  // case re-fit). Manual zoom alone never flips the layout.
  function refreshLayoutForViewport() {
    if (closed || isNote) return;
    if (fitActive) {
      fitWholeSong({ force: true });
      return;
    }
    const availH = availableHeight();
    if (availH <= 0) return;
    const { mode } = evaluateLayout(availH);
    setLayoutMode(mode);
    applyZoom();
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
  let resizeTimer = null;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(refreshLayoutForViewport, 150);
  };
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onResize);

  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('orientationchange', onResize);
    clearTimeout(resizeTimer);
    document.removeEventListener('visibilitychange', onVisibility);
    releaseWakeLock();
    overlay.remove();
    document.body.classList.remove('stage-open');
    if (onClose) onClose();
  }

  /**
   * Live song edit landed while Full screen is open: swap the song
   * in place, preserving transpose, zoom/Fit, bars-hidden and
   * scroll position. The caller closes the stage instead when the
   * song was deleted. No-op for notes / after close.
   */
  close.update = (newSong) => {
    if (closed || isNote || !newSong) return;
    const scrollTop = scroll.scrollTop;
    const scrollLeft = scroll.scrollLeft;
    song = newSong;
    titleEl.textContent = song.title || '';
    titleEl.dir = songDirection(song);
    overlay.setAttribute('aria-label', `Full screen: ${song.title || ''}`);
    lastFit = null; // content changed: Fit must re-measure
    renderContent();
    if (fitActive) {
      fitWholeSong({ force: true });
    } else {
      scroll.scrollTop = scrollTop;
      scroll.scrollLeft = scrollLeft;
    }
  };

  /** Song deleted remotely: banner, but keep lyrics readable. */
  close.markDeleted = () => {
    if (closed || isNote) return;
    deletedBanner.hidden = false;
  };

  renderContent();
  // Auto-fit on entry (Andrew's request): every Full screen open —
  // including playlist Next/Prev, which reopen the stage — starts
  // with the whole song fitted to the screen. Manual zoom after
  // that works as before; notes are unaffected.
  requestAnimationFrame(() => { if (!closed && !isNote) fitWholeSong({ force: true }); });
  return close;
}
