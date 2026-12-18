/**
 * ZTR chunk compression (io_lib's ZTR 1.2 formats), the encoding side of `chromatogram.ts`:
 * delta (formats 64/65/66: 8/16/32-bit values become differences from a 1st/2nd/3rd-order
 * prediction), 16-to-8 and 32-to-8 (70/71: small values in one byte, others escaped with 0x80),
 * follow1 (72: each byte as the difference from the byte that most often follows its predecessor),
 * run-length (1: runs as guard, count, value) and zlib (2: `[2][uint32 LE raw length][zlib]`).
 * Each stage encodes the whole body it is given, format byte included (the decoder of a stage
 * yields the next stage's body, whose first byte is its format).
 * SnapGene writes SMP4 as delta16(3) > 16to8 > follow1 > rle > zlib, BPOS as delta32(1) > 32to8 >
 * zlib, CNF4 as delta8(1) > rle > zlib, BASE and TEXT as zlib, CLIP raw.
 */
import { zlibCompress } from './deflate';

export function ztrDeltaEncode(raw: Uint8Array, width: 1 | 2 | 4, level: 1 | 2 | 3): Uint8Array {
  const header = width === 4 ? 4 : 2;
  const data = raw;
  const count = Math.floor(data.length / width);
  const out = new Uint8Array(header + count * width);
  out[0] = width === 1 ? 64 : width === 2 ? 65 : 66;
  out[1] = level;
  const m = 2 ** (8 * width);
  let p1 = 0;
  let p2 = 0;
  let p3 = 0;
  for (let i = 0; i < count; i++) {
    let v = 0;
    for (let k = 0; k < width; k++) v = v * 256 + data[i * width + k];
    const pred = level === 1 ? p1 : level === 2 ? 2 * p1 - p2 : 3 * p1 - 3 * p2 + p3;
    const d = (((v - pred) % m) + m) % m;
    for (let k = width - 1, t = d; k >= 0; k--, t = Math.floor(t / 256)) out[header + i * width + k] = t % 256;
    p3 = p2;
    p2 = p1;
    p1 = v;
  }
  return out;
}

/** Format 70 (16-bit) / 71 (32-bit): values in -127..127 as one byte, others as 0x80 and the big-endian value. */
export function ztrToEightEncode(input: Uint8Array, width: 2 | 4): Uint8Array {
  const out: number[] = [width === 2 ? 70 : 71];
  const count = Math.floor(input.length / width);
  for (let i = 0; i < count; i++) {
    const o = i * width;
    let v = 0;
    for (let k = 0; k < width; k++) v = v * 256 + input[o + k];
    const signed = width === 2 ? (v >= 0x8000 ? v - 0x10000 : v) : v | 0;
    if (signed >= -127 && signed <= 127) out.push(signed & 0xff);
    else {
      out.push(0x80);
      for (let k = 0; k < width; k++) out.push(input[o + k]);
    }
  }
  return Uint8Array.from(out);
}

/** Format 72: each byte as the difference from the byte that most often follows its predecessor. */
export function ztrFollowEncode(input: Uint8Array): Uint8Array {
  const data = input;
  const counts = new Uint32Array(256 * 256);
  for (let i = 1; i < data.length; i++) counts[data[i - 1] * 256 + data[i]]++;
  const next = new Uint8Array(256);
  for (let a = 0; a < 256; a++) {
    let best = 0;
    for (let b = 1; b < 256; b++) if (counts[a * 256 + b] > counts[a * 256 + best]) best = b;
    next[a] = best;
  }
  const out = new Uint8Array(1 + 256 + data.length);
  out[0] = 72;
  out.set(next, 1);
  if (data.length > 0) out[257] = data[0];
  for (let i = 1; i < data.length; i++) out[257 + i] = (next[data[i - 1]] - data[i]) & 0xff;
  return out;
}

/** Format 1: `[1][uint32 LE length][guard]`, then bytes, with runs as guard, count, value and a literal guard as guard, 0. */
export function ztrRleEncode(input: Uint8Array): Uint8Array {
  const data = input;
  const freq = new Uint32Array(256);
  for (const b of data) freq[b]++;
  let guard = 0;
  for (let b = 1; b < 256; b++) if (freq[b] < freq[guard]) guard = b;
  const out: number[] = [1, data.length & 0xff, (data.length >>> 8) & 0xff, (data.length >>> 16) & 0xff, (data.length >>> 24) & 0xff, guard];
  for (let i = 0; i < data.length; ) {
    const v = data[i];
    let run = 1;
    while (i + run < data.length && data[i + run] === v && run < 255) run++;
    if (v === guard) {
      for (let k = 0; k < run; k++) out.push(guard, 0);
    } else if (run >= 4) {
      out.push(guard, run, v);
    } else {
      for (let k = 0; k < run; k++) out.push(v);
    }
    i += run;
  }
  return Uint8Array.from(out);
}

/** Format 2: `[2][uint32 LE raw length][zlib stream]`. */
export function ztrZlibEncode(input: Uint8Array): Uint8Array {
  const z = zlibCompress(input);
  const out = new Uint8Array(5 + z.length);
  out[0] = 2;
  out[1] = input.length & 0xff;
  out[2] = (input.length >>> 8) & 0xff;
  out[3] = (input.length >>> 16) & 0xff;
  out[4] = (input.length >>> 24) & 0xff;
  out.set(z, 5);
  return out;
}
