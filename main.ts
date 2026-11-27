import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";

const W = 1280;
const H = 720;
const BLOCK_TARGET = 262144;
const MAX_CHAIN = 64;
const GOOD_LEN = 32;

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  const n = data.length;
  let i = 0;
  while (i < n) {
    const end = Math.min(i + 5552, n);
    while (i < end) {
      a += data[i];
      b += a;
      i++;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(buf: Buffer): Decoded {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error("not a PNG");
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  let plte: Buffer | null = null;
  let trns: Buffer | null = null;
  const idat: Buffer[] = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") {
      plte = Buffer.from(data);
    } else if (type === "tRNS") {
      trns = Buffer.from(data);
    } else if (type === "IDAT") {
      idat.push(Buffer.from(data));
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error("unsupported PNG input");
  const bppMap: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = bppMap[colorType];
  if (!bpp) throw new Error("unsupported colour type");
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const rowBytes = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  let p = 0;
  const prev = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const row = raw.subarray(p, p + rowBytes);
    p += rowBytes;
    const cur = new Uint8Array(rowBytes);
    for (let i = 0; i < rowBytes; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = row[i];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      cur[i] = v;
    }
    prev.set(cur);
    const outBase = y * width * 4;
    for (let x = 0; x < width; x++) {
      const s = x * bpp;
      const d = outBase + x * 4;
      if (colorType === 6) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s + 1];
        rgba[d + 2] = cur[s + 2];
        rgba[d + 3] = cur[s + 3];
      } else if (colorType === 2) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s + 1];
        rgba[d + 2] = cur[s + 2];
        rgba[d + 3] = 255;
        if (trns && trns.length >= 6 && cur[s] === trns[1] && cur[s + 1] === trns[3] && cur[s + 2] === trns[5]) rgba[d + 3] = 0;
      } else if (colorType === 0) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s];
        rgba[d + 2] = cur[s];
        rgba[d + 3] = 255;
        if (trns && trns.length >= 2 && cur[s] === trns[1]) rgba[d + 3] = 0;
      } else if (colorType === 4) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s];
        rgba[d + 2] = cur[s];
        rgba[d + 3] = cur[s + 1];
      } else if (colorType === 3) {
        const idx = cur[s] * 3;
        rgba[d] = plte ? plte[idx] : 0;
        rgba[d + 1] = plte ? plte[idx + 1] : 0;
        rgba[d + 2] = plte ? plte[idx + 2] : 0;
        rgba[d + 3] = trns && cur[s] < trns.length ? trns[cur[s]] : 255;
      }
    }
  }
  return { width, height, rgba };
}

interface Form {
  colorType: number;
  bpp: number;
  plte: Buffer | null;
  trns: Buffer | null;
  rows: Uint8Array;
}

