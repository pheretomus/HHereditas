/**
 * Core data model shared by every module of HHereditas.
 *
 * COORDINATE CONVENTIONS — every module and every UI component relies on these.
 *
 * 1. Positions are 0-based. A {@link Range} is half-open: [start, end).
 *    Its length is `end - start`.
 *
 * 2. Linear molecules of length L: 0 <= start <= end <= L.
 *
 * 3. Circular molecules of length L: a range that crosses the origin is written
 *    with `end > L`. Example: on a 5000 bp plasmid the 200 bp region made of
 *    bases 4900..4999 followed by 0..99 is `{ start: 4900, end: 5100 }`.
 *    Normalized form: 0 <= start < L and start <= end <= start + L.
 *    The whole circle is `{ start: 0, end: L }` (or any `{ start: s, end: s + L }`).
 *    Use the helpers in `seq/range.ts` instead of doing this arithmetic by hand.
 *
 * 4. A "gap position" (cut site, insertion point, caret) is an integer p in [0, L]
 *    meaning the boundary between base p-1 and base p. On circular molecules
 *    gap positions are taken modulo L (0 and L are the same gap).
 *
 * 5. Strand: 1 = top/forward, -1 = bottom/reverse, 0 = none/unknown.
 *
 * 6. Nucleotide sequences are stored as UPPERCASE IUPAC strings
 *    (A C G T, plus the ambiguity codes R Y S W K M B D H V N). Parsers
 *    upper-case on import. 'U' is converted to 'T' for DNA records.
 *    Protein sequences use the 20 standard one-letter codes plus '*' for stop
 *    and X for unknown.
 */

export type Strand = 1 | -1 | 0;
export type Topology = 'linear' | 'circular';
export type MoleculeType = 'DNA' | 'RNA' | 'protein';

/** Half-open, 0-based interval [start, end). See the coordinate conventions above. */
export interface Range {
  start: number;
  end: number;
}

/** One GenBank-style qualifier, e.g. `/label="AmpR"`. `value` is null for value-less qualifiers like `/pseudo`. */
export interface Qualifier {
  key: string;
  value: string | null;
}

/**
 * An annotated region of a sequence.
 *
 * `segments` lists the pieces of the feature in the order they are joined on the TOP strand
 * (exactly like the ranges inside a GenBank `join(...)` with any outer `complement(...)` removed).
 * The feature's own 5'->3' sequence is therefore:
 *   strand  1 (or 0): concat(top-strand sequence of each segment, in array order)
 *   strand -1:        reverseComplement(concat(top-strand sequence of each segment, in array order))
 * Most features have exactly one segment. Each segment is a valid {@link Range} for the parent
 * sequence (on circular sequences a segment may wrap the origin, i.e. end > length).
 */
export interface Feature {
  /** Unique within its record. Not persisted to GenBank; regenerated on import. */
  id: string;
  /** INSDC feature key: 'CDS', 'promoter', 'rep_origin', 'misc_feature', 'primer_bind', ... */
  type: string;
  /** Display label. Parsers derive it from /label, /gene, /product, /note, ... (see `featureLabel`). */
  name: string;
  strand: Strand;
  segments: Range[];
  /** All qualifiers in file order (including the one the name was derived from). */
  qualifiers: Qualifier[];
  /** Display colour as '#rrggbb'. Undefined means "use the default colour for this feature type". */
  color?: string;
  /** Optional per-direction colour override for the reverse strand (ApE files carry both). */
  reverseColor?: string;
  /**
   * Drawn with an arrow head at both ends (SnapGene's directionality 3). A marker for the eye only: the feature
   * has no strand of its own (`strand` is 0), so nothing is translated or read from it in one direction.
   */
  bidirectional?: boolean;
  /** True if the start / end of the feature is fuzzy in the source file (`<1..`, `..>100`). */
  partialStart?: boolean;
  partialEnd?: boolean;
}

/**
 * An oligonucleotide stored with a sequence document.
 * Binding sites are NOT stored — they are computed (see `primers/binding.ts`), because
 * they change whenever the sequence is edited.
 */
