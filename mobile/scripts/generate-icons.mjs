// Generates the SONARA Remote app icons (CONTRACTS §7: black and purple) without any image library.
//
//   node mobile/scripts/generate-icons.mjs
//
// The mark: a purple ring (accent gradient #a855f7 -> #6d28d9 at 135°) around five rounded equalizer bars,
// on black. Writes icon.png, android-icon-{foreground,background,monochrome}.png, splash-icon.png and
// favicon.png into mobile/assets/.
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ASSETS = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets');

const GRAD_FROM = [0xa8, 0x55, 0xf7]; // #a855f7
const GRAD_TO = [0x6d, 0x28, 0xd9]; // #6d28d9
const GLOW = [0x8b, 0x5c, 0xf6]; // #8b5cf6 (primary)
const SURFACE = [0x12, 0x12, 0x1a]; // #12121a

// ---------------------------------------------------------------------------
// PNG encoding (8-bit RGBA, no interlace)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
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

function encodePng(width, height, rgba, { alpha = true } = {}) {
  const channels = alpha ? 4 : 3;
  const raw = Buffer.alloc((width * channels + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * channels + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4;
      const d = row + 1 + x * channels;
      raw[d] = rgba[s];
      raw[d + 1] = rgba[s + 1];
      raw[d + 2] = rgba[s + 2];
      if (alpha) raw[d + 3] = rgba[s + 3];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = alpha ? 6 : 2; // colour type RGBA / RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// The mark, in units where the ring's outer radius is 1 (origin at the centre, y down)
// ---------------------------------------------------------------------------

const RING_OUTER = 1;
const RING_INNER = 0.84;
const BAR_HALF_WIDTH = 0.075;
const BARS = [
  [-0.46, 0.2],
  [-0.23, 0.38],
  [0, 0.56],
  [0.23, 0.38],
  [0.46, 0.2],
]; // [x, half-height of the straight part]

function insideMark(x, y) {
  const r = Math.hypot(x, y);
  if (r <= RING_OUTER && r >= RING_INNER) return true;
  for (const [bx, hh] of BARS) {
    const dy = Math.max(0, Math.abs(y) - hh);
    if (Math.hypot(x - bx, dy) <= BAR_HALF_WIDTH) return true;
  }
  return false;
}

/** Accent gradient at 135° (top-left -> bottom-right) across the mark's bounding box. */
function gradientAt(x, y) {
  const t = Math.min(1, Math.max(0, (x + y + 2) / 4));
  return GRAD_FROM.map((c, i) => Math.round(c + (GRAD_TO[i] - c) * t));
}

/**
 * Render a size x size RGBA image.
 *   scale       ring outer radius as a fraction of the image size
 *   background  [r,g,b] or null (transparent)
 *   glow        add the purple glow around the ring
 *   mono        draw the mark in white (Android monochrome icon)
 *   mark        false = background only
 */
function render(size, { scale, background = null, glow = false, mono = false, vignette = false, mark: drawMark = true }) {
  const out = new Uint8ClampedArray(size * size * 4);
  const R = size * scale;
  const c = size / 2;
  const SS = 4; // supersampling per axis
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let cover = 0;
      let cr = 0;
      let cg = 0;
      let cb = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (px + (sx + 0.5) / SS - c) / R;
          const y = (py + (sy + 0.5) / SS - c) / R;
          if (drawMark && insideMark(x, y)) {
            cover += 1;
            const col = mono ? [255, 255, 255] : gradientAt(x, y);
            cr += col[0];
            cg += col[1];
            cb += col[2];
          }
        }
      }
      const n = SS * SS;
      const a = cover / n;
      const mark = cover ? [cr / cover, cg / cover, cb / cover] : [0, 0, 0];

      // Base layer.
      let base = background ? [...background] : null;
      let baseA = background ? 1 : 0;
      if (background && vignette) {
        // A faint #12121a lift in the middle so the black background is not completely flat.
        const d = Math.hypot(px + 0.5 - c, py + 0.5 - c) / (size / 2);
        const k = Math.max(0, 1 - d) * 0.9;
        base = base.map((v, i) => v + (SURFACE[i] - v) * k);
      }
      if (glow) {
        const d = Math.hypot(px + 0.5 - c, py + 0.5 - c) / R;
        const g = 0.35 * Math.exp(-Math.pow((d - 0.92) / 0.22, 2));
        if (base) base = base.map((v, i) => v + (GLOW[i] - v) * g);
        else {
          base = [...GLOW];
          baseA = g;
        }
      }

      const o = (py * size + px) * 4;
      if (!base) {
        out[o] = mark[0];
        out[o + 1] = mark[1];
        out[o + 2] = mark[2];
        out[o + 3] = Math.round(a * 255);
      } else {
        const outA = a + baseA * (1 - a);
        for (let i = 0; i < 3; i++) out[o + i] = outA ? (mark[i] * a + base[i] * baseA * (1 - a)) / outA : 0;
        out[o + 3] = Math.round(outA * 255);
      }
    }
  }
  return out;
}

function write(name, size, opts, { alpha = true } = {}) {
  const png = encodePng(size, size, render(size, opts), { alpha });
  writeFileSync(join(ASSETS, name), png);
  console.log(`${name} ${size}x${size} ${png.length} bytes`);
}

const BLACK = [0, 0, 0];

// Launcher icon (iOS / legacy Android): opaque, black, mark with glow.
write('icon.png', 1024, { scale: 0.34, background: BLACK, glow: true, vignette: true }, { alpha: false });
// Android adaptive icon: the foreground must stay inside the central safe zone (66 % of 108 dp).
write('android-icon-foreground.png', 512, { scale: 0.25, glow: true });
write('android-icon-background.png', 512, { scale: 0.25, background: BLACK, vignette: true, mark: false }, { alpha: false });
write('android-icon-monochrome.png', 432, { scale: 0.25, mono: true });
// Splash: the mark on a transparent background (the app background is #000000).
write('splash-icon.png', 1024, { scale: 0.22, glow: true });
// Web favicon.
write('favicon.png', 48, { scale: 0.4, background: BLACK }, { alpha: false });