function chooseForm(rgba: Uint8Array, width: number, height: number): Form {
  const n = width * height;
  const counts = new Map<number, number>();
  let grey = true;
  let opaque = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    const key = ((r * 256 + g) * 256 + b) * 256 + a;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  if (grey && opaque) {
    const rows = new Uint8Array(n);
    for (let i = 0; i < n; i++) rows[i] = rgba[i * 4];
    return { colorType: 0, bpp: 1, plte: null, trns: null, rows };
  }
  if (grey) {
    const rows = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      rows[i * 2] = rgba[i * 4];
      rows[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return { colorType: 4, bpp: 2, plte: null, trns: null, rows };
  }
  if (counts.size <= 256) {
    const entries: Array<{ key: number; count: number }> = [];
    counts.forEach((count, key) => entries.push({ key, count }));
    entries.sort((x, y) => y.count - x.count);
    const used = new Array<boolean>(entries.length).fill(false);
    const order: number[] = [];
    let cur = 0;
    used[0] = true;
    order.push(0);
    const comp = (key: number, shift: number): number => (key >>> shift) & 0xff;
    for (let step = 1; step < entries.length; step++) {
      const ck = entries[cur].key;
      let best = -1;
      let bestD = Infinity;
      for (let j = 0; j < entries.length; j++) {
        if (used[j]) continue;
        const k = entries[j].key;
        const dr = comp(ck, 24) - comp(k, 24);
        const dg = comp(ck, 16) - comp(k, 16);
        const db = comp(ck, 8) - comp(k, 8);
        const da = comp(ck, 0) - comp(k, 0);
        const d = dr * dr * 2 + dg * dg * 2 + db * db * 2 + da * da;
        if (d < bestD) {
          bestD = d;
          best = j;
        }
      }
      used[best] = true;
      order.push(best);
      cur = best;
    }
    const plte = Buffer.alloc(entries.length * 3);
    const trnsList: number[] = [];
    let needTrns = false;
    const indexOf = new Map<number, number>();
    for (let i = 0; i < order.length; i++) {
      const e = entries[order[i]];
      indexOf.set(e.key, i);
      plte[i * 3] = comp(e.key, 24);
      plte[i * 3 + 1] = comp(e.key, 16);
      plte[i * 3 + 2] = comp(e.key, 8);
      const a = comp(e.key, 0);
      trnsList.push(a);
      if (a !== 255) needTrns = true;
    }
    let trns: Buffer | null = null;
    if (needTrns) {
      let last = trnsList.length - 1;
      while (last > 0 && trnsList[last] === 255) last--;
      trns = Buffer.from(trnsList.slice(0, last + 1));
    }
    const rows = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const key = ((rgba[i * 4] * 256 + rgba[i * 4 + 1]) * 256 + rgba[i * 4 + 2]) * 256 + rgba[i * 4 + 3];
      rows[i] = indexOf.get(key) as number;
    }
    return { colorType: 3, bpp: 1, plte, trns, rows };
  }
  if (opaque) {
    const rows = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      rows[i * 3] = rgba[i * 4];
      rows[i * 3 + 1] = rgba[i * 4 + 1];
      rows[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return { colorType: 2, bpp: 3, plte: null, trns: null, rows };
  }
  return { colorType: 6, bpp: 4, plte: null, trns: null, rows: Uint8Array.from(rgba) };
}

function filterRows(form: Form, width: number, height: number): Uint8Array {
  const bpp = form.bpp;
  const rowBytes = width * bpp;
  const out = new Uint8Array((rowBytes + 1) * height);
  const cand: Uint8Array[] = [];
  for (let f = 0; f < 5; f++) cand.push(new Uint8Array(rowBytes));
  const filterRow = (row: Uint8Array, prevRow: Uint8Array, f: number, c: Uint8Array): void => {
    for (let i = 0; i < rowBytes; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prevRow[i];
      const cc = i >= bpp ? prevRow[i - bpp] : 0;
      let v = row[i];
      if (f === 1) v = (v - a) & 0xff;
      else if (f === 2) v = (v - b) & 0xff;
      else if (f === 3) v = (v - ((a + b) >> 1)) & 0xff;
      else if (f === 4) v = (v - paeth(a, b, cc)) & 0xff;
      c[i] = v;
    }
  };
  const scoreAbs = (c: Uint8Array): number => {
    let score = 0;
    for (let i = 0; i < rowBytes; i++) {
      const s = c[i] >= 128 ? c[i] - 256 : c[i];
      score += s < 0 ? -s : s;
    }
    return score;
  };
  const prev = new Uint8Array(rowBytes);
  let op = 0;
  for (let y = 0; y < height; y++) {
    const row = form.rows.subarray(y * rowBytes, (y + 1) * rowBytes);
    let bestF = 0;
    let bestScore = Infinity;
    for (let f = 0; f < 5; f++) {
      filterRow(row, prev, f, cand[f]);
      const score = scoreAbs(cand[f]);
      if (score < bestScore) {
        bestScore = score;
        bestF = f;
      }
    }
    out[op++] = bestF;
    out.set(cand[bestF], op);
    op += rowBytes;
    prev.set(row);
  }
  const cost = new Float64Array(256);
  for (let iter = 0; iter < 2; iter++) {
    const freq = new Float64Array(256);
    for (let i = 0; i < out.length; i++) freq[out[i]]++;
    const total = out.length;
    for (let b = 0; b < 256; b++) {
      cost[b] = -Math.log2((freq[b] + 0.5) / (total + 128)) * 1024;
    }
    prev.fill(0);
    op = 0;
    for (let y = 0; y < height; y++) {
      const row = form.rows.subarray(y * rowBytes, (y + 1) * rowBytes);
      let bestF = 0;
      let bestScore = Infinity;
      for (let f = 0; f < 5; f++) {
        filterRow(row, prev, f, cand[f]);
        let score = cost[f];
        const c = cand[f];
        for (let i = 0; i < rowBytes; i++) score += cost[c[i]];
        if (score < bestScore) {
          bestScore = score;
          bestF = f;
        }
      }
      out[op++] = bestF;
      out.set(cand[bestF], op);
      op += rowBytes;
      prev.set(row);
    }
  }
  return out;
}

class BitWriter {
  bytes: number[] = [];
  bitBuf = 0;
  bitCnt = 0;
  writeBits(value: number, count: number): void {
    this.bitBuf |= (value << this.bitCnt) >>> 0;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeBit(bit: number): void {
    this.writeBits(bit, 1);
  }
  alignByte(): void {
    if (this.bitCnt > 0) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  toBuffer(): Buffer {
    this.alignByte();
    return Buffer.from(this.bytes);
  }
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | ((code >> i) & 1);
  }
  return r;
}

function buildLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const symbols: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) symbols.push(i);
  if (symbols.length === 0) return lengths;
  if (symbols.length === 1) {
    lengths[symbols[0]] = 1;
    const other = symbols[0] === 0 ? 1 : 0;
    if (other < n) lengths[other] = 1;
    return lengths;
  }
  interface Node {
    freq: number;
    sym: number;
    left: Node | null;
    right: Node | null;
  }
  let nodes: Node[] = symbols.map((s) => ({ freq: freq[s], sym: s, left: null, right: null }));
  nodes.sort((a, b) => a.freq - b.freq || a.sym - b.sym);
  while (nodes.length > 1) {
    const a = nodes.shift() as Node;
    const b = nodes.shift() as Node;
    const parent: Node = { freq: a.freq + b.freq, sym: -1, left: a, right: b };
    let idx = 0;
    while (idx < nodes.length && nodes[idx].freq < parent.freq) idx++;
    nodes.splice(idx, 0, parent);
  }
  const assign = (node: Node, depth: number): void => {
    if (node.sym >= 0) {
      lengths[node.sym] = depth;
      return;
    }
    assign(node.left as Node, depth + 1);
    assign(node.right as Node, depth + 1);
  };
  assign(nodes[0], 0);
  const blCount = new Array<number>(maxBits + 2).fill(0);
  let overflow = 0;
  for (let i = 0; i < n; i++) {
    if (lengths[i] > 0) {
      if (lengths[i] > maxBits) {
        overflow++;
        lengths[i] = maxBits;
      }
      blCount[lengths[i]]++;
    }
  }
  if (overflow > 0) {
    let bits = maxBits - 1;
    while (overflow > 0) {
      while (bits > 0 && blCount[bits] === 0) bits--;
      if (bits === 0) break;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    }
    const sorted = symbols.slice().sort((a, b) => freq[b] - freq[a] || a - b);
    let si = 0;
    for (let len = 1; len <= maxBits; len++) {
      for (let k = 0; k < blCount[len]; k++) {
        if (si < sorted.length) lengths[sorted[si++]] = len;
      }
    }
    while (si < sorted.length) lengths[sorted[si++]] = maxBits;
  }
  return lengths;
}

