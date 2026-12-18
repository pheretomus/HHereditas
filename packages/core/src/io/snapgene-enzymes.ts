/**
 * SnapGene's per-document enzyme settings and caches. Reconstructed from 36 SnapGene files
 * (sampleData of SnapGene 8.2, user files, fixtures):
 *
 *  - Packet 0x1C `<EnzymeVisibilities vals="SspI:0,PciI:0,…"/>`: enzymes hidden one by one
 *    (Enzymes > Show or Hide Enzymes); `Name:0` = hidden (`:1` = shown; not seen in files).
 *  - Packet 0x0E `<CustomEnzymeSets>`: `<CustomEnzymeSet type="1" name="…" enzymeNames="A B C"/>`
 *    (type 1 = a saved set, 2 = "Unsaved Enzyme Set") and
 *    `<HighlightedEnzymeSet enzymeNamesWithPositions="BsaI:355 BsaI:314"/>` (sites highlighted on
 *    the map, with their cut positions).
 *  - Packet 0x0D: the document's 345-byte display-settings struct, copied to the file as is
 *    (SnapGene.exe writer 0x14134ec00, reader 0x14134edb0, which rejects any other length):
 *      7-8        uint16 LE  minimum ORF length in codons (75 default; 150 in a user file)
 *      17         uint8      kind of the enzyme set shown: 3 "Unique 6+ Cutters", 6 a saved custom
 *                            set (named in 0x0E, type 1), 7 "Unsaved Enzyme Set" (0x0E, type 2),
 *                            13 "Golden Gate Enzymes" (built in)
 *      18-120     char[103]  name of that set, NUL-padded
 *      170        uint8      1 for a linear molecule, 0 for a circular one
 *      the other bytes are view and dialog defaults (single-character enums, booleans, the
 *      alignment engine code at 187) that are the same in every file written by SnapGene 6-8 (see
 *      DEFAULT_SETTINGS_BLOCK) and are written back as read.
 *  - Packet 0x03: the cache of recognition-site positions SnapGene rebuilds on load:
 *    `[01][uint32 BE L][L bytes: comma-separated recognition sequences of SnapGene's enzyme
 *    database][per entry uint32 BE count][per entry uint16 BE count][7 × uint32 BE offsets: the
 *    start of the positions block and the ends of the groups of sequences of length >= 9, 8, 7, 6,
 *    5 and 4, measured from a buffer where the block follows the bases plus 30 bytes][per entry,
 *    ascending uint16 LE 0-based start positions on the top strand]`. Written back for the bases
 *    of the record (positions recomputed; byte-identical to SnapGene's on 28 sample files); omitted when the
 *    record was not read from a SnapGene file (SnapGene computes it). Packet 0x02 is an older
 *    form of the same cache (SnapGene 4 files) and is not written back.
 *  - Packet 0x22 (single-stranded molecules): xz-compressed JSON of SnapGene's secondary-structure
 *    prediction (bondedPairs, parameters, probabilityMatrix); kept as the parsed JSON value.
 */
import type { EnzymeSettings, Topology } from '../types';
import { iupacToRegexSource } from '../seq/alphabet';
import type { ParseWarning } from './types';
import { childElements, escapeXmlAttribute, type XmlElement } from './snapgene-markup';
import { clip } from './snapgene-messages';
import { compressXz, decompressXz, isXz } from './xz';

export const SETTINGS_BLOCK_LENGTH = 345;
const SET_KIND_OFFSET = 0x0e;
const SET_NAME_OFFSET = 0x12;
const SET_NAME_END = 0x12 + 103;
const ORF_LENGTH_OFFSET = 0x07;
const LINEAR_FLAG_OFFSET = 0xaa;

/** The block of a circular molecule showing "Unique 6+ Cutters", as SnapGene 8 writes it (fixture linebreak_in_qualifier_text.dna). */
const DEFAULT_SETTINGS_BLOCK: Uint8Array = (() => {
  const b = new Uint8Array(SETTINGS_BLOCK_LENGTH);
  b.set([0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x4b], 0);
  b.set([0x19, 0xff, 0x00, 0x64], 0x7e);
  b.set([0x54, 0x48, 0x4f, 0x00, 0xff, 0xfe], 0x87);
  b.set([0x01, 0x01, 0x01, 0x01], 0x98);
  b[0xa0] = 0x45;
  b[0xad] = 0x01;
  b.set([0x01, 0xff, 0xff, 0xff, 0xff, 0x01, 0x59, 0x01, 0xf4, 0x01, 0x01, 0x3f, 0x00, 0x50], 0xb0);
  return b;
})();

export const ENZYME_SET_KINDS = { unique6: 3, custom: 6, unsaved: 7, goldenGate: 13 } as const;

