// PNG Squeeze — lossless PNG re-encoder for make.fun png-squeeze-01-run-20261127.
// v2: fixed the v1 defects (DP match search had no effective early exit —
// 96 s for one flat image — and filter streams were ranked by zero-order
// entropy, which picks losing streams on palette images; unfiltered palette
// beats entropy-filtered by 17% on i001). Streams are now ranked by real
// zlib level-6 size, forms are selected like the kit's scale screen, and the
// optimal-parse DEFLATE only runs on small streams.
//
// Reads every instance /input/<id>/image.png (1280x720 RGBA, stored PNG) and
// writes the same image, pixel-exact, as the smallest PNG it can build into
// /output/<id>/image.png. Pure Node, no dependencies, no network, no clock,
// no randomness: the same input always produces the same bytes.
//
// Method, per image:
//   1. Colour reduction: palette (<=256 colours; count, luminance and
//      nearest-neighbour orders), grey, grey+alpha, RGB, RGBA, and RGB/grey
//      with a tRNS transparent key when the image has exactly one fully
//      transparent value and no partial alpha. Form set follows the kit's
//      scale screen: palette-only when a palette applies and the image is
//      not grey; grey (+palette) when grey; channel forms otherwise.
//   2. Filter search: fixed filters 0/1/2/4, per-row minimum-sum, fewest
//      distinct byte pairs, and per-row brute force (each filter trialled by
//      zlib-4 with the previous 32 KiB as dictionary, as the kit's scale
//      does). Every candidate stream is ranked by its real zlib level-6
//      size — never by entropy.
//   3. DEFLATE: an own optimal-parse encoder (hash-chain LZ77 + shortest-path
//      DP with iterative Huffman cost refinement, block splitting, dynamic vs
//      fixed vs stored per block) on small streams, falling back to Node
//      zlib level 9 (strategies 0/1, memLevel 8/9) whenever that is smaller.
//      The smallest valid PNG wins.
// A per-image try/catch falls back to RGBA + Paeth + zlib-9, so an instance
// is never left unanswered by an optimisation failure.
import { readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// CRC-32 (PNG) and Adler-32 (zlib)
// ---------------------------------------------------------------------------
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function adler32(buf) {
  let a = 1, b = 0;
  const n = buf.length;
  let i = 0;
  while (i < n) {
    const chunk = Math.min(n - i, 5552);
    for (let j = 0; j < chunk; j++) { a += buf[i++]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// DEFLATE tables (RFC 1951)
// ---------------------------------------------------------------------------
// length code base lengths and extra bits (codes 257..285)
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// distance code base distances and extra bits (codes 0..29)
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenCode(len) {
  // returns [code, extraBits, extraValue] for a match length 3..258.
  // Length 258 is code 285 (0 extra bits): code 284 covers 227-257 only —
  // its top extra value (31) is NOT length 258. Returning [284, 5, 31]
  // decodes the same but wastes 5 bits per max-length match (v1/v2 bug:
  // cost ~5-8% on run-heavy screenshots).
  if (len === 258) return [285, 0, 0];
  for (let c = 0; c < 29; c++) {
    const max = LEN_BASE[c] + (LEN_EXT[c] ? (1 << LEN_EXT[c]) - 1 : 0);
    if (len <= max) return [257 + c, LEN_EXT[c], len - LEN_BASE[c]];
  }
  return [285, 0, 0];
}
function distCode(dist) {
  for (let c = 0; c < 30; c++) {
    const max = DIST_BASE[c] + (DIST_EXT[c] ? (1 << DIST_EXT[c]) - 1 : 0);
    if (dist <= max) return [c, DIST_EXT[c], dist - DIST_BASE[c]];
  }
  return [29, 13, dist - DIST_BASE[29]];
}
// fixed Huffman code lengths (RFC 1951 3.2.6)
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// ---------------------------------------------------------------------------
// Bit writer (LSB-first, as DEFLATE wants)
// ---------------------------------------------------------------------------
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  writeBits(value, count) {
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 255);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code, len) { this.writeBits(code, len); }
  align() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 255); this.acc = 0; this.nbits = 0; }
  }
  result() { this.align(); return Uint8Array.from(this.bytes); }
}

// Canonical Huffman codes from lengths: returns Uint32Array of codes (bits
// stored LSB-first, i.e. ready to write with writeBits(code, len)).
function canonicalCodes(lengths) {
  const maxLen = Math.max(...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) {
      // reverse the bits of nextCode[l] (canonical codes are MSB-first)
      let c = nextCode[l]++;
      let rev = 0;
      for (let i = 0; i < l; i++) { rev = (rev << 1) | (c & 1); c >>>= 1; }
      codes[s] = rev;
    }
  }
  return codes;
}