function canonicalCodes(lengths: Uint8Array): { code: number; len: number }[] {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Array<number>(maxLen + 1).fill(0);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Array<number>(maxLen + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const out: { code: number; len: number }[] = [];
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i];
    if (len === 0) {
      out.push({ code: 0, len: 0 });
    } else {
      out.push({ code: reverseBits(nextCode[len]++, len), len });
    }
  }
  return out;
}

function lengthSymbol(len: number): [number, number] {
  for (let i = LEN_BASE.length - 1; i >= 0; i--) {
    if (len >= LEN_BASE[i]) return [257 + i, len - LEN_BASE[i]];
  }
  return [257, 0];
}

function distSymbol(dist: number): [number, number] {
  for (let i = DIST_BASE.length - 1; i >= 0; i--) {
    if (dist >= DIST_BASE[i]) return [i, dist - DIST_BASE[i]];
  }
  return [0, 0];
}

interface Tokens {
  isMatch: Uint8Array;
  val: Uint16Array;
  dist: Uint16Array;
  count: number;
}

function parseLz(data: Uint8Array): Tokens {
  const n = data.length;
  const cap = n + 16;
  const isMatch = new Uint8Array(cap);
  const val = new Uint16Array(cap);
  const dist = new Uint16Array(cap);
  let count = 0;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const insert = (pos: number): void => {
    const h = ((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & 0x7fff;
    prev[pos] = head[h];
    head[h] = pos;
  };
  const findMatch = (pos: number): [number, number] => {
    const maxLen = Math.min(258, n - pos);
    if (maxLen < 3) return [0, 0];
    const h = ((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & 0x7fff;
    let cand = head[h];
    let bestLen = 0;
    let bestDist = 0;
    let chain = 0;
    let limit = MAX_CHAIN;
    while (cand >= 0 && chain < limit) {
      if (pos - cand > 32768) break;
      if (data[cand + bestLen] === data[pos + bestLen]) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[pos + l]) l++;
        if (l > bestLen) {
          bestLen = l;
          bestDist = pos - cand;
          if (l >= maxLen) break;
          if (l >= GOOD_LEN) limit = 8;
        }
      }
      cand = prev[cand];
      chain++;
    }
    return [bestLen, bestDist];
  };
  let pos = 0;
  let prevLen = 0;
  let prevDist = 0;
  let prevReady = false;
  while (pos < n) {
    let curLen = 0;
    let curDist = 0;
    if (pos + 3 <= n) {
      const m = findMatch(pos);
      curLen = m[0];
      curDist = m[1];
    }
    if (prevReady && prevLen >= 3 && curLen <= prevLen) {
      isMatch[count] = 1;
      val[count] = prevLen;
      dist[count] = prevDist;
      count++;
      const end = pos - 1 + prevLen;
      for (let p = pos; p < end && p + 3 <= n; p++) insert(p);
      pos = end;
      prevReady = false;
      prevLen = 0;
    } else {
      if (prevReady) {
        isMatch[count] = 0;
        val[count] = data[pos - 1];
        dist[count] = 0;
        count++;
      }
      prevLen = curLen;
      prevDist = curDist;
      prevReady = true;
      if (pos + 3 <= n) insert(pos);
      pos++;
    }
  }
  if (prevReady) {
    if (prevLen >= 3) {
      isMatch[count] = 1;
      val[count] = prevLen;
      dist[count] = prevDist;
    } else {
      isMatch[count] = 0;
      val[count] = data[n - 1];
      dist[count] = 0;
    }
    count++;
  }
  return { isMatch, val, dist, count };
}

function emitTokens(
  w: BitWriter,
  litCodes: { code: number; len: number }[],
  distCodes: { code: number; len: number }[],
  tokens: Tokens,
  start: number,
  end: number
): void {
  for (let t = start; t < end; t++) {
    if (tokens.isMatch[t] === 0) {
      const c = litCodes[tokens.val[t]];
      w.writeBits(c.code, c.len);
    } else {
      const [lsym, lextra] = lengthSymbol(tokens.val[t]);
      const lc = litCodes[lsym];
      w.writeBits(lc.code, lc.len);
      if (LEN_EXTRA[lsym - 257] > 0) w.writeBits(lextra, LEN_EXTRA[lsym - 257]);
      const [dsym, dextra] = distSymbol(tokens.dist[t]);
      const dc = distCodes[dsym];
      w.writeBits(dc.code, dc.len);
      if (DIST_EXTRA[dsym] > 0) w.writeBits(dextra, DIST_EXTRA[dsym]);
    }
  }
  const e = litCodes[256];
  w.writeBits(e.code, e.len);
}

function encodeFixedBlock(w: BitWriter, tokens: Tokens, start: number, end: number, final: boolean): void {
  w.writeBit(final ? 1 : 0);
  w.writeBits(1, 2);
  const litLen = new Uint8Array(288);
  for (let i = 0; i < 144; i++) litLen[i] = 8;
  for (let i = 144; i < 256; i++) litLen[i] = 9;
  for (let i = 256; i < 280; i++) litLen[i] = 7;
  for (let i = 280; i < 288; i++) litLen[i] = 8;
  const distLen = new Uint8Array(30).fill(5);
  emitTokens(w, canonicalCodes(litLen), canonicalCodes(distLen), tokens, start, end);
}

function encodeDynamicBlock(w: BitWriter, tokens: Tokens, start: number, end: number, final: boolean): void {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let t = start; t < end; t++) {
    if (tokens.isMatch[t] === 0) {
      litFreq[tokens.val[t]]++;
    } else {
      const [lsym] = lengthSymbol(tokens.val[t]);
      litFreq[lsym]++;
      const [dsym] = distSymbol(tokens.dist[t]);
      distFreq[dsym]++;
    }
  }
  litFreq[256]++;
  const litLengths = buildLengths(litFreq, 15);
  const distLengths = buildLengths(distFreq, 15);
  let nLit = 288;
  while (nLit > 257 && litLengths[nLit - 1] === 0) nLit--;
  let nDist = 30;
  while (nDist > 1 && distLengths[nDist - 1] === 0) nDist--;
  const allLens: number[] = [];
  for (let i = 0; i < nLit; i++) allLens.push(litLengths[i]);
  for (let i = 0; i < nDist; i++) allLens.push(distLengths[i]);
  const clFreq = new Uint32Array(19);
  const rle: number[] = [];
  let i = 0;
  while (i < allLens.length) {
    const v = allLens[i];
    let run = 1;
    while (i + run < allLens.length && allLens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        rle.push(18, take);
        clFreq[18]++;
        r -= take;
      }
      if (r >= 3) {
        rle.push(17, r);
        clFreq[17]++;
        r = 0;
      }
      for (let k = 0; k < r; k++) {
        rle.push(0);
        clFreq[0]++;
      }
    } else {
      rle.push(v);
      clFreq[v]++;
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        rle.push(16, take);
        clFreq[16]++;
        r -= take;
      }
      for (let k = 0; k < r; k++) {
        rle.push(v);
        clFreq[v]++;
      }
    }
    i += run;
  }
  const clLengths = buildLengths(clFreq, 7);
  let nCl = 19;
  while (nCl > 4 && clLengths[CL_ORDER[nCl - 1]] === 0) nCl--;
  const clCodes = canonicalCodes(clLengths);
  w.writeBit(final ? 1 : 0);
  w.writeBits(2, 2);
  w.writeBits(nLit - 257, 5);
  w.writeBits(nDist - 1, 5);
  w.writeBits(nCl - 4, 4);
  for (let k = 0; k < nCl; k++) {
    w.writeBits(clLengths[CL_ORDER[k]], 3);
  }
  let prevLen = 0;
  for (let k = 0; k < rle.length; k++) {
    const sym = rle[k];
    const c = clCodes[sym];
    w.writeBits(c.code, c.len);
    if (sym === 16) {
      w.writeBits(rle[++k] - 3, 2);
      prevLen = prevLen;
    } else if (sym === 17) {
      w.writeBits(rle[++k] - 3, 3);
      prevLen = 0;
    } else if (sym === 18) {
      w.writeBits(rle[++k] - 11, 7);
      prevLen = 0;
    } else {
      prevLen = sym;
    }
  }
  emitTokens(w, canonicalCodes(litLengths), canonicalCodes(distLengths), tokens, start, end);
}