function u32be(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

/** Read packet 0x0D. A block of the wrong length is reported and ignored (defaults apply). */
export function parseEnzymeSettingsBlock(payload: Uint8Array, warnings: ParseWarning[]): Pick<EnzymeSettings, 'setKind' | 'setName' | 'minOrfCodons' | 'block'> | undefined {
  if (payload.length !== SETTINGS_BLOCK_LENGTH) {
    warnings.push({ message: `The enzyme settings packet (0x0d) is ${payload.length} bytes long instead of ${SETTINGS_BLOCK_LENGTH}; SnapGene's defaults are used.` });
    return undefined;
  }
  let end = SET_NAME_OFFSET;
  while (end < SET_NAME_END && payload[end] !== 0) end++;
  return {
    setKind: u32be(payload, SET_KIND_OFFSET),
    setName: new TextDecoder().decode(payload.subarray(SET_NAME_OFFSET, end)),
    minOrfCodons: payload[ORF_LENGTH_OFFSET] | (payload[ORF_LENGTH_OFFSET + 1] << 8),
    block: payload.slice(),
  };
}

/** Packet 0x0D for `settings` and the molecule's topology. */
export function encodeEnzymeSettingsBlock(settings: EnzymeSettings, topology: Topology): Uint8Array {
  const b = (settings.block && settings.block.length === SETTINGS_BLOCK_LENGTH ? settings.block : DEFAULT_SETTINGS_BLOCK).slice();
  b[ORF_LENGTH_OFFSET] = settings.minOrfCodons & 0xff;
  b[ORF_LENGTH_OFFSET + 1] = (settings.minOrfCodons >>> 8) & 0xff;
  b[SET_KIND_OFFSET] = (settings.setKind >>> 24) & 0xff;
  b[SET_KIND_OFFSET + 1] = (settings.setKind >>> 16) & 0xff;
  b[SET_KIND_OFFSET + 2] = (settings.setKind >>> 8) & 0xff;
  b[SET_KIND_OFFSET + 3] = settings.setKind & 0xff;
  b.fill(0, SET_NAME_OFFSET, SET_NAME_END);
  const name = new TextEncoder().encode(settings.setName).subarray(0, SET_NAME_END - SET_NAME_OFFSET - 1);
  b.set(name, SET_NAME_OFFSET);
  b[LINEAR_FLAG_OFFSET] = topology === 'linear' ? 1 : 0;
  return b;
}

/** Read `<EnzymeVisibilities vals="…"/>` (packet 0x1C): the hidden enzymes. */
export function parseEnzymeVisibilities(root: XmlElement): string[] {
  const vals = root.attributes.get('vals') ?? '';
  const hidden: string[] = [];
  for (const part of vals.split(',')) {
    const i = part.lastIndexOf(':');
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    if (name && part.slice(i + 1).trim() === '0') hidden.push(name);
  }
  return hidden;
}

export function enzymeVisibilitiesXml(hidden: readonly string[]): string {
  return `<?xml version="1.0"?><EnzymeVisibilities vals="${escapeXmlAttribute(hidden.map((n) => `${n}:0`).join(','))}"/>\n`;
}

/** Read `<CustomEnzymeSets>` (packet 0x0E). */
export function parseCustomEnzymeSets(root: XmlElement): Pick<EnzymeSettings, 'customSets' | 'highlighted'> {
  const customSets: EnzymeSettings['customSets'] = [];
  let highlighted: EnzymeSettings['highlighted'];
  for (const el of childElements(root, 'CustomEnzymeSet')) {
    const enzymeNames = el.attributes.get('enzymeNames');
    customSets.push({
      saved: el.attributes.get('type') !== '2',
      name: el.attributes.get('name') ?? '',
      ...(enzymeNames !== undefined ? { enzymeNames: enzymeNames.split(/\s+/).filter(Boolean) } : {}),
    });
  }
  for (const el of childElements(root, 'HighlightedEnzymeSet')) {
    highlighted = (el.attributes.get('enzymeNamesWithPositions') ?? '')
      .split(/\s+/)
      .filter(Boolean)
      .map((token) => {
        const i = token.lastIndexOf(':');
        return { name: i > 0 ? token.slice(0, i) : token, position: i > 0 ? Number.parseInt(token.slice(i + 1), 10) : 0 };
      });
  }
  return { customSets, ...(highlighted ? { highlighted } : {}) };
}

export function customEnzymeSetsXml(settings: Pick<EnzymeSettings, 'customSets' | 'highlighted'>): string {
  const sets = settings.customSets.map((s) => `<CustomEnzymeSet type="${s.saved ? 1 : 2}" name="${escapeXmlAttribute(s.name)}"${s.enzymeNames ? ` enzymeNames="${escapeXmlAttribute(s.enzymeNames.join(' '))}"` : ''}/>`).join('');
  const highlighted = settings.highlighted && settings.highlighted.length > 0 ? `<HighlightedEnzymeSet enzymeNamesWithPositions="${escapeXmlAttribute(settings.highlighted.map((h) => `${h.name}:${h.position}`).join(' '))}"/>` : '';
  const inner = sets + highlighted;
  return `<?xml version="1.0"?>${inner ? `<CustomEnzymeSets>${inner}</CustomEnzymeSets>` : '<CustomEnzymeSets/>'}\n`;
}

/** SnapGene's defaults for a record without settings of its own. */
export function defaultEnzymeSettings(): EnzymeSettings {
  return { setKind: ENZYME_SET_KINDS.unique6, setName: 'Unique 6+ Cutters', minOrfCodons: 75, hidden: [], customSets: [] };
}

// ---------------------------------------------------------------------------
// Site cache (packet 0x03)
// ---------------------------------------------------------------------------

/** The recognition sequences listed in a 0x03 packet (SnapGene's enzyme database at the time of saving). */
export function parseSiteCacheList(payload: Uint8Array, warnings: ParseWarning[]): string[] | undefined {
  if (payload.length < 5 || payload[0] !== 1) {
    warnings.push({ message: 'The enzyme site cache (packet 0x03) has an unexpected header; it is not kept (SnapGene rebuilds it).' });
    return undefined;
  }
  const n = u32be(payload, 1);
  if (5 + n > payload.length) {
    warnings.push({ message: 'The enzyme site cache (packet 0x03) is truncated; it is not kept (SnapGene rebuilds it).' });
    return undefined;
  }
  const list = new TextDecoder().decode(payload.subarray(5, 5 + n));
  const entries = list.split(',').filter(Boolean);
  if (entries.some((e) => !/^[ACGTRYSWKMBDHVN]+$/.test(e))) {
    warnings.push({ message: `The enzyme site cache (packet 0x03) lists something that is not a recognition sequence (${clip(entries.find((e) => !/^[ACGTRYSWKMBDHVN]+$/.test(e)) ?? '')}); it is not kept.` });
    return undefined;
  }
  return entries;
}

/** Start positions (0-based, top strand, ascending) of `pattern` in `seq`, with wrap-around on a circular molecule. */
function sitePositions(seq: string, pattern: string, circular: boolean): number[] {
  const L = seq.length;
  if (L === 0 || pattern.length > L) return [];
  const re = new RegExp(`(?=${iupacToRegexSource(pattern)})`, 'g');
  const text = circular ? seq + seq.slice(0, pattern.length - 1) : seq;
  const out: number[] = [];
  for (const m of text.matchAll(re)) {
    if (m.index !== undefined && m.index < L) out.push(m.index);
  }
  return out;
}

/** Packet 0x03 for `seq`: the cache SnapGene would compute for this version's enzyme list. */
export function encodeSiteCache(list: readonly string[], seq: string, topology: Topology): Uint8Array {
  const text = new TextEncoder().encode(list.join(','));
  const positions = list.map((p) => sitePositions(seq.toUpperCase(), p, topology === 'circular'));
  const total = positions.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(5 + text.length + list.length * 6 + 7 * 4 + total * 2);
  out[0] = 1;
  let o = 0;
  const put32 = (v: number) => {
    out[o++] = (v >>> 24) & 0xff;
    out[o++] = (v >>> 16) & 0xff;
    out[o++] = (v >>> 8) & 0xff;
    out[o++] = v & 0xff;
  };
  o = 1;
  put32(text.length);
  out.set(text, o);
  o += text.length;
  for (const p of positions) put32(p.length);
  for (const p of positions) {
    out[o++] = (p.length >>> 8) & 0xff;
    out[o++] = p.length & 0xff;
  }
  // Seven offsets: the start of the positions block and the end of the groups of recognition sequences
  // of length >= 9, 8, 7, 6, 5 and 4 (the list ends with these groups in that order), each counted
  // from a buffer in which the block is preceded by the bases plus 30 bytes (as SnapGene writes them).
  const blockStart = o + 7 * 4;
  const base = blockStart + seq.length + 30;
  put32(base);
  for (const minLength of [9, 8, 7, 6, 5, 4]) {
    let bytes = 0;
    list.forEach((p, i) => {
      if (p.length >= minLength) bytes += 2 * positions[i].length;
    });
    put32(base + bytes);
  }
  for (const p of positions) {
    for (const pos of p) {
      out[o++] = pos & 0xff;
      out[o++] = (pos >>> 8) & 0xff;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Folding cache (packet 0x22)
// ---------------------------------------------------------------------------

export function parseFoldingCache(payload: Uint8Array, warnings: ParseWarning[]): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(isXz(payload) ? decompressXz(payload) : payload));
  } catch (error) {
    warnings.push({ message: `The secondary-structure cache (packet 0x22) could not be read (${clip(error instanceof Error ? error.message : String(error))}); SnapGene recomputes it.` });
    return undefined;
  }
}

export function encodeFoldingCache(value: unknown): Uint8Array {
  return compressXz(new TextEncoder().encode(JSON.stringify(value)));
}
