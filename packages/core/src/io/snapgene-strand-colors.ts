/**
 * SnapGene base colours (packet 0x14, `<StrandColors>`): stretches of bases the user coloured in
 * the sequence view (Edit > Color Bases), per strand.
 *
 *   <StrandColors>
 *     <TopStrand><ColorRange range="4343..4344" colors="red"/>…</TopStrand>
 *     <BottomStrand><ColorRange range="0..3" colors="magenta"/>…</BottomStrand>
 *   </StrandColors>
 *
 * `range` is 0-based and inclusive at both ends ("0..3" are the first four bases; a range on a
 * circular sequence may wrap: "5370..317"). `colors` is SnapGene's colour name (red, orange,
 * magenta, black, white, …; SnapGene's history colours also use two-tone names such as
 * "blue-black"). Either strand element may be absent. The same element appears inside history
 * nodes (`<HistoryColors><StrandColors type="Input|Product">`), handled by `snapgene-history.ts`
 * through {@link parseStrandColorsElement} / {@link strandColorsXml}.
 *
 * Record form (types.ts `StrandColors`): 0-based half-open ranges, a wrapping range as one range
 * with end > length.
 */
import type { StrandColorRange, StrandColors } from '../types';
import type { ParseWarning } from './types';
import { childElements, escapeXmlAttribute, type XmlElement } from './snapgene-markup';
import { clip } from './snapgene-messages';

function parseRangeAttr(raw: string | undefined, seqLength: number, strict: boolean): { start: number; end: number } | undefined {
  if (!raw) return undefined;
  const m = /^(\d+)\.\.(\d+)$/.exec(raw.trim());
  if (!m) return undefined;
  const first = Number.parseInt(m[1], 10);
  const last = Number.parseInt(m[2], 10);
  if (!Number.isFinite(first) || !Number.isFinite(last)) return undefined;
  if (strict && seqLength > 0 && (first >= seqLength || last >= seqLength)) return undefined;
  // inclusive -> half-open; a wrapping range (last < first) runs past the end
  return { start: first, end: last >= first ? last + 1 : last + 1 + seqLength };
}

function parseStrand(parent: XmlElement, name: string, seqLength: number, who: string, warnings: ParseWarning[], strict: boolean): StrandColorRange[] {
  const out: StrandColorRange[] = [];
  for (const strand of childElements(parent, name)) {
    for (const el of childElements(strand, 'ColorRange')) {
      const range = parseRangeAttr(el.attributes.get('range'), seqLength, strict);
      const color = el.attributes.get('colors')?.trim();
      if (!range || !color) {
        warnings.push({ message: `${who}: <ColorRange range="${clip(el.attributes.get('range') ?? '')}" colors="${clip(el.attributes.get('colors') ?? '')}"> is not valid for this ${seqLength} bp sequence; skipped.` });
        continue;
      }
      out.push({ start: range.start, end: range.end, color });
    }
  }
  return out;
}

/**
 * Read a `<StrandColors>` element (packet 0x14 root, or one inside `<HistoryColors>`). With
 * `strict` (the default) a range beyond the sequence is dropped with a warning; history colours
 * describe the input or the product of an operation, whose length differs from the node's, so
 * they are read as written (`strict: false`).
 */
export function parseStrandColorsElement(root: XmlElement, seqLength: number, who: string, warnings: ParseWarning[], strict = true): StrandColors {
  return {
    top: parseStrand(root, 'TopStrand', seqLength, who, warnings, strict),
    bottom: parseStrand(root, 'BottomStrand', seqLength, who, warnings, strict),
  };
}

/** True when nothing is coloured. */
export function isEmptyStrandColors(colors: StrandColors | undefined): boolean {
  return !colors || (colors.top.length === 0 && colors.bottom.length === 0);
}

function rangeAttr(r: StrandColorRange, seqLength: number): string {
  const last = r.end - 1;
  return `${r.start}..${seqLength > 0 && last >= seqLength ? last - seqLength : last}`;
}

function strandXml(name: string, ranges: readonly StrandColorRange[], seqLength: number): string {
  if (ranges.length === 0) return '';
  return `<${name}>${ranges.map((r) => `<ColorRange range="${rangeAttr(r, seqLength)}" colors="${escapeXmlAttribute(r.color)}"/>`).join('')}</${name}>`;
}

/**
 * `<StrandColors>` XML for `colors` (the body of packet 0x14, or the element inside
 * `<HistoryColors>` when `attributes` is given, e.g. `type="Product"`). Ranges outside the
 * sequence are dropped with a warning.
 */
export function strandColorsXml(colors: StrandColors, seqLength: number, warnings: ParseWarning[], attributes = '', strict = true): string {
  const valid = (list: readonly StrandColorRange[], strand: string) =>
    list.filter((r) => {
      const ok = r.start >= 0 && r.end > r.start && (!strict || seqLength === 0 || (r.start < seqLength && r.end - r.start <= seqLength));
      if (!ok) warnings.push({ message: `Base colour ${r.color} on the ${strand} strand at ${r.start + 1}..${r.end} is outside the ${seqLength} bp sequence; not written.` });
      return ok;
    });
  return `<StrandColors${attributes}>${strandXml('TopStrand', valid(colors.top, 'top'), seqLength)}${strandXml('BottomStrand', valid(colors.bottom, 'bottom'), seqLength)}</StrandColors>`;
}