function encodeStoredBlock(w: BitWriter, data: Uint8Array, final: boolean): void {
  w.writeBit(final ? 1 : 0);
  w.writeBits(0, 2);
  w.alignByte();
  const len = data.length;
  w.bytes.push(len & 0xff, (len >> 8) & 0xff, (~len) & 0xff, ((~len) >> 8) & 0xff);
  for (let i = 0; i < len; i++) w.bytes.push(data[i]);
}

function deflateCustom(data: Uint8Array): Buffer {
  const tokens = parseLz(data);
  const bounds: number[] = [0];
  let acc = 0;
  for (let t = 0; t < tokens.count; t++) {
    acc += tokens.isMatch[t] ? tokens.val[t] : 1;
    if (acc >= BLOCK_TARGET && t + 1 < tokens.count) {
      bounds.push(t + 1);
      acc = 0;
    }
  }
  bounds.push(tokens.count);
  const w = new BitWriter();
  let dataPos = 0;
  for (let b = 0; b + 1 < bounds.length; b++) {
    const start = bounds[b];
    const end = bounds[b + 1];
    const final = b + 2 === bounds.length;
    let blockLen = 0;
    for (let t = start; t < end; t++) blockLen += tokens.isMatch[t] ? tokens.val[t] : 1;
    const blockData = data.subarray(dataPos, dataPos + blockLen);
    dataPos += blockLen;
    const wDyn = new BitWriter();
    encodeDynamicBlock(wDyn, tokens, start, end, final);
    const dynBuf = wDyn.toBuffer();
    const wFix = new BitWriter();
    encodeFixedBlock(wFix, tokens, start, end, final);
    const fixBuf = wFix.toBuffer();
    const wSto = new BitWriter();
    encodeStoredBlock(wSto, blockData, final);
    const stoBuf = wSto.toBuffer();
    let best = dynBuf;
    if (fixBuf.length < best.length) best = fixBuf;
    if (stoBuf.length < best.length) best = stoBuf;
    for (let i = 0; i < best.length; i++) w.bytes.push(best[i]);
  }
  return w.toBuffer();
}

