/**
 * DEFLATE compressor (RFC 1951): LZ77 with hash chains and lazy matching, dynamic Huffman codes
 * (one block per 16 KiB of input), plus the zlib (RFC 1950) wrapper. Used where SnapGene's
 * formats expect zlib streams: ZTR chunks (`ztr.ts`) and BGZF blocks (`bam.ts`). Output sizes are
 * close to zlib's level 6 (within a few percent); any inflater (including `./inflate`) reads the output.
 */

const MIN_MATCH = 3;
const MAX_MATCH = 258;
const WINDOW = 32768;
const HASH_BITS = 15;
const MAX_CHAIN = 128;
const NICE_LENGTH = 258;
const BLOCK_INPUT = 1 << 14;

// length and distance code tables (RFC 1951 §3.2.5)
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const LEN_CODE_OF = new Uint8Array(MAX_MATCH + 1);
for (let c = 0; c < LEN_BASE.length; c++) for (let l = LEN_BASE[c]; l <= (c + 1 < LEN_BASE.length ? LEN_BASE[c + 1] - 1 : MAX_MATCH); l++) LEN_CODE_OF[l] = c;
LEN_CODE_OF[258] = 28;

function distCode(dist: number): number {
  let i = DIST_BASE.length - 1;
  while (DIST_BASE[i] > dist) i--;
  return i;
}

class BitWriter {
  private out: number[] = [];
  private acc = 0;
  private n = 0;
  bits(value: number, count: number): void {
    this.acc |= value << this.n;
    this.n += count;
    while (this.n >= 8) {
      this.out.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.n -= 8;
    }
  }
  /** A Huffman code, most significant bit first. */
  code(code: number, length: number): void {
    let r = 0;
    for (let i = 0; i < length; i++) r = (r << 1) | ((code >>> i) & 1);
    this.bits(r, length);
  }
  finish(): Uint8Array {
    if (this.n > 0) this.out.push(this.acc & 0xff);
    return Uint8Array.from(this.out);
  }
}

/** Code lengths (max `limit` bits) for symbol frequencies: Huffman, then lengths over the limit are pushed down. */
function codeLengths(freq: Uint32Array, limit: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const symbols: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) symbols.push(i);
  if (symbols.length === 0) return lengths;
  if (symbols.length === 1) {
    lengths[symbols[0]] = 1;
    return lengths;
  }
  // Huffman tree by repeated merging of the two lightest nodes
  type Node = { w: number; syms: number[] };
  const nodes: Node[] = symbols.map((s) => ({ w: freq[s], syms: [s] }));
  const depth = new Uint8Array(n);
  while (nodes.length > 1) {
    nodes.sort((a, b) => a.w - b.w);
    const a = nodes.shift()!;
    const b = nodes.shift()!;
    for (const s of a.syms) depth[s]++;
    for (const s of b.syms) depth[s]++;
    nodes.push({ w: a.w + b.w, syms: a.syms.concat(b.syms) });
  }
  for (const s of symbols) lengths[s] = depth[s];
  // enforce the length limit (zlib's approach: lower overflowing codes, then fix the Kraft sum)
  let overflow = false;
  for (const s of symbols) if (lengths[s] > limit) overflow = true;
  if (overflow) {
    const count = new Uint32Array(limit + 1);
    for (const s of symbols) count[Math.min(limit, lengths[s])]++;
    // Kraft sum must be <= 1: move codes from shorter lengths down until it is
    let kraft = 0;
    for (let l = 1; l <= limit; l++) kraft += count[l] * 2 ** (limit - l);
    while (kraft > 2 ** limit) {
      let l = limit - 1;
      while (count[l] === 0) l--;
      count[l]--;
      count[l + 1] += 2;
      count[limit]--;
      kraft -= 2 ** (limit - l - 1);
    }
    // assign the counted lengths to the symbols in order of decreasing frequency
    const sorted = [...symbols].sort((a, b) => freq[b] - freq[a] || a - b);
    let k = 0;
    for (let l = 1; l <= limit; l++) for (let c = 0; c < count[l]; c++) lengths[sorted[k++]] = l;
  }
  return lengths;
}

/** Canonical codes from code lengths (RFC 1951 §3.2.2). */
function canonicalCodes(lengths: Uint8Array): Uint16Array {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 2);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) if (lengths[s] > 0) codes[s] = nextCode[lengths[s]]++;
  return codes;
}

interface Token {
  /** literal byte when dist is 0, else match length */
  value: number;
  dist: number;
}

