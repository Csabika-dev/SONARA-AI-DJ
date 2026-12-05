// YouTube player dock (web/ui/ytDock.js): saved choice, minimise / move toggles, YouTube's 200x200 minimum, the strip
// the page reserves, when the dock shows, en/hu labels, and that moving or resizing never touches the iframes.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import en from '../web/i18n/en.js';
import hu from '../web/i18n/hu.js';
import { setLanguage } from '../web/i18n/index.js';
import { createFakeDocument, FakeElement } from './ytm-helpers.js';
import {
  YT_DOCK_KEY, DEFAULT_DOCK, DOCK_PLAYER_PX, DOCK_I18N_KEYS, YT_MIN_PLAYER_PX,
  normalizeDock, loadDockPrefs, saveDockPrefs, toggleDockSize, toggleDockCorner, dockVisible, dockPlayerSize,
  dockReservePx, dockButtonKeys, dockClearScroll, DOCK_IN_PAGE_QUERY, createYouTubeDock,
} from '../web/ui/ytDock.js';

function webStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return { data, getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => { data.set(k, String(v)); } };
}

describe('dock preferences', () => {
  test('normalizeDock fills in defaults and rejects unknown values', () => {
    assert.deepEqual(normalizeDock(null), DEFAULT_DOCK);
    assert.deepEqual(normalizeDock({ size: 'mini' }), { size: 'mini', corner: 'left' });
    assert.deepEqual(normalizeDock({ size: 'huge', corner: 'top' }), DEFAULT_DOCK);
    assert.deepEqual(normalizeDock('nonsense'), DEFAULT_DOCK);
  });

  test('saved in localStorage as JSON and read back; broken or blocked storage falls back to the default', () => {
    const storage = webStorage();
    assert.deepEqual(loadDockPrefs(storage), DEFAULT_DOCK);
    saveDockPrefs({ size: 'mini', corner: 'right' }, storage);
    assert.equal(storage.data.get(YT_DOCK_KEY), '{"size":"mini","corner":"right"}');
    assert.deepEqual(loadDockPrefs(storage), { size: 'mini', corner: 'right' });
    assert.deepEqual(loadDockPrefs(webStorage({ [YT_DOCK_KEY]: '{oops' })), DEFAULT_DOCK);
    const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
    assert.deepEqual(loadDockPrefs(throwing), DEFAULT_DOCK);
    assert.doesNotThrow(() => saveDockPrefs({ size: 'mini' }, throwing));
    assert.deepEqual(loadDockPrefs(null), DEFAULT_DOCK);
  });

  test('toggles flip one field and keep the other', () => {
    assert.deepEqual(toggleDockSize({ size: 'full', corner: 'right' }), { size: 'mini', corner: 'right' });
    assert.deepEqual(toggleDockSize({ size: 'mini', corner: 'right' }), { size: 'full', corner: 'right' });
    assert.deepEqual(toggleDockCorner({ size: 'mini', corner: 'left' }), { size: 'mini', corner: 'right' });
    assert.deepEqual(toggleDockCorner({ size: 'mini', corner: 'right' }), { size: 'mini', corner: 'left' });
  });
});