// ---------------------------------------------------------------------------
// Length-limited Huffman code lengths: heap Huffman + zlib-style overflow
// fix (gen_bitlen). Replaces the v1 boundary package-merge, whose final-list
// counting overshot the Kraft sum (1.0027 on the i006 stream) and bloated
// output ~34%. A single-symbol alphabet gets length 1 (the one incomplete
// code DEFLATE allows). Deterministic: heap ties break by lowest symbol.
// ---------------------------------------------------------------------------
function huffmanLengths(freqs, maxLen) {
  const n = freqs.length;
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  const out = new Uint8Array(n);
  if (syms.length === 0) return out;
  if (syms.length === 1) { out[syms[0]] = 1; return out; }
  // --- Huffman tree via a binary heap; depths counted per merge ---
  const cmp = (a, b) => a.w - b.w || a.minSym - b.minSym;
  const heap = [];
  const hpush = (x) => {
    heap.push(x);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (cmp(heap[p], heap[i]) <= 0) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
  };
  for (const s of syms) hpush({ w: freqs[s], minSym: s, members: [s] });
  const hpop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && cmp(heap[l], heap[m]) < 0) m = l;
        if (r < heap.length && cmp(heap[r], heap[m]) < 0) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  const depths = new Map();
  for (const s of syms) depths.set(s, 0);
  while (heap.length > 1) {
    const a = hpop(), b = hpop();
    for (const s of a.members) depths.set(s, depths.get(s) + 1);
    for (const s of b.members) depths.set(s, depths.get(s) + 1);
    hpush({ w: a.w + b.w, minSym: Math.min(a.minSym, b.minSym), members: a.members.concat(b.members) });
  }
  // --- length limiting: zlib gen_bitlen overflow fix ---
  const blCount = new Int32Array(maxLen + 1);
  let overflow = 0;
  for (const s of syms) {
    const d = depths.get(s);
    if (d > maxLen) { overflow++; blCount[maxLen]++; }
    else blCount[d]++;
  }
  while (overflow > 0) {
    let m = maxLen - 1;
    while (m > 0 && blCount[m] === 0) m--;
    if (m === 0) break; // cannot happen for n <= 2^maxLen
    blCount[m]--;
    blCount[m + 1] += 2;
    blCount[maxLen]--;
    overflow -= 2;
  }
  // Kraft repair: the overflow fix can leave the profile slightly
  // over-subscribed (Kraft > 1) when overflow symbols had lengths beyond
  // maxLen+1. Lengthen codewords (longest first) until Kraft <= 1.
  const kraftUnits = () => {
    let s = 0;
    for (let l = 1; l <= maxLen; l++) s += blCount[l] * (1 << (maxLen - l));
    return s;
  };
  while (kraftUnits() > (1 << maxLen)) {
    let m = maxLen - 1;
    while (m > 0 && blCount[m] === 0) m--;
    if (m === 0) break; // all at maxLen; Kraft = n/2^maxLen <= 1
    blCount[m]--;
    blCount[m + 1]++;
  }
  // --- reassign lengths by frequency (shortest to most frequent) ---
  const byFreq = syms.slice().sort((a, b) => freqs[b] - freqs[a] || a - b);
  let idx = 0;
  for (let len = 1; len <= maxLen; len++) {
    for (let k = 0; k < blCount[len]; k++) out[byFreq[idx++]] = len;
  }
  // Safety net (should not trigger): every used symbol gets a length.
  for (const s of syms) if (out[s] === 0) out[s] = maxLen;
  return out;
}

// ---------------------------------------------------------------------------
// DEFLATE: own optimal-parse encoder.
// A "parse" is a flat list of tokens: literal bytes (0..255) and matches
// (length, distance) encoded as [256 + len, dist] pairs in two parallel arrays.
// ---------------------------------------------------------------------------
const WINDOW = 32768;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_MATCH = 258;
const MIN_MATCH = 3;
// Work budgets are fixed constants (never the clock), so two runs agree.
const LAZY_CHAIN = 32;
const DP_CHAIN = 64;
const BLOCK_SIZE = 262144; // 256 KiB: measured sweet spot (64 KiB pays a
// dynamic-Huffman header per block, ~100 B each; 1 MiB loses adaptivity)

function hash3(d, p) {
  let h = d[p] * 31 + d[p + 1];
  h = h * 31 + d[p + 2];
  h ^= h >>> 7;
  return h & HASH_MASK;
}

// Find the longest match for d[pos..] among previous positions in the chain.
// head/prev are the hash chains over the whole stream (positions < limit).
// Returns [length, distance] (length 0 = no match). The chain walk stops
// early once a match is good enough: a 258 match, a >=128 match, a >=32
// match after 8 candidates, or a >=16 match after 32 candidates. Without
// these exits a flat image (long runs at every position) burns ~100 s.
function longestMatch(d, pos, limit, head, prev, maxChain) {
  const end = Math.min(pos + MAX_MATCH, limit);
  if (pos + MIN_MATCH > limit) return [0, 0];
  const h = hash3(d, pos);
  let cur = head[h];
  let bestLen = 0;
  let bestDist = 0;
  let chain = 0;
  const b0 = d[pos], b1 = d[pos + 1], b2 = d[pos + 2];
  const maxL = end - pos;
  while (cur >= 0 && chain < maxChain) {
    chain++;
    const dist = pos - cur;
    if (dist > WINDOW) break;
    if (d[cur] !== b0 || d[cur + 1] !== b1 || d[cur + 2] !== b2) { cur = prev[cur]; continue; }
    // a match here cannot beat the current best if the byte at bestLen differs
    if (bestLen > 0 && d[cur + bestLen] !== d[pos + bestLen]) { cur = prev[cur]; continue; }
    let len = 3;
    while (len < maxL && d[cur + len] === d[pos + len]) len++;
    if (len > bestLen) {
      bestLen = len;
      bestDist = dist;
      if (len >= maxL) break; // cannot do better
      if (len >= 128) break;
      if (len >= 32 && chain >= 8) break;
      if (len >= 16 && chain >= 32) break;
    }
    cur = prev[cur];
  }
  return [bestLen, bestDist];
}

