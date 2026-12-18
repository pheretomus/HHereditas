/**
 * LZMA encoder for the LZMA2 chunks of `xz.ts`: the mirror image of the decoder there (same
 * probability models, LZMA SDK's state machine), with a hash-chain match finder, repeat-distance
 * matches and a lazy choice between a match at this byte and a longer one at the next.
 * Properties lc=3, lp=0, pb=2 (xz's defaults). Output is split into LZMA2 chunks of at most
 * 64 KiB packed / 2 MiB unpacked, as the format requires.
 */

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
const MATCH_MAX_LEN = 273;
const LC = 3;
const LP = 0;
const PB = 2;
export const LZMA_PROPS_BYTE = (PB * 5 + LP) * 9 + LC;

const HASH_BITS = 16;
const MAX_CHAIN = 48;
/** Matches reach back at most this far (the dictionary size declared by xz.ts, 8 MiB). */
export const LZMA_DICT_SIZE = 1 << 23;
const NICE_LENGTH = 64;
const CHUNK_PACKED_LIMIT = 65536 - 128;
const CHUNK_UNPACKED_LIMIT = 1 << 21;

class RangeEncoder {
  out: number[] = [];
  private low = 0; // < 2^33
  private range = 0xffffffff;
  private cache = 0;
  private cacheSize = 1;

  get size(): number {
    return this.out.length + this.cacheSize + 4;
  }

  private shiftLow(): void {
    const low32 = this.low % 4294967296;
    if (low32 < 0xff000000 || this.low >= 4294967296) {
      const carry = this.low >= 4294967296 ? 1 : 0;
      let temp = this.cache;
      do {
        this.out.push((temp + carry) & 0xff);
        temp = 0xff;
      } while (--this.cacheSize !== 0);
      this.cache = Math.floor(low32 / 16777216) & 0xff;
    }
    this.cacheSize++;
    this.low = (low32 % 16777216) * 256;
  }

  encodeBit(probs: Uint16Array, index: number, bit: number): void {
    const p = probs[index];
    const bound = (this.range >>> NUM_BIT_MODEL_TOTAL_BITS) * p;
    if (bit === 0) {
      this.range = bound;
      probs[index] = p + ((BIT_MODEL_TOTAL - p) >>> NUM_MOVE_BITS);
    } else {
      this.low += bound;
      this.range = (this.range - bound) >>> 0;
      probs[index] = p - (p >>> NUM_MOVE_BITS);
    }
    while (this.range < TOP) {
      this.range = (this.range * 256) >>> 0;
      this.shiftLow();
    }
  }

  encodeDirectBits(value: number, numBits: number): void {
    for (let i = numBits - 1; i >= 0; i--) {
      this.range >>>= 1;
      if ((value >>> i) & 1) this.low += this.range;
      while (this.range < TOP) {
        this.range = (this.range * 256) >>> 0;
        this.shiftLow();
      }
    }
  }

  flush(): Uint8Array {
    for (let i = 0; i < 5; i++) this.shiftLow();
    return Uint8Array.from(this.out);
  }
}

function bitTreeEncode(rc: RangeEncoder, probs: Uint16Array, offset: number, numBits: number, symbol: number): void {
  let m = 1;
  for (let i = numBits - 1; i >= 0; i--) {
    const bit = (symbol >>> i) & 1;
    rc.encodeBit(probs, offset + m, bit);
    m = (m << 1) | bit;
  }
}

function bitTreeReverseEncode(rc: RangeEncoder, probs: Uint16Array, offset: number, numBits: number, symbol: number): void {
  let m = 1;
  for (let i = 0; i < numBits; i++) {
    const bit = (symbol >>> i) & 1;
    rc.encodeBit(probs, offset + m, bit);
    m = (m << 1) | bit;
  }
}

class LenEncoder {
  choice = new Uint16Array(2).fill(PROB_INIT);
  low = new Uint16Array(16 << 3).fill(PROB_INIT);
  mid = new Uint16Array(16 << 3).fill(PROB_INIT);
  high = new Uint16Array(256).fill(PROB_INIT);
  encode(rc: RangeEncoder, len: number, posState: number): void {
    if (len < 8) {
      rc.encodeBit(this.choice, 0, 0);
      bitTreeEncode(rc, this.low, posState << 3, 3, len);
    } else if (len < 16) {
      rc.encodeBit(this.choice, 0, 1);
      rc.encodeBit(this.choice, 1, 0);
      bitTreeEncode(rc, this.mid, posState << 3, 3, len - 8);
    } else {
      rc.encodeBit(this.choice, 0, 1);
      rc.encodeBit(this.choice, 1, 1);
      bitTreeEncode(rc, this.high, 0, 8, len - 16);
    }
  }
}

