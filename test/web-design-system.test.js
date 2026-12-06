// Design system guard rails (docs/DESIGN.md): stylesheet load order, token hygiene, contrast of the text ramp,
// no undefined custom properties, purple-only accents, reduced motion, and the slider fill helper in web/ui/dom.js.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { syncSliderFill } from '../web/ui/dom.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(`${root}${p}`, 'utf8');
const STYLE_DIR = 'web/styles/';
const cssFiles = readdirSync(`${root}${STYLE_DIR}`).filter((f) => f.endsWith('.css')).sort();
const css = Object.fromEntries(cssFiles.map((f) => [f, read(`${STYLE_DIR}${f}`)]));
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
// Custom properties set at runtime from JS (not in tokens.css).
const RUNTIME_VARS = new Set(['--mood', '--mood-rgb', '--fill']);

describe('design system: files and load order', () => {
  const html = read('web/index.html');
  const links = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1]);

  test('index.html loads tokens, base, components first, then every area file, and nothing else', () => {
    assert.deepEqual(links.slice(0, 3), ['/web/styles/tokens.css', '/web/styles/base.css', '/web/styles/components.css']);
    for (const href of links) assert.ok(existsSync(`${root}${href.slice(1)}`), `${href} exists`);
    assert.deepEqual([...links].map((l) => l.split('/').pop()).sort(), cssFiles, 'every stylesheet in web/styles is linked once');
    assert.equal(new Set(links).size, links.length);
    assert.ok(!existsSync(`${root}web/styles.css`), 'the old single stylesheet is gone');
  });

  test('every file has balanced braces and no @import chain', () => {
    for (const [f, text] of Object.entries(css)) {
      const s = stripComments(text);
      assert.equal((s.match(/{/g) || []).length, (s.match(/}/g) || []).length, f);
      assert.doesNotMatch(s, /@import/, f);
    }
  });
});