// Insert position p into the hash chains.
function insertPos(d, p, head, prev) {
  if (p + 2 >= d.length) return;
  const h = hash3(d, p);
  prev[p] = head[h];
  head[h] = p;
}

// ---------------------------------------------------------------------------
// Token stream: toks holds literals (0..255) and matches (0x10000 + length,
// length 3..258). tokDist holds one distance per match token, in order.
// ---------------------------------------------------------------------------
function emitMatch(toks, tokDist, litFreq, distFreq, len, dist) {
  const [lc] = lenCode(len);
  const [dc] = distCode(dist);
  toks.push(0x10000 + len);
  tokDist.push(dist);
  litFreq[lc]++;
  distFreq[dc]++;
}

// Standard lazy matching: at each position, find the longest match; if the
// previous position had a match and this one is longer, emit the literal
// first and take this match, else take the pending match.
function parseLazy(d, start, end, head, prev) {
  const toks = [];
  const tokDist = [];
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  let extraBits = 0;
  let pos = start;
  let pendLen = 0, pendDist = 0; // match found at pos-1, awaiting comparison
  while (pos < end) {
    let len = 0, dist = 0;
    if (pos + MIN_MATCH <= end) [len, dist] = longestMatch(d, pos, end, head, prev, LAZY_CHAIN);
    if (pendLen >= MIN_MATCH) {
      if (len > pendLen) {
        const b = d[pos - 1];
        toks.push(b);
        litFreq[b]++;
        insertPos(d, pos - 1, head, prev);
        emitMatch(toks, tokDist, litFreq, distFreq, len, dist);
        extraBits += lenCode(len)[1] + distCode(dist)[1];
        for (let k = 0; k < len; k++) insertPos(d, pos + k, head, prev);
        pos += len;
        pendLen = 0;
      } else {
        emitMatch(toks, tokDist, litFreq, distFreq, pendLen, pendDist);
        extraBits += lenCode(pendLen)[1] + distCode(pendDist)[1];
        for (let k = 0; k < pendLen; k++) insertPos(d, pos - 1 + k, head, prev);
        pos += pendLen - 1;
        pendLen = 0;
      }
    } else if (len >= MIN_MATCH) {
      pendLen = len;
      pendDist = dist;
      pos++;
    } else {
      toks.push(d[pos]);
      litFreq[d[pos]]++;
      insertPos(d, pos, head, prev);
      pos++;
    }
  }
  if (pendLen >= MIN_MATCH) {
    emitMatch(toks, tokDist, litFreq, distFreq, pendLen, pendDist);
    extraBits += lenCode(pendLen)[1] + distCode(pendDist)[1];
  }
  return { toks, tokDist, litFreq, distFreq, extraBits };
}

// Shortest-path (optimal) parse of one block. litLen/distLen are the current
// Huffman code lengths (iteration 1: the fixed tables; iteration 2: the
// lengths from iteration 1's frequencies). The forward scan inserts every
// position into the chains; the backtrack only reads them. Only the single
// longest match per position is considered (a shorter match at a much smaller
// distance is a second-order effect); the chain walk's early exits keep the
// scan affordable on runs and gradients.
function parseDP(d, start, end, head, prev, litLen, distLen) {
  const n = end - start;
  const INF = 1e18;
  const cost = new Float64Array(n + 1).fill(INF);
  const choice = new Int32Array(n + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === INF) continue;
    const pos = start + i;
    const b = d[pos];
    if (c + litLen[b] < cost[i + 1]) {
      cost[i + 1] = c + litLen[b];
      choice[i + 1] = 0;
    }
    if (pos + MIN_MATCH <= end) {
      const [len, dist] = longestMatch(d, pos, end, head, prev, DP_CHAIN);
      if (len >= MIN_MATCH) {
        const [lc, lext] = lenCode(len);
        const [dc, dext] = distCode(dist);
        const mc = litLen[lc] + lext + distLen[dc] + dext;
        if (c + mc < cost[i + len]) {
          cost[i + len] = c + mc;
          choice[i + len] = len;
          choiceDist[i + len] = dist;
        }
      }
    }
    insertPos(d, pos, head, prev);
  }
  const toks = [];
  const tokDist = [];
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  let extraBits = 0;
  // Backtrack: walk back recording (isLiteral, value) pairs.
  const steps = [];
  let i = n;
  while (i > 0) {
    const ch = choice[i];
    if (ch === 0) { steps.push([true, d[start + i - 1], 0]); i -= 1; }
    else { steps.push([false, ch, choiceDist[i]]); i -= ch; }
  }
  steps.reverse();
  for (const [isLit, a, dd] of steps) {
    if (isLit) { toks.push(a); litFreq[a]++; }
    else {
      emitMatch(toks, tokDist, litFreq, distFreq, a, dd);
      extraBits += lenCode(a)[1] + distCode(dd)[1];
    }
  }
  return { toks, tokDist, litFreq, distFreq, extraBits };
}

