// A small, dependency-free QR Code encoder (ISO/IEC 18004) for the phone pairing link.
// Byte mode, error correction level M, versions 1-10 (up to 213 bytes), all 8 masks scored with the standard
// penalty rules. Works in the browser and in node (tests compare it with an independent encoder, see
// test/web-qr.test.js). encodeQr(text) -> { version, mask, size, modules: boolean[][] } (true = dark);
// qrToSvg(qr) -> an SVG string with a 4-module quiet zone.

export const MIN_VERSION = 1;
export const MAX_VERSION = 10;

// Level M block structure per version: [EC codewords per block, [blocks, data codewords per block], ...].
const BLOCKS_M = [
  null,
  [10, [1, 16]],
  [16, [1, 28]],
  [26, [1, 44]],
  [18, [2, 32]],
  [24, [2, 43]],
  [16, [4, 27]],
  [18, [4, 31]],
  [22, [2, 38], [2, 39]],
  [22, [3, 36], [2, 37]],
  [26, [4, 43], [1, 44]],
];

// Alignment pattern centre coordinates per version.
const ALIGNMENT = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

const EC_LEVEL_M_BITS = 0b00; // format-information bits of level M (L = 01, M = 00, Q = 11, H = 10)

function checkVersion(v) {
  if (!Number.isInteger(v) || v < MIN_VERSION || v > MAX_VERSION) throw new RangeError(`QR version ${v} is not supported (1-${MAX_VERSION})`);
}

/** Data codeword lengths of each block, in order (group 1 blocks first). */
export function blockLengths(version) {
  checkVersion(version);
  const [, ...groups] = BLOCKS_M[version];
  return groups.flatMap(([count, len]) => Array(count).fill(len));
}

/** EC codewords per block. */
export function ecLength(version) {
  checkVersion(version);
  return BLOCKS_M[version][0];
}

/** Total data codewords of a version at level M. */
export function dataCapacity(version) {
  return blockLengths(version).reduce((a, b) => a + b, 0);
}

/** Bits of the byte-mode character count indicator. */
export function countBits(version) {
  checkVersion(version);
  return version <= 9 ? 8 : 16;
}

/** How many bytes fit in a version (byte mode, level M). */
export function byteCapacity(version) {
  return Math.floor((dataCapacity(version) * 8 - 4 - countBits(version)) / 8);
}

/** The smallest version that holds `byteCount` bytes; RangeError when nothing up to MAX_VERSION does. */
export function chooseVersion(byteCount) {
  for (let v = MIN_VERSION; v <= MAX_VERSION; v++) if (byteCount <= byteCapacity(v)) return v;
  throw new RangeError(`Too much data for a QR code up to version ${MAX_VERSION}: ${byteCount} bytes`);
}

// ---- Reed-Solomon over GF(256), primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D)

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

/** Generator polynomial prod(x - a^i), i < degree; coefficients highest power first (leading 1). */
export function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

/** The `degree` error-correction codewords for `data` (array of bytes). */
export function rsEncode(data, degree) {
  const gen = rsGenerator(degree);
  const rem = [...data, ...new Array(degree).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const coef = rem[i];
    if (coef === 0) continue;
    for (let j = 0; j < gen.length; j++) rem[i + j] ^= gfMul(gen[j], coef);
  }
  return rem.slice(data.length);
}

// ---- data codewords

/** Bytes of a string (UTF-8) or a byte array as a plain array. */
export function toBytes(input) {
  if (typeof input === 'string') return [...new TextEncoder().encode(input)];
  if (input instanceof Uint8Array || Array.isArray(input)) return [...input].map((b) => b & 0xff);
  throw new TypeError('QR input must be a string or bytes');
}

