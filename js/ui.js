// Small DOM helpers and modal dialogs. All user/library text goes through
// textContent (never innerHTML), so song data can't inject markup.

/** h('button', { class: 'btn', onclick: fn, 'aria-label': 'x' }, 'Label', childNode) */
export function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'dataset') Object.assign(node.dataset, value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function uid(prefix = 'id') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

let openModalCount = 0;
const openModalBackdrops = new Set();
let modalViewportListenersInstalled = false;
let modalRevealFrame = 0;

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function finiteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * The part of the screen a modal may actually use. On Android the
 * on-screen keyboard overlays the layout viewport, so 100dvh still
 * includes the area hidden behind the keyboard; visualViewport is the
 * visible remainder. iPad Safari also shrinks/offsets visualViewport.
 * Pure so the keyboard geometry can be unit-tested without a browser.
 */
export function modalViewportBox(viewport, fallback = {}) {
  const fallbackWidth = positiveNumber(fallback.width, 0);
  const fallbackHeight = positiveNumber(fallback.height, 0);
  const width = positiveNumber(viewport?.width, fallbackWidth);
  const height = positiveNumber(viewport?.height, fallbackHeight);
  return {
    width,
    height,
    offsetTop: Math.max(0, finiteNumber(viewport?.offsetTop)),
    offsetLeft: Math.max(0, finiteNumber(viewport?.offsetLeft)),
    // A browser that resizes the layout viewport for the keyboard
    // (interactive-widget=resizes-content) reports fallbackHeight ==
    // height, so this stays false there; the box is still correct.
    keyboardOpen: fallbackHeight > 0 && fallbackHeight - height > 80,
  };
}

/** Pin one backdrop to the visual viewport via CSS custom properties. */
export function applyModalViewport(backdrop, viewport, fallback) {
  const box = modalViewportBox(viewport, fallback);
  if (backdrop?.style?.setProperty) {
    if (box.width) backdrop.style.setProperty('--modal-vv-width', `${box.width}px`);
    if (box.height) backdrop.style.setProperty('--modal-vv-height', `${box.height}px`);
    backdrop.style.setProperty('--modal-vv-top', `${box.offsetTop}px`);
    backdrop.style.setProperty('--modal-vv-left', `${box.offsetLeft}px`);
  }
  if (backdrop?.dataset) backdrop.dataset.keyboardOpen = box.keyboardOpen ? 'true' : 'false';
  return box;
}

function revealFocusedModalField() {
  const active = document.activeElement;
  if (!active || typeof active.scrollIntoView !== 'function') return;
  if (!active.closest?.('.modal')) return;
  if (!active.matches?.('input, textarea, select, [contenteditable="true"]')) return;
  // 'nearest' only scrolls the modal body when the field is actually
  // outside it, so this is safe to run on every keyboard resize frame.
  active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function scheduleModalFieldReveal() {
  if (typeof requestAnimationFrame !== 'function') {
    revealFocusedModalField();
    return;
  }
  if (modalRevealFrame) return;
  modalRevealFrame = requestAnimationFrame(() => {
    modalRevealFrame = 0;
    revealFocusedModalField();
  });
}

/** Re-pin every open modal to the current visual viewport. */
export function updateModalViewports() {
  const viewport = globalThis.visualViewport || null;
  const fallback = {
    width: globalThis.innerWidth,
    height: globalThis.innerHeight,
  };
  for (const backdrop of openModalBackdrops) applyModalViewport(backdrop, viewport, fallback);
  if (openModalBackdrops.size) scheduleModalFieldReveal();
}

function installModalViewportListeners() {
  if (modalViewportListenersInstalled) return;
  modalViewportListenersInstalled = true;
  // Keyboard open/close and iPad split-view changes arrive here.
  globalThis.visualViewport?.addEventListener?.('resize', updateModalViewports);
  globalThis.visualViewport?.addEventListener?.('scroll', updateModalViewports);
  globalThis.addEventListener?.('resize', updateModalViewports);
  globalThis.addEventListener?.('orientationchange', updateModalViewports);
}

/**
 * Modal dialog. `body` is a DOM node; `actions` is
 * [{ label, kind: 'primary'|'danger'|'ghost', onClick(close) }].
 * Returning false from onClick keeps the dialog open (validation).
 * Resolves via close(result). Escape / backdrop click cancels —
 * unless dismissible is false, in which case neither does and the
 * dialog can only leave through one of its actions (sign-in, the
 * required profile-name prompt).
 */
export function openModal({ title, body, actions = [], onOpen, dismissible = true }) {
  const root = document.getElementById('modal-root');
  return new Promise((resolve) => {
    const previouslyFocused = document.activeElement;
    const backdrop = h('div', { class: 'modal-backdrop' });
    const dialog = h('div', {
      class: 'modal',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': title || 'Dialog',
    });
    let settled = false;
    const close = (result) => {
      if (settled) return;
      settled = true;
      openModalBackdrops.delete(backdrop);
      backdrop.remove();
      openModalCount = Math.max(0, openModalCount - 1);
      document.removeEventListener('keydown', onKey, true);
      if (previouslyFocused && previouslyFocused.focus) previouslyFocused.focus();
      resolve(result);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        // Non-dismissible dialogs (required name prompt, sign-in)
        // must not be escapable — actions are the only way out.
        if (dismissible) close(null);
      }
    };
    document.addEventListener('keydown', onKey, true);
    backdrop.addEventListener('pointerdown', (e) => {
      if (dismissible && e.target === backdrop) close(null);
    });

    if (title) dialog.append(h('h2', { class: 'modal-title' }, title));
    if (body) {
      // The body is the only scrolling part of the sheet. Title and
      // action buttons sit outside it, so they stay visible above the
      // keyboard however far the fields scroll.
      dialog.append(h('div', { class: 'modal-body' }, body));
    }
    if (actions.length) {
      const bar = h('div', { class: 'modal-actions' });
      for (const action of actions) {
        bar.append(
          h(
            'button',
            {
              type: 'button',
              class: `btn ${action.kind ? 'btn-' + action.kind : ''}`,
              onclick: async () => {
                const keep = action.onClick ? await action.onClick(close) : undefined;
                if (keep !== false && !settled) close(action.value ?? action.label);
              },
            },
            action.label,
          ),
        );
      }
      dialog.append(bar);
    }
    dialog.addEventListener('focusin', scheduleModalFieldReveal);
    backdrop.append(dialog);
    root.append(backdrop);
    openModalBackdrops.add(backdrop);
    installModalViewportListeners();
    // Size to the visible viewport before focusing, so the keyboard
    // resize that follows only has to shrink an already-correct sheet.
    updateModalViewports();
    openModalCount += 1;
    if (onOpen) onOpen(close);
    const first = dialog.querySelector('input, textarea, select, button');
    if (first) first.focus();
    if (first && first.select) first.select();
  });
}

export function isModalOpen() {
  return openModalCount > 0;
}

/** Single-field text prompt. Resolves to the string, or null if cancelled. */
export async function promptText({ title, label, value = '', placeholder = '', multiline = false, dir }) {
  const input = multiline
    ? h('textarea', { class: 'field-input', rows: 6, placeholder, dir: dir || 'auto' })
    : h('input', { class: 'field-input', type: 'text', placeholder, dir: dir || 'auto', value });
  if (multiline) input.value = value;
  const body = h('label', { class: 'field' }, label ? h('span', { class: 'field-label' }, label) : null, input);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !multiline) {
      e.preventDefault();
      body.closest('.modal')?.querySelector('.btn-primary')?.click();
    }
  });
  const result = await openModal({
    title,
    body,
    actions: [
      { label: 'Cancel', kind: 'ghost', onClick: (close) => close(null) },
      { label: 'OK', kind: 'primary', onClick: (close) => close(input.value) },
    ],
  });
  return result;
}

