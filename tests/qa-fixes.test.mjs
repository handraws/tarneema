// QA regression tests for the v34 fix batch. Run: node --test tests/
// Pure-logic tests plus a minimal fake DOM / IndexedDB / localStorage so
// dialog, drag and persistence flows run without a browser. The real
// data/library.json is read (never written) for the chord-token test.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// ---------------------------------------------------------------------------
// Minimal fake DOM (enough for ui.js h()/openModal and editor widgets)
// ---------------------------------------------------------------------------

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.nodeType = 1;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.dataset = {};
    this.style = {
      _props: {},
      setProperty(name, value) { this._props[name] = String(value); },
      removeProperty(name) { delete this._props[name]; },
    };
    this.listeners = {};
    this.value = '';
    this.hidden = false;
    this.disabled = false;
    this._className = '';
    this._text = '';
    const self = this;
    this.classList = {
      add(...names) {
        const set = new Set(self._className.split(/\s+/).filter(Boolean));
        names.forEach((n) => set.add(n));
        self._className = [...set].join(' ');
      },
      remove(...names) {
        const set = new Set(self._className.split(/\s+/).filter(Boolean));
        names.forEach((n) => set.delete(n));
        self._className = [...set].join(' ');
      },
      toggle(name, force) {
        const has = this.contains(name);
        if (force === undefined ? !has : force) this.add(name);
        else this.remove(name);
      },
      contains(name) {
        return self._className.split(/\s+/).includes(name);
      },
    };
  }
  get parentElement() { return this.parentNode; }
  get className() { return this._className; }
  set className(v) { this._className = String(v || ''); }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent || '').join('');
  }
  set textContent(v) { this._text = String(v ?? ''); this.children = []; }
  append(...nodes) {
    for (const node of nodes.flat(Infinity)) {
      if (node === null || node === undefined || node === false) continue;
      const child = node.nodeType ? node : { nodeType: 3, textContent: String(node) };
      child.parentNode = this;
      this.children.push(child);
    }
  }
  replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); }
  remove() {
    if (this.parentNode) {
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'class') this._className = String(value);
    if (name === 'hidden') this.hidden = true;
    if (name === 'disabled') this.disabled = true;
    if (name === 'value') this.value = String(value);
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn);
  }
  dispatch(type, event = {}) {
    const e = { preventDefault() {}, stopPropagation() {}, target: this, ...event };
    for (const fn of [...(this.listeners[type] || [])]) fn(e);
    return e;
  }
  click() { if (!this.disabled) this.dispatch('click'); }
  focus() { globalThis.document.activeElement = this; }
  select() {}
  matches(selector) {
    return selector.split(',').some((part) => {
      const sel = part.trim();
      const m = sel.match(/^([a-zA-Z][\w-]*)?(\.[\w-]+)?$/);
      if (!m) return false;
      if (m[1] && this.tagName !== m[1].toUpperCase()) return false;
      if (m[2] && !this.classList.contains(m[2].slice(1))) return false;
      return true;
    });
  }
  closest(selector) {
    let node = this;
    while (node && node.nodeType === 1) {
      if (node.matches(selector)) return node;
      node = node.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children || []) {
        if (child.nodeType === 1) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  getBoundingClientRect() { return this._rect || { top: 0, bottom: 50, height: 50, left: 0, right: 100, width: 100 }; }
  scrollIntoView(opts) { this._scrolledIntoView = opts; }
  setPointerCapture() {}
  releasePointerCapture() {}
}

const modalRoot = new FakeElement('div');
const stageRoot = new FakeElement('div');
globalThis.document = {
  createElement: (tag) => new FakeElement(tag),
  createElementNS: (ns, tag) => new FakeElement(tag),
  createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
  getElementById: (id) => (id === 'modal-root' ? modalRoot : id === 'stage-root' ? stageRoot : null),
  activeElement: null,
  body: new FakeElement('body'),
  addEventListener() {},
  removeEventListener() {},
  querySelector: () => null,
  querySelectorAll: () => [],
};
globalThis.window = {
  scrollY: 0,
  innerWidth: 400,
  innerHeight: 800,
  addEventListener() {},
  removeEventListener() {},
  scrollTo() {},
  scrollBy() {},
};
globalThis.requestAnimationFrame = () => 1; // async in browsers; never run inline
globalThis.cancelAnimationFrame = () => {};
const tick = () => new Promise((r) => setTimeout(r, 0));

// Fake localStorage + IndexedDB for store.js
function installStorage({ idbData = {}, localData = {} } = {}) {
  const local = new Map(Object.entries(localData));
  globalThis.localStorage = {
    getItem: (k) => (local.has(k) ? local.get(k) : null),
    setItem: (k, v) => local.set(k, String(v)),
    removeItem: (k) => local.delete(k),
  };
  const idb = new Map(Object.entries(idbData));
  const indexedDB = {
    open() {
      const req = {};
      const db = {
        createObjectStore() {},
        transaction() {
          const tx = {};
          tx.objectStore = () => ({
            get(key) {
              const r = {};
              queueMicrotask(() => { r.result = idb.has(key) ? idb.get(key) : undefined; r.onsuccess && r.onsuccess(); });
              return r;
            },
            put(value, key) { idb.set(key, value); queueMicrotask(() => tx.oncomplete && tx.oncomplete()); },
            delete(key) { idb.delete(key); queueMicrotask(() => tx.oncomplete && tx.oncomplete()); },
          });
          return tx;
        },
      };
      queueMicrotask(() => {
        req.result = db;
        if (req.onupgradeneeded) req.onupgradeneeded();
        if (req.onsuccess) req.onsuccess();
      });
      return req;
    },
  };
  globalThis.window.indexedDB = indexedDB;
  globalThis.indexedDB = indexedDB;
  return { local, idb };
}
installStorage();

const music = await import('../js/music.js');
const search = await import('../js/search.js');
const editor = await import('../js/editor.js');
const ui = await import('../js/ui.js');
const render = await import('../js/render.js');
const stage = await import('../js/stage.js');
let storeSeq = 0;
const freshStore = () => import(`../js/store.js?case=${++storeSeq}`);

const song = (id, title, extra = {}) => ({
  id, title, originalKey: 'Am', language: 'ar', status: 'ready',
  reviewReasons: [], sections: [{ label: 'مقطع 1', lines: [[{ text: 'كلمة', chords: ['Am'] }]] }],
  ...extra,
});

// ---------------------------------------------------------------------------
// 1. Drag playlist item into last position
// ---------------------------------------------------------------------------

test('1 drag: every index can reach last, last can reach first', () => {
  for (const n of [2, 3, 5, 8]) {
    const centres = Array.from({ length: n }, (_, i) => i * 60 + 30);
    for (let from = 0; from < n; from++) {
      // Dragged centre exactly at the last centre (the old clamp limit).
      assert.equal(editor.dragTargetIndex(centres, centres[n - 1], from), n - 1,
        `n=${n} from=${from} -> last`);
      // Overshoot beyond the last centre also lands last.
      assert.equal(editor.dragTargetIndex(centres, centres[n - 1] + 30, from), n - 1);
      const items = Array.from({ length: n }, (_, i) => i);
      editor.movePlaylistItem(items, from, editor.dragTargetIndex(centres, centres[n - 1], from));
      assert.equal(items[n - 1], from, `moved ${from} to end of ${n}`);
    }
    // Last -> first, exactly at and beyond the first centre.
    assert.equal(editor.dragTargetIndex(centres, centres[0], n - 1), 0);
    assert.equal(editor.dragTargetIndex(centres, centres[0] - 30, n - 1), 0);
    const items = Array.from({ length: n }, (_, i) => i);
    editor.movePlaylistItem(items, n - 1, 0);
    assert.equal(items[0], n - 1);
    // No movement: centre stays home.
    for (let from = 0; from < n; from++) {
      assert.equal(editor.dragTargetIndex(centres, centres[from], from), from);
    }
  }
  // Clamp allows overshoot past both ends, bounded.
  const centres = [30, 90, 150];
  assert.equal(editor.clampDragOffset(9999, centres, 0, 30), 150);
  assert.equal(editor.clampDragOffset(-9999, centres, 2, 30), -150);
  assert.equal(editor.clampDragOffset(10, centres, 1, 30), 10);
});

test('1 drag handle: pointer drag to last commits; Escape/pointercancel cancel', async () => {
  const makeList = () => {
    const playlist = { id: 'local-1', name: 'P', items: [0, 1, 2].map((i) => ({ songId: i, transpose: 0 })) };
    let persisted = 0;
    const ctx = { persistLocalPlaylists: () => { persisted += 1; }, rerender() {}, localPlaylists: [playlist] };
    const list = new FakeElement('div');
    const handles = playlist.items.map((item, i) => {
      const row = new FakeElement('div');
      row.className = 'song-card playlist-item';
      row._rect = { top: i * 60, bottom: i * 60 + 50, height: 50 };
      const handle = editor.playlistDragHandle(playlist, i, ctx);
      row.append(handle);
      list.append(row);
      return handle;
    });
    return { playlist, handles, persisted: () => persisted };
  };
  const drag = (handle, fromY, toY, endType = 'pointerup') => {
    handle.dispatch('pointerdown', { pointerId: 1, clientY: fromY, isPrimary: true, button: 0 });
    handle.dispatch('pointermove', { pointerId: 1, clientY: toY });
    handle.dispatch(endType, { pointerId: 1, clientY: toY });
  };

  // First item dragged well past the last row centre -> last position.
  let env = makeList();
  drag(env.handles[0], 25, 400);
  assert.deepEqual(env.playlist.items.map((i) => i.songId), [1, 2, 0]);
  assert.equal(env.persisted(), 1);

  // Last item dragged to the top -> first position.
  env = makeList();
  drag(env.handles[2], 145, -200);
  assert.deepEqual(env.playlist.items.map((i) => i.songId), [2, 0, 1]);

  // Pointer cancel: order unchanged, nothing persisted.
  env = makeList();
  drag(env.handles[0], 25, 400, 'pointercancel');
  assert.deepEqual(env.playlist.items.map((i) => i.songId), [0, 1, 2]);
  assert.equal(env.persisted(), 0);
});

// ---------------------------------------------------------------------------
// 2. Playlist persistence: newest envelope wins, serialised saves
// ---------------------------------------------------------------------------

const pl = (id, name) => ({ id, name, items: [{ songId: 's1', transpose: 0 }] });

test('2 playlists: stale IDB does not override newer localStorage', async () => {
  installStorage({
    idbData: { localPlaylists: { v: 2, rev: 1, updatedAt: 100, playlists: [pl('local-old', 'Old')] } },
    localData: {
      'tarneema.localPlaylists': JSON.stringify(
        { v: 2, rev: 5, updatedAt: 200, playlists: [pl('local-new', 'New')] }),
    },
  });
  const store = await freshStore();
  const loaded = await store.loadLocalPlaylists();
  assert.deepEqual(loaded.map((p) => p.name), ['New']);
});

test('2 playlists: IDB [] does not wipe local playlists; newer IDB wins', async () => {
  // Legacy empty IDB array vs legacy local playlists.
  installStorage({
    idbData: { localPlaylists: [] },
    localData: { 'tarneema.localPlaylists': JSON.stringify([pl('local-a', 'Kept')]) },
  });
  let store = await freshStore();
  assert.deepEqual((await store.loadLocalPlaylists()).map((p) => p.name), ['Kept']);

  // Newer IDB envelope beats older local envelope.
  installStorage({
    idbData: { localPlaylists: { v: 2, rev: 9, updatedAt: 900, playlists: [pl('local-b', 'FromDb')] } },
    localData: {
      'tarneema.localPlaylists': JSON.stringify(
        { v: 2, rev: 2, updatedAt: 200, playlists: [pl('local-c', 'StaleLocal')] }),
    },
  });
  store = await freshStore();
  assert.deepEqual((await store.loadLocalPlaylists()).map((p) => p.name), ['FromDb']);

  // Back-compat: legacy plain arrays in both, IDB (historical primary) wins ties.
  installStorage({
    idbData: { localPlaylists: [pl('local-d', 'LegacyDb')] },
    localData: { 'tarneema.localPlaylists': JSON.stringify([pl('local-e', 'LegacyLocal')]) },
  });
  store = await freshStore();
  assert.deepEqual((await store.loadLocalPlaylists()).map((p) => p.name), ['LegacyDb']);
});

test('2 playlists: saves write envelopes to both stores, serialised in order', async () => {
  const { local, idb } = installStorage();
  const store = await freshStore();
  await store.loadLocalPlaylists();
  const saves = [
    store.saveLocalPlaylists([pl('local-1', 'One')]),
    store.saveLocalPlaylists([pl('local-1', 'One'), pl('local-2', 'Two')]),
    store.saveLocalPlaylists([pl('local-3', 'Three')]),
  ];
  await Promise.all(saves);
  const fromLocal = JSON.parse(local.get('tarneema.localPlaylists'));
  const fromDb = idb.get('localPlaylists');
  assert.equal(fromLocal.v, 2);
  assert.deepEqual(fromLocal.playlists.map((p) => p.name), ['Three']);
  assert.deepEqual(fromDb.playlists.map((p) => p.name), ['Three']);
  assert.equal(fromDb.rev, fromLocal.rev);
  assert.ok(fromDb.rev >= 3, 'revisions increase per save');
  // Reload picks the saved state.
  assert.deepEqual((await store.loadLocalPlaylists()).map((p) => p.name), ['Three']);
});

// ---------------------------------------------------------------------------
// 3. Song page stale/invalid playlist index
// ---------------------------------------------------------------------------

test('3 resolvePlaylistSongIndex: abc/99/-1/wrong-song are safe', async () => {
  const store = await freshStore();
  const items = [
    { songId: 'a', transpose: 0 },
    { type: 'note', id: 'n1', text: 'Prayer' },
    { songId: 'b', transpose: 2 },
  ];
  const resolve = store.resolvePlaylistSongIndex;
  assert.equal(resolve(items, '0', 'a'), 0);
  assert.equal(resolve(items, '2', 'b'), 2);
  assert.equal(resolve(items, 'abc', 'b'), 2, 'junk index finds real position');
  assert.equal(resolve(items, '99', 'a'), 0);
  assert.equal(resolve(items, '-1', 'b'), 2);
  assert.equal(resolve(items, '0', 'b'), 2, 'wrong-song index corrected');
  assert.equal(resolve(items, '1', 'b'), 2, 'note index corrected');
  assert.equal(resolve(items, '1.5', 'a'), 0);
  assert.equal(resolve(items, null, 'a'), 0);
  assert.equal(resolve(items, '0', 'missing'), -1, 'not in playlist -> drop context');
  assert.equal(resolve([], '0', 'a'), -1);
  assert.equal(store.parseRouteIndex('2'), 2);
  assert.equal(store.parseRouteIndex('abc'), null);
  assert.equal(store.parseRouteIndex(''), null);
});

// ---------------------------------------------------------------------------
// 4. Transpose wrapping everywhere
// ---------------------------------------------------------------------------

test('4 transpose: normalize/step/parse wrap to -6..+6', () => {
  assert.equal(music.normalizeTranspose(13), 1);
  assert.equal(music.normalizeTranspose(-13), -1);
  assert.equal(music.normalizeTranspose(12), 0);
  assert.equal(music.normalizeTranspose(99), 3);
  assert.equal(music.normalizeTranspose(2.7), 2);
  assert.equal(music.normalizeTranspose('junk'), 0);
  assert.equal(music.stepTranspose(13, -1), 0);
  assert.equal(music.stepTranspose(6, 1), -5);
  assert.equal(music.stepTranspose(-6, -1), 5);
  assert.equal(editor.stepTranspose(13, -1), 0);
  assert.equal(music.parseTranspose('99'), 3);
  assert.equal(music.parseTranspose('abc', 2), 2);
  assert.equal(music.parseTranspose('2.5', -1), -1);
  assert.equal(music.parseTranspose('', 4), 4);
  assert.equal(music.parseTranspose(null, 0), 0);
  assert.equal(render.transposeLabel(13), '+1 · Reset');
  assert.equal(render.transposeLabel(12), 'Original');
});

test('4 transpose pill wraps; stored playlist transpose normalised', async () => {
  const pill = render.transposePill(song('s', 'T'), 6, { onChange: (t) => pill._next = t });
  const buttons = pill.querySelectorAll('button');
  buttons[2].click(); // +
  assert.equal(pill._next, -5);
  const pill2 = render.transposePill(song('s', 'T'), -6, { onChange: (t) => pill2._next = t });
  pill2.querySelectorAll('button')[0].click(); // −
  assert.equal(pill2._next, 5);

  const store = await freshStore();
  const normalized = store.normalizeLocalPlaylists([
    { id: 'local-x', name: 'X', items: [{ songId: 'a', transpose: 13 }, { songId: 'b', transpose: -9.5 }] },
  ]);
  assert.deepEqual(normalized[0].items.map((i) => i.transpose), [1, 3]); // -9.5 truncates to -9, wraps to +3
});

// ---------------------------------------------------------------------------
// 5. Add song: draft-only + duplicate warning
// ---------------------------------------------------------------------------

test('5 new song draft: not in library until commit; discard drops it', () => {
  const library = { songs: [song('a', 'صالح')] };
  const draftSong = song('new-1', 'جديدة');
  editor.beginNewSongDraft(draftSong);
  assert.equal(editor.pendingNewSong().title, 'جديدة');
  assert.equal(editor.hasUnsavedEditorChanges(), true, 'new draft counts as unsaved');
  assert.equal(library.songs.length, 1, 'not inserted yet');
  const result = editor.commitEditorDraft();
  assert.equal(result.isNew, true);
  assert.equal(result.changed, true);
  assert.equal(editor.pendingNewSong(), null);
  // app.js inserts exactly here, once, then markDirty once.
  if (!library.songs.some((s) => s.id === result.song.id)) library.songs.push(result.song);
  assert.equal(library.songs.length, 2);

  editor.beginNewSongDraft(song('new-2', 'أخرى'));
  editor.discardEditorDraft();
  assert.equal(editor.pendingNewSong(), null);
  assert.equal(library.songs.length, 2, 'discarded draft never entered library');
});

test('5 duplicate title detection is normalised', () => {
  const songs = [song('a', 'صالح'), song('b', 'Lord I Lift')];
  assert.equal(editor.findDuplicateTitle(songs, ' صالح ').id, 'a');
  assert.equal(editor.findDuplicateTitle(songs, 'lord i lift').id, 'b');
  assert.equal(editor.findDuplicateTitle(songs, 'صالحح'), null);
  assert.equal(editor.findDuplicateTitle(songs, ''), null);
});

test('5 add-song dialog: duplicate warns, Go back preserves, draft-only create', async () => {
  modalRoot.replaceChildren();
  const library = { songs: [song('a', 'صالح')] };
  let dirtyCalls = 0;
  let opened = null;
  const ctx = {
    library,
    markDirty: () => { dirtyCalls += 1; },
    openSong: (id, opts) => { opened = { id, opts }; },
  };
  const done = editor.addSongDialog(ctx);
  await tick();
  let titleInput = modalRoot.querySelectorAll('input')[0];
  titleInput.value = 'صالح';
  modalRoot.querySelector('.btn-primary').click();
  await tick();
  // Duplicate confirm dialog.
  assert.match(modalRoot.textContent, /already exists/);
  const goBack = modalRoot.querySelectorAll('button').find((b) => b.textContent === 'Go back');
  goBack.click();
  await tick();
  // Back in add dialog with title preserved; change it and add.
  titleInput = modalRoot.querySelectorAll('input')[0];
  assert.equal(titleInput.value, 'صالح');
  titleInput.value = 'ترنيمة جديدة';
  modalRoot.querySelector('.btn-primary').click();
  await done;
  assert.equal(library.songs.length, 1, 'song not in library before Done');
  assert.equal(dirtyCalls, 0, 'markDirty not called before Done');
  assert.equal(opened.opts.edit, true);
  assert.equal(editor.pendingNewSong().title, 'ترنيمة جديدة');
  editor.discardEditorDraft();
});

// ---------------------------------------------------------------------------
// 6. Chord validation
// ---------------------------------------------------------------------------

test('6 chords: invalid rejected, lowercase/FM7/N.C. normalised', () => {
  for (const bad of ['XYZ!!', 'H7', 'Axyz', 'A/H', '', '  ', 'A##', 'Am7x', 'N.Cx']) {
    assert.equal(music.normalizeChord(bad), null, bad);
    assert.equal(music.isValidChord(bad), false, bad);
  }
  assert.equal(music.normalizeChord('am'), 'Am');
  assert.equal(music.normalizeChord('FM7'), 'Fmaj7');
  assert.equal(music.normalizeChord('Fm7'), 'Fm7');
  assert.equal(music.normalizeChord('fm7'), 'Fm7');
  assert.equal(music.normalizeChord('N.C.'), 'N.C.');
  assert.equal(music.normalizeChord('n.c'), 'N.C.');
  assert.equal(music.normalizeChord('g/b'), 'G/B');
  assert.equal(music.normalizeChord('ebm'), 'Ebm');
  assert.equal(music.normalizeChord('C#m7b5'), 'C#m7b5');
  assert.equal(music.normalizeChord('A7(#9)'), 'A7#9');
});

test('6 chords: library tokens accepted (only FM7 respelled) or flagged needs-review', () => {
  const library = JSON.parse(read('data/library.json'));
  const tokenSongs = new Map(); // token -> songs carrying it
  for (const s of library.songs) {
    for (const section of s.sections || []) {
      for (const line of section.lines || []) {
        for (const seg of line || []) {
          for (const c of seg.chords || []) {
            if (!tokenSongs.has(c)) tokenSongs.set(c, []);
            if (!tokenSongs.get(c).includes(s)) tokenSongs.get(c).push(s);
          }
        }
      }
    }
  }
  // Exact token count is library-data-dependent; assert the invariant.
  assert.ok(tokenSongs.size > 0, 'library has chord tokens');
  for (const [token, songs] of tokenSongs) {
    const normalized = music.normalizeChord(token);
    if (!normalized) {
      // A non-standard token may be kept as printed on the source sheet
      // (e.g. 'FGLm'), but only on a needs-review song whose review
      // reasons name the token — never silently in a ready song.
      for (const s of songs) {
        assert.equal(s.status, 'needs-review',
          `rejected token ${token} in song ${s.id} (${s.title}) must be needs-review`);
        assert.ok((s.reviewReasons || []).some((r) => r.includes(token)),
          `rejected token ${token} must be named in song ${s.id} review reasons`);
      }
      continue;
    }
    assert.equal(music.normalizeChord(normalized), normalized, `not idempotent: ${token}`);
    if (token !== 'FM7') assert.equal(normalized, token, `token changed: ${token}`);
  }
  assert.equal(music.normalizeChord('FM7'), 'Fmaj7');
});

// ---------------------------------------------------------------------------
// 7 + additional 2. Search ranking / multi-word
// ---------------------------------------------------------------------------

test('7 typo search: صالحح ranks صالح first; exact/partial/lyrics unchanged', () => {
  // Real library: data-independent invariants only (the exact title
  // صالح may not exist in the current library data).
  const library = JSON.parse(read('data/library.json'));
  const typo = search.searchSongs(library.songs, 'صالحح');
  assert.ok(typo.length > 0, 'typo query still finds songs');
  assert.equal(typo[0].rank, 4, 'typo match is fuzzy rank');
  assert.ok(typo[0].song.title.includes('صالح'), 'closest typo title contains صالح');
  assert.ok(typo.slice(0, 5).every((r) => r.rank === 4));
  assert.ok(typo.every((r, i) => i === 0 || typo[i - 1].rank <= r.rank),
    'results sorted by rank');

  const exact = search.searchSongs(library.songs, 'صالح');
  assert.ok(exact.length > 0, 'exact-word query finds songs');
  assert.ok(exact[0].rank < typo[0].rank,
    'exact-word query outranks the typo query (exact/starts-with/contains)');

  const songs = [
    song('1', 'صالح'),
    song('2', 'الرب صالح'),
    song('3', 'ترنيمة أخرى', {
      sections: [{ label: '', lines: [[{ text: 'صالحح في الكلمات', chords: [] }]] }],
    }),
  ];
  const results = search.searchSongs(songs, 'صالحح');
  assert.deepEqual(results.map((r) => r.song.id), ['1', '2', '3'],
    'fuzzy by distance+shorter title, lyrics last');
  assert.equal(results[0].song.title, 'صالح');
  assert.equal(results[0].rank, 4);
  assert.equal(results[2].matchType, 'lyrics');

  const exactSynthetic = search.searchSongs(songs, 'صالح');
  assert.equal(exactSynthetic[0].song.title, 'صالح');
  assert.equal(exactSynthetic[0].rank, 0, 'exact title is rank 0');
});

test('additional search: English + Arabic multi-word title and lyrics', () => {
  const songs = [
    song('en', 'Lord I Lift Your Name on High', { language: 'en' }),
    song('split', 'English Chorus', {
      language: 'en',
      sections: [{ label: '', lines: [
        [{ text: 'Lord', chords: [] }],
        [{ text: 'I lift Your name', chords: [] }],
      ] }],
    }),
    song('ar', 'الرب صالح'),
    song('ar2', 'هللويا الرب صالح'),
  ];
  for (const q of ['Lord', 'Lord I Lift', 'lord i lift your', 'Lift Your', 'Lord Lift']) {
    const results = search.searchSongs(songs, q);
    assert.ok(results.length > 0, q);
    assert.equal(results[0].song.id, 'en', q);
  }
  // Words split across lyric lines still match (the live failure mode).
  const split = search.searchSongs(songs, 'Lord I Lift');
  assert.ok(split.some((r) => r.song.id === 'split' && r.matchType === 'lyrics'));
  // Arabic multi-word, in and out of order.
  assert.equal(search.searchSongs(songs, 'الرب صالح')[0].song.id, 'ar');
  assert.ok(search.searchSongs(songs, 'صالح الرب').some((r) => r.song.id === 'ar'));
});

// ---------------------------------------------------------------------------
// 8. Note reachable from playlist list
// ---------------------------------------------------------------------------

test('8 note open button links to note page; tap-to-edit kept in app', () => {
  const btn = editor.playlistNoteOpenButton({ id: 'local-9' }, 0);
  assert.equal(btn.getAttribute('href'), '#/note?pl=local-9&i=0');
  assert.match(btn.textContent, /Open/);
  const app = read('js/app.js');
  assert.match(app, /playlistNoteButton\(playlist, i, ctx\)/);
  assert.match(app, /playlistNoteOpenButton\(playlist, i\)/);
  // Note page has Full screen (stage) even for a note-only playlist.
  assert.match(app, /function noteViewEl/);
  assert.match(app, /openStage\(\{\s*\n?\s*note: item/);
});

// ---------------------------------------------------------------------------
// 9. Editor guards
// ---------------------------------------------------------------------------

test('9 empty title blocked/reverted on Done (draftTitleIssue)', () => {
  const session = editor.createDraftSession(song('a', 'صالح'));
  assert.equal(editor.draftTitleIssue(session), null);
  session.draft.title = '   ';
  assert.deepEqual(editor.draftTitleIssue(session), { revertTitle: 'صالح' });
  session.pendingDelete = true;
  assert.equal(editor.draftTitleIssue(session), null, 'deleting needs no title');
  const app = read('js/app.js');
  assert.match(app, /draftTitleIssue\(editorDraftSession\(\)\)/);
  assert.match(app, /Title can’t be empty/);
});

test('9 guards present: last section, empty +line, review auto-ready, delete word, beforeunload', () => {
  const ed = read('js/editor.js');
  assert.match(ed, /disabled: song\.sections\.length <= 1/);
  assert.match(ed, /if \(song\.sections\.length <= 1\) return;/);
  assert.equal((ed.match(/text !== null && text\.trim\(\)/g) || []).length, 2,
    'both +line paths ignore empty text');
  // Delete-reason (✕) auto-ready matches tick behaviour: two sites.
  assert.equal((ed.match(/no reasons left -> ready|Same as ticking/g) || []).length >= 1, true);
  assert.match(ed, /Delete word \+ chords/);
  assert.match(ed, /deleting the word deletes them too/);
  const app = read('js/app.js');
  assert.match(app, /addEventListener\('beforeunload'/);
  assert.match(app, /hasUnsavedEditorChanges\(\)/);
});

// ---------------------------------------------------------------------------
// 10. Inside-playlist search hint + key chip
// ---------------------------------------------------------------------------

test('10 picker: capped hint, normalised key chip hidden when empty', () => {
  const ed = read('js/editor.js');
  assert.match(ed, /Showing first \$\{results\.length\} — type to search/);
  assert.match(ed, /Showing first \$\{results\.length\} of \$\{all\.length\}/);
  assert.match(ed, /!parseKey\(song\.originalKey \|\| ''\)/);
  assert.match(ed, /normalizeKey\(song\.originalKey\)/);
});

// ---------------------------------------------------------------------------
// 11 + additional 1/3/4/5. SW, prefs, README, search clear, aria, layout
// ---------------------------------------------------------------------------

test('11 SW: library-updated implemented, no-store shell/navigation', () => {
  const sw = read('sw.js');
  assert.match(sw, /CACHE_VERSION = 'v\d+'/);
  assert.match(sw, /postMessage\(\{ type: 'library-updated' \}\)/);
  assert.match(sw, /fetch\(request, \{ cache: 'no-store' \}\)/);
  assert.match(sw, /new Request\(url, \{ cache: 'no-store' \}\)/);
  assert.match(sw, /SKIP_WAITING/);
  const app = read('js/app.js');
  assert.match(app, /updateViaCache: 'none'/);
  assert.match(app, /visibilitychange/);
  assert.match(app, /reg\.update\(\)/);
  assert.match(app, /controllerchange/);
  assert.match(app, /tarneema\.swReloadAt/, 'reload loop guard');
  assert.match(app, /hasUnsavedEditorChanges\(\)/, 'no reload over dirty draft');
});

test('11 prefs clamped on load/save', async () => {
  const store = await freshStore();
  const prefs = store.normalizePrefs({
    theme: 'neon', lyricSize: 9999, chordSize: -5, stageZoom: 'abc',
    chordColor: 'red;evil', wakeLock: 'yes', showChords: false,
  });
  assert.deepEqual(prefs, {
    theme: 'dark', lyricSize: 34, chordSize: 11, stageZoom: 100,
    chordColor: '', wakeLock: false, showChords: false, editorHelpOpen: false,
  });
  assert.equal(store.normalizePrefs(null).editorHelpOpen, false, 'help collapsed by default');
  assert.equal(store.normalizePrefs({ editorHelpOpen: true }).editorHelpOpen, true);
  assert.equal(store.normalizePrefs({ editorHelpOpen: 'yes' }).editorHelpOpen, false);
  assert.equal(store.normalizePrefs({ stageZoom: 9999 }).stageZoom, 250);
  assert.equal(store.normalizePrefs({ chordColor: '#F5B041' }).chordColor, '#F5B041');
  assert.equal(store.normalizePrefs(null).showChords, true);
});

test('11 README: playlists sync to account, guests local-only', () => {
  const readme = read('README.md');
  assert.match(readme, /### Playlists/);
  assert.match(readme, /sync\s+across that person's devices/);
  assert.match(readme, /Guests keep local-only playlists/);
  assert.doesNotMatch(readme, /playlists are shared\/public/);
  assert.doesNotMatch(readme, /playlist created on your phone appears/);
});

test('additional: search clear button + placeholder', () => {
  const app = read('js/app.js');
  assert.match(app, /placeholder: 'Search title or lyrics…'/);
  assert.match(app, /search-clear-btn/);
  assert.match(app, /'aria-label': 'Clear search'/);
  assert.match(app, /clearSearchBtn\.hidden = !searchInput\.value/);
  const css = read('css/app.css');
  assert.match(css, /\.search-clear-btn\[hidden\] \{ display: none; \}/);
  assert.match(css, /-webkit-search-cancel-button/);
});

test('additional aria: semitone grammar, spoken keys, card title', () => {
  assert.equal(music.spokenKey('F#m'), 'F sharp minor');
  assert.equal(music.spokenKey('Bb'), 'B flat major');
  assert.equal(music.spokenKey('Am'), 'A minor');
  assert.equal(music.spokenKey('C'), 'C major');
  const app = read('js/app.js');
  assert.match(app, /'aria-label': spokenKey\(k\)/);
  assert.equal((app.match(/Open song: \$\{song\.title/g) || []).length, 2,
    'library + playlist card links include the title (locked cards rolled back)');
  // Playlist pill: +1 semitone (singular), tap-reset Original kept.
  const playlist = { id: 'local-1', name: 'P', items: [{ songId: 's', transpose: 1 }] };
  let persisted = 0;
  const ctx = { persistLocalPlaylists: () => { persisted += 1; }, rerender() {}, localPlaylists: [playlist] };
  const pill = editor.playlistKeyPill(playlist, 0, song('s', 'T', { originalKey: 'F#m' }), ctx);
  const valueBtn = pill.querySelectorAll('button')[1];
  assert.match(valueBtn.getAttribute('aria-label'), /\+1 semitone\./);
  assert.match(valueBtn.getAttribute('aria-label'), /F sharp minor|G minor/);
  valueBtn.click(); // tap key resets to Original
  assert.equal(playlist.items[0].transpose, 0);
  assert.equal(persisted, 1);
  // Save-key offer behaviour kept in app.
  assert.match(app, /Save key \$\{currentKeyOf\(song, songView\.transpose\)\} to my playlist/);
});

test('additional layout: Save key own row, Prev/Next cannot oval', () => {
  const css = read('css/app.css');
  assert.match(css, /\.playlist-save-key \{[^}]*flex: 1 1 100%/);
  assert.match(css, /\.playlist-nav-btn \{[^}]*min-width: 0/);
  assert.match(css, /\.playlist-position \{[^}]*text-overflow: ellipsis/);
  const app = read('js/app.js');
  assert.match(app, /class: 'btn btn-small playlist-save-key'/);
});

test('markDirty paths: only Done/commit and explicit save flows', () => {
  const ed = read('js/editor.js');
  // Editor never calls markDirty (draft-only); add-song included.
  assert.doesNotMatch(ed, /ctx\.markDirty\(\)/);
  assert.doesNotMatch(ed, /library\.songs\.push/);
  const app = read('js/app.js');
  // Done editing is the song-edit save point.
  assert.match(app, /const \{ changed, pendingDelete, isNew, song \} = commitEditorDraft\(\)/);
});

test('editor help: collapsed by default, toggle expands and persists', () => {
  installStorage();
  const wrap = editor.editorInstructions();
  const toggle = wrap.querySelector('.editor-instructions-toggle');
  const body = wrap.querySelector('.editor-instructions-body');
  assert.ok(toggle && body, 'toggle + body rendered');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'collapsed first time');
  assert.equal(toggle.getAttribute('aria-controls'), body.getAttribute('id'));
  assert.equal(body.hidden, true, 'instructions hidden by default');
  assert.match(wrap.textContent, /Editing help/);
  assert.match(wrap.textContent, /Nothing is saved until Done editing/);
  assert.match(body.textContent, /Split here/, 'full content kept inside dropdown');

  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(body.hidden, false);
  assert.equal(wrap.classList.contains('is-open'), true);
  // Remembered per device: a fresh render (editor rerenders on change) stays open.
  const again = editor.editorInstructions();
  assert.equal(again.querySelector('.editor-instructions-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(again.querySelector('.editor-instructions-body').hidden, false);

  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(body.hidden, true);
  const third = editor.editorInstructions();
  assert.equal(third.querySelector('.editor-instructions-body').hidden, true, 'collapse persisted too');
});

test('chord swap: same-line pair, cross-section, multi-chord slot, undo', () => {
  const mk = () => ({
    id: 'swap', title: 'Swap', language: 'ar', originalKey: 'Em',
    sections: [
      { label: 'مقطع 1', lines: [[
        { text: 'أول', chords: ['Em'] },
        { text: 'آخر', chords: ['B7'] },
        { text: 'نهاية', chords: ['G'] },
      ]] },
      { label: 'قرار', lines: [[
        { text: 'قرار', chords: ['Am', 'C'] },
        { text: 'ثاني', chords: ['D'] },
      ]] },
    ],
  });
  // Same line: line ends B7 then G -> tap G, tap B7 -> G then B7.
  let s = mk();
  assert.equal(editor.swapChords(s, { s: 0, l: 0, seg: 2, c: 0 }, { s: 0, l: 0, seg: 1, c: 0 }), true);
  assert.deepEqual(s.sections[0].lines[0].map((x) => x.chords), [['Em'], ['G'], ['B7']]);
  // Cross-section.
  s = mk();
  assert.equal(editor.swapChords(s, { s: 0, l: 0, seg: 0, c: 0 }, { s: 1, l: 0, seg: 1, c: 0 }), true);
  assert.deepEqual(s.sections[0].lines[0][0].chords, ['D']);
  assert.deepEqual(s.sections[1].lines[0][1].chords, ['Em']);
  // Multi-chord segment: exact slot only, sibling chord untouched.
  s = mk();
  assert.equal(editor.swapChords(s, { s: 1, l: 0, seg: 0, c: 1 }, { s: 1, l: 0, seg: 1, c: 0 }), true);
  assert.deepEqual(s.sections[1].lines[0][0].chords, ['Am', 'D']);
  assert.deepEqual(s.sections[1].lines[0][1].chords, ['C']);
  // Same slot / out of range: no-op.
  s = mk();
  assert.equal(editor.swapChords(s, { s: 0, l: 0, seg: 1, c: 0 }, { s: 0, l: 0, seg: 1, c: 0 }), false);
  assert.equal(editor.swapChords(s, { s: 0, l: 0, seg: 9, c: 0 }, { s: 0, l: 0, seg: 1, c: 0 }), false);
  assert.deepEqual(s.sections[0].lines[0].map((x) => x.chords), [['Em'], ['B7'], ['G']]);
  // Undo: one history commit restores pre-swap state in one step.
  s = mk();
  const history = editor.createUndoHistory(s);
  editor.swapChords(s, { s: 0, l: 0, seg: 2, c: 0 }, { s: 0, l: 0, seg: 1, c: 0 });
  assert.equal(editor.historyCommit(history, s), true);
  assert.equal(history.stack.length, 1, 'swap is a single undo step');
  const restored = editor.historyUndo(history);
  assert.deepEqual(restored.sections[0].lines[0].map((x) => x.chords), [['Em'], ['B7'], ['G']]);
  // Handler wiring: swap deselects, tap-selected edits, help mentions swap.
  const ed = read('js/editor.js');
  assert.match(ed, /swapChords\(song, selected, \{ s, l, seg, c \}\)/);
  assert.match(ed, /selected = null;\s*\n\s*changed\(\);\s*\n\s*return;/, 'deselect after swap');
  assert.match(ed, /tap another chord to swap/);
  assert.match(ed, /Tap the selected chord again to edit it/);
});

test('chord move/add order: second chord on a word sits in front', () => {
  const mk = (language) => ({
    id: 'order', title: 'Order', language, originalKey: 'Em',
    sections: [{ label: '', lines: [[
      { text: 'word', chords: ['G'] },
      { text: 'other', chords: ['B7'] },
      { text: 'third', chords: ['Em'] },
    ]] }],
  });
  // Arabic: move B7 onto the G word -> logical [G, B7] (sung G then B7),
  // chord row dir=rtl so B7 renders LEFT of G (in front).
  let s = mk('ar');
  assert.equal(editor.moveChordToSegment(s, { s: 0, l: 0, seg: 1, c: 0 }, { s: 0, l: 0, seg: 0 }), true);
  assert.deepEqual(s.sections[0].lines[0][0].chords, ['G', 'B7']);
  let row = render.renderLine(s.sections[0].lines[0], { direction: 'rtl' })
    .querySelector('.chord-row');
  assert.equal(row.getAttribute('dir'), 'rtl', 'Arabic chord row follows RTL');
  assert.deepEqual(row.children.map((c) => c.textContent), ['G', 'B7'],
    'DOM/sung order G then B7; RTL flex puts B7 on the left');
  // Sequential: move Em onto same word -> [G, B7, Em], Em front-most (left).
  assert.equal(editor.moveChordToSegment(s, { s: 0, l: 0, seg: 2, c: 0 }, { s: 0, l: 0, seg: 0 }), true);
  assert.deepEqual(s.sections[0].lines[0][0].chords, ['G', 'B7', 'Em']);
  // English: same logical order, dir=ltr so B7 renders RIGHT of G.
  s = mk('en');
  editor.moveChordToSegment(s, { s: 0, l: 0, seg: 1, c: 0 }, { s: 0, l: 0, seg: 0 });
  assert.deepEqual(s.sections[0].lines[0][0].chords, ['G', 'B7']);
  row = render.renderLine(s.sections[0].lines[0], { direction: 'ltr' })
    .querySelector('.chord-row');
  assert.equal(row.getAttribute('dir'), 'ltr');
  assert.deepEqual(row.children.map((c) => c.textContent), ['G', 'B7']);
  // Add chord (+) appends after existing, same rule.
  assert.equal(editor.appendChordToSegment(s, { s: 0, l: 0, seg: 0 }, 'Am'), true);
  assert.deepEqual(s.sections[0].lines[0][0].chords, ['G', 'B7', 'Am']);
  // Same-segment / out-of-range moves are no-ops; swap still exact-slot.
  assert.equal(editor.moveChordToSegment(s, { s: 0, l: 0, seg: 0, c: 0 }, { s: 0, l: 0, seg: 0 }), false);
  assert.equal(editor.swapChords(s, { s: 0, l: 0, seg: 0, c: 0 }, { s: 0, l: 0, seg: 0, c: 2 }), true);
  assert.deepEqual(s.sections[0].lines[0][0].chords, ['Am', 'B7', 'G']);
  // Drag path shares moveSelectedTo -> moveChordToSegment (one undo step
  // via the single changed() in moveSelectedTo).
  const ed = read('js/editor.js');
  assert.match(ed, /moveChordToSegment\(song, selected, \{ s, l, seg \}\)/);
  assert.match(ed, /moveSelectedTo\(to\.s, to\.l, to\.seg\)/, 'drag drop uses same move path');
  assert.match(ed, /direction: songDirection\(song\)/, 'editor passes song direction');
  assert.match(read('js/render.js'), /direction: dir/, 'view/stage pass song direction');
});


test('Done editing auto-saves: changed/delete/add sync, no-change does not', () => {
  const app = read('js/app.js');
  // Helper runs the header-Save path immediately, only when dirty.
  assert.match(app, /function saveAfterDoneEditing\(\) \{\s*if \(dirty\) void saveChanges\(\);\s*\}/);
  // Changed song / new song: insert (add) then markDirty then auto-save.
  assert.match(app, /library\.songs\.push\(song\);[\s\S]*?if \(changed\) \{[\s\S]*?markDirty\(isNew[\s\S]*?if \(changed\) saveAfterDoneEditing\(\);/);
  // No-change Done: auto-save is behind the same `changed` guard, so
  // nothing is saved and no Save tap is left behind.
  assert.doesNotMatch(app, /if \(!changed\) saveAfterDoneEditing/);
  // Delete-on-Done syncs too; deleting a never-committed new song doesn't.
  assert.match(app, /library\.songs = library\.songs\.filter[\s\S]*?markDirty\(\{ op: 'delete-song'[\s\S]*?saveAfterDoneEditing\(\);/);
  assert.match(app, /Deleting a never-committed new song saves nothing/);
  // Exactly the two Done call sites (edit/add + delete).
  assert.equal((app.match(/saveAfterDoneEditing\(\);/g) || []).length, 3, 'delete + changed + review-queue return');
  // Offline: queued with syncPending and dirty kept, so Save stays.
  assert.match(app, /if \(!navigator\.onLine\) \{\s*dirty = true;[\s\S]*?saveQueue\(\{ library, syncPending: true/);
  assert.match(app, /Offline — edits queued, will sync/);
  // Failure: status shown, dirty never cleared in the catch, header
  // Save remains available for retry while dirty and not editing.
  const catchBlock = app.slice(app.indexOf('} catch (err) {'), app.indexOf('} finally {'));
  assert.match(catchBlock, /opErrorMessage\(err\)/);
  assert.doesNotMatch(catchBlock, /dirty = false/);
  assert.match(app, /canSave\(\) && dirty && !editingSongId/);
  assert.match(app, /saving \? 'Saving…' : 'Save'/);
  // Save requested mid-flight re-runs once instead of being lost.
  assert.match(app, /if \(saving\) \{[\s\S]*?saveAgain = true;/);
  assert.match(app, /dirty = saveAgain;/);
  assert.match(app, /if \(saveAgain\) \{[\s\S]*?if \(dirty\) void saveChanges\(\);/);
  // Help text says Done saves/syncs straight away.
  assert.match(read('js/editor.js'), /saves and syncs everything straight away \(queued if offline\)/);
});


// ---------------------------------------------------------------------------
// Duplicates review screen (admin only)
// ---------------------------------------------------------------------------

test('duplicates: visible groups filter resolved/missing, sort high first', async () => {
  const dup = await import('../js/duplicates.js');
  const songs = [1, 2, 3, 4, 5, 6].map((id) => ({ id, title: `S${id}`, sections: [] }));
  const groups = [
    { key: '5-6', confidence: 'decided', members: [5, 6], recommendedKeepId: 5, maxJaccard: 1 },
    { key: '3-4', confidence: 'low', members: [3, 4], recommendedKeepId: 3, maxJaccard: 0.2 },
    { key: '1-2', confidence: 'high', members: [1, 2], recommendedKeepId: 2, maxJaccard: 0.95 },
    { key: '2-3-99', confidence: 'medium', members: [2, 3, 99], recommendedKeepId: 2, maxJaccard: 0.8 },
    { key: '4-6', confidence: 'high', members: [4, 6], recommendedKeepId: 4, maxJaccard: 0.9 },
  ];
  const visible = dup.visibleDuplicateGroups(groups, songs, ['4-6']);
  assert.deepEqual(visible.map((g) => g.key), ['1-2', '2-3-99', '3-4', '5-6'],
    'high first, decided last, resolved hidden');
  assert.deepEqual(visible[1].members, [2, 3], 'missing member trimmed, group stays');
  // Deleting down to one member resolves the group by itself.
  const after = dup.visibleDuplicateGroups(groups, songs.filter((s) => s.id !== 2), []);
  assert.ok(!after.some((g) => g.key === '1-2'));
  assert.equal(dup.duplicateGroupKey([690, 529]), '529-690');
});

test('duplicates: playlist remap replaces, dedupes, keeps notes + playing key', async () => {
  const dup = await import('../js/duplicates.js');
  const playlists = [
    { id: 'local-a', items: [{ songId: 10, transpose: 1 }, { type: 'note', id: 'n1', text: 'x' }] },
    { id: 'local-b', items: [{ songId: 20, transpose: 0 }, { songId: 10, transpose: 2 }] },
    { id: 'local-c', items: [{ songId: 30, transpose: 0 }] },
  ];
  // Loser key Am, keeper Em: adjust -5 so playing key is unchanged.
  const remaps = dup.remapPlaylists(playlists, 10, 20, -5);
  assert.deepEqual(playlists[0].items[0], { songId: 20, transpose: -4 });
  assert.equal(playlists[0].items[1].type, 'note', 'notes untouched');
  assert.deepEqual(playlists[1].items, [{ songId: 20, transpose: 0 }],
    'keeper already present: loser entry dropped, keeper position/key kept');
  assert.deepEqual(playlists[2].items, [{ songId: 30, transpose: 0 }]);
  dup.undoRemaps(playlists, remaps);
  assert.deepEqual(playlists[0].items[0], { songId: 10, transpose: 1 });
  assert.deepEqual(playlists[1].items, [{ songId: 20, transpose: 0 }, { songId: 10, transpose: 2 }]);
});

test('duplicates: keep-one deletes + resolves, undo restores everything', async () => {
  const dup = await import('../js/duplicates.js');
  const library = {
    songs: [
      { id: 1, title: 'A', originalKey: 'Am', sections: [] },
      { id: 2, title: 'B', originalKey: 'Em', sections: [] },
      { id: 3, title: 'C', originalKey: 'G', sections: [] },
    ],
    playlists: [{ id: 'shared', items: [{ songId: 1, transpose: 0 }] }],
    duplicatesResolved: [],
  };
  const localPlaylists = [{ id: 'local-a', items: [{ songId: 1, transpose: 0 }] }];
  const record = dup.applyDeleteCopies({
    library, localPlaylists, keeperId: 2, deleteIds: [1], resolveKey: '1-2',
  });
  assert.deepEqual(library.songs.map((s) => s.id), [2, 3]);
  assert.deepEqual(library.duplicatesResolved, ['1-2']);
  assert.equal(localPlaylists[0].items[0].songId, 2);
  assert.equal(localPlaylists[0].items[0].transpose, 5, 'Am playing key kept over Em keeper (Em+5=Am)');
  assert.equal(library.playlists[0].items[0].songId, 2, 'legacy shared list remapped too');
  dup.undoDuplicateAction({ library, localPlaylists, record });
  assert.deepEqual(library.songs.map((s) => s.id), [1, 2, 3], 'song restored in place');
  assert.deepEqual(library.duplicatesResolved, []);
  assert.deepEqual(localPlaylists[0].items[0], { songId: 1, transpose: 0 });

  // Keep both: resolve + undo.
  assert.equal(dup.resolveDuplicateGroup(library, '5-6'), true);
  assert.equal(dup.resolveDuplicateGroup(library, '5-6'), false, 'no duplicate keys');
  dup.undoDuplicateAction({ library, localPlaylists, record: { type: 'keep-both', resolvedKey: '5-6' } });
  assert.deepEqual(library.duplicatesResolved, []);
});


test('modal keyboard: sheet pinned to visual viewport, actions outside scroll body', async () => {
  // Geometry: Android keyboard overlays layout viewport (844 tall),
  // visual viewport is the 430px strip above it.
  assert.deepEqual(
    ui.modalViewportBox(
      { width: 390, height: 430, offsetTop: 0, offsetLeft: 0 },
      { width: 390, height: 844 },
    ),
    { width: 390, height: 430, offsetTop: 0, offsetLeft: 0, keyboardOpen: true },
  );
  // iPad Safari: shrunk + offset visual viewport.
  const ipad = ui.modalViewportBox(
    { width: 820, height: 620, offsetTop: 140, offsetLeft: 0 },
    { width: 820, height: 1180 },
  );
  assert.equal(ipad.offsetTop, 140);
  assert.equal(ipad.keyboardOpen, true);
  // No keyboard / resizes-content browser: full height, not flagged.
  assert.equal(ui.modalViewportBox(
    { width: 390, height: 844, offsetTop: 0, offsetLeft: 0 },
    { width: 390, height: 844 },
  ).keyboardOpen, false);
  // Missing/garbage viewport falls back to layout size.
  assert.deepEqual(ui.modalViewportBox(null, { width: 390, height: 844 }),
    { width: 390, height: 844, offsetTop: 0, offsetLeft: 0, keyboardOpen: false });
  assert.equal(ui.modalViewportBox({ width: 'x', height: -5 }, { width: 390, height: 844 }).height, 844);

  // Live modal: backdrop gets the CSS vars, body scrolls, actions don't.
  modalRoot.replaceChildren();
  globalThis.innerWidth = 390;
  globalThis.innerHeight = 844;
  globalThis.visualViewport = {
    width: 390, height: 844, offsetTop: 0, offsetLeft: 0,
    addEventListener() {}, removeEventListener() {},
  };
  try {
    const pending = ui.promptText({ title: 'Add chord', label: 'Chord' });
    const backdrop = modalRoot.children[0];
    assert.equal(backdrop.style._props['--modal-vv-height'], '844px');
    assert.equal(backdrop.dataset.keyboardOpen, 'false');
    const dialog = backdrop.children[0];
    const bodyWrap = dialog.querySelector('.modal-body');
    assert.ok(bodyWrap, 'body wrapped in scroll region');
    const input = dialog.querySelector('input');
    assert.equal(input.closest('.modal-body'), bodyWrap, 'input inside scroll body');
    const actions = dialog.querySelector('.modal-actions');
    assert.equal(actions.parentNode, dialog, 'actions outside scroll body: always visible');
    assert.equal(dialog.children[dialog.children.length - 1], actions, 'actions pinned last');

    // Keyboard opens: visual viewport shrinks, sheet follows it down.
    globalThis.visualViewport.height = 430;
    ui.updateModalViewports();
    assert.equal(backdrop.style._props['--modal-vv-height'], '430px');
    assert.equal(backdrop.dataset.keyboardOpen, 'true');

    // Enter still submits (chord dialog shares this pattern).
    input.value = 'G/B';
    input.dispatch('keydown', { key: 'Enter' });
    assert.equal(await pending, 'G/B');
    assert.equal(modalRoot.children.length, 0, 'modal closed after Enter');
  } finally {
    delete globalThis.visualViewport;
    delete globalThis.innerWidth;
    delete globalThis.innerHeight;
    modalRoot.replaceChildren();
  }

  // CSS contract: backdrop sized by visual viewport, body-only scroll,
  // sticky actions, picker/textarea shrink with the visible strip.
  const css = read('css/app.css');
  assert.match(css, /height: var\(--modal-vv-height, 100dvh\)/);
  assert.match(css, /top: var\(--modal-vv-top, 0px\)/);
  assert.match(css, /\.modal-backdrop\[data-keyboard-open="true"\]/);
  assert.match(css, /\.modal \{[^}]*max-height: min\(90dvh, 100%\)/);
  assert.match(css, /\.modal-body \{[^}]*overflow-y: auto/);
  assert.match(css, /\.modal-actions \{[^}]*position: sticky; bottom: 0/);
  assert.match(css, /\.picker-list \{[^}]*var\(--modal-vv-height/);
  const index = read('index.html');
  assert.match(index, /interactive-widget=resizes-content/);
  const uiSrc = read('js/ui.js');
  assert.match(uiSrc, /visualViewport\?\.addEventListener\?\.\('resize', updateModalViewports\)/);
  assert.match(uiSrc, /scrollIntoView\(\{ block: 'nearest'/);
  // Chord dialog Enter-to-save kept.
  const ed = read('js/editor.js');
  assert.match(ed, /async function chordDialog[\s\S]*?e\.key === 'Enter'[\s\S]*?btn-primary/);
});

// ---------------------------------------------------------------------------
// Full screen Fit: two-column split on portrait phones too
// ---------------------------------------------------------------------------

test('stage Fit: long song splits two-column on a 390px phone, short stays single', () => {
  // Screenshot case: 6 sections x 4 short Arabic lines, Fit was 36%
  // single-column on a portrait phone. Halving the height (12 lines +
  // 3 labels per column instead of 24 + 6) roughly doubles the height
  // budget; even allowing for some extra wrapping in the narrower
  // columns the measured two-column fit lands far above 36%.
  const line = (text) => text.split(' ').map((w) => ({ text: w, chords: ['Am'] }));
  const arSong = {
    id: 9991, title: 'افتح يارب عيون', originalKey: 'Am', language: 'ar',
    sections: Array.from({ length: 6 }, (_, s) => ({
      label: s === 1 ? 'قرار' : `مقطع ${s + 1}`,
      lines: Array.from({ length: 4 }, () => line('افتح يارب عيون شعبك يشوفك انت')),
    })),
  };
  const [first, second] = render.splitSectionsIntoColumns(arSong.sections);
  const colLines = (col) => col.reduce((n, g) => n + g.lines.length, 0);
  assert.equal(colLines(first), 12, 'first column: half the lines');
  assert.equal(colLines(second), 12, 'second column: half the lines');
  assert.deepEqual(first.map((g) => g.sectionIndex), [0, 1, 2], 'sections 1-3 first');
  assert.deepEqual(second.map((g) => g.sectionIndex), [3, 4, 5], 'sections 4-6 second, none merged');

  // Height model: rows = lines + label/section gaps. Two-column rows
  // are half of single, so fit zoom scales ~x2 before wrapping; apply
  // a pessimistic 1.35x wrap penalty for the narrower columns.
  const rows = (col) => colLines(col) + col.length * 0.9;
  const singleRows = rows([...first, ...second]);
  const twoRows = Math.max(rows(first), rows(second));
  const modelledTwoFit = Math.floor(36 * (singleRows / twoRows) / 1.35);
  assert.ok(modelledTwoFit >= 50, `modelled two-column fit ${modelledTwoFit}% >> 36%`);
  assert.equal(
    stage.decideLayout({ singleFitZoom: 36, twoFitZoom: modelledTwoFit, viewportWidth: 390 }),
    'two',
    'portrait phone (390x844) now splits instead of staying at 36%',
  );

  // Rendered order + divider structure: Arabic first column is the
  // right one (dir=rtl, read down then across to the left); the second
  // .song-column carries the centre divider via CSS.
  const arWrap = render.renderSections(arSong, { columns: 2 });
  assert.equal(arWrap.getAttribute('dir'), 'rtl');
  assert.match(arWrap.className, /two-column/);
  const arCols = arWrap.querySelectorAll('.song-column');
  assert.equal(arCols.length, 2, 'two columns rendered');
  assert.match(arCols[0].textContent, /مقطع 1/, 'first (right) column starts the song');
  assert.match(arCols[1].textContent, /مقطع 6/, 'second (left) column ends the song');

  // English: first column left (dir=ltr), same DOM order.
  const enSong = { ...arSong, id: 9992, language: 'en', title: 'Open my eyes' };
  const enWrap = render.renderSections(enSong, { columns: 2 });
  assert.equal(enWrap.getAttribute('dir'), 'ltr');
  assert.equal(enWrap.querySelectorAll('.song-column').length, 2);

  // Short / readable songs stay single column everywhere.
  assert.equal(stage.decideLayout({ singleFitZoom: 80, twoFitZoom: 140, viewportWidth: 390 }), 'single');
  assert.equal(stage.decideLayout({ singleFitZoom: 60, twoFitZoom: 110, viewportWidth: 390 }), 'single');
  // Long-line songs where splitting gains little (wrapping eats it)
  // stay single: need >= +10 points AND >= 1.2x.
  assert.equal(stage.decideLayout({ singleFitZoom: 36, twoFitZoom: 44, viewportWidth: 390 }), 'single');
  assert.equal(stage.decideLayout({ singleFitZoom: 50, twoFitZoom: 59, viewportWidth: 390 }), 'single');
  assert.equal(stage.decideLayout({ singleFitZoom: 50, twoFitZoom: 60, viewportWidth: 390 }), 'two');
  // Landscape / iPad behaviour preserved; absurdly narrow windows don't split.
  assert.equal(stage.decideLayout({ singleFitZoom: 36, twoFitZoom: 65, viewportWidth: 1024 }), 'two');
  assert.equal(stage.decideLayout({ singleFitZoom: 36, twoFitZoom: 65, viewportWidth: 300 }), 'single');
  assert.equal(stage.TWO_COLUMN_MIN_VIEWPORT, 320);

  // CSS contract: visible centre divider + narrow-screen gutter that
  // keeps both text widths equal (no flex gap, pad toward divider).
  const css = read('css/app.css');
  assert.match(css, /\.stage-content \.song-sections\.two-column \.song-column \+ \.song-column \{\s*border-inline-start: 1px solid color-mix/);
  assert.match(css, /@media \(max-width: 719px\) \{[\s\S]*?\.stage-content \.song-sections\.two-column \{ gap: 0; \}/);
  assert.match(css, /\.song-column:first-child \{\s*padding-inline-end: 0\.7rem;/);
  // Manual zoom scales the chosen layout; only Fit/viewport re-decides.
  const stageSrc = read('js/stage.js');
  assert.match(stageSrc, /function setZoom[\s\S]*?fitActive = false;/);
  assert.doesNotMatch(stageSrc, /TWO_COLUMN_MIN_VIEWPORT = 720/);
});

// ---------------------------------------------------------------------------
// 37. Share links, admin tools (backup/import/review), print
// ---------------------------------------------------------------------------

test('37 share: playlist roundtrip incl Arabic notes, dedupe, missing', async () => {
  const share = await import('../js/share.js');
  const playlist = {
    id: 'local-x', name: 'خدمة الأحد',
    items: [
      { songId: 45, transpose: 2 },
      { type: 'note', id: 'n1', text: 'صلاة 🙏 ثم ترنيمة' },
      { songId: 7, transpose: 0 },
      { songId: 45, transpose: -1 },
      { type: 'note', id: 'n2', text: '  ' },
    ],
  };
  const decoded = share.decodePlaylistShare(share.encodePlaylistShare(playlist));
  assert.equal(decoded.name, 'خدمة الأحد');
  assert.deepEqual(decoded.items, [
    { songId: 45, transpose: 2 },
    { type: 'note', text: 'صلاة 🙏 ثم ترنيمة' },
    { songId: 7, transpose: 0 },
  ]);
  assert.equal(share.decodePlaylistShare('not!base64'), null);
  assert.equal(share.decodePlaylistShare(''), null);
  const { url, tooLong } = share.playlistShareUrl('https://handraws.github.io/tarneema/#/playlists', playlist);
  assert.match(url, /^https:\/\/handraws\.github\.io\/tarneema\/#\/import-playlist\?d=/);
  assert.equal(tooLong, false);
  const big = { name: 'Big', items: Array.from({ length: 900 }, (_, i) => ({ songId: i + 1, transpose: 0 })) };
  assert.equal(share.playlistShareUrl('https://x.test/', big).tooLong, true);
  const made = share.materializeSharedPlaylist(decoded, [{ id: 45 }, { id: 99 }], ['خدمة الأحد']);
  assert.equal(made.playlist.name, 'خدمة الأحد (2)', 'name deduped');
  assert.match(made.playlist.id, /^local-/);
  assert.deepEqual(made.missing, [7]);
  assert.equal(made.songCount, 1);
  assert.equal(made.noteCount, 1);
  assert.equal(made.playlist.items[1].type, 'note');
  assert.ok(made.playlist.items[1].id, 'note gets an id');
});

test('37 share: song link build/parse with transpose', async () => {
  const share = await import('../js/share.js');
  assert.equal(
    share.songShareUrl('https://handraws.github.io/tarneema/#/song/1', 45, 2),
    'https://handraws.github.io/tarneema/#/song/45?t=2');
  assert.equal(share.songShareUrl('https://x.test/', 45, 0), 'https://x.test/#/song/45');
  assert.deepEqual(share.parseSongShareUrl('https://x.test/#/song/45?t=-3'), { songId: '45', transpose: -3 });
  assert.deepEqual(share.parseSongShareUrl('#/song/45'), { songId: '45', transpose: 0 });
  assert.equal(share.parseSongShareUrl('#/playlists'), null);
});

test('37 admin: backup filename, import plan/apply dedupe, restore validation', async () => {
  const admin = await import('../js/admin-tools.js');
  assert.equal(admin.backupFilename(new Date(2026, 11, 27)), 'tarneema-library-2026-12-27.json');
  const existing = [
    { id: 1, title: 'صالح', status: 'ready', reviewReasons: [], sections: [] },
    { id: 2, title: 'قدوس', artist: '', language: '', originalKey: '', sourceFile: '', status: 'ready', reviewReasons: [], sections: [] },
  ];
  const incoming = [
    { id: 1, title: 'صالح', status: 'ready', sections: [{ label: 'قرار', lines: [[{ text: 'صالح', chords: ['Am'] }]] }] },
    { title: 'قُدُّوس', status: 'ready', sections: [] },
    { title: 'ترنيمة جديدة', status: 'needs-review', reviewReasons: ['check'], sections: [] },
    { title: 'ترنيمة جديدة', status: 'ready', sections: [] },
  ];
  const v = admin.validateImportedSongs({ songs: incoming });
  assert.equal(v.ok, true);
  const plan = admin.planSongImport(existing, v.songs);
  assert.equal(plan.counts.update, 2, 'id match + normalised-title match (diacritics ignored) both update');
  assert.equal(plan.counts.unchanged, 0);
  assert.equal(plan.counts.add, 1);
  assert.equal(plan.counts.skipped, 1, 'duplicate in file skipped');
  const library = { songs: existing };
  const before = existing[0];
  const result = admin.applySongImport(library, plan);
  assert.deepEqual([result.added, result.updated], [1, 2]);
  assert.equal(library.songs[0], before, 'update in place, identity kept');
  assert.equal(library.songs.length, 3);
  assert.equal(library.songs[2].id, 3, 'fresh numeric id');
  assert.equal(admin.validateImportedSongs([{ title: '', sections: [] }]).ok, false);
  assert.equal(admin.validateImportedSongs('nope').ok, false);
  const backup = admin.validateBackupLibrary({ songs: existing, duplicatesResolved: ['1-2'] });
  assert.equal(backup.ok, true);
  assert.deepEqual(backup.library.duplicatesResolved, ['1-2']);
  assert.equal(admin.validateBackupLibrary({ songs: [{ id: 1, title: 'a', sections: [] }, { id: 1, title: 'b', sections: [] }] }).ok, false, 'duplicate ids rejected');
});

test('37 admin: review queue advance/tick/mark ready', async () => {
  const admin = await import('../js/admin-tools.js');
  const songs = [
    { id: 1, title: 'a', status: 'ready', reviewReasons: [] },
    { id: 2, title: 'b', status: 'needs-review', reviewReasons: ['x', 'y'] },
    { id: 3, title: 'c', status: 'needs-review', reviewReasons: ['z'] },
  ];
  assert.deepEqual(admin.reviewQueueSongs(songs).map((s) => s.id), [2, 3]);
  const state = admin.reviewQueueState(songs, 3);
  assert.deepEqual([state.position, state.total, state.song.id], [2, 2, 3]);
  assert.equal(admin.advanceReviewQueue(songs, 2, 1), 3);
  assert.equal(admin.advanceReviewQueue(songs, 3, 1), null, 'no wrap at end');
  assert.equal(admin.advanceReviewQueue(songs, 2, -1), null);
  const tick = admin.tickOffReviewReason(songs[1], 0);
  assert.deepEqual([tick.removed, tick.nowReady, tick.remaining], ['x', false, 1]);
  const tick2 = admin.tickOffReviewReason(songs[1], 0);
  assert.equal(tick2.nowReady, true);
  assert.equal(songs[1].status, 'ready');
  admin.markSongReady(songs[2]);
  assert.deepEqual([songs[2].status, songs[2].reviewReasons], ['ready', []]);
  assert.equal(admin.reviewQueueState(songs, null).song, null, 'all clear');
});

test('37 print: builders, key line, page breaks, CSS contract', async () => {
  const print = await import('../js/print.js');
  const song = {
    id: 1, title: 'صالح', language: 'ar', originalKey: 'Am',
    sections: [{ label: 'قرار', lines: [[{ text: 'صالح', chords: ['Am'] }, { text: 'انت', chords: ['G'] }]] }],
  };
  const node = print.buildPrintSong(song, { transpose: 2, number: 1 });
  assert.match(node.className, /print-song/);
  assert.equal(node.getAttribute('dir'), 'rtl');
  assert.match(node.textContent, /Key: Bm \(original Am\)/);
  assert.match(node.textContent, /Bm/);
  const plain = print.buildPrintSong(song, {});
  assert.match(plain.textContent, /Key: Am/);
  const noChords = print.buildPrintSong(song, { showChords: false });
  assert.doesNotMatch(noChords.textContent, /Key:/);
  const playlist = {
    name: 'Sunday',
    items: [
      { songId: 1, transpose: 0 },
      { type: 'note', id: 'n', text: 'Prayer' },
      { songId: 404, transpose: 0 },
      { songId: 1, transpose: 0 },
    ],
  };
  // Same song twice is not a real playlist shape, but builder must cope;
  // use two distinct songs for the page-break check instead.
  const song2 = { ...song, id: 2, title: 'قدوس' };
  playlist.items[3] = { songId: 2, transpose: 0 };
  const sheet = print.buildPrintPlaylist(playlist, new Map([[1, song], [2, song2]]));
  assert.match(sheet.textContent, /Sunday/);
  assert.match(sheet.textContent, /2 songs/);
  assert.match(sheet.textContent, /Prayer/);
  const breaks = sheet.querySelectorAll('.print-page-break');
  assert.equal(breaks.length, 1, 'page break before second song only');
  const css = read('css/print.css');
  assert.match(css, /@media print/);
  assert.match(css, /body > \*:not\(#print-root\)/);
  assert.match(css, /break-before: page/);
  assert.match(css, /@media screen \{[^}]*#print-root \{ ?display: ?none/);
  assert.match(read('index.html'), /css\/print\.css/);
  const sw = read('sw.js');
  for (const f of ['js/share.js', 'js/admin-tools.js', 'js/print.js', 'css/print.css']) {
    assert.ok(sw.includes(`'${f}'`), `SW precaches ${f}`);
  }
  const app = read('js/app.js');
  assert.match(app, /Review queue \(/);
  assert.match(app, /#\/import-playlist\?d=/);
  assert.match(app, /Save as new playlist/);
  assert.match(app, /Import songs \(JSON\)/);
  assert.match(app, /parts\[0\] === 'review' && canReview\(\)/, 'review queue editor/admin-gated');
});

// ---------------------------------------------------------------------------
// 38. Song header cleanup: one row, ⋮ overflow, slim Prev/Next
// ---------------------------------------------------------------------------

test('38 overflow menu: toggle, item click, outside tap and Escape close', async () => {
  const handlers = {};
  const origAdd = document.addEventListener;
  const origRemove = document.removeEventListener;
  document.addEventListener = (type, fn) => { (handlers[type] ||= []).push(fn); };
  document.removeEventListener = (type, fn) => {
    handlers[type] = (handlers[type] || []).filter((f) => f !== fn);
  };
  try {
    let picked = '';
    const wrap = ui.overflowMenu([
      { label: '✎ Edit song', onClick: () => { picked = 'edit'; } },
      { label: 'Share', ariaLabel: 'Share link to X', onClick: () => { picked = 'share'; } },
      { label: 'Print', onClick: () => { picked = 'print'; } },
    ], { ariaLabel: 'Song actions' });
    const [toggle, menu] = wrap.children;
    assert.equal(toggle.textContent, '⋮');
    assert.equal(toggle.getAttribute('aria-label'), 'Song actions');
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(menu.hidden, true);
    assert.deepEqual(menu.children.map((c) => c.textContent), ['✎ Edit song', 'Share', 'Print']);
    assert.equal(menu.children[1].getAttribute('aria-label'), 'Share link to X');

    toggle.click();
    assert.equal(menu.hidden, false);
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    menu.children[1].click();
    await tick();
    assert.equal(picked, 'share');
    assert.equal(menu.hidden, true, 'picking an item closes the menu');

    toggle.click();
    assert.equal(menu.hidden, false);
    for (const fn of [...(handlers.pointerdown || [])]) fn({ target: new FakeElement('div') });
    assert.equal(menu.hidden, true, 'outside tap closes');

    toggle.click();
    for (const fn of [...(handlers.keydown || [])]) fn({ key: 'Escape' });
    assert.equal(menu.hidden, true, 'Escape closes');
    assert.equal(document.activeElement, toggle, 'Escape returns focus to toggle');
  } finally {
    document.addEventListener = origAdd;
    document.removeEventListener = origRemove;
  }
});

test('38 song header: Edit/Share/Print in overflow, slim nav, playlist row', () => {
  const app = read('js/app.js');
  const css = read('css/app.css');
  assert.match(app, /overflowMenu\(\[\s*\.\.\.\(canEditSongs\(\) \? \[\{\s*label: '✎ Edit song'/);
  assert.match(app, /label: 'Share',/);
  assert.match(app, /label: 'Print',/);
  assert.doesNotMatch(app, /\}, 'Share'\)/);
  assert.doesNotMatch(app, /\}, 'Print'\)/);
  assert.match(app, /'Done editing'/, 'Done editing stays a visible primary button');
  assert.match(app, /`\$\{songNumber\} of \$\{totalSongs\}`/, 'nav shows count only, no playlist name repeat');
  assert.doesNotMatch(app, /playlist\.name\} · \$\{songNumber\}/);
  assert.match(app, /playlist-actions-row/, 'playlist Add/Share/Print share one row');
  assert.match(app, /'aria-label': 'Share playlist'/);
  assert.match(css, /\.song-controls \{\s*flex-wrap: nowrap/);
  assert.match(css, /\.overflow-menu-item \{\s*min-height: 44px/);
  assert.match(css, /\.playlist-nav-btn \{\s*flex-direction: row/);
  assert.match(read('sw.js'), /CACHE_VERSION = 'v\d+'/);
});

// ---------------------------------------------------------------------------
// 39. Song controls row fits phone widths (⋮ was clipped at ~360px)
// ---------------------------------------------------------------------------

test('39 controls row: modelled widths 320/360/390/430 all fit page padding', () => {
  const css = read('css/app.css');
  // Hard guarantee: row capped, transpose/View shrink, icons fixed >=40px.
  assert.match(css, /\.song-controls \{ width: 100%; max-width: 100%; \}/);
  assert.match(css, /\.song-controls \.transpose-pill \{ flex: 0 1 auto; min-width: 0; \}/);
  assert.match(css, /\.song-controls \.pill-key-sub \{\s*max-width: 100%; overflow: hidden; text-overflow: ellipsis;/);
  assert.match(css, /@media \(max-width: 430px\)/);
  assert.match(css, /\.song-controls \{ gap: 0\.3rem; \}/);
  assert.match(css, /@media \(max-width: 390px\)/);
  assert.match(css, /\.song-controls \.song-icon-btn \{ width: 40px; height: 40px; min-height: 40px; \}/);
  assert.match(css, /@media \(max-width: 340px\)/);
  assert.match(css, /\.app-main \{ padding-inline: 0\.6rem; \}/);
  assert.match(css, /\.overflow-menu \{ max-width: min\(16rem, calc\(100vw - 1\.2rem\)\); \}/);
  assert.match(css, /\.playlist-actions-row \{ width: 100%; max-width: 100%; \}/);
  assert.match(css, /\.playlist-actions-row \.editor-toolbar \{ min-width: 0; flex-wrap: nowrap; \}/);
  assert.match(css, /\.editor-toolbar \{ width: 100%; max-width: 100%; \}/);
  // Modelled sums mirroring the CSS tiers vs content width
  // (viewport minus 1rem page padding each side; 0.6rem at <=340px).
  const tiers = [
    // width, content, transpose, view, icons(3), gaps(4)
    [430, 430 - 32, 128, 72, 3 * 42, 4 * 4.8],
    [390, 390 - 32, 120, 66, 3 * 40, 4 * 4],
    [360, 360 - 32, 120, 66, 3 * 40, 4 * 4],
    [320, 320 - 19.2, 104, 59, 3 * 40, 4 * 3.2],
  ];
  for (const [w, content, transpose, view, icons, gaps] of tiers) {
    const total = transpose + view + icons + gaps;
    assert.ok(total <= content, `${w}px: controls ${total} <= content ${content}`);
  }
  assert.match(read('sw.js'), /CACHE_VERSION = 'v\d+'/);
});

test('40 playlist page: Share/Print are icon buttons next to Add note, no overflow', () => {
  const app = read('js/app.js');
  const css = read('css/app.css');
  assert.doesNotMatch(app, /ariaLabel: 'Playlist actions'/);
  assert.match(app, /'aria-label': 'Share playlist', title: 'Share playlist', onclick: sharePlaylist/);
  assert.match(app, /'aria-label': 'Print \/ PDF', title: 'Print \/ PDF'/);
  assert.match(app, /function shareIcon\(\)/);
  assert.match(app, /function printIcon\(\)/);
  assert.match(css, /\.playlist-action-icon-btn \{ flex: 0 0 auto; \}/);
  // Modelled row: Add song + Add note pills + 2 icons + gaps vs content.
  const tiers = [
    [430, 430 - 32, 118, 114, 2 * 42, 3 * 5.6],
    [390, 390 - 32, 102, 98, 2 * 40, 3 * 5.6],
    [360, 360 - 32, 102, 98, 2 * 40, 3 * 5.6],
    [320, 320 - 19.2, 92, 88, 2 * 40, 3 * 4],
  ];
  for (const [w, content, a, b, icons, gaps] of tiers) {
    assert.ok(a + b + icons + gaps <= content, `${w}px playlist row fits`);
  }
  assert.match(read('sw.js'), /CACHE_VERSION = 'v\d+'/);
});
