/**
 * The annotation packets of one SnapGene molecule, read into and written from a {@link SeqRecord}:
 * features (0x0A), primers (0x05), notes (0x06), sequence properties (0x08), aligned reads (0x10,
 * 0x11, 0x1B), base colours (0x14), search history (0x23), cloning history (0x07, 0x0B), enzyme
 * settings (0x0E, 0x1C). The same packets describe the document itself (top level of a `.dna`
 * file, after the cookie and the DNA packet) and every ancestor molecule embedded in the history
 * (packet 0x0B, inside its 0x1E stream), so both go through these two functions.
 */
import type { EnzymeSettings, SeqRecord, SnapGeneDetails, StrandColors, Topology } from '../types';
import { makeRecord } from '../seq/features';
import type { ParseWarning } from './types';
import { SnapGenePacketType, decodeUtf8WithReplacements, encodeUtf8, type SnapGenePacket } from './snapgene-binary';
import { buildFeaturesXml, parseFeatures } from './snapgene-features';
import { parseXml, type XmlElement } from './snapgene-markup';
import { clip } from './snapgene-messages';
import { buildNotesXml, parseNotes } from './snapgene-notes';
import { buildPrimersXml, parsePrimers } from './snapgene-primers';
import { buildSequencePropertiesXml, parseSequenceProperties, type SequenceProperties } from './snapgene-sequence';
import { buildAlignedSequencePackets, parseSnapGeneAlignments } from './snapgene-alignments';
import { encodeAlignmentPacket } from './bam';
import { isEmptyStrandColors, parseStrandColorsElement, strandColorsXml } from './snapgene-strand-colors';
import { encodeSearchHistoryPacket, parseSearchHistoryPacket } from './snapgene-search-history';
import { buildHistoryPackets, parseHistoryPackets } from './snapgene-history';
import {
  customEnzymeSetsXml,
  defaultEnzymeSettings,
  encodeEnzymeSettingsBlock,
  encodeFoldingCache,
  encodeSiteCache,
  enzymeVisibilitiesXml,
  parseCustomEnzymeSets,
  parseEnzymeSettingsBlock,
  parseEnzymeVisibilities,
  parseFoldingCache,
  parseSiteCacheList,
} from './snapgene-enzymes';

const MAX_PARSER_ERROR_LENGTH = 200;

export function hex(n: number): string {
  return `0x${n.toString(16).padStart(2, '0')}`;
}

/**
 * Decode (UTF-8) and parse an XML packet, checking its root element. Failures, and bytes that are
 * not valid UTF-8 (replaced by U+FFFD), become warnings.
 */
export function readXmlPacket(packet: SnapGenePacket, rootName: string, what: string, warnings: ParseWarning[]): XmlElement | undefined {
  const where = `packet ${hex(packet.type)} at offset ${packet.offset}`;
  const { text, replacements } = decodeUtf8WithReplacements(packet.payload);
  if (replacements > 0) {
    warnings.push({ message: `The ${what} packet (${where}) is not valid UTF-8: ${replacements} invalid byte sequence(s) were replaced by U+FFFD.` });
  }
  const parsed = parseXml(text);
  if (!parsed.ok) {
    warnings.push({ message: `Could not read the ${what} of the SnapGene file (${where}: ${clip(parsed.error, MAX_PARSER_ERROR_LENGTH)}); they were not imported.` });
    return undefined;
  }
  if (parsed.root.name !== rootName) {
    warnings.push({ message: `Unexpected <${clip(parsed.root.name)}> element in the ${what} ${where} (expected <${rootName}>); not imported.` });
    return undefined;
  }
  return parsed.root;
}

/** The bases of the molecule whose annotation packets are read. */
export interface RecordBases {
  seq: string;
  topology: Topology;
  /** Strandedness and methylation from the DNA packet's flags (`meta.extras` keys). */
  extras: Record<string, string>;
}

export interface ReadRecordOptions {
  /** Record name (SnapGene files store none; the document is named after its file, an ancestor after its history node). */
  name: string;
  description?: string;
  /** Read the cloning history packets (top level only: an ancestor's history is its own file's). */
  history: boolean;
}

