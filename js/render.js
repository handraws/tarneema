// Rendering a song: sections, lines, and word segments with chords above.
// A line is a flex row of segments; each segment is a column of
// [chord row / word], so chords stay glued to their word when lines wrap.

import { h } from './ui.js';
import {
  transposeChord,
  transposeKey,
  isFlatKey,
  normalizeTranspose,
  stepTranspose,
  spokenKey,
} from './music.js';

const ARABIC_RE = /[\u0600-\u06FF]/;

/** 'rtl' for Arabic songs, 'ltr' otherwise (language field wins if present). */
export function songDirection(song) {
  const lang = String(song.language || '').toLowerCase();
  if (lang.startsWith('ar')) return 'rtl';
  if (lang.startsWith('en')) return 'ltr';
  return ARABIC_RE.test(song.title || '') ? 'rtl' : 'ltr';
}

export function currentKeyOf(song, transpose) {
  return transposeKey(song.originalKey || 'C', normalizeTranspose(transpose));
}

/** Pill sub-label: 'Original' at 0, '+1 · Reset' / '-2 · Reset' otherwise. */
export function transposeLabel(transpose) {
  const t = normalizeTranspose(transpose);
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

/**
 * The − Key + pill. Tapping the key resets transposition to the original.
 * Stepping wraps within -6..+6 (same as the playlist key pill), so the
 * offset can never run away to +13, -27, …
 */
export function transposePill(song, rawTranspose, { onChange, compact = false } = {}) {
  const transpose = normalizeTranspose(rawTranspose);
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
        onclick: () => onChange && onChange(stepTranspose(transpose, -1)),
      },
      '−',
    ),
    h(
      'button',
      {
        type: 'button',
        class: 'pill-key',
        title: transpose ? 'Tap to reset to the original key' : 'Original key',
        'aria-label': `Key ${spokenKey(key)}${transpose ? `, ${transpose > 0 ? '+' : ''}${transpose} semitone${Math.abs(transpose) === 1 ? '' : 's'}. Tap to reset.` : ', original key'}`,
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
        onclick: () => onChange && onChange(stepTranspose(transpose, 1)),
      },
      '+',
    ),
  );
}

/**
 * Render one line of segments.
 * opts: { transpose, preferFlats, editing, selected, sectionIndex, lineIndex,
 *         showChords (default true; false = lyrics only, no chord row —
 *         editing always shows chords), onChordTap(s,l,seg,chord,event),
 *         onSegmentTap(s,l,seg,event), onAddChord(s,l,seg),
 *         direction ('rtl'|'ltr', default 'ltr') — chord row follows
 *         sung order: first chord at inline-start (right in RTL, so a
 *         second chord on the same word sits to its LEFT; left in LTR,
 *         second chord to its right) }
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
    direction = 'ltr',
  } = opts;
  // Lyrics-only (vocalist) mode drops the chord row entirely so lines
  // collapse to clean lyric lines. The editor always shows chords.
  const showChords = editing || opts.showChords !== false;
  const row = h('div', { class: `song-line${showChords ? '' : ' song-line-lyrics-only'}` });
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
    const chordRow = h('span', { class: 'chord-row', dir: direction === 'rtl' ? 'rtl' : 'ltr' });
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
              dir: 'ltr',
              class: `chord chord-editable${isSelected ? ' chord-selected' : ''}`,
              dataset: { s: sectionIndex, l: lineIndex, seg: segIndex, c: chordIndex },
              'aria-label': isSelected
                ? `Chord ${label}, selected. Tap again to edit it, tap a word to move it, or tap another chord to swap.`
                : `Chord ${label}. Tap to select, then tap a word to move it or another chord to swap.`,
              onclick: (e) => {
                e.stopPropagation();
                if (onChordTap) onChordTap(sectionIndex, lineIndex, segIndex, chordIndex, e);
              },
            },
            label,
          ),
        );
      } else {
        chordRow.append(h('span', { class: 'chord', dir: 'ltr' }, label));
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
    if (showChords) seg.append(chordRow);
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
 * Split sections into two balanced columns at line granularity.
 * Returns [firstColumnSections, secondColumnSections] where each entry is
 * { label, lines: [{ line, sectionIndex, lineIndex }], continued }.
 * A section may continue at the top of the second column (label repeated
 * only as the same section block, never merged with another section);
 * no lyric line is ever split across columns. Pure, for unit tests.
 */