describe('design system: token hygiene', () => {
  const declarations = (text) => [...stripComments(text).matchAll(/([a-z-]+)\s*:\s*([^;{}]+)/g)].map((m) => ({ prop: m[1], value: m[2] }));

  test('raw colours (hex, rgb()/hsl() with numbers) live only in tokens.css', () => {
    for (const [f, text] of Object.entries(css)) {
      if (f === 'tokens.css') continue;
      for (const { prop, value } of declarations(text)) {
        const v = value.replace(/url\([^)]*\)/g, ''); // data-URI icons are allowed to carry their own stroke colour
        assert.doesNotMatch(v, /#[0-9a-f]{3,8}\b/i, `${f}: ${prop}: ${value}`);
        assert.doesNotMatch(v, /\b(?:rgba?|hsla?)\(\s*\d/i, `${f}: ${prop}: ${value}`);
      }
    }
  });

  test('every var(--x) used is defined in tokens.css (or is a documented runtime variable)', () => {
    const defined = new Set([...stripComments(css['tokens.css']).matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
    for (const [f, text] of Object.entries(css)) {
      const local = new Set([...stripComments(text).matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
      for (const m of stripComments(text).matchAll(/var\((--[a-z0-9-]+)/g)) {
        assert.ok(defined.has(m[1]) || local.has(m[1]) || RUNTIME_VARS.has(m[1]), `${f} uses undefined ${m[1]}`);
      }
    }
  });

  test('the removed legacy aliases are neither defined in tokens.css nor read by the web JS', () => {
    const tokens = stripComments(css['tokens.css']);
    for (const name of ['accent-a', 'accent-b', 'accent-light', 'text', 'text-dim', 'text-faint', 'mono', 'font']) {
      assert.doesNotMatch(tokens, new RegExp(`--${name}\s*:`), `--${name} is still defined`);
    }
    const files = readdirSync(`${root}web/ui`).filter((n) => n.endsWith('.js')).map((n) => `web/ui/${n}`).concat(['web/app.js']);
    for (const f of files) {
      assert.doesNotMatch(read(f), /['"`]--(?:accent-a|accent-b|accent-light|text|text-dim|text-faint|mono|font)['"`]/, f);
    }
  });

  test('area files do not use the deprecated legacy aliases', () => {
    for (const [f, text] of Object.entries(css)) {
      if (f === 'tokens.css') continue;
      assert.doesNotMatch(stripComments(text), /var\(--(?:accent-a|accent-b|accent-light|text|text-dim|text-faint|mono|font|glass|glass-strong|line|line-strong|bg|bg-raised|surface-2|radius|danger|ok|ease|focus|glow)\)/, f);
    }
  });

  test('purple only: no pink, magenta or fuchsia anywhere in the stylesheets', () => {
    for (const [f, text] of Object.entries(css)) {
      assert.doesNotMatch(text, /pink|#ec4899|#f472b6|#db2777|#ff69b4|magenta|fuchsia/i, f);
    }
  });

  test('liquid glass: backdrop-filter only through the --glass-filter-* tokens, always with its -webkit- twin', () => {
    for (const [f, text] of Object.entries(css)) {
      const decls = declarations(text.replace(/@supports[^{]*/g, '')).filter(({ prop }) => /^(?:-webkit-)?backdrop-filter$/.test(prop));
      for (const { prop, value } of decls) {
        assert.match(value.trim(), /^(?:var\(--glass-filter-(?:s|m|l|lens)\)|none)$/, `${f}: ${prop}: ${value}`);
      }
      const plain = decls.filter((d) => d.prop === 'backdrop-filter').length;
      assert.equal(decls.length - plain, plain, `${f}: every backdrop-filter has a -webkit-backdrop-filter twin`);
    }
  });

  test('liquid glass: Lite / Off, reduced transparency and no-support fallbacks live in tokens.css', () => {
    const tokens = stripComments(css['tokens.css']);
    for (const name of ['s', 'm', 'l', 'lens']) assert.match(tokens, new RegExp(`--glass-filter-${name}:`), name);
    assert.match(tokens, /:root\[data-glass="lite"\]\s*{[^}]*--glass-filter-m:/);
    assert.match(tokens, /:root\[data-glass="off"\]\s*{[^}]*--glass-filter-m:\s*none/);
    assert.match(tokens, /prefers-reduced-transparency: reduce\)\s*{\s*:root, :root\[data-glass\]\s*{[^}]*--glass-filter-m:\s*none/);
    // The system settings beat a picked Lite / Full (:root[data-glass] outranks a bare :root).
    assert.match(tokens, /prefers-contrast: more\)\s*{\s*:root, :root\[data-glass\]\s*{[^}]*--glass-rim:/);
    assert.match(tokens, /@supports not \(\(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\)\)/);
    // The glass tints stay inside the violet family (hue well below the pink range).
    const tint = tokens.match(/--glass-tint-rgb:\s*(\d+) (\d+) (\d+)/).slice(1).map(Number);
    assert.ok(tint[2] > tint[0] && tint[0] > tint[1], 'violet-black tint');
  });

  test('radii come from the radius tokens (or 50% for circles)', () => {
    for (const [f, text] of Object.entries(css)) {
      if (f === 'tokens.css') continue;
      for (const { prop, value } of declarations(text)) {
        if (!/radius/.test(prop)) continue;
        const rest = value.replace(/var\(--radius-(?:xs|sm|md|lg|xl|pill)\)/g, '').replace(/\b0\b|50%/g, '').trim();
        assert.equal(rest, '', `${f}: ${prop}: ${value}`);
      }
    }
  });
});

describe('design system: accessibility', () => {
  const hex = (name) => {
    const m = css['tokens.css'].match(new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, 'i'));
    assert.ok(m, `${name} is a hex token`);
    return m[1];
  };
  const lum = (h) => {
    const n = Number.parseInt(h.slice(1), 16);
    return [n >> 16, (n >> 8) & 255, n & 255]
      .map((c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; })
      .reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
  };
  const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

  test('text-1..text-3 meet WCAG AA (4.5:1) on every surface bg-0..bg-3', () => {
    for (const t of ['--text-1', '--text-2', '--text-3']) {
      for (const b of ['--bg-0', '--bg-1', '--bg-2', '--bg-3']) {
        const c = contrast(hex(t), hex(b));
        assert.ok(c >= 4.5, `${t} on ${b}: ${c.toFixed(2)}`);
      }
    }
  });

  test('white text on the primary fill (violet-600 / 700) meets AA', () => {
    for (const v of ['--violet-600', '--violet-700']) assert.ok(contrast('#ffffff', hex(v)) >= 4.5, v);
  });

  test('focus is an outline (survives components that use box-shadow) and reduced motion is honoured', () => {
    assert.match(css['base.css'], /:focus-visible\s*{[^}]*outline:\s*var\(--focus-width\) solid var\(--focus-color\)/);
    assert.match(css['base.css'], /prefers-reduced-motion: reduce/);
    assert.match(css['tokens.css'], /prefers-reduced-motion: reduce[\s\S]*--dur-base:\s*0ms/);
  });

  test('animations and transitions only move transform / opacity (or colours), never layout or paint-heavy effects', () => {
    for (const [f, text] of Object.entries(css)) {
      for (const m of stripComments(text).matchAll(/transition(?:-property)?\s*:\s*([^;{}]+)/g)) {
        assert.doesNotMatch(m[1], /\b(?:width|height|top|left|right|bottom|margin|padding|all)\b/, `${f}: transition: ${m[1]}`);
        // box-shadow and filter repaint on every frame of a transition: fade a pseudo-element's opacity instead.
        assert.doesNotMatch(m[1], /\b(?:box-shadow|filter|backdrop-filter)\b/, `${f}: transition: ${m[1]}`);
      }
      for (const m of stripComments(text).matchAll(/@keyframes\s+[\w-]+\s*{([\s\S]*?})\s*}/g)) {
        for (const d of m[1].matchAll(/([a-z-]+)\s*:/g)) assert.ok(['opacity', 'transform'].includes(d[1]), `${f}: keyframes animate ${d[1]}`);
      }
    }
  });
});

describe('design system: slider fill helper (web/ui/dom.js)', () => {
  const fakeSlider = (props) => {
    const vars = {};
    return Object.assign({ style: { setProperty: (k, v) => { vars[k] = v; }, getPropertyValue: (k) => vars[k] ?? '' } }, props, { vars });
  };

  test('writes the position as a percentage of min..max, clamped', () => {
    const s = fakeSlider({ min: '0', max: '200', value: '50' });
    syncSliderFill(s);
    assert.equal(s.vars['--fill'], '25%');
    const neg = fakeSlider({ min: '-12', max: '12', value: '0' });
    syncSliderFill(neg);
    assert.equal(neg.vars['--fill'], '50%');
    const over = fakeSlider({ min: '0', max: '1', value: '3' });
    syncSliderFill(over);
    assert.equal(over.vars['--fill'], '100%');
  });

  test('defaults to 0..100 and is a no-op without a real style object', () => {
    const s = fakeSlider({ min: '', max: '', value: '30' });
    syncSliderFill(s);
    assert.equal(s.vars['--fill'], '30%');
    assert.doesNotThrow(() => syncSliderFill({ style: {} }));
    assert.doesNotThrow(() => syncSliderFill(null));
  });
});