export interface Primer {
  id: string;
  name: string;
  /** 5'->3' oligo sequence, uppercase IUPAC. May contain a 5' tail that does not anneal. */
  sequence: string;
  description?: string;
  /** Not drawn on the maps or the sequence view (SnapGene `visible="0"`). Absent means shown. */
  hidden?: boolean;
  /** Ordered with a 5' phosphate (for ligation after PCR). A note for the order form; nothing else uses it. */
  phosphorylated?: boolean;
  /** When the primer was added, ISO 8601 UTC ("2023-01-22T18:09:42Z"; SnapGene `dateAdded`). Absent = unknown (written as the save time). */
  dateAdded?: string;
}

/** Kind of single-stranded end of a linear double-stranded molecule. */
export type EndKind = 'blunt' | '5prime' | '3prime';

/**
 * One end of a linear double-stranded DNA molecule.
 * `length` is the number of unpaired bases (0 for blunt).
 */
export interface DnaEnd {
  kind: EndKind;
  length: number;
}

/**
 * Single-stranded ends of a linear double-stranded molecule.
 *
 * The record's `seq` always spans the FULL extent of the duplex (union of both strands),
 * written in top-strand orientation. Bases that exist on only one strand are written as
 * their top-strand equivalent (i.e. the complement of a bottom-only base).
 *
 *   left  '5prime' n : the first n bases of `seq` exist only on the TOP strand
 *                      (the top strand's 5' end protrudes).
 *   left  '3prime' n : the first n bases exist only on the BOTTOM strand
 *                      (the bottom strand's 3' end protrudes).
 *   right '5prime' n : the last n bases exist only on the BOTTOM strand
 *                      (the bottom strand's 5' end protrudes).
 *   right '3prime' n : the last n bases exist only on the TOP strand
 *                      (the top strand's 3' end protrudes).
 *
 * Example — EcoRI (G^AATTC) cutting ...xxGAATTCyy... gives a left product ending
 * "...xxGAATT" with right end {kind:'5prime', length:4} and a right product starting
 * "AATTCyy..." with left end {kind:'5prime', length:4}. Two ends are compatible for
 * ligation when they have the same kind and length and identical overhang text
 * (the `length` last bases of the left molecule == the `length` first bases of the right one).
 */
export interface FragmentEnds {
  left: DnaEnd;
  right: DnaEnd;
}

export type SourceFormat = 'genbank' | 'fasta' | 'snapgene' | 'raw' | 'embl' | 'unknown';

export interface RecordMeta {
  /** GenBank ACCESSION / VERSION / KEYWORDS, if any. */
  accession?: string;
  version?: string;
  keywords?: string;
  /** SOURCE line and ORGANISM. */
  source?: string;
  organism?: string;
  /** Date as written in the LOCUS line (e.g. '07-AUG-2008'). */
  date?: string;
  /** GenBank division (e.g. 'SYN', 'BCT'). */
  division?: string;
  /** COMMENT blocks / free-text notes. */
  comments?: string[];
  /**
   * Header lines that the GenBank parser does not model (REFERENCE blocks, DBLINK, ...),
   * kept verbatim so a GenBank -> GenBank round trip is lossless.
   */
  extraHeaderLines?: string[];
  /** Which file format this record was read from. */
  sourceFormat?: SourceFormat;
  /** Free-form extra key/value data from the source file (e.g. SnapGene notes fields). */
  extras?: Record<string, string>;
  /** Literature references as SnapGene stores them (`<Reference>` attributes: authors, title, journal, pubMedID, doi, …). */
  references?: Record<string, string>[];
}

/**
 * A sequence or Sanger trace aligned to a reference DNA record
 * (reconstructed from SnapGene.exe 0x142485905..0x14248e8e6:
 * Packet 0x11 `<AlignableSequences>`, Packet 0x10 embedded sequence/trace,
 * and Packet 0x1B BGZF-compressed BAM alignment).
 */
