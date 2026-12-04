// Run: node --test mobile/test/
// The app icons must follow CONTRACTS §7 (black and purple), not the Expo template (blue "A").
// Regenerate them with: node mobile/scripts/generate-icons.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MOBILE = join(dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = join(MOBILE, 'assets');

/** Minimal PNG decoder: 8-bit greyscale/RGB/RGBA (+alpha variants), no interlace. Returns RGBA. */
function decodePng(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
  let off = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let type = 0;
  let interlace = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const kind = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (kind === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      type = data[9];
      interlace = data[12];
    } else if (kind === 'IDAT') idat.push(data);
    else if (kind === 'IEND') break;
    off += 12 + len;
  }
  assert.equal(depth, 8, 'bit depth 8');
  assert.equal(interlace, 0, 'not interlaced');
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[type];
  assert.ok(channels, `colour type ${type} supported`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? pixels[y * stride + x - channels] : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const c = x >= channels && y > 0 ? pixels[(y - 1) * stride + x - channels] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      pixels[y * stride + x] = v & 0xff;
    }
  }
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * channels;
    const grey = channels <= 2;
    rgba[i * 4] = pixels[s];
    rgba[i * 4 + 1] = grey ? pixels[s] : pixels[s + 1];
    rgba[i * 4 + 2] = grey ? pixels[s] : pixels[s + 2];
    rgba[i * 4 + 3] = channels === 4 ? pixels[s + 3] : channels === 2 ? pixels[s + 1] : 255;
  }
  return { width, height, rgba };
}

function load(name) {
  return decodePng(readFileSync(join(ASSETS, name)));
}

function hsv(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max ? d / max : 0, v: max / 255 };
}

/** Hues of clearly coloured, clearly visible pixels. */
function colouredHues({ rgba }) {
  const hues = [];
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] < 200) continue;
    const { h, s, v } = hsv(rgba[i], rgba[i + 1], rgba[i + 2]);
    if (s > 0.35 && v > 0.35) hues.push(h);
  }
  return hues;
}

function pixel({ width, rgba }, x, y) {
  const o = (y * width + x) * 4;
  return [rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]];
}

// The accent gradient runs #a855f7 (hue ~271°) to #6d28d9 (hue ~263°). Expo's template blue is ~210°.
const PURPLE_MIN = 250;
const PURPLE_MAX = 290;

function assertPurple(name) {
  const hues = colouredHues(load(name));
  assert.ok(hues.length > 50, `${name} has a coloured mark`);
  const outside = hues.filter((h) => h < PURPLE_MIN || h > PURPLE_MAX).length;
  assert.ok(outside / hues.length < 0.01, `${name}: ${outside}/${hues.length} coloured pixels are not purple`);
}

describe('app icons (CONTRACTS §7)', () => {
  test('app.json points at the generated assets', () => {
    const app = JSON.parse(readFileSync(join(MOBILE, 'app.json'), 'utf8')).expo;
    assert.equal(app.icon, './assets/icon.png');
    assert.equal(app.android.adaptiveIcon.foregroundImage, './assets/android-icon-foreground.png');
    assert.equal(app.android.adaptiveIcon.backgroundImage, './assets/android-icon-background.png');
    assert.equal(app.android.adaptiveIcon.monochromeImage, './assets/android-icon-monochrome.png');
    assert.equal(app.android.adaptiveIcon.backgroundColor, '#000000');
    assert.equal(app.web.favicon, './assets/favicon.png');
  });

  test('launcher icon: square, opaque black background, purple mark', () => {
    const img = load('icon.png');
    assert.equal(img.width, 1024);
    assert.equal(img.height, 1024);
    for (const [x, y] of [[0, 0], [1023, 0], [0, 1023], [1023, 1023]]) {
      assert.deepEqual(pixel(img, x, y), [0, 0, 0, 255], `corner ${x},${y} is black`);
    }
    assertPurple('icon.png');
  });

  test('adaptive foreground: purple mark inside the safe zone on transparency', () => {
    const img = load('android-icon-foreground.png');
    assert.equal(img.width, img.height);
    assert.equal(pixel(img, 0, 0)[3], 0, 'transparent corner');
    // Everything visible stays in the central 66 % circle (Android masks the rest).
    const c = img.width / 2;
    const safe = img.width * 0.33;
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        const [r, g, b, a] = pixel(img, x, y);
        if (a > 200 && hsv(r, g, b).s > 0.35) {
          assert.ok(Math.hypot(x + 0.5 - c, y + 0.5 - c) <= safe, `opaque mark pixel at ${x},${y} is outside the safe zone`);
        }
      }
    }
    assertPurple('android-icon-foreground.png');
  });

  test('adaptive background is black-ish, monochrome icon is a white mask', () => {
    const bg = load('android-icon-background.png');
    for (let i = 0; i < bg.rgba.length; i += 4) {
      assert.ok(Math.max(bg.rgba[i], bg.rgba[i + 1], bg.rgba[i + 2]) <= 0x1a && bg.rgba[i + 3] === 255, 'background pixel is near-black');
    }
    const mono = load('android-icon-monochrome.png');
    let visible = 0;
    for (let i = 0; i < mono.rgba.length; i += 4) {
      if (mono.rgba[i + 3] === 0) continue;
      visible += 1;
      assert.deepEqual([...mono.rgba.subarray(i, i + 3)], [255, 255, 255], 'monochrome pixels are white');
    }
    assert.ok(visible > 100, 'monochrome icon has a mark');
  });

  test('splash icon and favicon are purple, not the template', () => {
    assertPurple('splash-icon.png');
    const fav = load('favicon.png');
    assert.equal(fav.width, 48);
    assert.deepEqual(pixel(fav, 0, 0), [0, 0, 0, 255]);
    assertPurple('favicon.png');
  });
});
