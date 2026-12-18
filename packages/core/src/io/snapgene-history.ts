/**
 * SnapGene cloning history: the history tree (packet 0x07) and the embedded ancestor molecules
 * (packets 0x0B). Reconstructed from SnapGene's own files (sampleData of SnapGene 8.2 and user
 * files, export version 15):
 *
 *  - Packet 0x07: `<HistoryTree>` XML, xz-compressed (plain XML in files of old SnapGene versions).
 *    `<Node>` elements nest: the outer node is the product, its child nodes the inputs of the
 *    operation. Node attributes: name type seqLen strandedness ID circular [upstreamStickiness
 *    downstreamStickiness] [upstreamModification downstreamModification] [useCustomMapLabel
 *    customMapLabel] [resurrectable] operation [hideHistory]. Children, in this order: Features,
 *    Primers (HybridizationParams + Primer/BindingSite/Component), Oligo*, Parameter*,
 *    RegeneratedSite*, HistoryColors (StrandColors type="Input"|"Product"), InputSummary*, Node*.
 *  - Packet 0x0B: `[uint32 BE node ID]` then nested packets:
 *      0x1D  xz(`<Manipulation>` XML): the edit between this molecule and the product that
 *            contains it (`<Redo>` turns this molecule into the product, `<Undo>` the reverse), with
 *            the molecule's `<AdditionalSequenceProperties>`; or
 *      0x01  the molecule's bases as a compressed DNA block (see snapgene-compressed-dna.ts);
 *      0x1F  the external-residue store: bases that an INSERT action of the manipulation refers to
 *            by ID (`<Residues type="EXTERNAL" length="…" ID="…"/>`), as compressed DNA blocks;
 *      0x1E  xz(nested packets): the molecule's annotations - the same packets as a document's
 *            (0x10, 0x11, 0x1B, 0x08, 0x0A, 0x05, 0x06, 0x14, 0x0E, 0x1C). Old files store these
 *            packets directly after 0x01, uncompressed.
 *
 * Manipulation actions (0-based positions; ranges inclusive at both ends, as written):
 *   INSERT position="p" + <Residues type="GENERIC" residues="…"/> or <Residues type="EXTERNAL"
 *   length="n" ID="i"/> (bases in the store), REMOVE range="a-b", FLIP, PROPERTIES
 *   properties="<DNA flags byte>".
 */
import type { CompressedDna, Feature, HistoryManipulation, HistoryNode, HistoryNodeFile, HistoryPrimer, ManipulationAction, SeqRecord, SnapGeneDetails, SnapGeneHistory, StrandColors, Topology } from '../types';
import { reverseComplement } from '../seq/alphabet';
import type { ParseWarning } from './types';
import { SnapGenePacketType, encodePackets, encodeUtf8, readPackets, type SnapGenePacket } from './snapgene-binary';
import { buildFeaturesXml, parseFeatures } from './snapgene-features';
import { childElements, escapeXmlAttribute, parseXml, type XmlElement } from './snapgene-markup';
import { clip } from './snapgene-messages';
import { buildRecordPackets, readRecordPackets } from './snapgene-record';
import { DnaFlag, SnapGeneExtraKey, parseDnaPacket } from './snapgene-sequence';
import { parseStrandColorsElement, strandColorsXml } from './snapgene-strand-colors';
import { compressXz, decompressXz, isXz } from './xz';
import { compressedDnaBases, compressedDnaOf, decodeCompressedDna, decodeExternalResidues, encodeCompressedDna, encodeExternalResidues } from './snapgene-compressed-dna';

const NODE_PACKET_MANIPULATION = 0x1d;
const NODE_PACKET_ANNOTATIONS = 0x1e;
const NODE_PACKET_EXTERNAL_RESIDUES = 0x1f;

function u32be(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

// ---------------------------------------------------------------------------
// History tree XML
// ---------------------------------------------------------------------------

const NODE_CORE_ATTRIBUTES = new Set(['name', 'type', 'seqLen', 'strandedness', 'ID', 'circular', 'operation']);
/** Optional node attributes in SnapGene's order (between `circular` and `operation`, `hideHistory` after it). */
const NODE_OPTIONAL_BEFORE = ['upstreamStickiness', 'downstreamStickiness', 'upstreamModification', 'downstreamModification', 'useCustomMapLabel', 'customMapLabel', 'resurrectable'];
const NODE_OPTIONAL_AFTER = ['hideHistory'];

function attributesOf(el: XmlElement): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of el.attributes) out[k] = v;
  return out;
}