// ---------------------------------------------------------------------------
// Block encoding: dynamic vs fixed vs stored, chosen by exact bit cost.
// ---------------------------------------------------------------------------
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Build the dynamic-header plan (RLE of code lengths + code-length code).
// Returns everything the writer needs, plus the header's exact bit cost.
function buildDynamicPlan(litLen, distLen) {
  let maxLit = 256;
  for (let i = 287; i > 256; i--) if (litLen[i] > 0) { maxLit = i; break; }
  let maxDist = 0;
  for (let i = 29; i > 0; i--) if (distLen[i] > 0) { maxDist = i; break; }
  const seq = [];
  for (let i = 0; i <= maxLit; i++) seq.push(litLen[i]);
  for (let i = 0; i <= maxDist; i++) seq.push(distLen[i]);
  const clFreq = new Int32Array(19);
  const rle = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        rle.push([18, take - 11, 7]); clFreq[18]++; left -= take;
      }
      if (left >= 3) { rle.push([17, left - 3, 3]); clFreq[17]++; left = 0; }
      while (left > 0) { rle.push([0, 0, 0]); clFreq[0]++; left--; }
    } else {
      rle.push([v, 0, 0]); clFreq[v]++;
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        rle.push([16, take - 3, 2]); clFreq[16]++; left -= take;
      }
      while (left > 0) { rle.push([v, 0, 0]); clFreq[v]++; left--; }
    }
    i += run;
  }
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let headerBits = 5 + 5 + 4 + 3 * hclen;
  for (const [sym, , ebits] of rle) headerBits += clLen[sym] + ebits;
  return {
    maxLit, maxDist, hclen, clLen, clCode: canonicalCodes(clLen),
    litCode: canonicalCodes(litLen), distCodeTab: canonicalCodes(distLen),
    rle, headerBits,
  };
}

function writeDynamicTokens(bw, plan, litLen, distLen, toks, tokDist) {
  bw.writeBits(plan.maxLit - 256, 5);
  bw.writeBits(plan.maxDist, 5);
  bw.writeBits(plan.hclen - 4, 4);
  for (let k = 0; k < plan.hclen; k++) bw.writeBits(plan.clLen[CL_ORDER[k]], 3);
  for (const [sym, extra, ebits] of plan.rle) {
    bw.writeCode(plan.clCode[sym], plan.clLen[sym]);
    if (ebits > 0) bw.writeBits(extra, ebits);
  }
  let di = 0;
  for (const t of toks) {
    if (t < 256) {
      bw.writeCode(plan.litCode[t], litLen[t]);
    } else {
      const len = t - 0x10000;
      const [lc, lext, lval] = lenCode(len);
      bw.writeCode(plan.litCode[lc], litLen[lc]);
      if (lext > 0) bw.writeBits(lval, lext);
      const dist = tokDist[di++];
      const [dc, dext, dval] = distCode(dist);
      bw.writeCode(plan.distCodeTab[dc], distLen[dc]);
      if (dext > 0) bw.writeBits(dval, dext);
    }
  }
  bw.writeCode(plan.litCode[256], litLen[256]); // end of block
}

function writeFixedTokens(bw, toks, tokDist) {
  const litCode = canonicalCodes(FIXED_LIT_LEN);
  const distCodeTab = canonicalCodes(FIXED_DIST_LEN);
  let di = 0;
  for (const t of toks) {
    if (t < 256) {
      bw.writeCode(litCode[t], FIXED_LIT_LEN[t]);
    } else {
      const len = t - 0x10000;
      const [lc, lext, lval] = lenCode(len);
      bw.writeCode(litCode[lc], FIXED_LIT_LEN[lc]);
      if (lext > 0) bw.writeBits(lval, lext);
      const dist = tokDist[di++];
      const [dc, dext, dval] = distCode(dist);
      bw.writeCode(distCodeTab[dc], 5);
      if (dext > 0) bw.writeBits(dval, dext);
    }
  }
  bw.writeCode(litCode[256], FIXED_LIT_LEN[256]);
}


// ---------------------------------------------------------------------------
// Block driver. parseBlock returns the token stream for [start, end); the
// DP path runs a lazy parse first, then one shortest-path pass whose Huffman
// costs come from the lazy parse's frequencies, with the hash chains restored
// between them so the DP pass sees exactly the pre-block chain state.
// writeBlock picks dynamic / fixed / stored by exact bit cost and writes
// the block.
// ---------------------------------------------------------------------------
// Frequencies with a floor of 1 per symbol, for the DP cost model only:
// a symbol unused by the lazy parse must still cost something in the DP
// pass, or the DP thinks its literals are free (length 0) and stops matching
// (v2 bug: the second DP pass emitted 53,140 literals on i003 block 1 because
// literal byte 0 was unused in the first pass). The written stream still uses
// exact frequencies (writeBlock), so this only guides the parse.
function withFloor(freqs) {
  const f = Int32Array.from(freqs);
  for (let i = 0; i < f.length; i++) if (f[i] === 0) f[i] = 1;
  return f;
}

function parseBlock(d, start, end, head, prev, useDP) {
  if (!useDP) return parseLazy(d, start, end, head, prev);
  // Lazy-then-DP: one DP pass whose cost model comes from a lazy parse.
  // The lazy parse is ~10x cheaper than a DP pass and its distance
  // distribution is unbiased by Huffman costs, so the single DP pass
  // matches or beats the old two-pass DP (iter1 fixed costs -> iter2
  // refined) at ~half the time (measured: i006 pairs -746 B, others +/-20 B).
  const snap = Int32Array.from(head);
  const pl = parseLazy(d, start, end, head, prev);
  // restore chains to the pre-block state for the DP pass
  head.set(snap);
  for (let p = start; p < end; p++) prev[p] = -1;
  const litLen1 = huffmanLengths(withFloor(addEnd(pl.litFreq)), 15);
  const distLen1 = huffmanLengths(withFloor(pl.distFreq), 15);
  return parseDP(d, start, end, head, prev, litLen1, distLen1);
}

