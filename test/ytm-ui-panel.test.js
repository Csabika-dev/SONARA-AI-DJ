import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createBuilder, setText, setAttr, setClass, clear, syncRange } from '../extension-ytm/src/ui/h.js';
import { mountUi, dockMode, ROOT_ID } from '../extension-ytm/src/ui/panel.js';
import { css, TOKENS } from '../extension-ytm/src/ui/styles.js';
import { MOODS } from '../src/engine/moods.js';
import { defaultSound } from '../src/audio/profiles.js';
import { setLang } from '../extension-ytm/src/i18n/index.js';

// ---------------------------------------------------------------------------------------------------------
// A minimal DOM: enough for the builder, the panel and event dispatch. No innerHTML at all (like YT Music's TT).

class FakeNode {
  constructor(doc) { this.ownerDocument = doc; this.parentNode = null; this.childNodes = []; }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }
  appendChild(n) {
    if (n.parentNode) n.parentNode.removeChild(n);
    n.parentNode = this;
    this.childNodes.push(n);
    return n;
  }
  removeChild(n) {
    const i = this.childNodes.indexOf(n);
    if (i < 0) throw new Error('not a child');
    this.childNodes.splice(i, 1);
    n.parentNode = null;
    return n;
  }
  remove() { this.parentNode?.removeChild(this); }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v !== '') this.appendChild(new FakeText(this.ownerDocument, String(v)));
  }
}
class FakeText extends FakeNode {
  constructor(doc, text) { super(doc); this.nodeType = 3; this.data = text; }
  get textContent() { return this.data; }
  set textContent(v) { this.data = String(v); }
}
class FakeElement extends FakeNode {
  constructor(doc, tag, ns = null) {
    super(doc);
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.namespaceURI = ns;
    this.attributes = new Map();
    this.listeners = new Map();
    const styles = new Map();
    this.style = { setProperty: (k, v) => styles.set(k, v), getPropertyValue: (k) => styles.get(k) ?? '', _map: styles };
    const el = this;
    this.classList = {
      contains: (c) => el.className.split(/\s+/).includes(c),
      add: (c) => { if (!el.classList.contains(c)) el.className = `${el.className} ${c}`.trim(); },
      remove: (c) => { el.className = el.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
      toggle: (c, on) => { const want = on === undefined ? !el.classList.contains(c) : on; if (want) el.classList.add(c); else el.classList.remove(c); return want; },
    };
  }
  get className() { return this.attributes.get('class') || ''; }
  set className(v) { this.attributes.set('class', String(v)); }
  get id() { return this.attributes.get('id') || ''; }
  set id(v) { this.attributes.set('id', String(v)); }
  get hidden() { return this.attributes.has('hidden'); }
  set hidden(v) { if (v) this.attributes.set('hidden', ''); else this.attributes.delete('hidden'); }
  setAttribute(k, v) {
    if (/^on/i.test(k)) throw new Error('inline handler');
    this.attributes.set(k, String(v));
  }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  hasAttribute(k) { return this.attributes.has(k); }
  removeAttribute(k) { this.attributes.delete(k); }
  set innerHTML(_) { throw new Error('innerHTML is a Trusted Types sink'); }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  removeEventListener(type, fn) { const l = this.listeners.get(type) || []; const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); }
  dispatch(type, extra = {}) {
    const e = { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra };
    for (const fn of [...(this.listeners.get(type) || [])]) fn(e);
    return e;
  }
  click() { return this.dispatch('click'); }
  focus() { this.focused = true; }
  attachShadow({ mode }) {
    this.shadowMode = mode;
    const root = new FakeElement(this.ownerDocument, '#shadow-root');
    root.activeElement = null;
    this._shadow = root;
    return root;
  }
}
class FakeDocument {
  constructor() {
    this.documentElement = new FakeElement(this, 'html');
    this.body = new FakeElement(this, 'body');
    this.documentElement.appendChild(this.body);
    this.listeners = new Map();
  }
  createElement(tag) { return new FakeElement(this, tag); }
  createElementNS(ns, tag) { return new FakeElement(this, tag, ns); }
  createTextNode(t) { return new FakeText(this, t); }
  getElementById(id) { return walk(this.documentElement).find((n) => n.id === id) || null; }
  addEventListener(type, fn, capture) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push({ fn, capture }); }
  removeEventListener(type, fn) { const l = this.listeners.get(type) || []; const i = l.findIndex((x) => x.fn === fn); if (i >= 0) l.splice(i, 1); }
  key(o) {
    const e = { type: 'keydown', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, composedPath: () => [o.target || this.body], ...o };
    for (const { fn } of [...(this.listeners.get('keydown') || [])]) fn(e);
    return e;
  }
}
function walk(root) {
  const out = [];
  const visit = (n) => { if (n.nodeType !== 1) return; out.push(n); for (const c of n.childNodes) visit(c); if (n._shadow) visit(n._shadow); };
  visit(root);
  return out;
}
const find = (root, pred) => walk(root).find(pred);
const findAll = (root, pred) => walk(root).filter(pred);
const byData = (root, k, v) => find(root, (n) => n.getAttribute(`data-${k}`) === v);
const byText = (root, tag, text) => find(root, (n) => n.tagName === tag.toUpperCase() && n.textContent === text);

function setup(extra = {}) {
  const doc = new FakeDocument();
  const calls = [];
  const dispatch = (cmd, args) => { calls.push([cmd, args]); return Promise.resolve({ ok: true }); };
  const ui = mountUi({ doc, win: {}, dispatch, ...extra });
  return { doc, ui, calls, root: ui.shadow };
}

