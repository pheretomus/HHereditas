/**
 * SnapGene's compressed DNA block: packet 0x01 of a history node, and the packet inside the node's
 * external-residue store (packet 0x1F, referenced by `<Residues type="EXTERNAL" ID="…"/>`).
 * Reconstructed from SnapGene.exe (decoder 0x1422dc570, encoder 0x1422db6e0; disassembly) and
 * checked against every sample file:
 *
 *   uint32 BE length        bases in the molecule (all runs together)
 *   uint8  flags            as in packet 0x00: 1 circular, 2 double-stranded, 4 Dam, 8 Dcm, 16 EcoKI
 *   uint32 BE runCount
 *   uint32 BE rangeCount
 *   runCount × { uint8 kind; uint32 BE runLength; data }
 *       kind 1: A, C, G, T two bits each, G=0 A=1 T=2 C=3, four per byte from the most
 *               significant bits (ceil(runLength / 4) bytes);
 *       kind 2: IUPAC bases four bits each, code = index in "GATCNBDHKMRSVWY", two per byte
 *               (ceil(runLength / 2) bytes);
 *       other:  a run of N, no data.
 *       In both packings the bases of a final partial byte sit in its least significant bits.
 *   rangeCount × { uint32 BE first; uint32 BE last }   0-based inclusive stretches of LOWERCASE
 *               bases (SnapGene keeps the user's case; everything else is uppercase)
 */

export interface CompressedDnaRun {
  kind: number;
  length: number;
  /** Bases of the run (uppercase); a run of an unknown kind reads as N. */
  bases: string;
}

export interface CompressedDna {
  flags: number;
  runs: CompressedDnaRun[];
  ranges: Array<{ first: number; last: number }>;
}

const PACKED_BASES = 'GATC';
const PACK_CODE: Record<string, number> = { G: 0, A: 1, T: 2, C: 3 };
const IUPAC_PACKED = 'GATCNBDHKMRSVWY';
const IUPAC_CODE: Record<string, number> = Object.fromEntries([...IUPAC_PACKED].map((c, i) => [c, i]));