export interface AlignedSequence {
  /** Unique ID within the document (matches `<Sequence ID="...">` and BAM read_name). */
  id: string;
  /** Display name (`<Sequence name="...">`). */
  name: string;
  /** Original 5'->3' query sequence (uppercase IUPAC). */
  sequence: string;
  /** True if imported from a chromatogram trace (.ab1 / .scf / .ztr, `isTrace="1"`). */
  isTrace?: boolean;
  /** Display order in the "Align with:" list (`sortOrder`). */
  sortOrder: number;
  /** Whether this sequence is checked / visible in the "Align with:" panel (`use="1"` / `use="0"`). */
  visible: boolean;
  /** Trimmed range on the query sequence (0-based half-open; in SnapGene XML 1-based `trimmedRange="a..b"`). */
  trimmedRange?: Range;
  /** True if `trimmedRange` was manually adjusted (`manuallyTrimmed="1"`). */
  manuallyTrimmed?: boolean;
  /** Whether the query aligned to the reference (`true` when `refRange` is valid). */
  aligned: boolean;
  /** 1 = forward strand, -1 = reverse strand (BAM flag 0x10). */
  strand: 1 | -1;
  /** Aligned footprint on the reference sequence (0-based half-open, may wrap origin on circular records). */
  refRange: Range;
  /** Unaligned 5'-most and 3'-most soft-clipped/trimmed tail lengths in bp (drawn as dotted extensions on the map). */
  leftTail: number;
  rightTail: number;
  /** CIGAR string (e.g. `"2S14M1I974M"`) in reference orientation. */
  cigar: string;
  /** 0-based reference positions where a mismatch, insertion, or deletion occurs (for map tick marks and sequence highlighting). */
  mismatches: number[];
  /** Base-by-base aligned string on the reference top strand across `refRange` (length = `refRange.end - refRange.start`, with `'-'` for deletions). */
  alignedBases: string;
  /** Match identity percentage (0..100). */
  identity: number;
  /** Phred quality per base of `sequence` (chromatogram reads). */
  quality?: number[];
  /** Chromatogram of a trace read, in the orientation of `sequence`. */
  trace?: ChromatogramTrace;
  /** Date the read was run (ISO `YYYY-MM-DD`), when the trace file records it. */
  runDate?: string;
}

/** Sanger chromatogram: four signal channels and the peak of every called base. */
export interface ChromatogramTrace {
  /** Signal per sample for A, C, G and T (all the same length). */
  a: number[];
  c: number[];
  g: number[];
  t: number[];
  /** Sample index of the peak of each called base (one per base of the read). */
  peaks: number[];
}

/** One coloured stretch of bases (SnapGene Edit > Color Bases): 0-based half-open; on a circular sequence a stretch across the origin has end > length. */
export interface StrandColorRange {
  start: number;
  end: number;
  /** SnapGene colour name: red, orange, green, blue, "light blue", purple, magenta, brown, gray, black, white (two-tone names such as "blue-black" occur in history colours). */
  color: string;
}

/** Coloured bases per strand (SnapGene packet 0x14 `<StrandColors>`). */
export interface StrandColors {
  top: StrandColorRange[];
  bottom: StrandColorRange[];
}

/**
 * SnapGene cloning history (packets 0x07 and 0x0B): how this molecule was made. The tree's root
 * describes this document; a node's children are the inputs of the operation that produced it.
 * Every ancestor molecule is embedded as a {@link HistoryNodeFile}.
 */
export interface SnapGeneHistory {
  root: HistoryNode;
  /** Embedded ancestor molecules, in file order (the root is this record itself and has none). */
  files: HistoryNodeFile[];
}