/** Yes/no confirmation. Resolves true only if confirmed. */
export async function confirmDialog({ title, message, confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = false }) {
  const result = await openModal({
    title,
    body: h('p', { class: 'modal-message' }, message),
    actions: [
      { label: cancelLabel, kind: 'ghost', onClick: (close) => close(false) },
      { label: confirmLabel, kind: danger ? 'danger' : 'primary', onClick: (close) => close(true) },
    ],
  });
  return result === true;
}

/** Labelled form field wrapper. */
export function field(label, control) {
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control);
}

export function textInput(attrs = {}) {
  return h('input', { class: 'field-input', type: 'text', dir: 'auto', ...attrs });
}

export function selectInput(options, value, attrs = {}) {
  const sel = h('select', { class: 'field-input', ...attrs });
  for (const opt of options) {
    const o = typeof opt === 'string' ? { value: opt, label: opt } : opt;
    const node = h('option', { value: o.value }, o.label);
    if (String(o.value) === String(value)) node.selected = true;
    sel.append(node);
  }
  return sel;
}

/**
 * ⋮ overflow menu: one icon button holding labelled secondary actions,
 * so headers stay a single tidy row. Closes on outside tap, Escape
 * (focus returns to the toggle), or picking an item. Items:
 * [{ label, danger?, disabled?, title?, ariaLabel?, onClick }].
 */
export function overflowMenu(items, { ariaLabel = 'More actions' } = {}) {
  const menu = h('div', { class: 'overflow-menu', role: 'menu', hidden: true });
  const inside = (node) => {
    for (let n = node; n; n = n.parentNode) if (n === wrap) return true;
    return false;
  };
  const close = () => {
    menu.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
  };
  const onOutside = (e) => { if (!inside(e.target)) close(); };
  const onKey = (e) => { if (e.key === 'Escape') { close(); toggle.focus(); } };
  for (const item of items) {
    menu.append(h('button', {
      type: 'button',
      class: `overflow-menu-item${item.danger ? ' overflow-menu-item-danger' : ''}`,
      role: 'menuitem',
      disabled: item.disabled || false,
      title: item.title || null,
      'aria-label': item.ariaLabel || item.label,
      onclick: async () => { if (item.disabled) return; close(); await item.onClick(); },
    }, item.label));
  }
  const toggle = h('button', {
    type: 'button',
    class: 'btn song-icon-btn overflow-menu-toggle',
    'aria-label': ariaLabel,
    title: ariaLabel,
    'aria-haspopup': 'menu',
    'aria-expanded': 'false',
    onclick: () => {
      if (menu.hidden) {
        menu.hidden = false;
        toggle.setAttribute('aria-expanded', 'true');
        document.addEventListener('pointerdown', onOutside, true);
        document.addEventListener('keydown', onKey, true);
      } else close();
    },
  }, '⋮');
  const wrap = h('span', { class: 'overflow-menu-wrap' }, toggle, menu);
  return wrap;
}
