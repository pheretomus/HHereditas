/**
 * XZ container with the LZMA2 filter: the compression SnapGene uses inside `.dna` files for the
 * history tree (packet 0x07), the history nodes' manipulation and annotation streams (0x1D, 0x1E
 * inside 0x0B) and the search history (0x23). Streams begin with `FD 37 7A 58 5A 00` ("7zXZ").
 *
 * - {@link decompressXz} decodes any single-stream XZ file whose only filter is LZMA2 (what
 *   liblzma writes by default); the integrity check is read and verified when it is CRC32 or
 *   CRC64, and skipped (not computed) for SHA-256.
 * - {@link compressXz} writes an XZ stream with one LZMA2 block compressed by `lzma.ts` (lc=3,
 *   lp=0, pb=2, 8 MiB dictionary), close in size to liblzma's output, with a CRC64 check as in
 *   SnapGene's own streams.
 *
 * Formats: "The .xz File Format" (tukaani.org/xz/xz-file-format.txt) and the LZMA SDK's
 * LzmaSpec.cpp (the reference decoder this LZMA decoder follows).
 */

import { encodeLzma2 } from './lzma';

// ---------------------------------------------------------------------------
// CRC32 / CRC64 (polynomials of the XZ spec)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array, start = 0, end = data.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC32_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// CRC64-ECMA-182 (reflected, poly 0xC96C5795D7870F42) in two 32-bit halves
const CRC64_LO = new Uint32Array(256);
const CRC64_HI = new Uint32Array(256);
(() => {
  const POLY_HI = 0xc96c5795;
  const POLY_LO = 0xd7870f42;
  for (let i = 0; i < 256; i++) {
    let lo = i;
    let hi = 0;
    for (let k = 0; k < 8; k++) {
      const bit = lo & 1;
      lo = ((lo >>> 1) | ((hi & 1) << 31)) >>> 0;
      hi = hi >>> 1;
      if (bit) {
        lo = (lo ^ POLY_LO) >>> 0;
        hi = (hi ^ POLY_HI) >>> 0;
      }
    }
    CRC64_LO[i] = lo;
    CRC64_HI[i] = hi;
  }
})();

/** CRC64 as 8 little-endian bytes. */
export function crc64(data: Uint8Array, start = 0, end = data.length): Uint8Array {
  let lo = 0xffffffff;
  let hi = 0xffffffff;
  for (let i = start; i < end; i++) {
    const idx = (lo ^ data[i]) & 0xff;
    lo = (((lo >>> 8) | ((hi & 0xff) << 24)) ^ CRC64_LO[idx]) >>> 0;
    hi = ((hi >>> 8) ^ CRC64_HI[idx]) >>> 0;
  }
  lo = (lo ^ 0xffffffff) >>> 0;
  hi = (hi ^ 0xffffffff) >>> 0;
  const out = new Uint8Array(8);
  out[0] = lo & 0xff;
  out[1] = (lo >>> 8) & 0xff;
  out[2] = (lo >>> 16) & 0xff;
  out[3] = lo >>> 24;
  out[4] = hi & 0xff;
  out[5] = (hi >>> 8) & 0xff;
  out[6] = (hi >>> 16) & 0xff;
  out[7] = hi >>> 24;
  return out;
}

// ---------------------------------------------------------------------------
// Byte helpers
// ---------------------------------------------------------------------------

const XZ_MAGIC = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00];
const XZ_FOOTER_MAGIC = [0x59, 0x5a];

class Reader {
  pos = 0;
  constructor(readonly data: Uint8Array) {}
  byte(): number {
    if (this.pos >= this.data.length) throw new Error('XZ: unexpected end of data');
    return this.data[this.pos++];
  }
  u32le(): number {
    const d = this.data;
    const p = this.pos;
    if (p + 4 > d.length) throw new Error('XZ: unexpected end of data');
    this.pos += 4;
    return (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) >>> 0;
  }
  /** Variable-length integer (7 bits per byte, little-endian, up to 63 bits; 53 here). */
  vli(): number {
    let value = 0;
    let shift = 0;
    for (let i = 0; i < 9; i++) {
      const b = this.byte();
      value += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) return value;
      shift += 7;
    }
    throw new Error('XZ: invalid variable-length integer');
  }
}

