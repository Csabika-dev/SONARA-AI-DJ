// Run: node --test mobile/test/
// Checks the black + purple identity (docs/CONTRACTS.md §7) and that no pink/magenta is hard-coded anywhere.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { colors, gradient, glow } from '../src/theme.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function hexToHsl(hex) {
  let h = hex.replace('#', '');
  if (h.length === 3 || h.length === 4) h = [...h.slice(0, 3)].map((c) => c + c).join('');
  const r = parseInt(h.slice(0, 2), 16) / 255;
  const g = parseInt(h.slice(2, 4), 16) / 255;
  const b = parseInt(h.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let hue;
  if (max === r) hue = ((g - b) / d) % 6;
  else if (max === g) hue = (b - r) / d + 2;
  else hue = (r - g) / d + 4;
  hue = (hue * 60 + 360) % 360;
  return { h: hue, s, l };
}

const isPinkish = (hex) => {
  const { h, s } = hexToHsl(hex);
  return s > 0.3 && h >= 290 && h <= 350;
};

function sourceFiles() {
  const out = [join(root, 'App.js'), join(root, 'app.json')];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.js')) out.push(p);
    }
  };
  walk(join(root, 'src'));
  return out;
}

describe('theme', () => {
  test('uses the §7 palette', () => {
    assert.equal(colors.bg.toLowerCase(), '#000000');
    assert.equal(colors.surface.toLowerCase(), '#0b0b10');
    assert.equal(colors.surfaceHi.toLowerCase(), '#12121a');
    assert.equal(colors.border.toLowerCase(), '#1f1f2b');
    assert.equal(colors.text.toLowerCase(), '#f5f3ff');
    assert.equal(colors.muted.toLowerCase(), '#a1a1b5');
    assert.equal(colors.primary.toLowerCase(), '#8b5cf6');
    assert.deepEqual(
      gradient.map((c) => c.toLowerCase()),
      ['#a855f7', '#6d28d9']
    );
    assert.equal(glow.shadowColor.toLowerCase(), '#8b5cf6');
    assert.equal(glow.shadowOpacity, 0.35);
  });

  test('no magenta/pink colour in the theme', () => {
    assert.equal('magenta' in colors, false);
    for (const [k, v] of Object.entries(colors)) assert.equal(isPinkish(v), false, `${k} ${v} is pink`);
  });

  test('pink detector sanity', () => {
    assert.equal(isPinkish('#FF2BD6'), true);
    assert.equal(isPinkish('#a855f7'), false);
    assert.equal(isPinkish('#6d28d9'), false);
  });

  test('no pink/magenta hard-coded in screens, components or app config', () => {
    for (const file of sourceFiles()) {
      const text = readFileSync(file, 'utf8');
      assert.doesNotMatch(text, /colors\.(magenta|violet)\b/, `${file} uses a removed colour`);
      for (const m of text.matchAll(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g)) {
        assert.equal(isPinkish(m[0]), false, `${file} hard-codes pink ${m[0]}`);
      }
    }
  });

  test('app background is black', () => {
    const app = JSON.parse(readFileSync(join(root, 'app.json'), 'utf8'));
    assert.equal(app.expo.backgroundColor, '#000000');
    assert.equal(app.expo.android.adaptiveIcon.backgroundColor, '#000000');
  });
});