function baseState(o = {}) {
  return {
    running: false, paused: false, mood: { id: 'club', label: 'Club' }, intensity: 0.5, energy: 0, track: null, upcoming: [],
    transition: null, status: 'Ready', statusLevel: 'info', capabilities: { tempo: true, eq: true, fx: true },
    decks: { A: {}, B: {} }, source: { kind: 'mood' }, signedIn: true, sound: defaultSound(),
    settings: { mood: 'club', text: '', intensity: 0.5, source: { kind: 'mood', mode: 'similar', artists: [] } },
    panelOpen: false, tab: 'mix', engine: 'idle', starting: false, library: { items: [], loading: false, error: null, loaded: false },
    liked: false,
    ...o,
  };
}

// ---------------------------------------------------------------------------------------------------------

describe('ytm ui: h() builder', () => {
  test('builds elements with classes, styles, data, listeners and text children', () => {
    const doc = new FakeDocument();
    const { h, svg } = createBuilder(doc);
    let clicked = 0;
    const el = h('button', { class: 'btn', style: { color: 'red' }, dataset: { x: '1' }, onClick: () => clicked++, 'aria-label': 'Go', disabled: false },
      'Hi ', ['there', null, false, 3], h('b', null, '!'));
    assert.equal(el.tagName, 'BUTTON');
    assert.equal(el.className, 'btn');
    assert.equal(el.style.getPropertyValue('color'), 'red');
    assert.equal(el.getAttribute('data-x'), '1');
    assert.equal(el.getAttribute('aria-label'), 'Go');
    assert.equal(el.disabled, false);
    assert.equal(el.textContent, 'Hi there3!');
    el.click();
    assert.equal(clicked, 1);
    const s = svg('svg', { viewBox: '0 0 1 1', class: 'icon' });
    assert.equal(s.namespaceURI, 'http://www.w3.org/2000/svg');
    assert.equal(s.getAttribute('class'), 'icon');
  });

  test('refuses inline handler strings and srcdoc', () => {
    const { h } = createBuilder(new FakeDocument());
    assert.throws(() => h('div', { onclick: 'alert(1)' }), /refusing/);
    assert.throws(() => h('iframe', { srcdoc: '<b>' }), /refusing/);
  });

  test('helpers only write when the value changes', () => {
    const { h } = createBuilder(new FakeDocument());
    const el = h('div', null, 'a');
    const first = el.firstChild;
    setText(el, 'a');
    assert.equal(el.firstChild, first, 'unchanged text keeps the node');
    setText(el, 'b');
    assert.equal(el.textContent, 'b');
    setText(el, null);
    assert.equal(el.textContent, '');
    setAttr(el, 'aria-x', 'y');
    assert.equal(el.getAttribute('aria-x'), 'y');
    setAttr(el, 'aria-x', null);
    assert.equal(el.hasAttribute('aria-x'), false);
    setClass(el, 'on', true);
    assert.equal(el.classList.contains('on'), true);
    setClass(el, 'on', false);
    assert.equal(el.classList.contains('on'), false);
    el.appendChild(h('i'));
    clear(el);
    assert.equal(el.childNodes.length, 0);
  });

  test('syncRange keeps the slider fill (--fill) in step with the value', () => {
    const { h } = createBuilder(new FakeDocument());
    const r = h('input', { type: 'range', min: '-12', max: '12', value: '6' });
    syncRange(r);
    assert.equal(r.style.getPropertyValue('--fill'), '75%');
    r.value = '-12';
    syncRange(r);
    assert.equal(r.style.getPropertyValue('--fill'), '0%');
    syncRange(null);
  });

  test('createBuilder needs a document', () => {
    assert.throws(() => createBuilder(null), /document/);
  });
});