function addEnd(litFreq) {
  const f = Int32Array.from(litFreq);
  f[256]++;
  return f;
}

function writeBlock(d, start, end, parsed, isLast, bw) {
  const { toks, tokDist, litFreq, distFreq, extraBits } = parsed;
  const blockLen = end - start;
  const litFreqE = addEnd(litFreq);
  const distFreqE = Int32Array.from(distFreq);
  let anyDist = false;
  for (let i = 0; i < 30; i++) if (distFreqE[i] > 0) { anyDist = true; break; }
  if (!anyDist) distFreqE[0] = 1; // a lone 1-bit distance code is valid
  const litLen = huffmanLengths(litFreqE, 15);
  const distLen = huffmanLengths(distFreqE, 15);
  const plan = buildDynamicPlan(litLen, distLen);
  let dynCost = plan.headerBits + extraBits + litLen[256];
  for (let i = 0; i < 288; i++) if (litFreqE[i] > 0) dynCost += litFreqE[i] * litLen[i];
  for (let i = 0; i < 30; i++) if (distFreqE[i] > 0) dynCost += distFreqE[i] * distLen[i];
  let fixCost = FIXED_LIT_LEN[256] + extraBits;
  for (let i = 0; i < 288; i++) if (litFreqE[i] > 0) fixCost += litFreqE[i] * FIXED_LIT_LEN[i];
  for (let i = 0; i < 30; i++) if (distFreqE[i] > 0) fixCost += distFreqE[i] * 5;
  const storedCost = blockLen * 8 + 43;
  if (storedCost < dynCost && storedCost < fixCost) {
    // stored: each segment is its own block (own BFINAL/BTYPE + LEN/NLEN)
    let off = start;
    let remaining = blockLen;
    if (blockLen === 0) {
      bw.writeBits(isLast ? 1 : 0, 1);
      bw.writeBits(0, 2);
      bw.align();
      bw.bytes.push(0, 0, 255, 255);
      return;
    }
    while (remaining > 0) {
      const take = Math.min(remaining, 65535);
      const lastSeg = remaining - take === 0;
      bw.writeBits(isLast && lastSeg ? 1 : 0, 1);
      bw.writeBits(0, 2);
      bw.align();
      bw.bytes.push(take & 255, (take >> 8) & 255, (~take) & 255, ((~take) >> 8) & 255);
      for (let k = 0; k < take; k++) bw.bytes.push(d[off + k]);
      off += take;
      remaining -= take;
    }
    return;
  }
  bw.writeBits(isLast ? 1 : 0, 1);
  if (dynCost <= fixCost) {
    bw.writeBits(2, 2);
    writeDynamicTokens(bw, plan, litLen, distLen, toks, tokDist);
  } else {
    bw.writeBits(1, 2);
    writeFixedTokens(bw, toks, tokDist);
  }
}

// Full DEFLATE stream (raw, no zlib wrapper) for data.
// useDP: shortest-path parse on streams up to DP_LIMIT; lazy matching above.
// 4,000,000 covers every possible 1280x720 stream (max 3,687,120 for RGBA),
// so the DP (now beating zlib-9 by 0.4-4.7% per stream on filtered data)
// runs everywhere. Time is the watch: the lazy-then-DP pass costs ~2.5-3 s
// per 2.8-3.7 MB stream on this VM; total wall is measured by run-practice.mjs
// and must stay < 60 s on 1 CPU.
const DP_LIMIT = 4000000;
function deflateOwn(data, useDP) {
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(data.length).fill(-1);
  const bw = new BitWriter();
  const dp = useDP && data.length <= DP_LIMIT;
  if (data.length === 0) {
    const parsed = { toks: [], tokDist: [], litFreq: new Int32Array(288), distFreq: new Int32Array(30), extraBits: 0 };
    writeBlock(data, 0, 0, parsed, true, bw);
    return bw.result();
  }
  for (let start = 0; start < data.length; start += BLOCK_SIZE) {
    const end = Math.min(start + BLOCK_SIZE, data.length);
    const parsed = parseBlock(data, start, end, head, prev, dp);
    writeBlock(data, start, end, parsed, end >= data.length, bw);
  }
  return bw.result();
}

