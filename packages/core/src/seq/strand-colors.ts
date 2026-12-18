/**
 * Editing the coloured bases of a record (SnapGene Edit > Color Bases): paint a range in one
 * colour, or clear it. Ranges are 0-based half-open on the top-strand coordinates; a range across
 * the origin of a circular molecule has end > length (see `StrandColorRange`).
 */
import type { Range, StrandColorRange, StrandColors, Topology } from '../types';

/** The linear pieces of a range (two when it crosses the origin). */
function pieces(r: Range, length: number): Range[] {
  if (length > 0 && r.end > length) return [{ start: r.start, end: length }, { start: 0, end: r.end - length }];
  return [r];
}

/** `ranges` with every base of `cut` removed (ranges are split or trimmed as needed). */
function subtract(ranges: readonly StrandColorRange[], cut: Range, length: number): StrandColorRange[] {
  let out = ranges.map((r) => ({ ...r }));
  for (const c of pieces(cut, length)) {
    const next: StrandColorRange[] = [];
    for (const r of out) {
      for (const p of pieces(r, length)) {
        if (c.end <= p.start || c.start >= p.end) {
          next.push({ ...r, start: p.start, end: p.end });
          continue;
        }
        if (p.start < c.start) next.push({ ...r, start: p.start, end: c.start });
        if (c.end < p.end) next.push({ ...r, start: c.end, end: p.end });
      }
    }
    out = next;
  }
  return out;
}

/** Neighbouring ranges of the same colour merged. */
function merged(ranges: readonly StrandColorRange[]): StrandColorRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: StrandColorRange[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && last.color === r.color && last.end >= r.start) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/**
 * `colors` with `range` painted `color` on the chosen strands (`null` removes any colour there).
 * Returns undefined when nothing is coloured any more.
 */
export function paintBases(
  colors: StrandColors | undefined,
  range: Range,
  color: string | null,
  strands: 'top' | 'bottom' | 'both',
  topology: Topology,
  length: number,
): StrandColors | undefined {
  if (range.end <= range.start) return colors;
  const L = topology === 'circular' ? length : 0;
  const paint = (list: readonly StrandColorRange[]): StrandColorRange[] => {
    const cleared = subtract(list, range, L);
    return merged(color === null ? cleared : [...cleared, { start: range.start, end: range.end, color }]);
  };
  const top = strands === 'bottom' ? (colors?.top ?? []) : paint(colors?.top ?? []);
  const bottom = strands === 'top' ? (colors?.bottom ?? []) : paint(colors?.bottom ?? []);
  return top.length === 0 && bottom.length === 0 ? undefined : { top, bottom };
}

/** Colour names SnapGene offers in Color Bases, in menu order. */
export const BASE_COLOR_NAMES = ['red', 'orange', 'green', 'blue', 'light blue', 'purple', 'magenta', 'brown', 'gray'] as const;