/** Read the annotation packets of one molecule into a record. */
export function readRecordPackets(packets: readonly SnapGenePacket[], bases: RecordBases, options: ReadRecordOptions, warnings: ParseWarning[]): SeqRecord {
  const seqLength = bases.seq.length;
  // Results are appended one by one (never `push(...list)`: a spread passes one argument per
  // element, and JavaScript engines cap the argument count - at 65 536 in JavaScriptCore).
  const features: SeqRecord['features'] = [];
  const primers: SeqRecord['primers'] = [];
  const notesRoots: XmlElement[] = [];
  const alignableRoots: XmlElement[] = [];
  let properties: SequenceProperties | undefined;
  let strandColors: StrandColors | undefined;
  let searchHistory: string[] | undefined;
  const details: SnapGeneDetails = { features: {}, primers: {} };
  let enzymeSettings: EnzymeSettings | undefined;
  const enzyme = () => (enzymeSettings ??= defaultEnzymeSettings());
  let hasEnzymePackets = false;
  let siteCacheList: string[] | undefined;
  let foldingCache: unknown;
  for (const packet of packets) {
    if (packet.type === SnapGenePacketType.Features) {
      const root = readXmlPacket(packet, 'Features', 'features', warnings);
      if (root !== undefined) for (const feature of parseFeatures(root, seqLength, bases.topology, warnings, details)) features.push(feature);
    } else if (packet.type === SnapGenePacketType.Primers) {
      const root = readXmlPacket(packet, 'Primers', 'primers', warnings);
      if (root !== undefined) for (const primer of parsePrimers(root, warnings, details)) primers.push(primer);
    } else if (packet.type === SnapGenePacketType.Notes) {
      const root = readXmlPacket(packet, 'Notes', 'notes', warnings);
      if (root !== undefined) notesRoots.push(root);
    } else if (packet.type === SnapGenePacketType.SequenceProperties) {
      const root = readXmlPacket(packet, 'AdditionalSequenceProperties', 'sequence properties', warnings);
      if (root !== undefined) properties = parseSequenceProperties(root, seqLength, bases.topology, warnings);
    } else if (packet.type === SnapGenePacketType.AlignableSequences) {
      const root = readXmlPacket(packet, 'AlignableSequences', 'alignable sequences', warnings);
      if (root !== undefined) alignableRoots.push(root);
    } else if (packet.type === SnapGenePacketType.StrandColors) {
      const root = readXmlPacket(packet, 'StrandColors', 'base colours', warnings);
      if (root !== undefined) strandColors = parseStrandColorsElement(root, seqLength, 'Base colours', warnings);
    } else if (packet.type === SnapGenePacketType.SearchHistory) {
      searchHistory = parseSearchHistoryPacket(packet.payload, warnings);
    } else if (packet.type === SnapGenePacketType.EnzymeVisibilities) {
      const root = readXmlPacket(packet, 'EnzymeVisibilities', 'enzyme visibilities', warnings);
      if (root !== undefined) {
        hasEnzymePackets = true;
        enzyme().hidden = parseEnzymeVisibilities(root);
      }
    } else if (packet.type === SnapGenePacketType.CustomEnzymeSets) {
      const root = readXmlPacket(packet, 'CustomEnzymeSets', 'custom enzyme sets', warnings);
      if (root !== undefined) {
        hasEnzymePackets = true;
        Object.assign(enzyme(), parseCustomEnzymeSets(root));
      }
    } else if (packet.type === SnapGenePacketType.EnzymeSettings) {
      const block = parseEnzymeSettingsBlock(packet.payload, warnings);
      if (block) {
        hasEnzymePackets = true;
        Object.assign(enzyme(), block);
      }
    } else if (packet.type === SnapGenePacketType.SiteCache) {
      siteCacheList = parseSiteCacheList(packet.payload, warnings);
    } else if (packet.type === SnapGenePacketType.FoldingCache) {
      foldingCache = parseFoldingCache(packet.payload, warnings);
    }
  }

  const alignedSequences = parseSnapGeneAlignments(packets, alignableRoots, bases.seq, bases.topology);
  const notes = parseNotes(notesRoots);
  if (notes.richDescription !== undefined) details.richDescription = notes.richDescription;
  if (notes.richComments) details.richComments = notes.richComments;
  const meta = {
    ...notes.meta,
    sourceFormat: 'snapgene' as const,
    extras: { ...notes.extras, ...bases.extras, ...(properties?.extras ?? {}) },
  };
  const record = makeRecord({
    name: options.name,
    description: options.description ?? notes.description,
    seq: bases.seq,
    topology: bases.topology,
    molecule: 'DNA',
    features,
    primers,
    ...(alignedSequences.length > 0 ? { alignedSequences } : {}),
    ...(properties?.ends !== undefined ? { ends: properties.ends } : {}),
    ...(strandColors ? { strandColors } : {}),
    ...(searchHistory ? { searchHistory } : {}),
    ...(hasEnzymePackets && enzymeSettings ? { enzymeSettings } : {}),
    ...(siteCacheList ? { siteCacheList } : {}),
    ...(foldingCache !== undefined ? { foldingCache } : {}),
    snapgeneDetails: details,
    meta,
  });
  if (options.history) {
    const history = parseHistoryPackets(packets, record, warnings);
    if (history) record.history = history;
  }
  return record;
}