class Models {
  literal = new Uint16Array(0x300 << (LC + LP)).fill(PROB_INIT);
  posSlot = new Uint16Array(NUM_LEN_TO_POS_STATES << 6).fill(PROB_INIT);
  align = new Uint16Array(1 << NUM_ALIGN_BITS).fill(PROB_INIT);
  posEncoders = new Uint16Array(1 + NUM_FULL_DISTANCES - END_POS_MODEL_INDEX).fill(PROB_INIT);
  isMatch = new Uint16Array(NUM_STATES << 4).fill(PROB_INIT);
  isRep = new Uint16Array(NUM_STATES).fill(PROB_INIT);
  isRepG0 = new Uint16Array(NUM_STATES).fill(PROB_INIT);
  isRepG1 = new Uint16Array(NUM_STATES).fill(PROB_INIT);
  isRepG2 = new Uint16Array(NUM_STATES).fill(PROB_INIT);
  isRep0Long = new Uint16Array(NUM_STATES << 4).fill(PROB_INIT);
  len = new LenEncoder();
  repLen = new LenEncoder();
  state = 0;
  reps = [0, 0, 0, 0];
}

/** The LZMA2 chunk sequence (with its end marker) for `data`. */
export function encodeLzma2(data: Uint8Array): Uint8Array {
  const n = data.length;
  const out: number[] = [];
  if (n === 0) return Uint8Array.from([0x00]);
  const m = new Models();
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const prev = new Int32Array(n);
  const hash = (i: number) => ((data[i] << 8) ^ (data[i + 1] << 4) ^ data[i + 2]) & ((1 << HASH_BITS) - 1);
  const insert = (i: number) => {
    if (i + 3 > n) return;
    const h = hash(i);
    prev[i] = head[h];
    head[h] = i;
  };
  const matchLen = (a: number, b: number, limit: number): number => {
    let l = 0;
    while (l < limit && data[a + l] === data[b + l]) l++;
    return l;
  };
  /** Longest hash-chain match at `i`: [length, distance]. */
  const longest = (i: number): [number, number] => {
    if (i + 3 > n) return [0, 0];
    const limit = Math.min(MATCH_MAX_LEN, n - i);
    let bestLen = 0;
    let bestDist = 0;
    let cand = head[hash(i)];
    let chain = MAX_CHAIN;
    while (cand >= 0 && chain-- > 0 && i - cand <= LZMA_DICT_SIZE) {
      if (data[cand + bestLen] === data[i + bestLen]) {
        const len = matchLen(cand, i, limit);
        if (len > bestLen) {
          bestLen = len;
          bestDist = i - cand;
          if (len >= NICE_LENGTH) break;
        }
      }
      cand = prev[cand];
    }
    return [bestLen, bestDist];
  };

  const pbMask = (1 << PB) - 1;
  let pos = 0;
  let first = true;
  while (pos < n) {
    // one LZMA2 chunk
    const rc = new RangeEncoder();
    const chunkStart = pos;
    const stateAtStart = { state: m.state, reps: [...m.reps] };
    void stateAtStart;
    while (pos < n && pos - chunkStart < CHUNK_UNPACKED_LIMIT && rc.size < CHUNK_PACKED_LIMIT) {
      const posState = pos & pbMask;
      const state = m.state;
      const limit = Math.min(MATCH_MAX_LEN, n - pos);
      // candidates: repeat distances, then the hash chain
      let repIndex = -1;
      let repLenBest = 0;
      for (let r = 0; r < 4; r++) {
        const back = m.reps[r] + 1;
        if (back > pos) continue;
        const len = matchLen(pos - back, pos, limit);
        if (len > repLenBest) {
          repLenBest = len;
          repIndex = r;
        }
      }
      let [mainLen, mainDist] = longest(pos);
      // lazy: a longer match one byte later wins over this one
      if (mainLen >= MATCH_MIN_LEN && mainLen < NICE_LENGTH && pos + 1 < n) {
        insert(pos);
        const [len2] = longest(pos + 1);
        if (len2 > mainLen + 1) mainLen = 0;
        else prevInserted = true;
      }
      let useRep = false;
      if (repLenBest >= MATCH_MIN_LEN && repLenBest + 1 >= mainLen) useRep = true;
      if (!useRep && mainLen < MATCH_MIN_LEN && repIndex === 0 && repLenBest === 1) {
        // short rep: one byte from rep0
        rc.encodeBit(m.isMatch, (state << 4) + posState, 1);
        rc.encodeBit(m.isRep, state, 1);
        rc.encodeBit(m.isRepG0, state, 0);
        rc.encodeBit(m.isRep0Long, (state << 4) + posState, 0);
        m.state = state < 7 ? 9 : 11;
        if (!prevInserted) insert(pos);
        prevInserted = false;
        pos++;
        continue;
      }
      if (useRep) {
        const len = repLenBest;
        rc.encodeBit(m.isMatch, (state << 4) + posState, 1);
        rc.encodeBit(m.isRep, state, 1);
        if (repIndex === 0) {
          rc.encodeBit(m.isRepG0, state, 0);
          rc.encodeBit(m.isRep0Long, (state << 4) + posState, 1);
        } else {
          rc.encodeBit(m.isRepG0, state, 1);
          if (repIndex === 1) rc.encodeBit(m.isRepG1, state, 0);
          else {
            rc.encodeBit(m.isRepG1, state, 1);
            rc.encodeBit(m.isRepG2, state, repIndex === 2 ? 0 : 1);
          }
          const dist = m.reps[repIndex];
          for (let r = repIndex; r > 0; r--) m.reps[r] = m.reps[r - 1];
          m.reps[0] = dist;
        }
        m.repLen.encode(rc, len - MATCH_MIN_LEN, posState);
        m.state = state < 7 ? 8 : 11;
        for (let k = prevInserted ? 1 : 0; k < len; k++) insert(pos + k);
        prevInserted = false;
        pos += len;
        continue;
      }
      if (mainLen >= MATCH_MIN_LEN) {
        const len = mainLen;
        const dist = mainDist - 1;
        rc.encodeBit(m.isMatch, (state << 4) + posState, 1);
        rc.encodeBit(m.isRep, state, 0);
        m.len.encode(rc, len - MATCH_MIN_LEN, posState);
        const lenState = Math.min(len - MATCH_MIN_LEN, NUM_LEN_TO_POS_STATES - 1);
        let posSlot: number;
        if (dist < 4) posSlot = dist;
        else {
          const nBits = 31 - Math.clz32(dist);
          posSlot = (nBits << 1) | ((dist >>> (nBits - 1)) & 1);
        }
        bitTreeEncode(rc, m.posSlot, lenState << 6, 6, posSlot);
        if (posSlot >= 4) {
          const numDirectBits = (posSlot >>> 1) - 1;
          const base = ((2 | (posSlot & 1)) << numDirectBits) >>> 0;
          const reduced = dist - base;
          if (posSlot < END_POS_MODEL_INDEX) {
            bitTreeReverseEncode(rc, m.posEncoders, base - posSlot, numDirectBits, reduced);
          } else {
            rc.encodeDirectBits(reduced >>> NUM_ALIGN_BITS, numDirectBits - NUM_ALIGN_BITS);
            bitTreeReverseEncode(rc, m.align, 0, NUM_ALIGN_BITS, reduced & ((1 << NUM_ALIGN_BITS) - 1));
          }
        }
        m.reps[3] = m.reps[2];
        m.reps[2] = m.reps[1];
        m.reps[1] = m.reps[0];
        m.reps[0] = dist;
        m.state = state < 7 ? 7 : 10;
        for (let k = prevInserted ? 1 : 0; k < len; k++) insert(pos + k);
        prevInserted = false;
        pos += len;
        continue;
      }
      // literal
      rc.encodeBit(m.isMatch, (state << 4) + posState, 0);
      const prevByte = pos > 0 ? data[pos - 1] : 0;
      const litState = ((pos & ((1 << LP) - 1)) << LC) + (prevByte >>> (8 - LC));
      const base = 0x300 * litState;
      const byte = data[pos];
      let symbol = 1;
      if (state >= 7) {
        let matchByte = data[pos - m.reps[0] - 1];
        let i = 7;
        for (; i >= 0; i--) {
          const matchBit = (matchByte >>> i) & 1;
          const bit = (byte >>> i) & 1;
          rc.encodeBit(m.literal, base + ((1 + matchBit) << 8) + symbol, bit);
          symbol = (symbol << 1) | bit;
          if (matchBit !== bit) {
            i--;
            break;
          }
        }
        for (; i >= 0; i--) {
          const bit = (byte >>> i) & 1;
          rc.encodeBit(m.literal, base + symbol, bit);
          symbol = (symbol << 1) | bit;
        }
      } else {
        for (let i = 7; i >= 0; i--) {
          const bit = (byte >>> i) & 1;
          rc.encodeBit(m.literal, base + symbol, bit);
          symbol = (symbol << 1) | bit;
        }
      }
      m.state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
      if (!prevInserted) insert(pos);
      prevInserted = false;
      pos++;
    }
    const packed = rc.flush();
    const unpacked = pos - chunkStart;
    // control: first chunk resets the dictionary and sets the properties; later chunks keep the state
    const control = (first ? 0xe0 : 0x80) | (((unpacked - 1) >>> 16) & 0x1f);
    out.push(control, ((unpacked - 1) >>> 8) & 0xff, (unpacked - 1) & 0xff, ((packed.length - 1) >>> 8) & 0xff, (packed.length - 1) & 0xff);
    if (first) out.push(LZMA_PROPS_BYTE);
    for (const b of packed) out.push(b);
    first = false;
  }
  out.push(0x00);
  return Uint8Array.from(out);
}

let prevInserted = false;