/** Mode indicator, count, data, terminator and pad bytes: exactly dataCapacity(version) codewords. */
export function dataCodewords(bytes, version) {
  const capacityBits = dataCapacity(version) * 8;
  const bits = [];
  const put = (value, length) => { for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  put(0b0100, 4); // byte mode
  put(bytes.length, countBits(version));
  for (const b of bytes) put(b, 8);
  if (bits.length > capacityBits) throw new RangeError('Data does not fit this QR version');
  put(0, Math.min(4, capacityBits - bits.length)); // terminator
  while (bits.length % 8) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let pad = 0xec; out.length < capacityBits / 8; pad ^= 0xec ^ 0x11) out.push(pad);
  return out;
}

/** Splits data codewords into blocks, adds EC to each and interleaves them (data first, then EC). */
export function interleave(data, version) {
  const lengths = blockLengths(version);
  const ec = ecLength(version);
  const blocks = [];
  let k = 0;
  for (const len of lengths) {
    const d = data.slice(k, k + len);
    k += len;
    blocks.push({ d, e: rsEncode(d, ec) });
  }
  const out = [];
  const maxLen = Math.max(...lengths);
  for (let i = 0; i < maxLen; i++) for (const b of blocks) if (i < b.d.length) out.push(b.d[i]);
  for (let i = 0; i < ec; i++) for (const b of blocks) out.push(b.e[i]);
  return out;
}

// ---- format and version information

/** The 15 format bits (level M) for a mask, BCH(15,5) with the 0x5412 XOR mask applied. */
export function formatBits(mask) {
  const data = (EC_LEVEL_M_BITS << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** The 18 version-information bits (versions 7+), BCH(18,6). */
export function versionBits(version) {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

// ---- masks and penalty

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** The standard penalty score (rules N1-N4: runs, 2x2 blocks, finder-like patterns, dark balance). */
export function penalty(modules) {
  const n = modules.length;
  let score = 0;
  const at = (r, c, vertical) => (vertical ? modules[c][r] : modules[r][c]);
  for (const vertical of [false, true]) {
    for (let r = 0; r < n; r++) {
      // N1: 5+ same-colour modules in a row/column.
      let run = 1;
      for (let c = 1; c <= n; c++) {
        if (c < n && at(r, c, vertical) === at(r, c - 1, vertical)) { run++; continue; }
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
      // N3: 1:1:3:1:1 finder-like pattern with 4 light modules on one side.
      for (let c = 0; c + 11 <= n; c++) {
        let a = true;
        let b = true;
        for (let k = 0; k < 11; k++) {
          const v = at(r, c + k, vertical);
          if (v !== FINDER_A[k]) a = false;
          if (v !== FINDER_B[k]) b = false;
          if (!a && !b) break;
        }
        if (a) score += 40;
        if (b) score += 40;
      }
    }
  }
  // N2: 2x2 blocks of one colour.
  for (let r = 0; r + 1 < n; r++) {
    for (let c = 0; c + 1 < n; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) score += 3;
    }
  }
  // N4: 10 points per 5% the dark share is away from 50%.
  let dark = 0;
  for (const row of modules) for (const v of row) if (v) dark++;
  const total = n * n;
  score += Math.floor(Math.abs(dark * 2 - total) * 10 / total) * 10;
  return score;
}

const FINDER_A = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0].map(Boolean);
const FINDER_B = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1].map(Boolean);

// ---- matrix

/** Function patterns (finders, separators, timing, alignment, dark module, reserved info areas) of a version. */
function baseMatrix(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const isFunction = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (r, c, dark) => { modules[r][c] = dark; isFunction[r][c] = true; };

  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cr, cc] of [[3, 3], [3, size - 4], [size - 4, 3]]) {
    for (let dr = -4; dr <= 4; dr++) {
      for (let dc = -4; dc <= 4; dc++) {
        const r = cr + dr;
        const c = cc + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        set(r, c, dist !== 2 && dist !== 4);
      }
    }
  }
  const pos = ALIGNMENT[version];
  const last = pos.length - 1;
  for (let i = 0; i <= last; i++) {
    for (let j = 0; j <= last; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) set(pos[i] + dr, pos[j] + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
      }
    }
  }
  drawFormat(modules, isFunction, 0); // reserves the areas; drawn for real once the mask is known
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(b, a, dark);
      set(a, b, dark);
    }
  }
  return { size, modules, isFunction };
}