describe('YouTube rules and layout numbers', () => {
  test('no dock size makes a player smaller than 200x200; minimised is exactly the minimum', () => {
    for (const size of Object.keys(DOCK_PLAYER_PX)) {
      const { width, height } = dockPlayerSize({ size });
      assert.ok(width >= YT_MIN_PLAYER_PX && height >= YT_MIN_PLAYER_PX, size);
    }
    assert.deepEqual(dockPlayerSize({ size: 'mini' }), { width: 200, height: 200 });
    assert.ok(dockPlayerSize({ size: 'full' }).width > 200);
  });

  test('the reserved strip is taller than the dock itself', () => {
    for (const size of ['full', 'mini']) assert.ok(dockReservePx({ size }) > dockPlayerSize({ size }).height + 16, size);
    assert.ok(dockReservePx({ size: 'mini' }) < dockReservePx({ size: 'full' }));
  });

  test('the dock shows only while a plain YouTube set runs and the players exist', () => {
    assert.equal(dockVisible({ provider: 'youtube', running: true, players: 2 }), true);
    assert.equal(dockVisible({ provider: 'youtube', running: false, players: 2 }), false);
    assert.equal(dockVisible({ provider: 'youtube', running: true, players: 0 }), false);
    assert.equal(dockVisible({ provider: 'local', running: true, players: 2 }), false);
    assert.equal(dockVisible({ provider: 'youtube-capture', running: true, players: 2 }), false);
    assert.equal(dockVisible(), false);
  });

  test('the stylesheet never hides, fades or shrinks the players while the dock is on', () => {
    const css = readFileSync(new URL('../web/styles/shell.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const onRules = [...css.matchAll(/([^{}]*\[data-on\][^{}]*)\{([^}]*)\}/g)];
    assert.ok(onRules.length > 3);
    for (const [, selector, body] of onRules) {
      if (/yt-dock-(rail|btn|move)/.test(selector)) continue; // the dock's own buttons may change
      assert.doesNotMatch(body, /display:\s*none|visibility:\s*hidden|opacity:\s*0(?![.\d])/, `${selector.trim()} must not hide`);
    }
    const iframeSizes = [...css.matchAll(/iframe\s*\{([^}]*)\}/g)].map((m) => m[1]).join(';');
    for (const m of iframeSizes.matchAll(/(?:^|[;\s])(?:width|height):\s*(\d+)px/g)) assert.ok(Number(m[1]) >= 200, m[0]);
  });
});

describe('labels (en + hu)', () => {
  afterEach(() => setLanguage('en', { doc: null }));

  test('every dock key exists in both languages', () => {
    for (const key of DOCK_I18N_KEYS) {
      assert.equal(typeof en[key], 'string', `en ${key}`);
      assert.equal(typeof hu[key], 'string', `hu ${key}`);
      assert.notEqual(hu[key], en[key], `hu ${key} is translated`);
    }
  });

  test('each button names what a press will do', () => {
    assert.deepEqual(dockButtonKeys({ size: 'full', corner: 'left' }), { size: 'ytDock.minimise', corner: 'ytDock.moveRight' });
    assert.deepEqual(dockButtonKeys({ size: 'mini', corner: 'right' }), { size: 'ytDock.expand', corner: 'ytDock.moveLeft' });
    for (const k of Object.values(dockButtonKeys({ size: 'full', corner: 'left' }))) assert.ok(DOCK_I18N_KEYS.includes(k));
    for (const k of Object.values(dockButtonKeys({ size: 'mini', corner: 'right' }))) assert.ok(DOCK_I18N_KEYS.includes(k));
  });

  test('the button group has its own name, different from the dock', () => {
    assert.ok(DOCK_I18N_KEYS.includes('ytDock.controls'));
    assert.notEqual(en['ytDock.controls'], en['ytDock.label']);
    assert.notEqual(hu['ytDock.controls'], hu['ytDock.label']);
  });

  test('index.html labels the dock through the dictionary', () => {
    const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
    assert.match(html, /id="yt-dock"[^>]*data-i18n-attr="aria-label:ytDock\.label"/);
    assert.match(html, /<aside id="yt-dock"[\s\S]*?<div id="yt-players"[\s\S]*?<\/aside>/, 'the players live inside the dock');
  });
});

describe('createYouTubeDock (DOM)', () => {
  let saved;
  let doc;
  beforeEach(() => {
    saved = { document: globalThis.document, Node: globalThis.Node };
    doc = createFakeDocument();
    const make = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
      const el = make(tag);
      if (typeof el.toggleAttribute !== 'function') {
        el.toggleAttribute = (name, on) => { if (on) el.setAttribute(name, ''); else el.removeAttribute(name); return on; };
      }
      return el;
    };
    globalThis.document = doc;
    globalThis.Node = FakeElement;
  });
  afterEach(() => {
    setLanguage('en', { doc: null });
    globalThis.document = saved.document;
    globalThis.Node = saved.Node;
  });

  function mount(storage = webStorage()) {
    const dock = doc.createElement('aside');
    const players = doc.createElement('div');
    dock.appendChild(players);
    doc.body.appendChild(dock);
    const vars = {};
    const docLike = {
      documentElement: { style: { setProperty: (k, v) => { vars[k] = v; } } },
      body: doc.body,
    };
    const ui = createYouTubeDock({ dock, players, doc: docLike, storage });
    const buttons = dock.querySelectorAll('button');
    return { ui, dock, players, vars, storage, buttons };
  }

  test('starts from the saved choice, labels its buttons and sets the size variables', () => {
    const { dock, vars, buttons } = mount(webStorage({ [YT_DOCK_KEY]: '{"size":"mini","corner":"right"}' }));
    assert.equal(dock.dataset.size, 'mini');
    assert.equal(dock.dataset.corner, 'right');
    assert.equal(buttons.length, 2);
    assert.equal(buttons[0].getAttribute('aria-label'), 'Expand the players');
    assert.equal(buttons[0].hasAttribute('aria-pressed'), false, 'the changing label says it; no contradicting pressed state');
    assert.equal(buttons[1].getAttribute('aria-label'), 'Move the players to the bottom-left corner');
    assert.equal(vars['--yt-player-w'], '200px');
    assert.equal(vars['--yt-player-h'], '200px');
    assert.equal(vars['--yt-dock-reserve'], `${dockReservePx({ size: 'mini' })}px`);
  });

  test('minimise and move change attributes only, keep the player nodes, and remember the choice', () => {
    const { ui, dock, players, storage, vars } = mount();
    const deckA = doc.createElement('div');
    const deckB = doc.createElement('div');
    players.appendChild(deckA);
    players.appendChild(deckB);
    ui.toggleSize();
    assert.equal(dock.dataset.size, 'mini');
    assert.equal(vars['--yt-player-w'], '200px');
    ui.toggleCorner();
    assert.equal(dock.dataset.corner, 'right');
    assert.deepEqual(JSON.parse(storage.data.get(YT_DOCK_KEY)), { size: 'mini', corner: 'right' });
    assert.equal(players.children[0], deckA, 'same player nodes, not recreated');
    assert.equal(players.children[1], deckB);
    assert.equal(deckA.parentNode ?? deckA.parentElement, players, 'not moved elsewhere');
    ui.toggleSize();
    assert.equal(dock.dataset.size, 'full');
    assert.equal(vars['--yt-player-w'], `${DOCK_PLAYER_PX.full.width}px`);
  });

  test('turns on only for a running YouTube set with players, and reserves the strip through a body class', () => {
    const { ui, dock, players } = mount();
    players.appendChild(doc.createElement('div'));
    ui.update({ provider: 'youtube', running: false });
    assert.equal(doc.body.classList.contains('yt-dock-on'), false);
    ui.update({ provider: 'youtube', running: true });
    assert.equal(doc.body.classList.contains('yt-dock-on'), true);
    assert.equal(dock.hasAttribute('data-on'), true);
    ui.update({ provider: 'local', running: true });
    assert.equal(doc.body.classList.contains('yt-dock-on'), false);
    assert.equal(dock.hasAttribute('data-on'), false);
  });

  test('button labels follow a language switch', () => {
    const { buttons } = mount();
    setLanguage('hu', { doc: null });
    assert.equal(buttons[0].getAttribute('aria-label'), hu['ytDock.minimise']);
    assert.equal(buttons[1].getAttribute('aria-label'), hu['ytDock.moveRight']);
    assert.equal(buttons[0].dataset.tip, hu['ytDock.minimise']);
  });
});

describe('in-page dock (phones, short windows)', () => {
  test('the JS query matches the CSS media query, which covers short windows too', () => {
    const css = readFileSync(new URL('../web/styles/shell.css', import.meta.url), 'utf8');
    assert.ok(css.includes(`@media ${DOCK_IN_PAGE_QUERY}`), 'shell.css uses the same query');
    assert.match(DOCK_IN_PAGE_QUERY, /max-height/);
  });

  test('dockClearScroll scrolls the dock out of the window only when it is in view', () => {
    assert.equal(dockClearScroll({ top: 900, bottom: 1300 }, 844), 0, 'below the window');
    assert.equal(dockClearScroll({ top: -500, bottom: -10 }, 844), 0, 'above the window');
    assert.equal(dockClearScroll({ top: 400, bottom: 800 }, 844), -444, 'in view: scroll up until its top is at the bottom edge');
    assert.equal(dockClearScroll({ top: -100, bottom: 300 }, 844), -944);
  });
});