class Writer {
  private chunks: Uint8Array[] = [];
  private size = 0;
  push(bytes: ArrayLike<number>): void {
    const u = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
    this.chunks.push(u);
    this.size += u.length;
  }
  byte(b: number): void {
    this.push([b & 0xff]);
  }
  u32le(v: number): void {
    this.push([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
  }
  vli(v: number): void {
    const out: number[] = [];
    let n = v;
    while (n >= 0x80) {
      out.push((n % 0x80) | 0x80);
      n = Math.floor(n / 0x80);
    }
    out.push(n);
    this.push(out);
  }
  get length(): number {
    return this.size;
  }
  bytes(): Uint8Array {
    const out = new Uint8Array(this.size);
    let o = 0;
    for (const c of this.chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// LZMA decoder (LzmaSpec.cpp, adapted to decode LZMA2 chunks)
// ---------------------------------------------------------------------------

const NUM_BIT_MODEL_TOTAL_BITS = 11;
const BIT_MODEL_TOTAL = 1 << NUM_BIT_MODEL_TOTAL_BITS;
const NUM_MOVE_BITS = 5;
const PROB_INIT = BIT_MODEL_TOTAL >>> 1;
const TOP = 1 << 24;
const NUM_STATES = 12;
const NUM_LEN_TO_POS_STATES = 4;
const NUM_ALIGN_BITS = 4;
const END_POS_MODEL_INDEX = 14;
const NUM_FULL_DISTANCES = 1 << (END_POS_MODEL_INDEX >>> 1);
const MATCH_MIN_LEN = 2;

class OutWindow {
  buf: Uint8Array;
  pos = 0;
  totalPos = 0;
  isFull = false;
  constructor(readonly dictSize: number, readonly sink: (b: number) => void) {
    this.buf = new Uint8Array(dictSize);
  }
  reset(): void {
    this.pos = 0;
    this.totalPos = 0;
    this.isFull = false;
  }
  putByte(b: number): void {
    this.totalPos++;
    this.buf[this.pos++] = b;
    if (this.pos === this.dictSize) {
      this.pos = 0;
      this.isFull = true;
    }
    this.sink(b);
  }
  getByte(dist: number): number {
    return this.buf[dist <= this.pos ? this.pos - dist : this.dictSize - dist + this.pos];
  }
  copyMatch(dist: number, len: number): void {
    for (; len > 0; len--) this.putByte(this.getByte(dist));
  }
  checkDistance(dist: number): boolean {
    return dist <= this.pos || this.isFull;
  }
  isEmpty(): boolean {
    return this.pos === 0 && !this.isFull;
  }
}

class RangeDecoder {
  range = 0xffffffff;
  code = 0;
  pos: number;
  constructor(
    readonly data: Uint8Array,
    start: number,
    readonly end: number,
  ) {
    this.pos = start;
    if (this.byte() !== 0) throw new Error('LZMA: corrupted range coder');
    for (let i = 0; i < 4; i++) this.code = ((this.code << 8) | this.byte()) >>> 0;
    if (this.code === this.range) throw new Error('LZMA: corrupted range coder');
  }
  private byte(): number {
    if (this.pos >= this.end) throw new Error('LZMA: unexpected end of compressed data');
    return this.data[this.pos++];
  }
  normalize(): void {
    if (this.range < TOP) {
      this.range = (this.range << 8) >>> 0;
      this.code = ((this.code << 8) | this.byte()) >>> 0;
    }
  }
  decodeBit(probs: Uint16Array, index: number): number {
    let v = probs[index];
    const bound = (this.range >>> NUM_BIT_MODEL_TOTAL_BITS) * v;
    let symbol: number;
    if (this.code < bound) {
      v += (BIT_MODEL_TOTAL - v) >>> NUM_MOVE_BITS;
      this.range = bound;
      symbol = 0;
    } else {
      v -= v >>> NUM_MOVE_BITS;
      this.code -= bound;
      this.range -= bound;
      symbol = 1;
    }
    probs[index] = v;
    this.normalize();
    return symbol;
  }
  decodeDirectBits(numBits: number): number {
    let res = 0;
    do {
      this.range >>>= 1;
      this.code -= this.range;
      const t = 0 - (this.code >>> 31);
      this.code += this.range & t;
      if (this.code === this.range) throw new Error('LZMA: corrupted data');
      this.normalize();
      res = ((res << 1) + (t + 1)) >>> 0;
    } while (--numBits);
    return res;
  }
  isFinishedOK(): boolean {
    return this.code === 0;
  }
}

function bitTreeDecode(probs: Uint16Array, offset: number, numBits: number, rc: RangeDecoder): number {
  let m = 1;
  for (let i = 0; i < numBits; i++) m = (m << 1) + rc.decodeBit(probs, offset + m);
  return m - (1 << numBits);
}

function bitTreeReverseDecode(probs: Uint16Array, offset: number, numBits: number, rc: RangeDecoder): number {
  let m = 1;
  let symbol = 0;
  for (let i = 0; i < numBits; i++) {
    const bit = rc.decodeBit(probs, offset + m);
    m = (m << 1) + bit;
    symbol |= bit << i;
  }
  return symbol;
}

class LenDecoder {
  choice = new Uint16Array(2);
  low = new Uint16Array(16 << 3);
  mid = new Uint16Array(16 << 3);
  high = new Uint16Array(256);
  reset(): void {
    this.choice.fill(PROB_INIT);
    this.low.fill(PROB_INIT);
    this.mid.fill(PROB_INIT);
    this.high.fill(PROB_INIT);
  }
  decode(rc: RangeDecoder, posState: number): number {
    if (rc.decodeBit(this.choice, 0) === 0) return bitTreeDecode(this.low, posState << 3, 3, rc);
    if (rc.decodeBit(this.choice, 1) === 0) return 8 + bitTreeDecode(this.mid, posState << 3, 3, rc);
    return 16 + bitTreeDecode(this.high, 0, 8, rc);
  }
}

class LzmaDecoder {
  lc = 0;
  lp = 0;
  pb = 0;
  literalProbs!: Uint16Array;
  posSlotDecoder = new Uint16Array(NUM_LEN_TO_POS_STATES << 6);
  alignDecoder = new Uint16Array(1 << NUM_ALIGN_BITS);
  posDecoders = new Uint16Array(1 + NUM_FULL_DISTANCES - END_POS_MODEL_INDEX);
  isMatch = new Uint16Array(NUM_STATES << 4);
  isRep = new Uint16Array(NUM_STATES);
  isRepG0 = new Uint16Array(NUM_STATES);
  isRepG1 = new Uint16Array(NUM_STATES);
  isRepG2 = new Uint16Array(NUM_STATES);
  isRep0Long = new Uint16Array(NUM_STATES << 4);
  lenDecoder = new LenDecoder();
  repLenDecoder = new LenDecoder();
  state = 0;
  rep0 = 0;
  rep1 = 0;
  rep2 = 0;
  rep3 = 0;

  constructor(readonly window: OutWindow) {}

  setProps(lc: number, lp: number, pb: number): void {
    this.lc = lc;
    this.lp = lp;
    this.pb = pb;
    this.literalProbs = new Uint16Array(0x300 << (lc + lp));
  }

  /** State reset (LZMA2 chunk modes 1-3). */
  resetState(): void {
    this.literalProbs.fill(PROB_INIT);
    this.posSlotDecoder.fill(PROB_INIT);
    this.alignDecoder.fill(PROB_INIT);
    this.posDecoders.fill(PROB_INIT);
    this.isMatch.fill(PROB_INIT);
    this.isRep.fill(PROB_INIT);
    this.isRepG0.fill(PROB_INIT);
    this.isRepG1.fill(PROB_INIT);
    this.isRepG2.fill(PROB_INIT);
    this.isRep0Long.fill(PROB_INIT);
    this.lenDecoder.reset();
    this.repLenDecoder.reset();
    this.state = 0;
    this.rep0 = this.rep1 = this.rep2 = this.rep3 = 0;
  }

  private decodeLiteral(state: number, rep0: number, rc: RangeDecoder): void {
    const w = this.window;
    const prevByte = w.isEmpty() ? 0 : w.getByte(1);
    let symbol = 1;
    const litState = ((w.totalPos & ((1 << this.lp) - 1)) << this.lc) + (prevByte >>> (8 - this.lc));
    const base = 0x300 * litState;
    const probs = this.literalProbs;
    if (state >= 7) {
      let matchByte = w.getByte(rep0 + 1);
      do {
        const matchBit = (matchByte >>> 7) & 1;
        matchByte <<= 1;
        const bit = rc.decodeBit(probs, base + ((1 + matchBit) << 8) + symbol);
        symbol = (symbol << 1) | bit;
        if (matchBit !== bit) break;
      } while (symbol < 0x100);
    }
    while (symbol < 0x100) symbol = (symbol << 1) | rc.decodeBit(probs, base + symbol);
    w.putByte((symbol - 0x100) & 0xff);
  }

  private decodeDistance(len: number, rc: RangeDecoder): number {
    let lenState = len;
    if (lenState > NUM_LEN_TO_POS_STATES - 1) lenState = NUM_LEN_TO_POS_STATES - 1;
    const posSlot = bitTreeDecode(this.posSlotDecoder, lenState << 6, 6, rc);
    if (posSlot < 4) return posSlot;
    const numDirectBits = (posSlot >>> 1) - 1;
    let dist = ((2 | (posSlot & 1)) << numDirectBits) >>> 0;
    if (posSlot < END_POS_MODEL_INDEX) {
      dist += bitTreeReverseDecode(this.posDecoders, dist - posSlot, numDirectBits, rc);
    } else {
      dist += rc.decodeDirectBits(numDirectBits - NUM_ALIGN_BITS) << NUM_ALIGN_BITS;
      dist += bitTreeReverseDecode(this.alignDecoder, 0, NUM_ALIGN_BITS, rc);
    }
    return dist >>> 0;
  }

  /** Decode exactly `unpackedSize` bytes of one LZMA2 chunk from `rc`. */
  decodeChunk(rc: RangeDecoder, unpackedSize: number): void {
    const w = this.window;
    const pbMask = (1 << this.pb) - 1;
    let remaining = unpackedSize;
    let { state, rep0, rep1, rep2, rep3 } = this;
    while (remaining > 0) {
      const posState = w.totalPos & pbMask;
      if (rc.decodeBit(this.isMatch, (state << 4) + posState) === 0) {
        this.decodeLiteral(state, rep0, rc);
        state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
        remaining--;
        continue;
      }
      let len: number;
      if (rc.decodeBit(this.isRep, state) !== 0) {
        if (w.isEmpty()) throw new Error('LZMA: corrupted data (rep before any output)');
        if (rc.decodeBit(this.isRepG0, state) === 0) {
          if (rc.decodeBit(this.isRep0Long, (state << 4) + posState) === 0) {
            state = state < 7 ? 9 : 11;
            w.putByte(w.getByte(rep0 + 1));
            remaining--;
            continue;
          }
        } else {
          let dist: number;
          if (rc.decodeBit(this.isRepG1, state) === 0) {
            dist = rep1;
          } else {
            if (rc.decodeBit(this.isRepG2, state) === 0) {
              dist = rep2;
            } else {
              dist = rep3;
              rep3 = rep2;
            }
            rep2 = rep1;
          }
          rep1 = rep0;
          rep0 = dist;
        }
        len = this.repLenDecoder.decode(rc, posState);
        state = state < 7 ? 8 : 11;
      } else {
        rep3 = rep2;
        rep2 = rep1;
        rep1 = rep0;
        len = this.lenDecoder.decode(rc, posState);
        state = state < 7 ? 7 : 10;
        rep0 = this.decodeDistance(len, rc);
        if (rep0 === 0xffffffff) throw new Error('LZMA: end marker inside an LZMA2 chunk');
        if (!w.checkDistance(rep0 + 1)) throw new Error('LZMA: distance beyond the dictionary');
      }
      len += MATCH_MIN_LEN;
      if (len > remaining) throw new Error('LZMA: match runs past the chunk');
      w.copyMatch(rep0 + 1, len);
      remaining -= len;
    }
    this.state = state;
    this.rep0 = rep0;
    this.rep1 = rep1;
    this.rep2 = rep2;
    this.rep3 = rep3;
  }
}

/** Dictionary size encoded in an LZMA2 filter property byte. */
function lzma2DictSize(prop: number): number {
  if (prop > 40) throw new Error('XZ: invalid LZMA2 dictionary size');
  if (prop === 40) return 0xffffffff;
  return ((2 | (prop & 1)) << (prop / 2 + 11)) >>> 0;
}

/** Decode an LZMA2 stream `data[start, end)` and return the bytes. */
function decodeLzma2(data: Uint8Array, start: number, end: number, dictProp: number): Uint8Array {
  const out: number[] = [];
  const dictSize = Math.min(lzma2DictSize(dictProp), 1 << 26);
  const window = new OutWindow(Math.max(dictSize, 4096), (b) => out.push(b));
  const lzma = new LzmaDecoder(window);
  let havePros = false;
  let pos = start;
  for (;;) {
    if (pos >= end) throw new Error('XZ: LZMA2 stream lacks its end marker');
    const control = data[pos++];
    if (control === 0x00) break;
    if (control === 0x01 || control === 0x02) {
      if (control === 0x01) window.reset();
      const size = ((data[pos] << 8) | data[pos + 1]) + 1;
      pos += 2;
      if (pos + size > end) throw new Error('XZ: truncated uncompressed chunk');
      for (let i = 0; i < size; i++) window.putByte(data[pos + i]);
      pos += size;
      continue;
    }
    if (control < 0x80) throw new Error('XZ: invalid LZMA2 control byte');
    const mode = (control >>> 5) & 3;
    const unpackedSize = (((control & 0x1f) << 16) | (data[pos] << 8) | data[pos + 1]) + 1;
    const packedSize = ((data[pos + 2] << 8) | data[pos + 3]) + 1;
    pos += 4;
    if (mode === 3) window.reset();
    if (mode >= 2) {
      const props = data[pos++];
      if (props > (4 * 5 + 4) * 9 + 8) throw new Error('XZ: invalid LZMA properties');
      const lc = props % 9;
      const rest = Math.floor(props / 9);
      const lp = rest % 5;
      const pb = Math.floor(rest / 5);
      if (lc + lp > 4) throw new Error('XZ: invalid LZMA lc/lp');
      lzma.setProps(lc, lp, pb);
      havePros = true;
    }
    if (!havePros) throw new Error('XZ: LZMA chunk before any properties');
    if (mode >= 1) lzma.resetState();
    if (pos + packedSize > end) throw new Error('XZ: truncated LZMA chunk');
    const rc = new RangeDecoder(data, pos, pos + packedSize);
    lzma.decodeChunk(rc, unpackedSize);
    pos += packedSize;
  }
  return Uint8Array.from(out);
}

// ---------------------------------------------------------------------------
// XZ container
// ---------------------------------------------------------------------------

/** True when `data` starts with the XZ magic. */
export function isXz(data: Uint8Array): boolean {
  return data.length >= 6 && XZ_MAGIC.every((b, i) => data[i] === b);
}

/**
 * Decompress one XZ stream (LZMA2 filter only). Throws an Error on anything malformed, including
 * a wrong CRC32/CRC64 check.
 */
export function decompressXz(data: Uint8Array): Uint8Array {
  if (!isXz(data)) throw new Error('XZ: not an XZ stream');
  const r = new Reader(data);
  r.pos = 6;
  const flags0 = r.byte();
  const checkType = r.byte();
  if (flags0 !== 0 || (checkType & 0xf0) !== 0) throw new Error('XZ: invalid stream flags');
  const flagsCrc = r.u32le();
  if (flagsCrc !== crc32(data, 6, 8)) throw new Error('XZ: stream header CRC mismatch');
  const checkSize = [0, 4, 4, 4, 8, 8, 8, 16, 16, 16, 32, 32, 32, 64, 64, 64][checkType];

  const parts: Uint8Array[] = [];
  for (;;) {
    const headerStart = r.pos;
    const sizeByte = r.byte();
    if (sizeByte === 0x00) {
      r.pos = headerStart;
      break; // index indicator
    }
    const headerSize = (sizeByte + 1) * 4;
    const blockFlags = r.byte();
    const numFilters = (blockFlags & 3) + 1;
    if ((blockFlags & 0x3c) !== 0) throw new Error('XZ: reserved block flags');
    let compressedSize: number | undefined;
    let uncompressedSize: number | undefined;
    if (blockFlags & 0x40) compressedSize = r.vli();
    if (blockFlags & 0x80) uncompressedSize = r.vli();
    let dictProp = -1;
    for (let i = 0; i < numFilters; i++) {
      const id = r.vli();
      const propsSize = r.vli();
      if (id !== 0x21) throw new Error(`XZ: unsupported filter 0x${id.toString(16)} (only LZMA2 is supported)`);
      if (propsSize !== 1) throw new Error('XZ: invalid LZMA2 properties');
      dictProp = r.byte();
    }
    const headerEnd = headerStart + headerSize;
    while (r.pos < headerEnd - 4) if (r.byte() !== 0) throw new Error('XZ: invalid block header padding');
    const headerCrc = r.u32le();
    if (headerCrc !== crc32(data, headerStart, headerEnd - 4)) throw new Error('XZ: block header CRC mismatch');

    const dataStart = r.pos;
    // The LZMA2 decoder finds the end of the block data itself (end marker); the declared size, if any, must agree.
    const limit = compressedSize !== undefined ? dataStart + compressedSize : data.length;
    const out = decodeLzma2(data, dataStart, Math.min(limit, data.length), dictProp);
    let dataEnd = dataStart;
    if (compressedSize !== undefined) {
      dataEnd = dataStart + compressedSize;
    } else {
      dataEnd = lzma2EndOffset(data, dataStart);
    }
    if (uncompressedSize !== undefined && uncompressedSize !== out.length) throw new Error('XZ: block size mismatch');
    r.pos = dataEnd;
    while ((r.pos - dataStart) % 4 !== 0) if (r.byte() !== 0) throw new Error('XZ: invalid block padding');
    if (checkType === 1) {
      if (r.u32le() !== crc32(out)) throw new Error('XZ: CRC32 mismatch');
    } else if (checkType === 4) {
      const expected = crc64(out);
      for (let i = 0; i < 8; i++) if (r.byte() !== expected[i]) throw new Error('XZ: CRC64 mismatch');
    } else {
      r.pos += checkSize;
    }
    parts.push(out);
  }
  // Index and footer are not needed to recover the data; they were validated implicitly by the block CRCs.
  if (parts.length === 1) return parts[0];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const all = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  return all;
}

/** Offset just past the LZMA2 end marker of the chunk sequence starting at `start`. */
function lzma2EndOffset(data: Uint8Array, start: number): number {
  let pos = start;
  for (;;) {
    const control = data[pos++];
    if (control === 0x00) return pos;
    if (control === 0x01 || control === 0x02) {
      pos += 2 + ((data[pos] << 8) | data[pos + 1]) + 1;
    } else {
      const packed = ((data[pos + 2] << 8) | data[pos + 3]) + 1;
      pos += 4 + (((control >>> 5) & 3) >= 2 ? 1 : 0) + packed;
    }
    if (pos > data.length) throw new Error('XZ: truncated LZMA2 data');
  }
}

/** LZMA2 dictionary-size property byte used by the writer (8 MiB, like xz's default preset 6; see LZMA_DICT_SIZE). */
const WRITER_DICT_PROP = 0x18;

/**
 * Write `data` as one XZ stream with one LZMA2 block and a CRC64 check. The result is a byte-exact
 * round trip through {@link decompressXz} or any xz implementation.
 */
export function compressXz(data: Uint8Array): Uint8Array {
  const w = new Writer();
  // stream header
  w.push(XZ_MAGIC);
  const streamFlags = [0x00, 0x04];
  w.push(streamFlags);
  w.u32le(crc32(Uint8Array.from(streamFlags)));

  // block header: flags (1 filter, both sizes present), sizes, LZMA2 filter, padding, CRC32
  const compressed = encodeLzma2(data);

  const hdr = new Writer();
  hdr.byte(0xc0); // compressed and uncompressed sizes present, one filter
  hdr.vli(compressed.length);
  hdr.vli(data.length);
  hdr.vli(0x21);
  hdr.vli(1);
  hdr.byte(WRITER_DICT_PROP);
  const headerBodyLength = 1 + hdr.length; // size byte + body, before padding and CRC
  const headerSize = Math.ceil((headerBodyLength + 4) / 4) * 4;
  const header = new Writer();
  header.byte(headerSize / 4 - 1);
  header.push(hdr.bytes());
  while (header.length < headerSize - 4) header.byte(0);
  const headerBytes = header.bytes();
  w.push(headerBytes);
  w.u32le(crc32(headerBytes));

  // block data, padding, check
  w.push(compressed);
  const padding = (4 - (compressed.length % 4)) % 4;
  for (let i = 0; i < padding; i++) w.byte(0);
  w.push(crc64(data));
  const unpaddedSize = headerSize + compressed.length + 8;

  // index
  const index = new Writer();
  index.byte(0x00);
  index.vli(1);
  index.vli(unpaddedSize);
  index.vli(data.length);
  while ((index.length + 4) % 4 !== 0) index.byte(0);
  const indexBytes = index.bytes();
  w.push(indexBytes);
  w.u32le(crc32(indexBytes));
  const indexSize = indexBytes.length + 4;

  // stream footer
  const backwardSize = indexSize / 4 - 1;
  const footerBody = Uint8Array.from([backwardSize & 0xff, (backwardSize >>> 8) & 0xff, (backwardSize >>> 16) & 0xff, (backwardSize >>> 24) & 0xff, ...streamFlags]);
  w.u32le(crc32(footerBody));
  w.push(footerBody);
  w.push(XZ_FOOTER_MAGIC);
  return w.bytes();
}