function drawFormat(modules, isFunction, mask) {
  const size = modules.length;
  const bits = formatBits(mask);
  const bit = (i) => ((bits >>> i) & 1) === 1;
  const set = (r, c, dark) => { modules[r][c] = dark; isFunction[r][c] = true; };
  for (let i = 0; i <= 5; i++) set(i, 8, bit(i));
  set(7, 8, bit(6));
  set(8, 8, bit(7));
  set(8, 7, bit(8));
  for (let i = 9; i < 15; i++) set(8, 14 - i, bit(i));
  for (let i = 0; i < 8; i++) set(8, size - 1 - i, bit(i));
  for (let i = 8; i < 15; i++) set(size - 15 + i, 8, bit(i));
  set(size - 8, 8, true); // the dark module
}

/** Places codewords in the zigzag order (two columns at a time, from the bottom right, skipping column 6). */
function placeCodewords(modules, isFunction, codewords) {
  const size = modules.length;
  const total = codewords.length * 8;
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunction[r][c]) continue;
        // Remainder bits (past the last codeword) stay light before masking.
        modules[r][c] = i < total && ((codewords[i >>> 3] >>> (7 - (i & 7))) & 1) === 1;
        i++;
      }
    }
  }
}

function applyMask(modules, isFunction, mask) {
  const fn = MASKS[mask];
  for (let r = 0; r < modules.length; r++) {
    for (let c = 0; c < modules.length; c++) if (!isFunction[r][c] && fn(r, c)) modules[r][c] = !modules[r][c];
  }
}

/**
 * Encodes text (UTF-8) or bytes. Options: { version } to force a version (default: the smallest that fits),
 * { mask } to force a mask 0-7 (default: the lowest penalty). -> { version, mask, size, modules }
 */
export function encodeQr(input, { version = null, mask = null } = {}) {
  const bytes = toBytes(input);
  const v = version ?? chooseVersion(bytes.length);
  checkVersion(v);
  if (bytes.length > byteCapacity(v)) throw new RangeError(`Too much data for QR version ${v}`);
  const codewords = interleave(dataCodewords(bytes, v), v);
  const { size, modules: base, isFunction } = baseMatrix(v);
  placeCodewords(base, isFunction, codewords);

  const build = (m) => {
    const modules = base.map((row) => row.slice());
    const fn = isFunction.map((row) => row.slice());
    applyMask(modules, fn, m);
    drawFormat(modules, fn, m);
    return modules;
  };
  if (mask !== null) {
    if (!Number.isInteger(mask) || mask < 0 || mask > 7) throw new RangeError(`QR mask ${mask} is not 0-7`);
    return { version: v, mask, size, modules: build(mask) };
  }
  let best = null;
  for (let m = 0; m < 8; m++) {
    const modules = build(m);
    const score = penalty(modules);
    if (!best || score < best.score) best = { mask: m, modules, score };
  }
  return { version: v, mask: best.mask, size, modules: best.modules };
}

/**
 * An SVG of a QR code: dark modules as one path over a light square, `margin` modules of quiet zone (4 by
 * default, as the standard asks). `title` becomes the accessible name.
 */
export function qrToSvg(qr, { margin = 4, dark = '#0b0b10', light = '#ffffff', title = '' } = {}) {
  const n = qr.size + margin * 2;
  let d = '';
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) if (qr.modules[r][c]) d += `M${c + margin} ${r + margin}h1v1h-1z`;
  }
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const label = title ? `<title>${esc(title)}</title>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" role="img">${label}`
    + `<rect width="${n}" height="${n}" fill="${esc(light)}"/><path d="${d}" fill="${esc(dark)}"/></svg>`;
}

/** The SVG as a data: URL for an <img src>. */
export function qrDataUrl(qr, options) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrToSvg(qr, options))}`;
}