/** One molecule in the history tree (`<Node>` of the HistoryTree XML). */
export interface HistoryNode {
  id: number;
  /** File name of the molecule (`name`). */
  name: string;
  /** `type` ("DNA"); absent in some old files. */
  type?: string;
  seqLength: number;
  /** `strandedness`; absent in some old files. */
  strandedness?: 'double' | 'single';
  circular: boolean;
  /** How this molecule was made from its children: insert, remove, replace, flip, amplifyFragment, insertFragments, …; "invalid" marks a starting molecule with no recorded origin. */
  operation: string;
  /** Other `<Node>` attributes as written (resurrectable, hideHistory, useCustomMapLabel, customMapLabel, upstream/downstream stickiness and modification). */
  attributes: Record<string, string>;
  /** `<Features>` of the molecule as recorded in the history. */
  features?: Feature[];
  /** What SnapGene stored about those features beyond the Feature fields (see SnapGeneDetails). */
  featureDetails?: SnapGeneDetails;
  /** `<HistoryColors>`: coloured bases of the input and of the product of the operation. */
  historyColors?: Array<{ type: string; colors: StrandColors }>;
  /** `<InputSummary>` elements (one per input): attributes manipulation, val1, val2, name1, name2, siteCount1, …. */
  inputSummaries?: Record<string, string>[];
  /** `<RegeneratedSite>` elements (restriction cloning): attributes name, pos, siteCount. */
  regeneratedSites?: Record<string, string>[];
  /** `<Oligo>` elements (PCR): attributes name, sequence, description. */
  oligos?: Record<string, string>[];
  /** `<Parameter>` elements: attributes name, val. */
  parameters?: Record<string, string>[];
  /** `<Primers>` used by the operation: `<HybridizationParams>` attributes and the primers with their binding sites. */
  primers?: HistoryPrimers;
  children: HistoryNode[];
}

export interface HistoryPrimers {
  hybridizationParams?: Record<string, string>;
  primers: HistoryPrimer[];
}

/** A primer recorded in the history tree, with the binding sites SnapGene computed (`<BindingSite>` with `<Component>` parts). */
export interface HistoryPrimer {
  attributes: Record<string, string>;
  bindingSites: Array<{ attributes: Record<string, string>; components: Record<string, string>[] }>;
}

/** SnapGene's compressed DNA block (see io/snapgene-compressed-dna.ts): runs of packed bases and marked ranges. */
export interface CompressedDna {
  flags: number;
  /** Runs of bases: kind 1 (A/C/G/T), 2 (other IUPAC), 3 (N). */
  runs: Array<{ kind: number; length: number; bases: string }>;
  /** Stretches of lowercase bases, 0-based inclusive. */
  ranges: Array<{ first: number; last: number }>;
}

/** An embedded ancestor molecule (packet 0x0B). */
export interface HistoryNodeFile {
  id: number;
  /**
   * Where the bases come from: stored in the node ("explicit", packet 0x01), or derived from the
   * child molecule by the recorded edit ("manipulation", packet 0x1D: `undo` turns the child's
   * bases into this molecule's, `redo` the reverse).
   */
  bases: { kind: 'explicit'; dna?: CompressedDna } | { kind: 'manipulation'; manipulation: HistoryManipulation };
  /** Bases an INSERT action refers to by ID (`<Residues type="EXTERNAL" ID="…"/>`), stored in the node's external-residue store (packet 0x1F). */
  externalResidues?: Array<{ id: number; dna: CompressedDna }>;
  /** The ancestor molecule: its bases, annotations, reads, colours and settings. */
  record: SeqRecord;
}

/** The edit between an ancestor and its child (`<Manipulation>`). */
export interface HistoryManipulation {
  /** `<AdditionalSequenceProperties>` children of the manipulation, by element name. */
  properties: Record<string, string>;
  redo: ManipulationAction[];
  undo: ManipulationAction[];
}

/** `<Action>`: INSERT (position, residues), REMOVE (range), FLIP, PROPERTIES (properties), … Positions and ranges are 0-based, ranges inclusive, as in the file. */
export interface ManipulationAction {
  type: string;
  position?: number;
  range?: { first: number; last: number };
  properties?: string;
  residues?: Record<string, string>;
}

