// Liquid glass helpers (web/ui/glass.js): mode parsing, pointer-light maths, the tab glider box, shrink-on-scroll,
// the Chromium-only refraction gate and the lens displacement map; plus the Appearance strings in both languages.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GLASS_MODES, gliderBox, glassMode, lensMap, nextCompact, pointerLight, supportsRefraction } from '../web/ui/glass.js';
import en from '../web/i18n/en.js';
import hu from '../web/i18n/hu.js';

describe('liquid glass: helpers', () => {
  test('glassMode: full / lite / off, anything else is full', () => {
    assert.deepEqual([...GLASS_MODES], ['full', 'lite', 'off']);
    for (const m of GLASS_MODES) assert.equal(glassMode(m), m);
    for (const v of [null, undefined, '', 'FULL', 3, {}]) assert.equal(glassMode(v), 'full');
  });

  test('pointerLight: percentages over the box, clamped a little past the edges, null for an unseen box', () => {
    const rect = { left: 100, top: 50, width: 200, height: 40 };
    assert.deepEqual(pointerLight(rect, 200, 70), { mx: '50.0%', my: '50.0%' });
    assert.deepEqual(pointerLight(rect, 100, 50), { mx: '0.0%', my: '0.0%' });
    assert.deepEqual(pointerLight(rect, -900, 900), { mx: '-20.0%', my: '120.0%' });
    assert.equal(pointerLight({ left: 0, top: 0, width: 0, height: 10 }, 1, 1), null);
    assert.equal(pointerLight(null, 1, 1), null);
  });

  test('gliderBox: the selected tab offset inside the list (minus its border) and width, rounded', () => {
    assert.deepEqual(gliderBox({ left: 10 }, { left: 95.4, width: 80.6 }, 1), { x: 84, w: 81 });
    assert.deepEqual(gliderBox({ left: 0 }, { left: 4, width: 60 }), { x: 4, w: 60 });
    assert.equal(gliderBox({ left: 0 }, { left: 4, width: 0 }), null); // hidden tab
    assert.equal(gliderBox(null, { left: 4, width: 10 }), null);
  });

  test('nextCompact: down past the top shrinks, up grows, jitter keeps the state, the top always expands', () => {
    assert.equal(nextCompact(false, 100, 140), true);
    assert.equal(nextCompact(true, 140, 120), false);
    assert.equal(nextCompact(true, 140, 142), true);
    assert.equal(nextCompact(false, 140, 138), false);
    assert.equal(nextCompact(true, 40, 6), false);
    assert.equal(nextCompact(false, 0, 8), false);
  });

  test('supportsRefraction: Chromium desktop and Android yes; Firefox, Safari and iOS browsers no', () => {
    assert.equal(supportsRefraction('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'), true);
    assert.equal(supportsRefraction('Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36'), true);
    assert.equal(supportsRefraction('Mozilla/5.0 (Windows NT 10.0; rv:140.0) Gecko/20100101 Firefox/140.0'), false);
    assert.equal(supportsRefraction('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'), false);
    assert.equal(supportsRefraction('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0 Mobile/15E148 Safari/604.1'), false);
    assert.equal(supportsRefraction(''), false);
  });
});

describe('liquid glass: lens displacement map', () => {
  const W = 120;
  const H = 40;
  const map = lensMap(W, H, { radius: 20, band: 14 });
  const px = (x, y) => { const i = (y * W + x) * 4; return [map[i], map[i + 1], map[i + 2], map[i + 3]]; };

  test('RGBA bytes for every pixel, opaque, blue neutral', () => {
    assert.equal(map.length, W * H * 4);
    for (let i = 0; i < map.length; i += 4) { assert.equal(map[i + 2], 128); assert.equal(map[i + 3], 255); }
  });

  test('the middle is clear (neutral 128 / 128): no bending away from the rim', () => {
    assert.deepEqual(px(60, 20).slice(0, 2), [128, 128]);
    assert.deepEqual(px(40, 20).slice(0, 2), [128, 128]);
  });

  test('near the rim the map points inwards, and harder the closer to the edge', () => {
    const [topR, topG] = px(60, 0);
    assert.ok(topG > 200 && Math.abs(topR - 128) <= 1, `top edge pulls down: ${topR},${topG}`);
    const [, bottomG] = px(60, H - 1);
    assert.ok(bottomG < 60, `bottom edge pulls up: ${bottomG}`);
    const [leftR] = px(1, 20);
    const [rightR] = px(W - 2, 20);
    assert.ok(leftR > 200, `left cap pulls right: ${leftR}`);
    assert.ok(rightR < 60, `right cap pulls left: ${rightR}`);
    assert.ok(px(60, 2)[1] < px(60, 0)[1], 'weaker one step further in');
  });

  test('outside the rounded corners stays neutral; tiny and odd sizes do not throw', () => {
    assert.deepEqual(px(0, 0).slice(0, 2), [128, 128]); // the corner pixel lies outside a 20 px radius
    assert.equal(lensMap(1, 1).length, 4);
    assert.equal(lensMap(10.6, 3.2).length, 11 * 3 * 4);
  });
});

describe('liquid glass: Appearance strings and wiring', () => {
  test('both languages name the section and the three modes', () => {
    for (const key of ['glass.title', 'glass.hint', 'glass.label', 'glass.full', 'glass.lite', 'glass.off']) {
      assert.ok(typeof en[key] === 'string' && en[key], `en ${key}`);
      assert.ok(typeof hu[key] === 'string' && hu[key], `hu ${key}`);
    }
    assert.notEqual(en['glass.title'], hu['glass.title']);
  });

  test('app.js boots the glass module and passes the Appearance switch to Settings', () => {
    const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
    assert.match(app, /initGlass\(\{ doc: document, win: window, storage \}\)/);
    assert.match(app, /appearanceSwitch: createGlassSwitch\(glass\)\.el/);
  });
});
