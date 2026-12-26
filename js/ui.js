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

/**
 * Modal dialog. `body` is a DOM node; `actions` is
 * [{ label, kind: 'primary'|'danger'|'ghost', onClick(close) }].
 * Returning false from onClick keeps the dialog open (validation).
 * Resolves via close(result). Escape / backdrop click cancels.
 */
export function openModal({ title, body, actions = [], onOpen }) {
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
      backdrop.remove();
      openModalCount = Math.max(0, openModalCount - 1);
      document.removeEventListener('keydown', onKey, true);
      if (previouslyFocused && previouslyFocused.focus) previouslyFocused.focus();
      resolve(result);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close(null);
      }
    };
    document.addEventListener('keydown', onKey, true);
    backdrop.addEventListener('pointerdown', (e) => {
      if (e.target === backdrop) close(null);
    });

    if (title) dialog.append(h('h2', { class: 'modal-title' }, title));
    if (body) dialog.append(body);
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
    backdrop.append(dialog);
    root.append(backdrop);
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