function parseHistoryNode(el: XmlElement, warnings: ParseWarning[]): HistoryNode {
  const a = el.attributes;
  const seqLength = Number.parseInt(a.get('seqLen') ?? '0', 10);
  const circular = a.get('circular') === '1';
  const node: HistoryNode = {
    id: Number.parseInt(a.get('ID') ?? '0', 10),
    name: a.get('name') ?? '',
    seqLength: Number.isFinite(seqLength) ? seqLength : 0,
    circular,
    operation: a.get('operation') ?? 'invalid',
    attributes: {},
    children: [],
  };
  if (a.has('type')) node.type = a.get('type');
  const strandedness = a.get('strandedness');
  if (strandedness === 'double' || strandedness === 'single') node.strandedness = strandedness;
  for (const [k, v] of a) if (!NODE_CORE_ATTRIBUTES.has(k)) node.attributes[k] = v;
  const topology: Topology = circular ? 'circular' : 'linear';
  for (const child of el.children) {
    switch (child.name) {
      case 'Features': {
        const details: SnapGeneDetails = { features: {}, primers: {} };
        node.features = parseFeatures(child, node.seqLength, topology, warnings, details);
        node.featureDetails = details;
        break;
      }
      case 'Primers': {
        const primers: HistoryPrimer[] = [];
        let hybridizationParams: Record<string, string> | undefined;
        for (const p of child.children) {
          if (p.name === 'HybridizationParams') hybridizationParams = attributesOf(p);
          else if (p.name === 'Primer') {
            primers.push({
              attributes: attributesOf(p),
              bindingSites: childElements(p, 'BindingSite').map((b) => ({ attributes: attributesOf(b), components: childElements(b, 'Component').map(attributesOf) })),
            });
          }
        }
        node.primers = { ...(hybridizationParams ? { hybridizationParams } : {}), primers };
        break;
      }
      case 'Oligo':
        (node.oligos ??= []).push(attributesOf(child));
        break;
      case 'Parameter':
        (node.parameters ??= []).push(attributesOf(child));
        break;
      case 'RegeneratedSite':
        (node.regeneratedSites ??= []).push(attributesOf(child));
        break;
      case 'HistoryColors':
        node.historyColors = childElements(child, 'StrandColors').map((sc) => ({
          type: sc.attributes.get('type') ?? '',
          colors: parseStrandColorsElement(sc, node.seqLength, `History colours of ${node.name}`, warnings, false),
        }));
        break;
      case 'InputSummary':
        (node.inputSummaries ??= []).push(attributesOf(child));
        break;
      case 'Node':
        node.children.push(parseHistoryNode(child, warnings));
        break;
      default:
        warnings.push({ message: `History node "${clip(node.name)}": unexpected <${clip(child.name)}> element; it was not kept.` });
    }
  }
  return node;
}

function attr(name: string, value: string | undefined): string {
  return value === undefined ? '' : ` ${name}="${escapeXmlAttribute(value)}"`;
}

function attrsXml(attributes: Readonly<Record<string, string>>): string {
  return Object.entries(attributes)
    .map(([k, v]) => attr(k, v))
    .join('');
}

function stripXmlDeclaration(xml: string | undefined): string {
  return (xml ?? '').replace(/^\s*<\?xml[^>]*\?>\s*/, '').replace(/\s+$/, '');
}