function u32be(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function putU32(b: Uint8Array, o: number, v: number): void {
  b[o] = (v >>> 24) & 0xff;
  b[o + 1] = (v >>> 16) & 0xff;
  b[o + 2] = (v >>> 8) & 0xff;
  b[o + 3] = v & 0xff;
}

/** Bit shift of base `i` of `n` within its byte (`bits` per base): from the top of each byte, a final partial byte filled from the bottom. */
function shiftOf(i: number, n: number, bits: 2 | 4): number {
  const perByte = 8 / bits;
  const rest = n % perByte;
  const slot = i % perByte;
  const lastByte = Math.floor(i / perByte) === Math.floor(n / perByte);
  return rest !== 0 && lastByte ? bits * (rest - 1 - slot) : 8 - bits * (slot + 1);
}

function unpack(data: Uint8Array, n: number, bits: 2 | 4): string {
  const alphabet = bits === 2 ? PACKED_BASES : IUPAC_PACKED;
  const mask = bits === 2 ? 3 : 15;
  const perByte = 8 / bits;
  const parts: string[] = [];
  let s = '';
  for (let i = 0; i < n; i++) {
    s += alphabet[(data[Math.floor(i / perByte)] >> shiftOf(i, n, bits)) & mask];
    if (s.length === 8192) {
      parts.push(s);
      s = '';
    }
  }
  parts.push(s);
  return parts.join('');
}

function runBytes(kind: number, length: number): number {
  return kind === 1 ? Math.ceil(length / 4) : kind === 2 ? Math.ceil(length / 2) : 0;
}

/** Decode a block; null when it is truncated or inconsistent. `end` (exclusive) defaults to the payload's end. */
export function decodeCompressedDna(payload: Uint8Array, start = 0, end = payload.length): CompressedDna | null {
  if (end - start < 13) return null;
  const length = u32be(payload, start);
  const flags = payload[start + 4];
  const runCount = u32be(payload, start + 5);
  const rangeCount = u32be(payload, start + 9);
  let o = start + 13;
  const runs: CompressedDnaRun[] = [];
  let total = 0;
  for (let r = 0; r < runCount; r++) {
    if (o + 5 > end) return null;
    const kind = payload[o];
    const runLength = u32be(payload, o + 1);
    o += 5;
    const bytes = runBytes(kind, runLength);
    if (o + bytes > end) return null;
    const bases = kind === 1 ? unpack(payload.subarray(o, o + bytes), runLength, 2) : kind === 2 ? unpack(payload.subarray(o, o + bytes), runLength, 4) : 'N'.repeat(runLength);
    runs.push({ kind, length: runLength, bases });
    o += bytes;
    total += runLength;
  }
  if (total !== length) return null;
  const ranges: CompressedDna['ranges'] = [];
  for (let i = 0; i < rangeCount; i++) {
    if (o + 8 > end) return null;
    ranges.push({ first: u32be(payload, o), last: u32be(payload, o + 4) });
    o += 8;
  }
  return { flags, runs, ranges };
}

/** The bases of a block, in order, uppercase. */
export function compressedDnaBases(dna: CompressedDna): string {
  return dna.runs.map((r) => r.bases).join('');
}

export function encodedCompressedDnaLength(dna: CompressedDna): number {
  let n = 13;
  for (const r of dna.runs) n += 5 + runBytes(r.kind, r.length);
  return n + 8 * dna.ranges.length;
}

/** Encode a block (bases other than G, A, T and C in a kind-1 run are packed as G). */
export function encodeCompressedDna(dna: CompressedDna): Uint8Array {
  const out = new Uint8Array(encodedCompressedDnaLength(dna));
  const total = dna.runs.reduce((n, r) => n + r.length, 0);
  putU32(out, 0, total);
  out[4] = dna.flags;
  putU32(out, 5, dna.runs.length);
  putU32(out, 9, dna.ranges.length);
  let o = 13;
  for (const r of dna.runs) {
    out[o] = r.kind;
    putU32(out, o + 1, r.length);
    o += 5;
    if (r.kind === 1) {
      for (let i = 0; i < r.length; i++) out[o + (i >> 2)] |= (PACK_CODE[r.bases[i]] ?? 0) << shiftOf(i, r.length, 2);
    } else if (r.kind === 2) {
      for (let i = 0; i < r.length; i++) out[o + (i >> 1)] |= (IUPAC_CODE[r.bases[i]] ?? 4) << shiftOf(i, r.length, 4);
    }
    o += runBytes(r.kind, r.length);
  }
  for (const g of dna.ranges) {
    putU32(out, o, g.first);
    putU32(out, o + 4, g.last);
    o += 8;
  }
  return out;
}

/** A block for `seq` (uppercase IUPAC): kind-1 runs of A/C/G/T, kind-3 runs of N, kind-2 runs of other IUPAC letters; no lowercase ranges. */
export function compressedDnaOf(seq: string, flags: number): CompressedDna {
  const runs: CompressedDnaRun[] = [];
  const kindOf = (c: string) => (PACK_CODE[c] !== undefined ? 1 : c === 'N' ? 3 : 2);
  let start = 0;
  for (let i = 1; i <= seq.length; i++) {
    if (i === seq.length || kindOf(seq[i]) !== kindOf(seq[start])) {
      runs.push({ kind: kindOf(seq[start]), length: i - start, bases: seq.slice(start, i) });
      start = i;
    }
  }
  return { flags, runs, ranges: [] };
}

/**
 * The external-residue store of a history node (packet 0x1F): entries
 * `{ uint32 BE id; uint8 1; uint32 BE byteLength; compressed DNA block }`.
 */
export function decodeExternalResidues(payload: Uint8Array): Array<{ id: number; dna: CompressedDna }> | null {
  const out: Array<{ id: number; dna: CompressedDna }> = [];
  let o = 0;
  while (o < payload.length) {
    if (o + 9 > payload.length) return null;
    const id = u32be(payload, o);
    const byteLength = u32be(payload, o + 5);
    if (payload[o + 4] !== 1 || o + 9 + byteLength > payload.length) return null;
    const dna = decodeCompressedDna(payload, o + 9, o + 9 + byteLength);
    if (!dna) return null;
    out.push({ id, dna });
    o += 9 + byteLength;
  }
  return out;
}

export function encodeExternalResidues(entries: ReadonlyArray<{ id: number; dna: CompressedDna }>): Uint8Array {
  const blocks = entries.map((e) => encodeCompressedDna(e.dna));
  const out = new Uint8Array(blocks.reduce((n, b) => n + 9 + b.length, 0));
  let o = 0;
  entries.forEach((e, i) => {
    putU32(out, o, e.id);
    out[o + 4] = 1;
    putU32(out, o + 5, blocks[i].length);
    out.set(blocks[i], o + 9);
    o += 9 + blocks[i].length;
  });
  return out;
}