describe('ytm ui: styles', () => {
  test('uses the SONARA web tokens (same names and values as web/styles/tokens.css) and no pink/magenta', () => {
    const c = css();
    const web = readFileSync(new URL('../web/styles/tokens.css', import.meta.url), 'utf8');
    const webTokens = new Map();
    // The first definition is the :root one (later ones are media-query overrides such as prefers-contrast).
    for (const m of web.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) if (!webTokens.has(m[1])) webTokens.set(m[1], m[2].trim());
    for (const [name, value] of Object.entries(TOKENS)) {
      assert.equal(webTokens.get(name), value, `--${name} matches the web token`);
      assert.ok(c.includes(`--${name}: ${value};`), `--${name} is defined in the panel CSS`);
    }
    for (const name of ['bg-0', 'bg-1', 'bg-2', 'text-1', 'text-2', 'text-3', 'violet-500', 'violet-600', 'violet-700']) assert.ok(name in TOKENS, name);
    assert.ok(!/#ff4fd8|#ff00ff|#ec4899|#db2777|#f472b6|magenta|hotpink|deeppink|fuchsia/i.test(c));
    assert.ok(!/backdrop-filter/.test(c), 'no glass');
    assert.ok(!/transition:[^;]*all/.test(c), 'transitions name their properties');
    assert.ok(!/\d(\.\d+)?rem/.test(c), 'px only: the host page sets its own root font size');
    // Every var() used is defined in the panel CSS (or set at runtime).
    const defined = new Set([...c.matchAll(/--([a-z0-9-]+):/g)].map((m) => m[1]));
    defined.add('fill'); // set at runtime by syncRange() in h.js
    defined.add('mood'); // set per mood tile in mixTab.js
    for (const m of c.matchAll(/var\(--([a-z0-9-]+)/g)) assert.ok(defined.has(m[1]), `--${m[1]} is defined`);
    assert.ok(c.includes(':focus-visible'));
    assert.ok(c.includes('2147483000'));
    assert.ok(c.includes('prefers-reduced-motion'));
  });
});

describe('ytm ui: panel', () => {
  test('mounts a closed shadow root on <html> with launcher, panel, dock', () => {
    const { doc, ui } = setup();
    const host = doc.getElementById(ROOT_ID);
    assert.ok(host);
    assert.equal(host.parentNode, doc.documentElement);
    assert.equal(host.shadowMode, 'closed');
    const style = find(ui.shadow, (n) => n.tagName === 'STYLE');
    assert.ok(style.textContent.includes('.launcher'));
    assert.equal(ui.isOpen(), false);
    assert.equal(ui.parts.panel.classList.contains('open'), false);
    assert.equal(ui.parts.panel.getAttribute('aria-hidden'), 'true');
    assert.equal(ui.parts.dock.getAttribute('data-mode'), 'hidden');
    assert.equal(ui.deckMount().className, 'decks');
    assert.equal(ui.hiddenMount().className, 'hiddenmount');
  });

  test('mounting twice replaces the old root', () => {
    const doc = new FakeDocument();
    mountUi({ doc, dispatch: () => {} });
    mountUi({ doc, dispatch: () => {} });
    assert.equal(findAll(doc.documentElement, (n) => n.id === ROOT_ID).length, 1);
  });

  test('requires dispatch', () => {
    assert.throws(() => mountUi({ doc: new FakeDocument() }), /dispatch/);
  });

  test('launcher and close button dispatch togglePanel / closePanel', () => {
    const { ui, calls } = setup();
    ui.parts.launcher.el.dispatch('click');
    const close = find(ui.shadow, (n) => n.getAttribute('aria-label') === 'Close SONARA' && n.tagName === 'BUTTON');
    close.click();
    assert.deepEqual(calls.map((c) => c[0]), ['togglePanel', 'closePanel']);
  });

  test('state drives open/close, tabs and dock placement', () => {
    const { ui } = setup();
    ui.showDock(true);
    ui.update(baseState({ panelOpen: true, engine: 'ready' }));
    assert.equal(ui.isOpen(), true);
    assert.equal(ui.parts.panel.classList.contains('open'), true);
    assert.equal(ui.parts.dock.getAttribute('data-mode'), 'in-panel');
    assert.equal(ui.parts.dockspace.hidden, false);
    assert.equal(ui.parts.launcher.el.classList.contains('open'), true);
    ui.update(baseState({ panelOpen: false, engine: 'ready', running: true }));
    assert.equal(ui.parts.dock.getAttribute('data-mode'), 'floating', 'mini dock while running');
    assert.equal(ui.parts.launcher.el.classList.contains('mixing'), true);
    ui.update(baseState({ panelOpen: false, engine: 'ready', running: false }));
    assert.equal(ui.parts.dock.getAttribute('data-mode'), 'hidden');
    ui.update(baseState({ panelOpen: true, tab: 'sound', engine: 'ready' }));
    assert.equal(ui.parts.tabButtons.sound.getAttribute('aria-selected'), 'true');
    assert.equal(ui.parts.tabButtons.mix.getAttribute('aria-selected'), 'false');
    assert.equal(ui.parts.sound.el.hidden, false);
    assert.equal(ui.parts.mix.el.hidden, true);
  });

  test('dockMode is pure', () => {
    assert.equal(dockMode({}), 'hidden');
    assert.equal(dockMode({ hasDecks: true, panelOpen: true }), 'in-panel');
    assert.equal(dockMode({ hasDecks: true, running: true }), 'floating');
    assert.equal(dockMode({ hasDecks: true, starting: true }), 'floating');
    assert.equal(dockMode({ hasDecks: true }), 'hidden');
  });

  test('tab buttons dispatch setTab', () => {
    const { ui, calls } = setup();
    ui.parts.tabButtons.music.click();
    assert.deepEqual(calls.at(-1), ['setTab', { tab: 'music' }]);
  });

  test('status line and deck captions render plain words', () => {
    const { ui } = setup();
    ui.update(baseState({
      running: true, status: 'Analysing "Opus" (62 %)',
      decks: {
        A: { title: 'Strobe', artist: 'deadmau5', bpm: 128, key: '8A', rate: 1.024, live: true },
        B: { title: 'Opus', analysing: true, progress: 0.62 },
      },
    }));
    assert.equal(ui.parts.status.textContent, 'Analysing "Opus" (62 %)');
    assert.equal(ui.parts.captions.A.role.textContent, 'A · LIVE');
    assert.equal(ui.parts.captions.A.detail.textContent, '128 BPM · 8A · +2.4 %');
    assert.equal(ui.parts.captions.B.role.textContent, 'B · Analysing ×2');
    assert.equal(ui.parts.captions.B.role.classList.contains('busy'), true);
    ui.update(baseState({ status: 'Decks did not load', statusLevel: 'error' }));
    assert.equal(ui.parts.status.classList.contains('error'), true);
  });

  test('live iframe in the dock gets highlighted', () => {
    const { doc, ui } = setup();
    const a = doc.createElement('iframe');
    const b = doc.createElement('iframe');
    ui.deckMount().appendChild(a);
    ui.deckMount().appendChild(b);
    ui.update(baseState({ running: true, decks: { A: { live: false }, B: { live: true } } }));
    assert.equal(a.classList.contains('live'), false);
    assert.equal(b.classList.contains('live'), true);
  });

  test('keyboard: Alt+Shift shortcuts dispatch, typing in a field does not, Escape closes', () => {
    const { doc, ui, calls } = setup();
    const e = doc.key({ key: 'N', code: 'KeyN', altKey: true, shiftKey: true });
    assert.deepEqual(calls.at(-1), ['skip', {}]);
    assert.equal(e.defaultPrevented, true);
    const before = calls.length;
    doc.key({ key: 'N', code: 'KeyN', altKey: true, shiftKey: true, target: { tagName: 'INPUT', type: 'text' } });
    assert.equal(calls.length, before, 'ignored while typing');
    doc.key({ key: 'Escape' });
    assert.equal(calls.length, before, 'Escape ignored while closed');
    ui.setOpen(true);
    doc.key({ key: 'Escape' });
    assert.deepEqual(calls.at(-1), ['closePanel', {}]);
    ui.destroy();
    doc.key({ key: 'D', code: 'KeyD', altKey: true, shiftKey: true });
    assert.deepEqual(calls.at(-1), ['closePanel', {}], 'listener removed on destroy');
    assert.equal(doc.getElementById(ROOT_ID), null);
  });

  test('a throwing or rejecting dispatch never breaks the UI', () => {
    const doc = new FakeDocument();
    const ui = mountUi({ doc, dispatch: (cmd) => { if (cmd === 'togglePanel') throw new Error('x'); return Promise.reject(new Error('y')); } });
    ui.parts.launcher.el.dispatch('click');
    ui.parts.tabButtons.music.click();
  });
});

describe('ytm ui: mix tab', () => {
  test('16 mood tiles with dark tints; clicking a tile dispatches setMood', () => {
    const { ui, calls } = setup();
    const tiles = [...ui.parts.mix.tiles.values()];
    assert.equal(tiles.length, MOODS.length);
    assert.equal(tiles.length, 16);
    for (const t of tiles) assert.match(t.style.getPropertyValue('--mood'), /^#[0-9a-f]{6}$/, 'each tile carries its mood tint');
    ui.parts.mix.tiles.get('house').click();
    assert.deepEqual(calls.at(-1), ['setMood', { mood: 'house' }]);
    ui.update(baseState({ settings: { ...baseState().settings, mood: 'house' } }));
    assert.equal(ui.parts.mix.tiles.get('house').getAttribute('aria-pressed'), 'true');
    assert.equal(ui.parts.mix.tiles.get('club').getAttribute('aria-pressed'), 'false');
  });

  test('custom tile opens "Describe a vibe"; Enter or the button dispatches setMood custom', () => {
    const { ui, calls } = setup();
    const box = ui.parts.mix.customInput.parentNode.parentNode;
    assert.equal(box.hidden, true);
    ui.parts.mix.tiles.get('custom').click();
    assert.equal(box.hidden, false);
    const n = calls.length;
    ui.parts.mix.customInput.value = '   ';
    ui.parts.mix.customInput.dispatch('keydown', { key: 'Enter' });
    assert.equal(calls.length, n, 'empty text is not sent');
    ui.parts.mix.customInput.value = 'start mellow, build into techno';
    ui.parts.mix.customInput.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(calls.at(-1), ['setMood', { mood: 'custom', text: 'start mellow, build into techno' }]);
    byText(ui.shadow, 'button', 'Use this vibe').click();
    assert.equal(calls.at(-1)[0], 'setMood');
  });

  test('Start/Stop, Pause/Resume, Skip, Like, Dislike follow the state', () => {
    const { ui, calls } = setup();
    const m = ui.parts.mix;
    ui.update(baseState());
    assert.equal(m.startBtn.textContent, 'Start mix');
    assert.equal(m.startBtn.classList.contains('big'), true, 'Start is the hero button');
    assert.equal(m.pauseBtn.disabled, true);
    assert.equal(m.skipBtn.disabled, true);
    m.startBtn.click();
    assert.deepEqual(calls.at(-1), ['start', {}]);
    ui.update(baseState({ starting: true }));
    assert.equal(m.startBtn.textContent, 'Starting…');
    assert.equal(m.startBtn.disabled, true);
    const track = { title: 'Strobe', artist: 'deadmau5', artwork: 'https://i.ytimg.com/x.jpg', bpm: 128, key: '8A', energy: 0.7, position: 65, duration: 600 };
    ui.update(baseState({ running: true, track, energy: 0.7, liked: true }));
    assert.equal(m.startBtn.textContent, 'Stop');
    assert.equal(m.startBtn.classList.contains('big'), false, 'Stop is a normal button while running');
    assert.equal(m.ytmLike.getAttribute('role'), 'switch');
    assert.equal(m.skipBtn.disabled, false);
    assert.equal(m.likeBtn.textContent, 'Liked');
    assert.equal(m.likeBtn.getAttribute('aria-pressed'), 'true');
    m.startBtn.click();
    assert.deepEqual(calls.at(-1), ['stop', {}]);
    m.pauseBtn.click();
    assert.deepEqual(calls.at(-1), ['pause', {}]);
    ui.update(baseState({ running: true, paused: true, track }));
    assert.equal(m.pauseBtn.textContent, 'Resume');
    m.pauseBtn.click();
    assert.deepEqual(calls.at(-1), ['resume', {}]);
    m.skipBtn.click();
    m.likeBtn.click();
    m.dislikeBtn.click();
    assert.deepEqual(calls.slice(-3).map((c) => c[0]), ['skip', 'like', 'dislike']);
  });

  test('now playing, up next with countdown, and the decks row', () => {
    const { ui } = setup();
    const track = { title: 'Strobe', artist: 'deadmau5', artwork: 'https://i.ytimg.com/x.jpg', position: 65, duration: 600 };
    ui.update(baseState({
      running: true, track, energy: 0.7,
      upcoming: [{ title: 'Opus', artist: 'Eric Prydz', bpm: 126, key: '9A' }],
      transition: { inSeconds: 42, style: 'blend', label: 'Smooth blend into Opus' },
      decks: { A: { title: 'Strobe', bpm: 128, key: '8A', rate: 1, live: true }, B: { title: 'Opus', bpm: 126, key: '9A', rate: 1.016, next: true } },
    }));
    const text = ui.parts.mix.el.textContent;
    assert.ok(text.includes('Strobe'));
    assert.ok(text.includes('deadmau5'));
    assert.ok(text.includes('1:05'));
    assert.ok(text.includes('10:00'));
    assert.ok(text.includes('Smooth blend into Opus in 0:42'));
    assert.ok(text.includes('Eric Prydz · 126 BPM · 9A'));
    assert.ok(text.includes('Deck B · Next'));
    assert.ok(text.includes('+1.6 %'));
    assert.ok(text.includes('70 %'));
    const img = find(ui.parts.mix.el, (n) => n.tagName === 'IMG');
    assert.equal(img.getAttribute('src'), 'https://i.ytimg.com/x.jpg');
  });

  test('intensity slider: label on input, dispatch on change only', () => {
    const { ui, calls } = setup();
    const s = ui.parts.mix.intensity;
    s.value = '90';
    const n = calls.length;
    s.dispatch('input');
    assert.equal(calls.length, n, 'no replanning while dragging');
    assert.ok(ui.parts.mix.el.textContent.includes('Peak'));
    s.dispatch('change');
    assert.deepEqual(calls.at(-1), ['setIntensity', { value: 0.9 }]);
  });
});

describe('ytm ui: music tab', () => {
  const parse = (t) => {
    const m = /list=([A-Za-z0-9_-]+)/.exec(t);
    if (m) return m[1] === 'LM' ? { kind: 'liked' } : { kind: 'playlist', id: m[1] };
    return /v=/.test(t) ? { kind: 'video', id: 'x' } : null;
  };
  const musicState = (o = {}) => baseState({ tab: 'music', ...o });

  test('cards reflect the selected source; mood card dispatches setSource', () => {
    const { ui, calls } = setup({ parseSourceUrl: parse });
    ui.update(musicState());
    const mu = ui.parts.music;
    assert.equal(mu.cards.mood.el.classList.contains('selected'), true);
    assert.equal(mu.cards.mood.radio.checked, true);
    mu.cards.mood.radio.dispatch('change');
    assert.equal(calls.at(-1)[0], 'setSource');
    assert.equal(calls.at(-1)[1].source.kind, 'mood');
    assert.equal(mu.stickBtn.disabled, true, 'mode does not apply to mood search');
  });

  test('my playlist: dropdown from library, choosing one dispatches setSource playlist', () => {
    const { ui, calls } = setup({ parseSourceUrl: parse });
    ui.update(musicState({ library: { items: [{ id: 'PLrun1', title: 'Running Mix', count: 87 }, { id: 'PLchill', title: 'Chill' }], loaded: true } }));
    const mu = ui.parts.music;
    const opts = mu.select.children;
    assert.equal(opts.length, 3);
    assert.equal(opts[1].textContent, 'Running Mix (87)');
    mu.select.value = 'PLrun1';
    mu.select.dispatch('change');
    assert.deepEqual(calls.at(-1), ['setSource', { source: { kind: 'playlist', mode: 'similar', artists: [], playlistId: 'PLrun1', playlistTitle: 'Running Mix' } }]);
  });

  test('signed out: playlist and liked disabled with a sign-in hint', () => {
    const { ui } = setup({ parseSourceUrl: parse });
    ui.update(musicState({ signedIn: false }));
    const mu = ui.parts.music;
    assert.equal(mu.select.disabled, true);
    assert.equal(mu.cards.playlist.radio.disabled, true);
    assert.equal(mu.cards.liked.radio.disabled, true);
    assert.ok(mu.el.textContent.includes('Sign in to YouTube Music to use your playlists.'));
  });

  test('paste link: validation errors shown inline; valid link dispatches a link source', () => {
    const { ui, calls } = setup({ parseSourceUrl: parse });
    ui.update(musicState());
    const mu = ui.parts.music;
    const n = calls.length;
    mu.linkInput.value = 'https://www.youtube.com/watch?v=abc';
    mu.linkInput.dispatch('keydown', { key: 'Enter' });
    assert.equal(calls.length, n);
    assert.match(mu.linkHint.textContent, /single song/);
    assert.equal(mu.linkHint.classList.contains('error'), true);
    mu.linkInput.value = 'https://music.youtube.com/playlist?list=PLabc_1';
    byText(mu.el, 'button', 'Use').click();
    assert.equal(calls.at(-1)[0], 'setSource');
    assert.equal(calls.at(-1)[1].source.kind, 'link');
    assert.equal(calls.at(-1)[1].source.playlistId, 'PLabc_1');
    assert.equal(mu.linkHint.classList.contains('error'), false);
  });

  test('artists: chips added with Enter, removed with ×, each change dispatches', () => {
    const { ui, calls } = setup({ parseSourceUrl: parse });
    ui.update(musicState());
    const mu = ui.parts.music;
    mu.artistInput.value = 'Bicep';
    mu.artistInput.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(calls.at(-1)[1].source.artists, ['Bicep']);
    assert.equal(calls.at(-1)[1].source.kind, 'artists');
    mu.artistInput.value = 'Fred again..';
    mu.artistInput.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(calls.at(-1)[1].source.artists, ['Bicep', 'Fred again..']);
    assert.equal(mu.chips.children.length, 2);
    const remove = find(mu.chips, (n) => n.getAttribute('aria-label') === 'Remove Bicep');
    remove.click();
    assert.deepEqual(calls.at(-1)[1].source.artists, ['Fred again..']);
    // state from the controller re-renders chips
    ui.update(musicState({ settings: { ...baseState().settings, source: { kind: 'artists', mode: 'stick', artists: ['A', 'B', 'C'] } } }));
    assert.equal(mu.chips.children.length, 3);
    assert.equal(mu.stickBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(mu.stickBtn.disabled, false);
    mu.similarBtn.click();
    assert.equal(calls.at(-1)[1].source.mode, 'similar');
  });

  test('summary and two-step reset', () => {
    const { ui, calls } = setup({ parseSourceUrl: parse });
    ui.update(musicState({ source: { kind: 'playlist', title: 'Running Mix', count: 87, analysed: 31 } }));
    assert.equal(ui.parts.music.summary.textContent, 'Running Mix, 87 songs, 31 analysed');
    ui.parts.music.resetBtn.click();
    assert.ok(!calls.some((c) => c[0] === 'resetTaste'), 'first click only arms');
    assert.match(ui.parts.music.resetBtn.textContent, /Click again/);
    ui.parts.music.resetBtn.click();
    assert.deepEqual(calls.at(-1), ['resetTaste', {}]);
  });
});

describe('ytm ui: sound tab', () => {
  test('renders sound settings and dispatches each control', () => {
    const { ui, calls } = setup();
    const sound = defaultSound();
    sound.eq = { bass: 4, mid: -2, treble: 0 };
    sound.volume = 0.6;
    ui.update(baseState({ tab: 'sound', sound }));
    const so = ui.parts.sound;
    assert.equal(so.eq.bass.input.value, '4');
    assert.equal(so.eq.bass.val.textContent, '+4 dB');
    assert.equal(so.eq.mid.val.textContent, '−2 dB');
    assert.equal(so.volume.input.value, '60');
    assert.equal(so.notice.hidden, true);
    so.eq.treble.input.value = '3';
    so.eq.treble.input.dispatch('input');
    assert.deepEqual(calls.at(-1), ['setEq', { bass: 4, mid: -2, treble: 3 }]);
    so.boostToggle.checked = true;
    so.boostToggle.dispatch('change');
    assert.equal(calls.at(-1)[0], 'setBassBoost');
    assert.equal(calls.at(-1)[1].enabled, true);
    so.fx.reverb.toggle.checked = true;
    so.fx.reverb.amount.value = '40';
    so.fx.reverb.toggle.dispatch('change');
    assert.deepEqual(calls.at(-1), ['setFx', { name: 'reverb', enabled: true, amount: 0.4 }]);
    so.volume.input.value = '75';
    so.volume.input.dispatch('input');
    assert.deepEqual(calls.at(-1), ['setVolume', { value: 0.75 }]);
    assert.equal(Object.keys(so.fx).length, 6);
  });

  test('safe mode (eq:false) disables tone and effects with a reason, volume stays', () => {
    const { ui } = setup();
    ui.update(baseState({ tab: 'sound', capabilities: { tempo: true, eq: false, fx: false } }));
    const so = ui.parts.sound;
    assert.equal(so.notice.hidden, false);
    assert.match(so.notice.textContent, /volume only/);
    assert.equal(so.eq.bass.input.disabled, true);
    assert.equal(so.fx.delay.toggle.disabled, true);
    assert.notEqual(so.volume.input.disabled, true);
  });

  test('lists the keyboard shortcuts', () => {
    const { ui } = setup();
    const t = ui.parts.sound.el.textContent;
    assert.ok(t.includes('Alt+Shift+D'));
    assert.ok(t.includes('Esc'));
  });
});

describe('ytm ui: AI planner block (local AI)', () => {
  test('the Mix tab shows the AI planner with provider, detected backends and model; buttons dispatch', () => {
    const { ui, calls } = setup();
    const ai = ui.parts.mix.ai;
    assert.ok(ai, 'mix tab exposes the AI block');
    assert.ok(ui.parts.mix.el.textContent.includes('AI planner'));
    ui.update(baseState({ ai: { provider: 'auto', backend: 'auto', model: null, permission: true, selected: { backend: 'ollama', model: 'qwen3:8b' },
      status: { ollama: { running: true, models: [{ id: 'qwen3:8b', label: 'qwen3:8b (8.2B)' }] }, lmstudio: { running: false, error: 'not running' } } } }));
    assert.equal(ai.provider.value, 'auto');
    assert.equal(ai.lines.ollama.textContent, 'Ollama: running, qwen3:8b (8.2B)');
    assert.equal(ai.lines.lmstudio.textContent, 'LM Studio: not running');
    ai.testBtn.click();
    assert.deepEqual(calls.at(-1), ['testAi', {}]);
    assert.equal(ai.useBtn.hidden, true, 'no setup button once a model is there');
    ui.update(baseState({ ai: { provider: 'auto', backend: 'auto', model: null, permission: false } }));
    assert.equal(ai.useBtn.hidden, false);
    assert.equal(ai.useBtn.textContent, 'Use free AI');
    ai.useBtn.click();
    assert.deepEqual(calls.at(-1), ['useFreeAi', {}]);
  });

  test('a state without ai (older controller) renders without errors', () => {
    const { ui } = setup();
    assert.doesNotThrow(() => ui.update(baseState()));
  });
});

describe('ytm ui: taste, listening ahead, tidy settings', () => {
  const track = { title: 'Strobe', artist: 'deadmau5', position: 65, duration: 600 };

  test('Like / Dislike / Never play dispatch; Undo shows after a ban; buttons follow the state', () => {
    const { ui, calls } = setup();
    const m = ui.parts.mix;
    ui.update(baseState());
    assert.equal(m.banBtn.disabled, true);
    assert.equal(m.undoRow.hidden, true);
    ui.update(baseState({ running: true, track }));
    assert.equal(m.banBtn.disabled, false);
    assert.equal(m.banBtn.textContent, 'Never play');
    m.likeBtn.click();
    m.dislikeBtn.click();
    m.banBtn.click();
    assert.deepEqual(calls.slice(-3).map((c) => c[0]), ['like', 'dislike', 'ban']);
    ui.update(baseState({ running: true, track, taste: { likeOnYtm: false, lastBanned: { id: 'abc', title: 'Annoying' }, banned: [], counts: {} } }));
    assert.equal(m.undoRow.hidden, false);
    assert.ok(m.undoRow.textContent.includes('"Annoying" won\'t play again.'));
    m.undoBtn.click();
    assert.deepEqual(calls.at(-1), ['unban', {}]);
  });

  test('"Also like it on YouTube Music" is an explicit, off-by-default toggle', () => {
    const { ui, calls } = setup();
    const m = ui.parts.mix;
    ui.update(baseState({ taste: { likeOnYtm: false } }));
    assert.equal(m.ytmLike.checked, false);
    assert.equal(m.ytmLike.disabled, false);
    assert.match(m.ytmLikeHint.textContent, /stay in SONARA/);
    m.ytmLike.checked = true;
    m.ytmLike.dispatch('change');
    assert.deepEqual(calls.at(-1), ['setTasteOptions', { likeOnYtm: true }]);
    ui.update(baseState({ taste: { likeOnYtm: true } }));
    assert.equal(m.ytmLike.checked, true);
    ui.update(baseState({ signedIn: false, taste: { likeOnYtm: false } }));
    assert.equal(m.ytmLike.disabled, true, 'cannot be turned on while signed out');
    assert.match(m.ytmLikeHint.textContent, /Sign in/);
    ui.update(baseState({ signedIn: false, taste: { likeOnYtm: true } }));
    assert.equal(m.ytmLike.disabled, false, 'but can always be turned off');
  });

  test('"Listening ahead" shows the pre-listen %, the analysing step, Ready facts and Estimated', () => {
    const { ui } = setup();
    const m = ui.parts.mix;
    ui.update(baseState({ running: false, ahead: { phase: 'idle' } }));
    assert.equal(m.ahead.hidden, true);
    ui.update(baseState({ running: true, track, ahead: { phase: 'listening', fraction: 0.42, title: 'Opus' } }));
    assert.equal(m.ahead.hidden, false);
    assert.equal(m.aheadLabel.textContent, 'Listening ahead to "Opus" · 42 %');
    assert.equal(m.aheadFill.style.getPropertyValue('width'), '42%');
    assert.equal(m.aheadBar.getAttribute('aria-valuenow'), '42');
    assert.equal(m.aheadBar.hidden, false);
    ui.update(baseState({ running: true, track, ahead: { phase: 'analysing', fraction: 1, title: 'Opus' } }));
    assert.match(m.aheadLabel.textContent, /working out the beat and key/);
    ui.update(baseState({ running: true, track, ahead: { phase: 'ready', bpm: 126, key: '8A', title: 'Opus' } }));
    assert.equal(m.aheadLabel.textContent, 'Ready: 126 BPM · 8A');
    assert.equal(m.ahead.classList.contains('busy'), false);
    ui.update(baseState({ running: true, track, ahead: { phase: 'estimated', bpm: 126, key: '8A' } }));
    assert.equal(m.aheadLabel.textContent, 'Estimated: ~126 BPM · 8A');
    assert.equal(m.aheadBar.hidden, true, 'no bar for estimates');
  });

  test('the AI planner is a collapsible block after Save set, with its status in the heading', () => {
    const { ui } = setup();
    const m = ui.parts.mix;
    assert.equal(m.aiMore.tagName, 'DETAILS');
    const kids = m.el.children;
    assert.equal(kids.at(-1), m.aiMore, 'AI planner is last');
    assert.equal(kids.at(-2), m.saveSet.el, 'Save set right before it');
    assert.ok(m.aiMore.textContent.includes('AI planner'));
    ui.update(baseState({ ai: { provider: 'auto', backend: 'auto', model: null, permission: true, selected: { backend: 'ollama', model: 'qwen3:8b' }, status: {} } }));
    assert.ok(find(m.aiMore, (n) => n.tagName === 'SUMMARY').textContent.includes('Local AI: qwen3:8b'));
    ui.update(baseState({ ai: { provider: 'builtin', backend: 'auto', model: null } }));
    assert.ok(find(m.aiMore, (n) => n.tagName === 'SUMMARY').textContent.includes('Built-in (no AI)'));
  });

  test('single-key shortcuts work only while the panel has focus, never while typing', () => {
    const { doc, ui, calls, root } = setup();
    const host = doc.getElementById(ROOT_ID);
    const n0 = calls.length;
    doc.key({ key: 'l', code: 'KeyL' });
    assert.equal(calls.length, n0, 'page focus: L belongs to YouTube Music');
    ui.setOpen(true);
    root.activeElement = ui.parts.mix.likeBtn;
    doc.key({ key: 'l', code: 'KeyL', target: host, composedPath: () => [host] });
    assert.deepEqual(calls.at(-1), ['like', {}]);
    doc.key({ key: 'd', code: 'KeyD', target: host, composedPath: () => [host] });
    assert.deepEqual(calls.at(-1), ['dislike', {}]);
    const e = doc.key({ key: 'x', code: 'KeyX', target: host, composedPath: () => [host] });
    assert.deepEqual(calls.at(-1), ['ban', {}]);
    assert.equal(e.defaultPrevented, true);
    doc.key({ key: 'n', code: 'KeyN', target: host, composedPath: () => [host] });
    assert.deepEqual(calls.at(-1), ['skip', {}]);
    const n1 = calls.length;
    root.activeElement = ui.parts.mix.customInput;
    doc.key({ key: 'l', code: 'KeyL', target: host, composedPath: () => [host] });
    assert.equal(calls.length, n1, 'typing "l" in the vibe box does nothing');
    doc.key({ key: 'N', code: 'KeyN', altKey: true, shiftKey: true, target: host, composedPath: () => [host] });
    assert.equal(calls.length, n1, 'Alt+Shift shortcuts are ignored while typing inside the panel too');
    root.activeElement = ui.parts.launcher.el;
    doc.key({ key: 'l', code: 'KeyL', target: host, composedPath: () => [host] });
    assert.equal(calls.length, n1, 'the launcher is not the panel');
    ui.setOpen(false);
    root.activeElement = ui.parts.mix.likeBtn;
    doc.key({ key: 'l', code: 'KeyL', target: host, composedPath: () => [host] });
    assert.equal(calls.length, n1, 'closed panel: no single-key shortcuts');
  });

  test('Music tab: what SONARA learned and the "Never play" list with Play again', () => {
    const { ui, calls } = setup();
    const mu = ui.parts.music;
    ui.update(baseState({ tab: 'music', taste: { counts: { liked: 0, disliked: 0, banned: 0 }, banned: [] } }));
    assert.match(mu.learnedLine.textContent, /Nothing yet/);
    assert.equal(mu.bannedBox.children.length, 0);
    ui.update(baseState({ tab: 'music', taste: { counts: { liked: 3, disliked: 1, banned: 2 }, banned: [
      { id: 'aaaaaaaaaaa', title: 'Annoying', artist: 'Someone', at: 2 }, { id: 'bbbbbbbbbbb', title: 'Too loud', artist: '', at: 1 },
    ] } }));
    assert.equal(mu.learnedLine.textContent, '3 liked · 1 disliked · 2 never play');
    assert.equal(mu.bannedBox.children.length, 2);
    assert.ok(mu.bannedBox.textContent.includes('Annoying'));
    find(mu.bannedBox, (n) => n.getAttribute('aria-label') === 'Play "Annoying" again').click();
    assert.deepEqual(calls.at(-1), ['unban', { id: 'aaaaaaaaaaa' }]);
  });

  test('the Sound tab lists the panel shortcuts', () => {
    const { ui } = setup();
    const txt = ui.parts.sound.el.textContent;
    assert.ok(txt.includes('Never play this track again'));
    assert.ok(txt.includes('While the panel has focus'));
  });
});
describe('ytm ui: language (English / Hungarian)', () => {
  const restore = () => setLang('en');

  test('English by default; state.lang "hu" switches every static and dynamic text, "en" switches back', () => {
    try {
      const { ui, root } = setup();
      ui.update(baseState({ panelOpen: true }));
      assert.equal(ui.parts.tabButtons.music.textContent, 'Music');
      assert.equal(ui.parts.mix.startBtn.textContent, 'Start mix');
      assert.ok(byText(root, 'div', 'Up next'));

      ui.update(baseState({ panelOpen: true, lang: 'hu', langPref: 'hu' }));
      assert.equal(ui.parts.tabButtons.mix.textContent, 'Mix');
      assert.equal(ui.parts.tabButtons.music.textContent, 'Zene');
      assert.equal(ui.parts.tabButtons.sound.textContent, 'Hang');
      assert.equal(ui.parts.mix.startBtn.textContent, 'Mix indítása');
      assert.ok(byText(root, 'div', 'Következik'), 'static section label translated');
      assert.equal(ui.parts.status.textContent, 'Kész', 'engine status line translated');
      assert.equal(ui.parts.mix.tiles.get('late-night').textContent, 'Késő este');
      assert.equal(ui.parts.mix.tiles.get('techno').textContent, 'Techno');
      assert.equal(ui.parts.mix.tiles.get('custom').textContent, 'Írd le a hangulatot');
      assert.equal(ui.parts.mix.tiles.get('summer').getAttribute('title'), 'Napfényes, vidám, jókedvű.');
      assert.equal(ui.parts.mix.customInput.placeholder, 'pl. kezdd nyugisan, aztán építkezz melodic technóig');
      assert.equal(ui.parts.mix.skipBtn.title, 'Következő szám (N vagy Alt+Shift+N)');
      assert.equal(ui.parts.launcher.el.getAttribute('aria-label'), 'SONARA bezárása', 'open panel: the launcher closes it');
      assert.equal(ui.parts.launcher.el.title, 'SONARA (Alt+Shift+D)');
      assert.equal(ui.parts.captions.A.role.textContent, 'A · ÜRESJÁRAT');

      ui.update(baseState({ panelOpen: true, lang: 'en', langPref: 'en' }));
      assert.equal(ui.parts.tabButtons.music.textContent, 'Music');
      assert.equal(ui.parts.mix.tiles.get('late-night').textContent, 'Late Night');
      assert.ok(byText(root, 'div', 'Up next'));
    } finally { restore(); }
  });

  test('the Sound tab footer has the EN / HU switch: it shows the current language and dispatches setLang', () => {
    try {
      const { ui, calls } = setup();
      ui.update(baseState({ tab: 'sound', lang: 'en', langPref: 'auto' }));
      const so = ui.parts.sound;
      assert.deepEqual(Object.keys(so.langButtons), ['en', 'hu']);
      assert.equal(so.langButtons.en.textContent, 'EN');
      assert.equal(so.langButtons.hu.textContent, 'HU');
      assert.equal(so.langButtons.hu.getAttribute('aria-label'), 'Magyar');
      assert.equal(so.langButtons.en.getAttribute('aria-pressed'), 'true');
      assert.match(so.langHint.textContent, /browser/);
      so.langButtons.hu.click();
      assert.deepEqual(calls.at(-1), ['setLang', { lang: 'hu' }]);

      ui.update(baseState({ tab: 'sound', lang: 'hu', langPref: 'hu' }));
      assert.equal(so.langButtons.hu.getAttribute('aria-pressed'), 'true');
      assert.equal(so.langButtons.en.getAttribute('aria-pressed'), 'false');
      assert.ok(so.langButtons.hu.classList.contains('on'));
      assert.match(so.langHint.textContent, /Elmentve/);
      const text = so.el.textContent;
      assert.ok(text.includes('Hangszín'));
      assert.ok(text.includes('Alt+Shift+D A SONARA megnyitása vagy bezárása'));
      assert.equal(so.fx.reverb.amount.getAttribute('aria-label'), 'Reverb erőssége');
      ui.update(baseState({ tab: 'sound', lang: 'hu', capabilities: { tempo: true, eq: false, fx: false } }));
      assert.match(so.notice.textContent, /csak hangerővel/);
    } finally { restore(); }
  });

  test('Music tab and dynamic lists in Hungarian (never-play list, playlists, source summary)', () => {
    try {
      const { ui } = setup();
      ui.update(baseState({
        tab: 'music', lang: 'hu', signedIn: false,
        source: { kind: 'playlist', title: 'Running Mix', count: 3 },
        taste: { counts: { liked: 2, disliked: 0, banned: 1 }, banned: [{ id: 'v1', title: 'Opus', artist: 'Eric Prydz' }] },
      }));
      const m = ui.parts.music;
      assert.equal(m.summary.textContent, 'Running Mix, 3 dal');
      assert.equal(m.learnedLine.textContent, '2 kedvelt · 1 soha többé');
      assert.ok(m.bannedBox.textContent.includes('Opus'), 'track titles are never translated');
      assert.ok(m.bannedBox.textContent.includes('Újra mehet'));
      assert.equal(m.select.children[0].textContent, 'Válassz egy listát');
      assert.equal(m.stickBtn.textContent, 'Csak a forrásból');
    } finally { restore(); }
  });
});