/** LZ77 tokens of `data[start, end)` (matches may reach back into data before `start`). */
function tokenize(data: Uint8Array, start: number, end: number, head: Int32Array, prev: Int32Array): Token[] {
  const tokens: Token[] = [];
  const hash = (i: number) => ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & ((1 << HASH_BITS) - 1);
  const insert = (i: number) => {
    const h = hash(i);
    prev[i] = head[h];
    head[h] = i;
  };
  const longest = (i: number): [number, number] => {
    let bestLen = 0;
    let bestDist = 0;
    if (i + MIN_MATCH > end) return [0, 0];
    const limit = Math.min(MAX_MATCH, end - i);
    let cand = head[hash(i)];
    let chain = MAX_CHAIN;
    while (cand >= 0 && chain-- > 0 && i - cand <= WINDOW) {
      if (data[cand + bestLen] === data[i + bestLen] && data[cand] === data[i]) {
        let len = 0;
        while (len < limit && data[cand + len] === data[i + len]) len++;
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
  let i = start;
  let [len, dist] = longest(i);
  while (i < end) {
    if (len >= MIN_MATCH) {
      // lazy evaluation: a longer match one byte later wins
      insert(i);
      const [len2, dist2] = i + 1 < end ? longest(i + 1) : [0, 0];
      if (len2 > len) {
        tokens.push({ value: data[i], dist: 0 });
        i++;
        len = len2;
        dist = dist2;
        continue;
      }
      tokens.push({ value: len, dist });
      for (let k = 1; k < len; k++) if (i + k + MIN_MATCH <= end) insert(i + k);
      i += len;
    } else {
      tokens.push({ value: data[i], dist: 0 });
      if (i + MIN_MATCH <= end) insert(i);
      i++;
    }
    if (i < end) [len, dist] = longest(i);
  }
  return tokens;
}

function writeBlock(w: BitWriter, tokens: Token[], final: boolean): void {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (const t of tokens) {
    if (t.dist === 0) litFreq[t.value]++;
    else {
      litFreq[257 + LEN_CODE_OF[t.value]]++;
      distFreq[distCode(t.dist)]++;
    }
  }
  litFreq[256]++;
  const litLen = codeLengths(litFreq, 15);
  const distLen = codeLengths(distFreq, 15);
  if (!distLen.some((l) => l > 0)) distLen[0] = 1; // at least one distance code
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  // code length sequence with run-length codes 16, 17, 18
  const all = [...litLen.subarray(0, hlit), ...distLen.subarray(0, hdist)];
  const seq: Array<[number, number, number]> = []; // [symbol, extra value, extra bits]
  for (let i = 0; i < all.length; ) {
    const l = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === l) run++;
    if (l === 0 && run >= 3) {
      const r = Math.min(run, 138);
      if (r >= 11) seq.push([18, r - 11, 7]);
      else seq.push([17, r - 3, 3]);
      i += r;
    } else if (l !== 0 && run >= 4) {
      seq.push([l, 0, 0]);
      let rest = run - 1;
      i++;
      while (rest >= 3) {
        const r = Math.min(rest, 6);
        seq.push([16, r - 3, 2]);
        rest -= r;
        i += r;
      }
    } else {
      seq.push([l, 0, 0]);
      i++;
    }
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLen = codeLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;

  w.bits(final ? 1 : 0, 1);
  w.bits(2, 2);
  w.bits(hlit - 257, 5);
  w.bits(hdist - 1, 5);
  w.bits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.bits(clLen[CL_ORDER[i]], 3);
  for (const [s, extra, extraBits] of seq) {
    w.code(clCodes[s], clLen[s]);
    if (extraBits > 0) w.bits(extra, extraBits);
  }
  for (const t of tokens) {
    if (t.dist === 0) {
      w.code(litCodes[t.value], litLen[t.value]);
    } else {
      const lc = LEN_CODE_OF[t.value];
      w.code(litCodes[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc]) w.bits(t.value - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCode(t.dist);
      w.code(distCodes[dc], distLen[dc]);
      if (DIST_EXTRA[dc]) w.bits(t.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.code(litCodes[256], litLen[256]);
}

/** Raw DEFLATE data of `data`. */
export function deflateRaw(data: Uint8Array): Uint8Array {
  const w = new BitWriter();
  if (data.length === 0) {
    w.bits(1, 1);
    w.bits(1, 2);
    w.code(0, 7); // end of block (fixed code for 256)
    return w.finish();
  }
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const prev = new Int32Array(data.length);
  for (let start = 0; start < data.length; start += BLOCK_INPUT) {
    const end = Math.min(data.length, start + BLOCK_INPUT);
    writeBlock(w, tokenize(data, start, end, head, prev), end === data.length);
  }
  return w.finish();
}

export function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** zlib stream (`78 9c` header, DEFLATE data, Adler-32) of `data`. */
export function zlibCompress(data: Uint8Array): Uint8Array {
  const body = deflateRaw(data);
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(body, 2);
  const sum = adler32(data);
  out[out.length - 4] = sum >>> 24;
  out[out.length - 3] = (sum >>> 16) & 0xff;
  out[out.length - 2] = (sum >>> 8) & 0xff;
  out[out.length - 1] = sum & 0xff;
  return out;
}