function wrapZlib(rawDeflate: Buffer, raw: Uint8Array): Buffer {
  const out = Buffer.alloc(rawDeflate.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  rawDeflate.copy(out, 2);
  out.writeUInt32BE(adler32(raw), 2 + rawDeflate.length);
  return out;
}

function encodePng(rgba: Uint8Array, width: number, height: number): Buffer {
  const form = chooseForm(rgba, width, height);
  const filtered = filterRows(form, width, height);
  const mine = wrapZlib(deflateCustom(filtered), filtered);
  const z9 = zlib.deflateSync(filtered, { level: 9 });
  const z9f = zlib.deflateSync(filtered, { level: 9, strategy: zlib.constants.Z_FILTERED });
  let idat = mine;
  if (z9.length < idat.length) idat = z9;
  if (z9f.length < idat.length) idat = z9f;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = form.colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts: Buffer[] = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  parts.push(chunk("IHDR", ihdr));
  if (form.plte) parts.push(chunk("PLTE", form.plte));
  if (form.trns) parts.push(chunk("tRNS", form.trns));
  parts.push(chunk("IDAT", idat));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || process.argv[2] || "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || process.argv[3] || "/output";
  fs.mkdirSync(outputDir, { recursive: true });
  const files = fs.readdirSync(inputDir).filter((f) => f.toLowerCase().endsWith(".png")).sort();
  for (const file of files) {
    const input = fs.readFileSync(path.join(inputDir, file));
    const dec = decodePng(input);
    const out = encodePng(dec.rgba, dec.width, dec.height);
    fs.writeFileSync(path.join(outputDir, file), out);
    console.log(file + " " + input.length + " -> " + out.length);
  }
}

main();