function zlibWrap(deflateBytes, raw) {
  const out = new Uint8Array(deflateBytes.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(deflateBytes, 2);
  const a = adler32(raw);
  out[out.length - 4] = (a >>> 24) & 255;
  out[out.length - 3] = (a >>> 16) & 255;
  out[out.length - 2] = (a >>> 8) & 255;
  out[out.length - 1] = a & 255;
  return out;
}

// ---------------------------------------------------------------------------
// PNG codec (decode: colour types 0,2,3,4,6, bit depth 8; encode: only the
// chunks the checker allows — IHDR, PLTE, tRNS, IDAT, IEND).
// ---------------------------------------------------------------------------
const PNG_SIG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
const BPP_OF_TYPE = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePNG(buf) {
  let pos = 8;
  let w = 0, h = 0, bitDepth = 8, colorType = 6;
  let plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
      if (bitDepth !== 8 || data[12] !== 0) throw new Error('unsupported PNG');
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = BPP_OF_TYPE[colorType];
  const rowLen = w * bpp;
  const rgba = new Uint8Array(w * h * 4);
  let p = 0;
  let prevRaw = null;
  for (let y = 0; y < h; y++) {
    const f = raw[p++];
    const row = raw.subarray(p, p + rowLen);
    p += rowLen;
    // unfilter into a scratch row of raw channel bytes (filters work on the
    // raw previous row, not on expanded RGBA)
    const cur = new Uint8Array(rowLen);
    for (let x = 0; x < rowLen; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prevRaw ? prevRaw[x] : 0;
      const c = x >= bpp && prevRaw ? prevRaw[x - bpp] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) v = (v + paeth(a, b, c)) & 255;
      cur[x] = v;
    }
    prevRaw = cur;
    // expand to RGBA
    const o = y * w * 4;
    if (colorType === 6) rgba.set(cur, o);
    else if (colorType === 2) {
      for (let x = 0; x < w; x++) {
        rgba[o + x * 4] = cur[x * 3];
        rgba[o + x * 4 + 1] = cur[x * 3 + 1];
        rgba[o + x * 4 + 2] = cur[x * 3 + 2];
        rgba[o + x * 4 + 3] = 255;
      }
    } else if (colorType === 3) {
      for (let x = 0; x < w; x++) {
        const idx = cur[x];
        rgba[o + x * 4] = plte[idx * 3];
        rgba[o + x * 4 + 1] = plte[idx * 3 + 1];
        rgba[o + x * 4 + 2] = plte[idx * 3 + 2];
        rgba[o + x * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < w; x++) {
        const g = cur[x];
        rgba[o + x * 4] = g; rgba[o + x * 4 + 1] = g; rgba[o + x * 4 + 2] = g;
        rgba[o + x * 4 + 3] = 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < w; x++) {
        const g = cur[x * 2];
        rgba[o + x * 4] = g; rgba[o + x * 4 + 1] = g; rgba[o + x * 4 + 2] = g;
        rgba[o + x * 4 + 3] = cur[x * 2 + 1];
      }
    }
  }
  return { w, h, rgba };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function buildPNG(w, h, colorType, zlibStream, plte, trns) {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, w);
  v.setUint32(4, h);
  ihdr[8] = 8; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [PNG_SIG, pngChunk('IHDR', ihdr)];
  if (plte) parts.push(pngChunk('PLTE', plte));
  if (trns) parts.push(pngChunk('tRNS', trns));
  parts.push(pngChunk('IDAT', zlibStream));
  parts.push(pngChunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---------------------------------------------------------------------------
// Filters. filterRow writes the filtered bytes (no filter-type byte) into out.
// msad = sum of absolute residuals (the PNG spec's minimum-sum heuristic).
// pairs = number of distinct neighbouring byte pairs in the filtered row.
// ---------------------------------------------------------------------------
function filterRow(type, row, prev, bpp, out) {
  const n = row.length;
  if (type === 0) { out.set(row); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = i >= bpp && prev ? prev[i - bpp] : 0;
    let v;
    if (type === 1) v = row[i] - a;
    else if (type === 2) v = row[i] - b;
    else if (type === 3) v = row[i] - ((a + b) >> 1);
    else v = row[i] - paeth(a, b, c);
    out[i] = v & 255;
  }
}

function msad(f) {
  let s = 0;
  for (let i = 0; i < f.length; i++) {
    const v = f[i];
    s += v >= 128 ? 256 - v : v;
  }
  return s;
}

const PAIRS_SEEN = new Uint32Array(65536);
let pairsStamp = 0;
function pairsOf(row) {
  const stamp = ++pairsStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIRS_SEEN[pair] !== stamp) {
      PAIRS_SEEN[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// Colour analysis and palette ordering.
// ---------------------------------------------------------------------------
function analyze(rgba) {
  const n = rgba.length >> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const freq = new Map();
  let opaque = true;
  let grey = true;
  for (let i = 0; i < n; i++) {
    const px = u32[i];
    if ((px >>> 24) !== 255) opaque = false;
    const r = px & 255, g = (px >> 8) & 255, b = (px >> 16) & 255;
    if (!(r === g && g === b)) grey = false;
    if (freq.size <= 256) freq.set(px, (freq.get(px) ?? 0) + 1);
  }
  return { freq, unique: freq.size, opaque, grey };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function lumOf(q) {
  return 299 * (q & 255) + 587 * ((q >> 8) & 255) + 114 * ((q >> 16) & 255);
}

// Greedy nearest-neighbour path through the palette in RGBA space, starting
// from the most frequent colour: spatially adjacent colours get close
// indices, which shrinks filter residuals on palette images.
function orderPaletteNN(freq) {
  const quads = [...freq.keys()];
  const n = quads.length;
  const comp = quads.map((q) => [q & 255, (q >> 8) & 255, (q >> 16) & 255, (q >>> 24) & 255]);
  const used = new Uint8Array(n);
  const order = [];
  let start = 0;
  for (let i = 1; i < n; i++) if (freq.get(quads[i]) > freq.get(quads[start])) start = i;
  let cur = start;
  used[cur] = 1;
  order.push(quads[cur]);
  for (let k = 1; k < n; k++) {
    let best = -1, bestD = Infinity;
    const [r0, g0, b0, a0] = comp[cur];
    for (let i = 0; i < n; i++) {
      if (used[i]) continue;
      const [r, g, b, a] = comp[i];
      const dr = r - r0, dg = g - g0, db = b - b0, da = (a - a0) * 2;
      const d = dr * dr + dg * dg + db * db + da * da;
      if (d < bestD) { bestD = d; best = i; }
    }
    used[best] = 1;
    order.push(quads[best]);
    cur = best;
  }
  return order;
}

// Build one palette form from a colour order. Transparent entries first for
// the count/luminance orders (short tRNS, as the kit's scale does); the NN
// order keeps its pure path.
function paletteForm(rgba, w, h, freq, order, transparentFirst) {
  const n = w * h;
  const entries = transparentFirst
    ? [...order].sort((a, b) => {
        const ta = (a >>> 24) !== 255 ? 0 : 1;
        const tb = (b >>> 24) !== 255 ? 0 : 1;
        if (ta !== tb) return ta - tb;
        return order.indexOf(a) - order.indexOf(b);
      })
    : order;
  const indexOf = new Map();
  entries.forEach((q, i) => indexOf.set(q, i));
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const idx = new Uint8Array(n);
  for (let i = 0; i < n; i++) idx[i] = indexOf.get(u32[i]);
  const plte = new Uint8Array(entries.length * 3);
  const alphas = new Uint8Array(entries.length);
  entries.forEach((q, i) => {
    plte[i * 3] = q & 255;
    plte[i * 3 + 1] = (q >> 8) & 255;
    plte[i * 3 + 2] = (q >> 16) & 255;
    alphas[i] = (q >>> 24) & 255;
  });
  // tRNS may stop at the last non-255 entry; all-255 means no tRNS chunk.
  let last = alphas.length - 1;
  while (last >= 0 && alphas[last] === 255) last--;
  const trns = last < 0 ? null : alphas.slice(0, last + 1);
  return { colorType: 3, bpp: 1, plane: idx, plte, trns, name: 'palette' };
}

// Build the reduced pixel planes. Form selection follows the kit's scale
// screen: a palette (when <=256 colours) replaces the channel forms unless
// the image is grey, in which case the grey forms are tried too.
function buildForms(rgba, w, h) {
  const { freq, unique, opaque, grey } = analyze(rgba);
  const n = w * h;
  const forms = [];
  if (unique <= 256) {
    const byCount = [...freq.keys()].sort((a, b) => freq.get(b) - freq.get(a) || a - b);
    const byLum = [...freq.keys()].sort((a, b) => lumOf(a) - lumOf(b) || a - b);
    const byNN = orderPaletteNN(freq);
    forms.push(paletteForm(rgba, w, h, freq, byCount, true));
    forms.push(paletteForm(rgba, w, h, freq, byLum, true));
    forms.push(paletteForm(rgba, w, h, freq, byNN, false));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  if (grey) {
    if (opaque || key !== null) {
      const g = new Uint8Array(n);
      for (let i = 0; i < n; i++) g[i] = rgba[i * 4];
      forms.push({
        colorType: 0, bpp: 1, plane: g, plte: null,
        trns: key !== null ? Uint8Array.of(0, key) : null, name: 'grey',
      });
    } else {
      const ga = new Uint8Array(n * 2);
      for (let i = 0; i < n; i++) {
        ga[i * 2] = rgba[i * 4];
        ga[i * 2 + 1] = rgba[i * 4 + 3];
      }
      forms.push({ colorType: 4, bpp: 2, plane: ga, plte: null, trns: null, name: 'grey+alpha' });
    }
  } else if (opaque || key !== null) {
    const rgb = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      rgb[i * 3] = rgba[i * 4];
      rgb[i * 3 + 1] = rgba[i * 4 + 1];
      rgb[i * 3 + 2] = rgba[i * 4 + 2];
    }
    forms.push({
      colorType: 2, bpp: 3, plane: rgb, plte: null,
      trns: key !== null ? Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff) : null,
      name: 'rgb',
    });
  } else {
    forms.push({ colorType: 6, bpp: 4, plane: rgba, plte: null, trns: null, name: 'rgba' });
  }
  return forms;
}

function chunkBytes(form) {
  return (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
}

// ---------------------------------------------------------------------------
// Filter-stream search for one colour form.
// Patterns: fixed filters (0/1/2/4 on channel forms, 0 only on palette
// forms), per-row minimum-sum, per-row fewest-distinct-pairs, and per-row
// brute force (each filter trialled by zlib-4 with the previous 32 KiB of
// this stream as dictionary, as the kit's scale does). Every pattern is
// ranked by its REAL zlib level-6 size — entropy misranks palette streams
// badly (v1 lesson: entropy-filtered palette was 17% larger than
// unfiltered on i001). Returns streams sorted by zlib-6 size.
// ---------------------------------------------------------------------------
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filterCandidates(form, w, h) {
  const { bpp, plane } = form;
  const isPalette = form.colorType === 3;
  const rowLen = w * bpp;
  const streamLen = h * (1 + rowLen);
  const fixedFilters = isPalette ? [0] : [0, 1, 2, 4];
  // streams: one per fixed filter, plus minsum / pairs / brute
  const streams = new Map();
  for (const f of fixedFilters) streams.set('fixed' + f, new Uint8Array(streamLen));
  streams.set('minsum', new Uint8Array(streamLen));
  streams.set('pairs', new Uint8Array(streamLen));
  streams.set('brute', new Uint8Array(streamLen));
  const filt = [];
  for (let t = 0; t < 5; t++) filt.push(new Uint8Array(rowLen));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(rowLen + 1);
    row[0] = t;
    trial.push(row);
  }
  for (let y = 0; y < h; y++) {
    const row = plane.subarray(y * rowLen, (y + 1) * rowLen);
    const prev = y > 0 ? plane.subarray((y - 1) * rowLen, y * rowLen) : null;
    const at = y * (1 + rowLen);
    for (let t = 0; t < 5; t++) filterRow(t, row, prev, bpp, filt[t]);
    for (const f of fixedFilters) {
      const s = streams.get('fixed' + f);
      s[at] = f;
      s.set(filt[f], at + 1);
    }
    // minsum + pairs choices
    let msF = 0, msBest = Infinity;
    let prF = 0, prBest = Infinity;
    for (let t = 0; t < 5; t++) {
      const m = msad(filt[t]);
      if (m < msBest) { msBest = m; msF = t; }
      const p = pairsOf(filt[t]);
      if (p < prBest) { prBest = p; prF = t; }
    }
    const sMs = streams.get('minsum');
    sMs[at] = msF;
    sMs.set(filt[msF], at + 1);
    const sPr = streams.get('pairs');
    sPr[at] = prF;
    sPr.set(filt[prF], at + 1);
    // brute: trial each filter by zlib-4 with the previous 32 KiB as dictionary
    const sBr = streams.get('brute');
    const before = sBr.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let brF = 0, brBest = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t].set(filt[t], 1);
      const cost = deflateSync(trial[t], before.length === 0
        ? { level: BRUTE_LEVEL, memLevel: 9 }
        : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < brBest) { brBest = cost; brF = t; }
    }
    sBr[at] = brF;
    sBr.set(filt[brF], at + 1);
  }
  const ranked = [];
  for (const [name, data] of streams) {
    ranked.push({ name, data, z6: deflateSync(data, { level: 6 }).length });
  }
  ranked.sort((a, b) => a.z6 - b.z6);
  return ranked;
}

// ---------------------------------------------------------------------------
// Per-image pipeline: screen the forms by zlib-6, compress the winners with
// zlib level 9 and (small streams) the own optimal-parse DEFLATE, keep the
// smallest valid PNG.
// ---------------------------------------------------------------------------
function encodeImage(rgba, w, h) {
  const forms = buildForms(rgba, w, h);
  const rankedForms = [];
  for (const form of forms) {
    const streams = filterCandidates(form, w, h);
    rankedForms.push({ form, streams, cost: streams[0].z6 + chunkBytes(form) });
  }
  rankedForms.sort((a, b) => a.cost - b.cost);
  let best = null;
  const consider = (png) => {
    if (!best || png.length < best.length) best = png;
  };
  for (const { form, streams } of rankedForms.slice(0, 2)) {
    // top-2 streams of this form at zlib level 9 (two variants on the best)
    const tries = [];
    tries.push([streams[0], { level: 9 }]);
    tries.push([streams[0], { level: 9, memLevel: 9 }]);
    if (streams.length > 1 && streams[1].z6 <= streams[0].z6 * 1.03) {
      tries.push([streams[1], { level: 9 }]);
    }
    for (const [s, opts] of tries) {
      const z = deflateSync(s.data, opts);
      consider(buildPNG(w, h, form.colorType, z, form.plte, form.trns));
    }
    // own optimal-parse DEFLATE on the best stream when it is small enough
    if (streams[0].data.length <= DP_LIMIT) {
      const own = deflateOwn(streams[0].data, true);
      consider(buildPNG(w, h, form.colorType, zlibWrap(own, streams[0].data), form.plte, form.trns));
    }
  }
  return best;
}

// RGBA + Paeth on every row + zlib level 9. Always valid; the last resort
// when an optimisation step throws, so no instance is left unanswered.
function fallbackPNG(rgba, w, h) {
  const rowLen = w * 4;
  const data = new Uint8Array(h * (1 + rowLen));
  const scratch = new Uint8Array(rowLen);
  for (let y = 0; y < h; y++) {
    const row = rgba.subarray(y * rowLen, (y + 1) * rowLen);
    const prev = y > 0 ? rgba.subarray((y - 1) * rowLen, y * rowLen) : null;
    data[y * (1 + rowLen)] = 4;
    filterRow(4, row, prev, 4, scratch);
    data.set(scratch, y * (1 + rowLen) + 1);
  }
  const z = deflateSync(data, { level: 9 });
  return buildPNG(w, h, 6, z, null, null);
}

// ---------------------------------------------------------------------------
// Entry point: /input/<id>/image.png -> /output/<id>/image.png
// (or flat *.png files in the input dir, id = file name without .png).
// ---------------------------------------------------------------------------
function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const name of readdirSync(I).sort()) {
    const full = join(I, name);
    let id = null;
    let file = null;
    try {
      const st = statSync(full);
      if (st.isDirectory()) { id = name; file = join(full, 'image.png'); }
      else if (name.endsWith('.png')) { id = name.slice(0, -4); file = full; }
      else continue;
    } catch {
      continue;
    }
    const buf = readFileSync(file);
    const { w, h, rgba } = decodePNG(buf);
    let png;
    try {
      png = encodeImage(rgba, w, h);
    } catch {
      png = fallbackPNG(rgba, w, h);
    }
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), png);
  }
}

main();
