// Generates extension/icons/icon{16,32,48,128}.png: a near-black rounded square with five equaliser bars in the
// SONARA purple gradient (#a855f7 → #6d28d9, CONTRACTS §7). No external assets or packages.
// Run: node extension/tools/make-icons.mjs
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'icons');
const SIZES = [16, 32, 48, 128];
const SS = 4; // supersampling per axis

const BG = [11, 11, 16]; // #0b0b10
const BORDER = [31, 31, 43]; // #1f1f2b
const A = [168, 85, 247]; // #a855f7
const B = [109, 40, 217]; // #6d28d9
const BARS = [0.42, 0.7, 1.0, 0.7, 0.42]; // relative bar heights

function crcTable() {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
}
const CRC = crcTable();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

export function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function insideRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

/** Colour (RGBA 0..1 alpha) of the unit-square point (u, v). */
function sample(u, v, size) {
  const radius = 0.22;
  if (!insideRoundRect(u, v, 0, 0, 1, 1, radius)) return null;
  const edge = size >= 48 ? 0.02 : 0;
  let col = edge && !insideRoundRect(u, v, edge, edge, 1 - edge, 1 - edge, radius - edge) ? BORDER : BG;
  // bars
  const n = BARS.length;
  const area = 0.64; // width used by bars
  const gap = size <= 16 ? 0.05 : 0.045;
  const bw = (area - gap * (n - 1)) / n;
  const left = (1 - area) / 2;
  const maxH = 0.58;
  for (let i = 0; i < n; i++) {
    const x0 = left + i * (bw + gap);
    const h = maxH * BARS[i];
    const y0 = 0.5 - h / 2;
    if (insideRoundRect(u, v, x0, y0, x0 + bw, y0 + h, bw / 2)) {
      const t = Math.min(1, Math.max(0, (u + v) / 2)); // 135° gradient
      col = A.map((a, k) => a + (B[k] - a) * t);
    }
  }
  return col;
}

export function renderIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const c = sample((x + (sx + 0.5) / SS) / size, (y + (sy + 0.5) / SS) / size, size);
          if (!c) continue;
          r += c[0];
          g += c[1];
          b += c[2];
          a++;
        }
      }
      const i = (y * size + x) * 4;
      if (a) {
        buf[i] = Math.round(r / a);
        buf[i + 1] = Math.round(g / a);
        buf[i + 2] = Math.round(b / a);
      }
      buf[i + 3] = Math.round((a / (SS * SS)) * 255);
    }
  }
  return encodePng(size, size, buf);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  mkdirSync(OUT, { recursive: true });
  for (const s of SIZES) {
    const file = join(OUT, `icon${s}.png`);
    writeFileSync(file, renderIcon(s));
    console.log('wrote', file);
  }
}