/** Per-document enzyme settings as SnapGene stores them (Enzymes menu; packets 0x0D, 0x0E, 0x1C; see io/snapgene-enzymes.ts). */
export interface EnzymeSettings {
  /** Kind of the enzyme set shown: 3 "Unique 6+ Cutters", 6 a saved custom set, 7 "Unsaved Enzyme Set", 13 "Golden Gate Enzymes". */
  setKind: number;
  /** Name of that set. */
  setName: string;
  /** Minimum ORF length in codons (SnapGene's default 75). */
  minOrfCodons: number;
  /** Enzymes hidden one by one. */
  hidden: string[];
  /** Custom enzyme sets stored in the document (at most one seen per file). */
  customSets: Array<{ saved: boolean; name: string; enzymeNames?: string[] }>;
  /** Sites highlighted on the map, with their cut positions. */
  highlighted?: Array<{ name: string; position: number }>;
  /** The 345-byte settings block as read, for the display defaults it holds beside the fields above. */
  block?: Uint8Array;
}

/**
 * What SnapGene stored about the features, primers and notes beyond what the record's own fields
 * hold (io/snapgene-features.ts, snapgene-primers.ts, snapgene-notes.ts): computed display
 * attributes, binding sites, rich-text values, element IDs. Kept by feature and primer id so a
 * save writes them back as SnapGene wrote them; a feature or primer made in HHereditas has none
 * (SnapGene computes what it needs).
 */
export interface SnapGeneDetails {
  /** `<Features nextValidID>` and `<Primers nextValidID>`. */
  nextFeatureId?: number;
  nextPrimerId?: number;
  features: Record<string, SnapGeneFeatureDetails>;
  primers: Record<string, SnapGenePrimerDetails>;
  /** The description and comments as rich text (HTML), when SnapGene stored markup in them. */
  richDescription?: string;
  richComments?: string[];
  /** `<HybridizationParams>` attributes of the primers packet, as written. */
  hybridizationParams?: Record<string, string>;
}

export interface SnapGeneFeatureDetails {
  /** `recentID`. */
  id: number;
  /** The name as rich text, when it carries markup. */
  richName?: string;
  /** Attributes SnapGene computes or keeps for its display (translationMW, cleavageArrows, maxRunOn, maxFusedRunOn, detectionMode, hitsStopCodon, consecutiveNumberingStartsFrom, swappedSegmentNumbering, allowSegmentOverlaps, readingFrame, consecutiveTranslationNumbering, visible), as written. */
  attributes: Record<string, string>;
  /** The reader added a /label qualifier equal to the name (SnapGene stored none). */
  labelAdded?: boolean;
  /** Per stored `<Segment>` (in file order), whether it carried translated="1" (a CDS segment of a history node may not). */
  translatedSegments?: boolean[];
  /** Qualifier values whose stored form differs from the record's plain value: the `<V>` text as written (rich text, translation with "," and "*"), `predef`, and other attributes (href, title). */
  values?: Array<{ key: string; value: string; text?: string; predef?: string; attributes?: Record<string, string> }>;
}

export interface SnapGenePrimerDetails {
  /** `recentID`. */
  id: number;
  /** The sequence as written (SnapGene keeps the user's case; lowercase marks a non-annealing tail). */
  sequence?: string;
  /** The description as written (rich text), when it is not the plain description. */
  description?: string;
  /** `<BindingSite>` elements SnapGene computed, with their `<Component>` parts, as written. */
  bindingSites?: Array<{ attributes: Record<string, string>; components: Record<string, string>[] }>;
}