export interface BuildRecordOptions {
  now: Date;
  /** Write the cloning history (top level only). */
  history: boolean;
  /** Keep the stored LastModified instead of `now` (history ancestors, which are not being saved). */
  keepLastModified?: boolean;
  /** Text fields that will not read back as written, collected for one warning (see writeSnapGeneWithWarnings). */
  changedText: string[];
}

/**
 * The annotation packets of `record`, in the order SnapGene writes them (TALED fixture, SnapGene
 * 8): site cache, history nodes, reads, history tree, aligned sequences, alignment, properties,
 * features, primers, notes, enzyme settings, search history, base colours, folding cache, custom
 * enzyme sets, enzyme visibilities. A history ancestor (`history: false`) has no site cache and no
 * settings block of its own.
 */
export function buildRecordPackets(record: SeqRecord, options: BuildRecordOptions, warnings: ParseWarning[]): Array<{ type: number; payload: Uint8Array }> {
  const seqLength = record.seq.length;
  const text = (xml: string) => encodeUtf8(xml);
  const propertiesXml = buildSequencePropertiesXml(record, warnings, options.changedText);
  const featuresXml = buildFeaturesXml(record.features, seqLength, record.topology, warnings, options.changedText, record.snapgeneDetails);
  const primersXml = buildPrimersXml(record.primers, options.now, warnings, options.changedText, { keepTimestamps: options.keepLastModified === true, details: record.snapgeneDetails });
  const notesXml = buildNotesXml(record, options.now, warnings, options.changedText, { keepLastModified: options.keepLastModified === true });
  const history = options.history && record.history ? buildHistoryPackets(record, options.now, warnings, options.changedText) : { files: [], tree: undefined };
  const enzymes = record.enzymeSettings ?? defaultEnzymeSettings();
  return [
    ...(options.history && record.siteCacheList ? [{ type: SnapGenePacketType.SiteCache, payload: encodeSiteCache(record.siteCacheList, record.seq, record.topology) }] : []),
    ...history.files,
    ...buildAlignedSequencePackets(record.alignedSequences),
    ...(history.tree ? [history.tree] : []),
    ...(record.alignedSequences && record.alignedSequences.length > 0 ? [{ type: SnapGenePacketType.Alignment, payload: encodeAlignmentPacket(record.alignedSequences, seqLength) }] : []),
    { type: SnapGenePacketType.SequenceProperties, payload: text(propertiesXml) },
    ...(featuresXml !== undefined ? [{ type: SnapGenePacketType.Features, payload: text(featuresXml) }] : []),
    { type: SnapGenePacketType.Primers, payload: text(primersXml) },
    { type: SnapGenePacketType.Notes, payload: text(notesXml) },
    ...(options.history ? [{ type: SnapGenePacketType.EnzymeSettings, payload: encodeEnzymeSettingsBlock(enzymes, record.topology) }] : []),
    ...(record.searchHistory !== undefined ? [{ type: SnapGenePacketType.SearchHistory, payload: encodeSearchHistoryPacket(record.searchHistory) }] : []),
    ...(!isEmptyStrandColors(record.strandColors) ? [{ type: SnapGenePacketType.StrandColors, payload: text(strandColorsXml(record.strandColors!, seqLength, warnings)) }] : []),
    ...(record.foldingCache !== undefined ? [{ type: SnapGenePacketType.FoldingCache, payload: encodeFoldingCache(record.foldingCache) }] : []),
    { type: SnapGenePacketType.CustomEnzymeSets, payload: text(customEnzymeSetsXml(enzymes)) },
    { type: SnapGenePacketType.EnzymeVisibilities, payload: text(enzymeVisibilitiesXml(enzymes.hidden)) },
  ];
}
