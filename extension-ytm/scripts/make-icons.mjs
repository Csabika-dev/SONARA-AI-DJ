// Generates extension-ytm/icons/icon-{16,32,48,128}.png and icon.svg: the SONARA launcher look (CONTRACTS §7),
// a round purple-gradient disc (#a855f7 → #6d28d9, 135°) with a symmetric waveform of five rounded bars in #f5f3ff.
// Pure Node (zlib PNG encoder, 4×4 supersampling). Run: npm run icons:ytm
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const ICON_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'icons');
export const SIZES = [16, 32, 48, 128];

const GRAD_A = [168, 85, 247]; // #a855f7
const GRAD_B = [109, 40, 217]; // #6d28d9
const BAR = [245, 243, 255]; // #f5f3ff
const RIM = [196, 181, 253]; // #c4b5fd (thin inner highlight at larger sizes)
export const BARS = [0.36, 0.7, 1.0, 0.7, 0.36]; // relative waveform heights
const SS = 4;

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}

/** Encode an RGBA buffer as a PNG (8-bit RGBA, filter 0). */
export function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function inRoundRect(u, v, x0, y0, x1, y1, r) {
  if (u < x0 || u > x1 || v < y0 || v > y1) return false;
  const cx = Math.min(Math.max(u, x0 + r), x1 - r);
  const cy = Math.min(Math.max(v, y0 + r), y1 - r);
  return (u - cx) ** 2 + (v - cy) ** 2 <= r * r;
}

/** Bar geometry in unit coordinates, shared by the PNG renderer and the SVG. */
export function barRects(size = 128) {
  const n = BARS.length;
  const area = size <= 16 ? 0.62 : 0.56;
  const gap = size <= 16 ? 0.06 : 0.05;
  const w = (area - gap * (n - 1)) / n;
  const left = (1 - area) / 2;
  const maxH = 0.52;
  return BARS.map((k, i) => {
    const h = Math.max(w, maxH * k);
    return { x: left + i * (w + gap), y: 0.5 - h / 2, w, h, r: w / 2 };
  });
}

/** RGB of the unit-square point (u, v), or null outside the disc. */
function sample(u, v, size, bars) {
  const d = Math.hypot(u - 0.5, v - 0.5);
  if (d > 0.5) return null;
  for (const b of bars) {
    if (inRoundRect(u, v, b.x, b.y, b.x + b.w, b.y + b.h, b.r)) return BAR;
  }
  if (size >= 48 && d > 0.5 - 0.018) return RIM.map((c, k) => (c + GRAD_A[k]) / 2);
  const t = Math.min(1, Math.max(0, (u + v) / 2)); // 135° gradient
  return GRAD_A.map((a, k) => a + (GRAD_B[k] - a) * t);
}

/** Render one icon to PNG bytes. */
export function renderIcon(size) {
  const bars = barRects(size);
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const c = sample((x + (sx + 0.5) / SS) / size, (y + (sy + 0.5) / SS) / size, size, bars);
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

/** The same mark as an SVG (128 viewBox). */
export function renderSvg() {
  const S = 128;
  const f = (n) => +(n * S).toFixed(2);
  const rects = barRects(128)
    .map((b) => `  <rect x="${f(b.x)}" y="${f(b.y)}" width="${f(b.w)}" height="${f(b.h)}" rx="${f(b.r)}" fill="#f5f3ff"/>`)
    .join('\n');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${S} ${S}" width="${S}" height="${S}">
  <title>SONARA</title>
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#a855f7"/>
      <stop offset="1" stop-color="#6d28d9"/>
    </linearGradient>
  </defs>
  <circle cx="64" cy="64" r="64" fill="url(#g)"/>
  <circle cx="64" cy="64" r="62.85" fill="none" stroke="#c4b5fd" stroke-opacity=".5" stroke-width="2.3"/>
${rects}
</svg>
`;
}

export function writeIcons(dir = ICON_DIR) {
  mkdirSync(dir, { recursive: true });
  const written = [];
  for (const s of SIZES) {
    const file = join(dir, `icon-${s}.png`);
    writeFileSync(file, renderIcon(s));
    written.push(file);
  }
  const svg = join(dir, 'icon.svg');
  writeFileSync(svg, renderSvg());
  written.push(svg);
  return written;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const f of writeIcons()) console.log('wrote', f);
}
