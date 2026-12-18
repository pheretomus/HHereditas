/**
 * ZTR chromatogram writer (io_lib ZTR 1.2), the form SnapGene embeds a Sanger read in a `.dna`
 * file (packet 0x10 -> 0x12). Chunks are zlib-compressed (format byte 2), as in the files SnapGene
 * writes; `chromatogram.ts` reads them back. Layout of the raw chunk bodies, as in the
 * files SnapGene writes and io_lib's ztr.h:
 *
 *   SMP4  [0][0] then 16-bit big-endian samples: all of A, then C, then G, then T
 *   BASE  [0] then the called bases (ASCII)
 *   BPOS  [0][0 0 0] then one 32-bit big-endian sample index per base (the peak)
 *   CNF4  [0] then the Phred quality of each called base, then the three other qualities per base
 *   TEXT  [0] then "key\0value\0" pairs (RUND = run date "YYYYMMDD.HHMMSS")
 *   CLIP  [0] then 32-bit big-endian left and right clip positions
 */
import type { ChromatogramTrace } from '../types';
import { ztrDeltaEncode, ztrFollowEncode, ztrRleEncode, ztrToEightEncode, ztrZlibEncode } from './ztr-codec';

const ZTR_MAGIC = [0xae, 0x5a, 0x54, 0x52, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02];

export interface ZtrInput {
  bases: string;
  quality?: readonly number[];
  trace?: ChromatogramTrace;
  /** ISO `YYYY-MM-DD`. */
  runDate?: string;
  /** Clip positions written to the CLIP chunk (0-based base indices: first kept base, first clipped base at the end). */
  clip?: { left: number; right: number };
}

/** A chunk with its body already encoded (`body[0]` is the format byte). */
function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + 4 + 4 + body.length);
  for (let i = 0; i < 4; i++) out[i] = type.charCodeAt(i);
  // meta-data length 0, then data length
  out[8] = (body.length >>> 24) & 0xff;
  out[9] = (body.length >>> 16) & 0xff;
  out[10] = (body.length >>> 8) & 0xff;
  out[11] = body.length & 0xff;
  out.set(body, 12);
  return out;
}

function u32(out: Uint8Array, o: number, v: number): void {
  out[o] = (v >>> 24) & 0xff;
  out[o + 1] = (v >>> 16) & 0xff;
  out[o + 2] = (v >>> 8) & 0xff;
  out[o + 3] = v & 0xff;
}

/** Encode a read as a ZTR file. The trace is written only when it has samples and one peak per base. */
export function encodeZtr(read: ZtrInput): Uint8Array {
  const n = read.bases.length;
  const chunks: Uint8Array[] = [];
  const trace = read.trace && read.trace.a.length > 0 && read.trace.peaks.length === n ? read.trace : undefined;
  if (trace) {
    const samples = trace.a.length;
    const body = new Uint8Array(2 + 2 * 4 * samples);
    let o = 2;
    for (const channel of [trace.a, trace.c, trace.g, trace.t]) {
      for (let i = 0; i < samples; i++) {
        const v = Math.max(0, Math.min(0xffff, Math.round(channel[i] ?? 0)));
        body[o++] = v >>> 8;
        body[o++] = v & 0xff;
      }
    }
    chunks.push(chunk('SMP4', ztrZlibEncode(ztrRleEncode(ztrFollowEncode(ztrToEightEncode(ztrDeltaEncode(body, 2, 3), 2))))));
  }
  const base = new Uint8Array(1 + n);
  for (let i = 0; i < n; i++) base[1 + i] = read.bases.charCodeAt(i) & 0x7f;
  chunks.push(chunk('BASE', ztrZlibEncode(base)));
  if (trace) {
    const body = new Uint8Array(4 + 4 * n);
    for (let i = 0; i < n; i++) u32(body, 4 + 4 * i, Math.max(0, trace.peaks[i] | 0));
    chunks.push(chunk('BPOS', ztrZlibEncode(ztrToEightEncode(ztrDeltaEncode(body, 4, 1), 4))));
  }
  if (read.quality && read.quality.length === n) {
    const body = new Uint8Array(1 + 4 * n);
    for (let i = 0; i < n; i++) body[1 + i] = Math.max(0, Math.min(127, read.quality[i] | 0));
    chunks.push(chunk('CNF4', ztrZlibEncode(ztrRleEncode(ztrDeltaEncode(body, 1, 1)))));
  }
  if (read.runDate) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(read.runDate);
    if (m) {
      const text = `RUND\0${m[1]}${m[2]}${m[3]}.000000\0`;
      const body = new Uint8Array(1 + text.length);
      for (let i = 0; i < text.length; i++) body[1 + i] = text.charCodeAt(i);
      chunks.push(chunk('TEXT', ztrZlibEncode(body)));
    }
  }
  const clip = new Uint8Array(9);
  u32(clip, 1, Math.max(0, read.clip?.left ?? 0));
  u32(clip, 5, Math.max(0, read.clip?.right ?? n));
  chunks.push(chunk('CLIP', clip));
  const total = ZTR_MAGIC.length + chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  out.set(ZTR_MAGIC, 0);
  let o = ZTR_MAGIC.length;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}