function historyNodeXml(node: HistoryNode, warnings: ParseWarning[], changedText: string[]): string {
  const extra = { ...node.attributes };
  const take = (k: string) => {
    const v = extra[k];
    delete extra[k];
    return v;
  };
  let open = `<Node${attr('name', node.name)}${attr('type', node.type)} seqLen="${node.seqLength}"${attr('strandedness', node.strandedness)} ID="${node.id}" circular="${node.circular ? 1 : 0}"`;
  for (const k of NODE_OPTIONAL_BEFORE) open += attr(k, take(k));
  const after = NODE_OPTIONAL_AFTER.map((k) => [k, take(k)] as const);
  open += attrsXml(extra); // anything else SnapGene may add, before the operation
  open += attr('operation', node.operation);
  for (const [k, v] of after) open += attr(k, v);
  const topology: Topology = node.circular ? 'circular' : 'linear';
  const parts: string[] = [];
  if (node.features) {
    // the tree's features carry no recentID and the element no nextValidID
    const xml = stripXmlDeclaration(buildFeaturesXml(node.features, node.seqLength, topology, warnings, changedText, node.featureDetails));
    parts.push(xml.replace(/^<Features[^>]*>/, '<Features>').replace(/<Feature recentID="\d+" /g, '<Feature ') || '<Features/>');
  }
  if (node.primers) {
    let inner = node.primers.hybridizationParams ? `<HybridizationParams${attrsXml(node.primers.hybridizationParams)}/>` : '';
    for (const p of node.primers.primers) {
      const sites = p.bindingSites.map((b) => `<BindingSite${attrsXml(b.attributes)}>${b.components.map((c) => `<Component${attrsXml(c)}/>`).join('')}</BindingSite>`).join('');
      inner += sites ? `<Primer${attrsXml(p.attributes)}>${sites}</Primer>` : `<Primer${attrsXml(p.attributes)}/>`;
    }
    parts.push(`<Primers>${inner}</Primers>`);
  }
  for (const o of node.oligos ?? []) parts.push(`<Oligo${attrsXml(o)}/>`);
  for (const p of node.parameters ?? []) parts.push(`<Parameter${attrsXml(p)}/>`);
  for (const r of node.regeneratedSites ?? []) parts.push(`<RegeneratedSite${attrsXml(r)}/>`);
  if (node.historyColors) {
    parts.push(`<HistoryColors>${node.historyColors.map((h) => strandColorsXml(h.colors, node.seqLength, warnings, attr('type', h.type), false)).join('')}</HistoryColors>`);
  }
  for (const s of node.inputSummaries ?? []) parts.push(`<InputSummary${attrsXml(s)}/>`);
  for (const c of node.children) parts.push(historyNodeXml(c, warnings, changedText));
  return parts.length > 0 ? `${open}>${parts.join('')}</Node>` : `${open}/>`;
}

