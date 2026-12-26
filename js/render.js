// Rendering a song: sections, lines, and word segments with chords above.
// A line is a flex row of segments; each segment is a column of
// [chord row / word], so chords stay glued to their word when lines wrap.

import { h } from './ui.js';
import { transposeChord, transposeKey, isFlatKey } from './music.js';

const ARABIC_RE = /[\u0600-\u06FF]/;

/** 'rtl' for Arabic songs, 'ltr' otherwise (language field wins if present). */
export function songDirection(song) {
  const lang = String(song.language || '').toLowerCase();
  if (lang.startsWith('ar')) return 'rtl';
  if (lang.startsWith('en')) return 'ltr';
  return ARABIC_RE.test(song.title || '') ? 'rtl' : 'ltr';
}

export function currentKeyOf(song, transpose) {
  return transposeKey(song.originalKey || 'C', transpose || 0);
}

/** Pill sub-label: 'Original' at 0, '+1 · Reset' / '-2 · Reset' otherwise. */
export function transposeLabel(transpose) {
  const t = transpose || 0;
  if (!t) return 'Original';
  return `${t > 0 ? '+' : ''}${t} · Reset`;
}

/**
 * Split a (possibly multi-word phrase) segment into one segment per word.
 * Chords stay anchored to the first word of the phrase — exactly where they
 * rendered before — so splitting never moves a chord.
 */
export function splitSegmentWords(segment) {
  const text = String(segment?.text || '').trim();
  const words = text ? text.split(/\s+/) : [];
  if (words.length <= 1) {
    return [{ ...segment, text: segment?.text || '', chords: [...(segment?.chords || [])] }];
  }
  return words.map((word, i) => ({
    ...(i === 0 ? segment : {}),
    text: word,
    chords: i === 0 ? [...(segment.chords || [])] : [],
  }));
}

export function splitLineWords(line) {
  return (line || []).flatMap((segment) => splitSegmentWords(segment));
}

/** The − Key + pill. Tapping the key resets transposition to the original. */
export function transposePill(song, transpose, { onChange, compact = false } = {}) {
  const key = currentKeyOf(song, transpose);
  return h(
    'div',
    { class: `transpose-pill${compact ? ' compact' : ''}`, role: 'group', 'aria-label': 'Transpose' },
    h(
      'button',
      {
        type: 'button',
        class: 'pill-btn',
        'aria-label': 'Transpose down a semitone',
        onclick: () => onChange && onChange(transpose - 1),
      },
      '−',
    ),
    h(
      'button',
      {
        type: 'button',
        class: 'pill-key',
        title: transpose ? 'Tap to reset to the original key' : 'Original key',
        'aria-label': `Key ${key}${transpose ? '. Tap to reset.' : ''}`,
        onclick: () => onChange && onChange(0),
      },
      h('span', { class: 'pill-key-name' }, key),
      h('span', { class: 'pill-key-sub' }, transposeLabel(transpose)),
    ),
    h(
      'button',
      {
        type: 'button',
        class: 'pill-btn',
        'aria-label': 'Transpose up a semitone',
        onclick: () => onChange && onChange(transpose + 1),
      },
      '+',
    ),
  );
}

/**
 * Render one line of segments.
 * opts: { transpose, preferFlats, editing, selected, sectionIndex, lineIndex,
 *         onChordTap(s,l,seg,chord,event), onSegmentTap(s,l,seg,event),
 *         onAddChord(s,l,seg) }
 */
export function renderLine(line, opts = {}) {
  const {
    transpose = 0,
    preferFlats = false,
    editing = false,
    selected = null,
    sectionIndex = 0,
    lineIndex = 0,
    onChordTap,
    onSegmentTap,
    onAddChord,
  } = opts;
  const row = h('div', { class: 'song-line' });
  // Display: one segment per word. Editing lines are pre-split by the
  // editor so segment indices map 1:1 onto the stored data.
  const segments = editing ? line || [] : splitLineWords(line || []);
  if (!segments.length) {
    row.append(h('span', { class: 'segment segment-empty' }, ' '));
    return row;
  }
  segments.forEach((segment, segIndex) => {
    const seg = h('span', {
      class: `segment${editing ? ' segment-editing' : ''}`,
      dataset: { s: sectionIndex, l: lineIndex, seg: segIndex },
    });
    const chordRow = h('span', { class: 'chord-row', dir: 'ltr' });
    const chords = segment.chords || [];
    chords.forEach((chord, chordIndex) => {
      const label = transposeChord(chord, transpose, preferFlats);
      const isSelected =
        selected &&
        selected.s === sectionIndex &&
        selected.l === lineIndex &&
        selected.seg === segIndex &&
        selected.c === chordIndex;
      if (editing) {
        chordRow.append(
          h(
            'button',
            {
              type: 'button',
              class: `chord chord-editable${isSelected ? ' chord-selected' : ''}`,
              dataset: { s: sectionIndex, l: lineIndex, seg: segIndex, c: chordIndex },
              'aria-label': `Chord ${label}. Tap to select, then tap a word to move it.`,
              onclick: (e) => onChordTap && onChordTap(sectionIndex, lineIndex, segIndex, chordIndex, e),
            },
            label,
          ),
        );
      } else {
        chordRow.append(h('span', { class: 'chord' }, label));
      }
    });
    if (editing) {
      chordRow.append(
        h(
          'button',
          {
            type: 'button',
            class: 'chord-add',
            'aria-label': 'Add a chord above this word',
            title: 'Add chord',
            onclick: (e) => {
              e.stopPropagation();
              onAddChord && onAddChord(sectionIndex, lineIndex, segIndex);
            },
          },
          '+',
        ),
      );
    }
    seg.append(chordRow);
    const word = h(
      editing ? 'button' : 'span',
      {
        class: 'segment-word',
        type: editing ? 'button' : null,
        onclick: editing
          ? (e) => onSegmentTap && onSegmentTap(sectionIndex, lineIndex, segIndex, e)
          : null,
      },
      segment.text || ' ',
    );
    seg.append(word);
    row.append(seg);
  });
  return row;
}

/**
 * Render all sections of a song (view mode, or the editable variant when
 * opts.editing — section/line controls are added by editor.js around this).
 */
export function renderSections(song, opts = {}) {
  const transpose = opts.transpose || 0;
  const preferFlats = isFlatKey(currentKeyOf(song, transpose));
  const wrap = h('div', {
    class: 'song-sections',
    dir: songDirection(song),
    lang: songDirection(song) === 'rtl' ? 'ar' : 'en',
  });
  (song.sections || []).forEach((section, s) => {
    const sec = h('section', { class: 'song-section' });
    if (section.label) sec.append(h('h3', { class: 'section-label' }, section.label));
    (section.lines || []).forEach((line, l) => {
      sec.append(
        renderLine(line, { ...opts, transpose, preferFlats, sectionIndex: s, lineIndex: l }),
      );
    });
    wrap.append(sec);
  });
  if (!(song.sections || []).length) {
    wrap.append(h('p', { class: 'empty-note' }, 'No lyrics yet.'));
  }
  return wrap;
}