/** A sequence document: the central object the application edits and displays. */
export interface SeqRecord {
  /** Unique id for the open document (not persisted to GenBank). */
  id: string;
  /** Short name (GenBank LOCUS name, FASTA id, or file name). */
  name: string;
  /** One-line description (GenBank DEFINITION, FASTA description). */
  description: string;
  /** Nucleotide (or protein) sequence; see conventions at the top of this file. */
  seq: string;
  topology: Topology;
  molecule: MoleculeType;
  features: Feature[];
  primers: Primer[];
  /** Sequences or Sanger traces aligned to this reference molecule (`Align with:` panel & Packet 0x10/0x11/0x1B). */
  alignedSequences?: AlignedSequence[];
  /** Single-stranded ends; only meaningful for linear double-stranded DNA. Absent = both blunt. */
  ends?: FragmentEnds;
  /** Bases the user coloured in the sequence view (SnapGene packet 0x14). Absent = none. */
  strandColors?: StrandColors;
  /** Terms searched in this document's Find bar, oldest first (SnapGene packet 0x23). Absent = none. */
  searchHistory?: string[];
  /** Cloning history with the embedded ancestor molecules (SnapGene packets 0x07/0x0B). Absent = none. */
  history?: SnapGeneHistory;
  /** Enzyme set shown, hidden enzymes, custom sets (SnapGene packets 0x0D/0x0E/0x1C). Absent = SnapGene's defaults. */
  enzymeSettings?: EnzymeSettings;
  /** Recognition sequences of the enzyme database of the SnapGene version that saved the file (packet 0x03); the site positions are recomputed on save. */
  siteCacheList?: string[];
  /** SnapGene's secondary-structure prediction of a single-stranded molecule (packet 0x22), as parsed JSON. */
  foldingCache?: unknown;
  /** What SnapGene stored about features, primers and notes beyond the record's own fields. */
  snapgeneDetails?: SnapGeneDetails;
  meta: RecordMeta;
}

// ---------------------------------------------------------------------------
// Analysis results shared between the engine and the UI
// ---------------------------------------------------------------------------

/** A pair of cut positions produced by one cleavage event of a restriction enzyme. */
export interface CutPair {
  /** Gap position (see conventions) of the cut on the top strand, normalized into [0, L) for circular, [0, L] for linear. */
  top: number;
  /** Gap position of the cut on the bottom strand, expressed in TOP-strand coordinates, same normalization. */
  bottom: number;
}

/** One occurrence of an enzyme recognition sequence in a molecule. */
export interface EnzymeSite {
  enzyme: string;
  /** The recognition sequence's footprint on the molecule (may wrap the origin on circular molecules). */
  range: Range;
  /** 1 if the recognition sequence reads 5'->3' on the top strand, -1 if it was found on the bottom strand. */
  strand: 1 | -1;
  /**
   * Cleavage events for this occurrence (usually exactly one; two for enzymes such as BaeI that cut
   * on both sides of their site). Cuts that would fall outside a linear molecule are omitted, so this
   * can be empty: the site is recognised but not cleaved.
   */
  cuts: CutPair[];
}

/** Where (part of) a primer anneals to a template. */
export interface PrimerBindingSite {
  primerId: string;
  /** 1 = primer anneals to the bottom strand and extends rightwards (forward primer); -1 = reverse primer. */
  strand: 1 | -1;
  /** Region of the template (top-strand coordinates) covered by the annealing part of the primer. */
  range: Range;
  /** Number of primer bases (counted from the 3' end) that anneal, i.e. range length. */
  annealedLength: number;
  /** Number of mismatches inside the annealed region. */
  mismatches: number;
  /** Length of the 5' tail that does not anneal (primer.sequence.length - annealedLength). */
  tailLength: number;
  /** Melting temperature (°C) of the annealed part, if computed. */
  tm?: number;
}

/** An open reading frame. */
export interface Orf {
  /** Region from first base of start codon to last base of stop codon (inclusive), top-strand coordinates. */
  range: Range;
  strand: 1 | -1;
  /** Reading frame 0, 1 or 2 relative to the start of the sequence (for strand -1: relative to the end). */
  frame: 0 | 1 | 2;
  /** Length in amino acids, excluding the stop codon. */
  aaLength: number;
  /** True if the ORF ends with a stop codon (false when it runs off the end of a linear sequence). */
  hasStop: boolean;
}

/** One hit of a sequence search. */
export interface SearchHit {
  range: Range;
  strand: 1 | -1;
  mismatches: number;
}