export function splitSectionsIntoColumns(sections) {
  const units = [];
  (sections || []).forEach((section, s) => {
    (section.lines || []).forEach((line, l) => {
      units.push({
        sectionIndex: s,
        lineIndex: l,
        line,
        label: section.label || '',
        // Rough height: label + section gap on a section's first line.
        weight: 1 + (l === 0 ? 0.9 : 0),
      });
    });
  });
  if (units.length < 2) {
    return [groupColumnUnits(units), []];
  }
  const total = units.reduce((sum, u) => sum + u.weight, 0);
  let best = 1;
  let bestDiff = Infinity;
  let acc = 0;
  for (let i = 0; i < units.length - 1; i += 1) {
    acc += units[i].weight;
    const diff = Math.abs(total - 2 * acc);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = i + 1;
    }
  }
  return [groupColumnUnits(units.slice(0, best)), groupColumnUnits(units.slice(best))];
}

function groupColumnUnits(units) {
  const groups = [];
  for (const unit of units) {
    const last = groups[groups.length - 1];
    if (last && last.sectionIndex === unit.sectionIndex) {
      last.lines.push(unit);
    } else {
      groups.push({
        sectionIndex: unit.sectionIndex,
        label: unit.label,
        continued: unit.lineIndex > 0,
        lines: [unit],
      });
    }
  }
  return groups;
}

/**
 * Render all sections of a song (view mode, or the editable variant when
 * opts.editing — section/line controls are added by editor.js around this).
 * opts.columns: 1 (default) = single column flowing down — always used on
 * the song page and in the editor. 2 = balanced side-by-side columns,
 * used only by Full screen when a long song needs it to fit. With dir=rtl
 * the first column is on the right (read down, then across to the left);
 * with dir=ltr the first column is on the left.
 */
export function renderSections(song, opts = {}) {
  const transpose = normalizeTranspose(opts.transpose);
  const preferFlats = isFlatKey(currentKeyOf(song, transpose));
  const twoColumn = opts.columns === 2 && !opts.editing;
  const dir = songDirection(song);
  const lyricsOnly = !opts.editing && opts.showChords === false;
  const wrap = h('div', {
    class: `song-sections${twoColumn ? ' two-column' : ' single-column'}${lyricsOnly ? ' lyrics-only' : ''}`,
    dir,
    lang: dir === 'rtl' ? 'ar' : 'en',
  });
  const renderGroup = (group) => {
    const sec = h('section', { class: 'song-section' });
    if (group.label && !group.continued) {
      sec.append(h('h3', { class: 'section-label' }, group.label));
    }
    group.lines.forEach(({ line, sectionIndex, lineIndex }) => {
      sec.append(
        renderLine(line, { ...opts, transpose, preferFlats, sectionIndex, lineIndex, direction: dir }),
      );
    });
    return sec;
  };
  if (twoColumn) {
    for (const columnGroups of splitSectionsIntoColumns(song.sections || [])) {
      const col = h('div', { class: 'song-column' });
      columnGroups.forEach((group) => col.append(renderGroup(group)));
      wrap.append(col);
    }
  } else {
    (song.sections || []).forEach((section, s) => {
      wrap.append(
        renderGroup({
          sectionIndex: s,
          label: section.label || '',
          continued: false,
          lines: (section.lines || []).map((line, l) => ({
            line,
            sectionIndex: s,
            lineIndex: l,
          })),
        }),
      );
    });
  }
  if (!(song.sections || []).length) {
    wrap.append(h('p', { class: 'empty-note' }, 'No lyrics yet.'));
  }
  return wrap;
}