/** The `<HistoryTree>` XML document of `history`. */
export function historyTreeXml(root: HistoryNode, warnings: ParseWarning[], changedText: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?><HistoryTree>${historyNodeXml(root, warnings, changedText)}</HistoryTree>\n`;
}

// ---------------------------------------------------------------------------
// Manipulation XML (packet 0x1D)
// ---------------------------------------------------------------------------

function parseActions(parent: XmlElement | undefined): ManipulationAction[] {
  if (!parent) return [];
  const out: ManipulationAction[] = [];
  for (const el of childElements(parent, 'Action')) {
    const action: ManipulationAction = { type: el.attributes.get('type') ?? '' };
    const position = el.attributes.get('position');
    if (position !== undefined) action.position = Number.parseInt(position, 10);
    const range = el.attributes.get('range');
    const m = range ? /^(\d+)-(\d+)$/.exec(range) : null;
    if (m) action.range = { first: Number.parseInt(m[1], 10), last: Number.parseInt(m[2], 10) };
    const properties = el.attributes.get('properties');
    if (properties !== undefined) action.properties = properties;
    const residues = childElements(el, 'Residues')[0];
    if (residues) action.residues = attributesOf(residues);
    out.push(action);
  }
  return out;
}

export function parseManipulationXml(root: XmlElement): HistoryManipulation {
  const properties: Record<string, string> = {};
  const props = childElements(root, 'AdditionalSequenceProperties')[0];
  if (props) for (const el of props.children) properties[el.name] = el.text;
  return {
    properties,
    redo: parseActions(childElements(root, 'Redo')[0]),
    undo: parseActions(childElements(root, 'Undo')[0]),
  };
}

function actionsXml(name: string, actions: readonly ManipulationAction[]): string {
  if (actions.length === 0) return '';
  const inner = actions
    .map((a) => {
      let open = `<Action${attr('type', a.type)}`;
      if (a.position !== undefined) open += ` position="${a.position}"`;
      if (a.range) open += ` range="${a.range.first}-${a.range.last}"`;
      if (a.properties !== undefined) open += attr('properties', a.properties);
      return a.residues ? `${open}><Residues${attrsXml(a.residues)}/></Action>` : `${open}/>`;
    })
    .join('');
  return `<${name}>${inner}</${name}>`;
}

export function manipulationXml(m: HistoryManipulation): string {
  const props = Object.entries(m.properties)
    .map(([k, v]) => `<${k}>${escapeXmlAttribute(v)}</${k}>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><Manipulation><AdditionalSequenceProperties>${props}</AdditionalSequenceProperties>${actionsXml('Redo', m.redo)}${actionsXml('Undo', m.undo)}</Manipulation>\n`;
}

/**
 * Apply manipulation actions to bases (0-based positions, inclusive ranges). Returns null when an
 * action cannot be applied (a Residues reference without bases, a position past the end).
 */
export function applyManipulationActions(seq: string, actions: readonly ManipulationAction[], external: ReadonlyArray<{ id: number; dna: CompressedDna }> = []): { seq: string; flags?: number } | null {
  let s = seq;
  let flags: number | undefined;
  for (const a of actions) {
    switch (a.type) {
      case 'INSERT': {
        let residues = a.residues?.residues;
        if (residues === undefined && a.residues?.type === 'EXTERNAL') {
          const entry = external.find((e) => String(e.id) === a.residues?.ID);
          if (entry) residues = compressedDnaBases(entry.dna);
        }
        if (residues === undefined || a.position === undefined || a.position < 0 || a.position > s.length) return null;
        s = s.slice(0, a.position) + residues.toUpperCase() + s.slice(a.position);
        break;
      }
      case 'REMOVE': {
        if (!a.range || a.range.first < 0 || a.range.last < a.range.first || a.range.last >= s.length) return null;
        s = s.slice(0, a.range.first) + s.slice(a.range.last + 1);
        break;
      }
      case 'FLIP':
        s = reverseComplement(s);
        break;
      case 'PROPERTIES':
        if (a.properties !== undefined) flags = Number.parseInt(a.properties, 10);
        break;
      default:
        return null;
    }
  }
  return flags === undefined ? { seq: s } : { seq: s, flags };
}

// ---------------------------------------------------------------------------
// Reading the packets of a file
// ---------------------------------------------------------------------------

interface RawNode {
  id: number;
  packets: SnapGenePacket[];
  offset: number;
}

function parseNodeFile(raw: RawNode, warnings: ParseWarning[]): { file: HistoryNodeFile; annotations: SnapGenePacket[]; explicit?: { seq: string; flags: number } } | null {
  const who = `history node ${raw.id} (packet 0x0b at offset ${raw.offset})`;
  let manipulation: HistoryManipulation | undefined;
  let explicit: { seq: string; flags: number; dna?: CompressedDna } | undefined;
  let externalResidues: Array<{ id: number; dna: CompressedDna }> | undefined;
  let annotations: SnapGenePacket[] = [];
  for (const p of raw.packets) {
    if (p.type === NODE_PACKET_MANIPULATION) {
      try {
        const xml = new TextDecoder().decode(isXz(p.payload) ? decompressXz(p.payload) : p.payload);
        const parsed = parseXml(xml);
        if (!parsed.ok || parsed.root.name !== 'Manipulation') throw new Error(parsed.ok ? `unexpected <${parsed.root.name}>` : parsed.error);
        manipulation = parseManipulationXml(parsed.root);
      } catch (error) {
        warnings.push({ message: `${who}: its edit record could not be read (${clip(error instanceof Error ? error.message : String(error))}); the node was skipped.` });
        return null;
      }
    } else if (p.type === SnapGenePacketType.CompressedDna) {
      const decoded = decodeCompressedDna(p.payload);
      if (!decoded) {
        warnings.push({ message: `${who}: its compressed DNA packet is damaged; the node was skipped.` });
        return null;
      }
      explicit = { seq: compressedDnaBases(decoded), flags: decoded.flags, dna: decoded };
    } else if (p.type === SnapGenePacketType.Dna) {
      const decoded = parseDnaPacket(p.payload, warnings);
      if (decoded) explicit = { seq: decoded.seq, flags: p.payload[0] };
    } else if (p.type === NODE_PACKET_EXTERNAL_RESIDUES) {
      const store = decodeExternalResidues(p.payload);
      if (store) externalResidues = store;
      else warnings.push({ message: `${who}: its external-residue store (packet 0x1f) is damaged; it was not kept.` });
    } else if (p.type === NODE_PACKET_ANNOTATIONS) {
      try {
        const scan = readPackets(isXz(p.payload) ? decompressXz(p.payload) : p.payload);
        for (const w of scan.warnings) warnings.push({ message: `${who}: ${w.message}` });
        annotations = annotations.concat(scan.packets);
      } catch (error) {
        warnings.push({ message: `${who}: its annotations could not be decompressed (${clip(error instanceof Error ? error.message : String(error))}); they were not kept.` });
      }
    } else {
      annotations.push(p); // old files: the annotation packets follow the DNA directly
    }
  }
  if (!manipulation && !explicit) {
    warnings.push({ message: `${who}: neither bases nor an edit record; the node was skipped.` });
    return null;
  }
  const placeholder: SeqRecord = { id: '', name: '', description: '', seq: '', topology: 'linear', molecule: 'DNA', features: [], primers: [], meta: {} };
  const file: HistoryNodeFile = {
    id: raw.id,
    bases: manipulation ? { kind: 'manipulation', manipulation } : { kind: 'explicit', ...(explicit?.dna ? { dna: explicit.dna } : {}) },
    ...(externalResidues ? { externalResidues } : {}),
    record: placeholder,
  };
  return { file, annotations, ...(explicit ? { explicit } : {}) };
}

function flagsOf(record: SeqRecord): number {
  let flags = record.topology === 'circular' ? DnaFlag.Circular : 0;
  if (record.meta.extras?.[SnapGeneExtraKey.Strandedness] !== 'single') flags |= DnaFlag.DoubleStranded;
  return flags;
}

function extrasFromFlags(flags: number): Record<string, string> {
  return {
    [SnapGeneExtraKey.Strandedness]: flags & DnaFlag.DoubleStranded ? 'double' : 'single',
    [SnapGeneExtraKey.DamMethylated]: flags & DnaFlag.Dam ? '1' : '0',
    [SnapGeneExtraKey.DcmMethylated]: flags & DnaFlag.Dcm ? '1' : '0',
    [SnapGeneExtraKey.EcoKIMethylated]: flags & DnaFlag.EcoKI ? '1' : '0',
  };
}

/**
 * Read the history packets (0x07, 0x0B) of a file into the record's `history`. `record` is the
 * document itself (the root of the tree): the bases of ancestors stored as edits are derived from
 * it. Returns undefined when the file has no history tree.
 */
export function parseHistoryPackets(packets: readonly SnapGenePacket[], record: SeqRecord, warnings: ParseWarning[]): SnapGeneHistory | undefined {
  const treePacket = packets.find((p) => p.type === SnapGenePacketType.History);
  if (!treePacket) return undefined;
  let root: HistoryNode;
  try {
    const xml = new TextDecoder().decode(isXz(treePacket.payload) ? decompressXz(treePacket.payload) : treePacket.payload);
    const parsed = parseXml(xml);
    if (!parsed.ok) throw new Error(parsed.error);
    if (parsed.root.name !== 'HistoryTree') throw new Error(`unexpected <${parsed.root.name}>`);
    const rootEl = childElements(parsed.root, 'Node')[0];
    if (!rootEl) throw new Error('no <Node>');
    root = parseHistoryNode(rootEl, warnings);
  } catch (error) {
    warnings.push({ message: `The cloning history of the SnapGene file could not be read (packet 0x07 at offset ${treePacket.offset}: ${clip(error instanceof Error ? error.message : String(error))}); it was not imported.` });
    return undefined;
  }

  // the embedded molecules
  const parsedNodes = new Map<number, ReturnType<typeof parseNodeFile>>();
  const order: number[] = [];
  for (const p of packets) {
    if (p.type !== SnapGenePacketType.HistoryNode) continue;
    if (p.payload.length < 4) {
      warnings.push({ message: `History node packet 0x0b at offset ${p.offset} is too short; skipped.` });
      continue;
    }
    const id = u32be(p.payload, 0);
    const scan = readPackets(p.payload.subarray(4));
    for (const w of scan.warnings) warnings.push({ message: `history node ${id}: ${w.message}` });
    const parsed = parseNodeFile({ id, packets: scan.packets, offset: p.offset }, warnings);
    if (parsed) {
      parsedNodes.set(id, parsed);
      order.push(id);
    }
  }

  // Bases: explicit, or derived from the product (the node that contains this one in the tree).
  const files: HistoryNodeFile[] = [];
  const seqOf = new Map<number, { seq: string; flags: number }>();
  seqOf.set(root.id, { seq: record.seq, flags: flagsOf(record) });
  const visit = (node: HistoryNode) => {
    const product = seqOf.get(node.id);
    for (const child of node.children) {
      const parsed = parsedNodes.get(child.id);
      let bases: { seq: string; flags: number } | undefined;
      if (parsed?.explicit) {
        bases = parsed.explicit;
      } else if (parsed?.file.bases.kind === 'manipulation') {
        const applied = product ? applyManipulationActions(product.seq, parsed.file.bases.manipulation.undo, parsed.file.externalResidues) : null;
        if (applied) bases = { seq: applied.seq, flags: applied.flags ?? (child.circular ? DnaFlag.Circular : 0) | (child.strandedness === 'single' ? 0 : DnaFlag.DoubleStranded) };
        else warnings.push({ message: `History node "${clip(child.name)}" (ID ${child.id}): its bases could not be derived from its product; the node keeps no bases.` });
      }
      if (bases && bases.seq.length !== child.seqLength) {
        warnings.push({ message: `History node "${clip(child.name)}" (ID ${child.id}): ${bases.seq.length} bases where the history tree says ${child.seqLength}.` });
      }
      if (bases) seqOf.set(child.id, bases);
      visit(child);
    }
  };
  visit(root);

  for (const id of order) {
    const parsed = parsedNodes.get(id)!;
    const node = findNode(root, id);
    const bases = seqOf.get(id) ?? { seq: '', flags: 0 };
    const topology: Topology = bases.flags & DnaFlag.Circular ? 'circular' : 'linear';
    parsed.file.record = readRecordPackets(parsed.annotations, { seq: bases.seq, topology, extras: extrasFromFlags(bases.flags) }, { name: node?.name ?? `History node ${id}`, history: false }, warnings);
    files.push(parsed.file);
  }
  return { root, files };
}

function findNode(node: HistoryNode, id: number): HistoryNode | undefined {
  if (node.id === id) return node;
  for (const c of node.children) {
    const f = findNode(c, id);
    if (f) return f;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** The history packets of `record`: one 0x0B per embedded molecule and the 0x07 tree. */
export function buildHistoryPackets(record: SeqRecord, now: Date, warnings: ParseWarning[], changedText: string[]): { files: Array<{ type: number; payload: Uint8Array }>; tree: { type: number; payload: Uint8Array } | undefined } {
  const history = record.history;
  if (!history) return { files: [], tree: undefined };
  const files = history.files.map((file) => {
    const inner: Array<{ type: number; payload: Uint8Array }> = [];
    if (file.bases.kind === 'manipulation') {
      inner.push({ type: NODE_PACKET_MANIPULATION, payload: compressXz(encodeUtf8(manipulationXml(file.bases.manipulation))) });
    } else {
      const dna = file.bases.dna && compressedDnaBases(file.bases.dna) === file.record.seq ? file.bases.dna : compressedDnaOf(file.record.seq, flagsOf(file.record));
      if (/[^GATCN]/.test(file.record.seq)) warnings.push({ message: `History node "${clip(file.record.name)}" (ID ${file.id}): bases other than G, A, T and C are stored as G in SnapGene's compressed form.` });
      inner.push({ type: SnapGenePacketType.CompressedDna, payload: encodeCompressedDna(dna) });
    }
    if (file.externalResidues) inner.push({ type: NODE_PACKET_EXTERNAL_RESIDUES, payload: encodeExternalResidues(file.externalResidues) });
    const annotations = buildRecordPackets(file.record, { now, history: false, changedText, keepLastModified: true }, warnings);
    inner.push({ type: NODE_PACKET_ANNOTATIONS, payload: compressXz(encodePackets(annotations)) });
    const body = encodePackets(inner);
    const payload = new Uint8Array(4 + body.length);
    payload[0] = (file.id >>> 24) & 0xff;
    payload[1] = (file.id >>> 16) & 0xff;
    payload[2] = (file.id >>> 8) & 0xff;
    payload[3] = file.id & 0xff;
    payload.set(body, 4);
    return { type: SnapGenePacketType.HistoryNode, payload };
  });
  const tree = { type: SnapGenePacketType.History, payload: compressXz(encodeUtf8(historyTreeXml(history.root, warnings, changedText))) };
  return { files, tree };
}

export type { Feature, StrandColors };
