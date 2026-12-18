/**
 * BAM writer for SnapGene's alignment packet (0x1B): a BGZF stream (gzip members with the BC
 * extra field, DEFLATE blocks) holding a BAM file with one reference
 * named "reference" and one record per read, as SnapGene writes it (header text
 * "@HD\tVN:1.6\tSO::unsorted\n", MAPQ 255, qualities 0xFF = missing, no tags). Read back by
 * `parseBamBytes` / `decompressBgzf` in snapgene-alignments.ts.
 */
import type { AlignedSequence } from '../types';
import { reverseComplement } from '../seq/alphabet';
import { crc32 } from './xz';
import { deflateRaw } from './deflate';

const BAM_CIGAR_OPS = 'MIDNSHP=X';
const BAM_SEQ_CHARS = '=ACMGRSVTWYHKDBN';
const BGZF_BLOCK = 0xff00; // uncompressed bytes per member (< 64 KiB with the stored-block overhead)

class ByteWriter {
  private parts: Uint8Array[] = [];
  private size = 0;
  push(b: Uint8Array): void {
    this.parts.push(b);
    this.size += b.length;
  }
  i32(v: number): void {
    this.push(Uint8Array.from([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]));
  }
  u16(v: number): void {
    this.push(Uint8Array.from([v & 0xff, (v >>> 8) & 0xff]));
  }
  u8(v: number): void {
    this.push(Uint8Array.from([v & 0xff]));
  }
  text(s: string): void {
    this.push(new TextEncoder().encode(s));
  }
  get length(): number {
    return this.size;
  }
  bytes(): Uint8Array {
    const out = new Uint8Array(this.size);
    let o = 0;
    for (const p of this.parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }
}

/** SAM/BAM bin of a 0-based half-open region (reg2bin of the SAM specification). */
function reg2bin(beg: number, endExclusive: number): number {
  const end = endExclusive - 1;
  if (beg >> 14 === end >> 14) return ((1 << 15) - 1) / 7 + (beg >> 14);
  if (beg >> 17 === end >> 17) return ((1 << 12) - 1) / 7 + (beg >> 17);
  if (beg >> 20 === end >> 20) return ((1 << 9) - 1) / 7 + (beg >> 20);
  if (beg >> 23 === end >> 23) return ((1 << 6) - 1) / 7 + (beg >> 23);
  if (beg >> 26 === end >> 26) return ((1 << 3) - 1) / 7 + (beg >> 26);
  return 0;
}

/** One BGZF member holding `data` (DEFLATE-compressed). */
function bgzfMember(data: Uint8Array): Uint8Array {
  const compressed = data.length === 0 ? Uint8Array.from([0x03, 0x00]) : deflateRaw(data);
  const bsize = 18 + compressed.length + 8 - 1; // total member size - 1
  const w = new ByteWriter();
  w.push(Uint8Array.from([0x1f, 0x8b, 0x08, 0x04, 0, 0, 0, 0, 0, 0xff, 6, 0, 0x42, 0x43, 2, 0, bsize & 0xff, bsize >>> 8]));
  w.push(compressed);
  w.i32(crc32(data));
  w.i32(data.length);
  return w.bytes();
}

/** Compress `data` as BGZF (members of at most 65 280 bytes of input, then the empty EOF member). */
export function encodeBgzf(data: Uint8Array): Uint8Array {
  const w = new ByteWriter();
  for (let off = 0; off < data.length; off += BGZF_BLOCK) w.push(bgzfMember(data.subarray(off, Math.min(data.length, off + BGZF_BLOCK))));
  w.push(bgzfMember(new Uint8Array(0)));
  return w.bytes();
}

function cigarOps(cigar: string): Array<{ op: number; len: number }> {
  const out: Array<{ op: number; len: number }> = [];
  for (const m of cigar.matchAll(/(\d+)([MIDNSHP=X])/g)) out.push({ len: Number(m[1]), op: BAM_CIGAR_OPS.indexOf(m[2]) });
  return out;
}

/**
 * The BAM file (uncompressed) of the aligned reads of a molecule of `refLength` bases. A read's
 * BAM name is its `id` (what `<AlignableSequences>` calls `ID`). Unaligned reads are written
 * with flag 4 and no position, as SnapGene does for reads that did not match.
 */
export function encodeBam(reads: readonly AlignedSequence[], refLength: number): Uint8Array {
  const w = new ByteWriter();
  w.text('BAM\u0001');
  const headerText = '@HD\tVN:1.6\tSO::unsorted\n';
  w.i32(headerText.length);
  w.text(headerText);
  w.i32(1);
  w.i32('reference'.length + 1);
  w.text('reference\u0000');
  w.i32(refLength);
  for (const read of reads) {
    const aligned = read.aligned && read.refRange.end > read.refRange.start;
    const ops = aligned ? cigarOps(read.cigar) : [];
    const seq = aligned && read.strand === -1 ? reverseComplement(read.sequence) : read.sequence;
    const name = `${read.id}\u0000`;
    const rec = new ByteWriter();
    rec.i32(aligned ? 0 : -1);
    rec.i32(aligned ? read.refRange.start : -1);
    rec.u8(name.length);
    rec.u8(255);
    rec.u16(aligned ? reg2bin(read.refRange.start, read.refRange.end) : 4680);
    rec.u16(ops.length);
    rec.u16((aligned ? 0 : 4) | (aligned && read.strand === -1 ? 16 : 0));
    rec.i32(seq.length);
    rec.i32(0);
    rec.i32(0);
    rec.i32(0);
    rec.text(name);
    for (const { op, len } of ops) rec.i32(((len << 4) | op) >>> 0);
    const packed = new Uint8Array((seq.length + 1) >> 1);
    for (let i = 0; i < seq.length; i++) {
      const code = Math.max(0, BAM_SEQ_CHARS.indexOf(seq[i]));
      packed[i >> 1] |= (i & 1) === 0 ? code << 4 : code;
    }
    rec.push(packed);
    rec.push(new Uint8Array(seq.length).fill(0xff));
    const body = rec.bytes();
    w.i32(body.length);
    w.push(body);
  }
  return w.bytes();
}

/** Packet 0x1B: the BAM of `reads`, BGZF-compressed. */
export function encodeAlignmentPacket(reads: readonly AlignedSequence[], refLength: number): Uint8Array {
  return encodeBgzf(encodeBam(reads, refLength));
}
