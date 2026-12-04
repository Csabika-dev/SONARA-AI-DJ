import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createBuilder, setText, setAttr, setClass, clear } from '../extension-ytm/src/ui/h.js';
import { mountUi, dockMode, ROOT_ID } from '../extension-ytm/src/ui/panel.js';
import { css, TOKENS } from '../extension-ytm/src/ui/styles.js';
import { MOODS } from '../src/engine/moods.js';
import { defaultSound } from '../src/audio/profiles.js';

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

  test('createBuilder needs a document', () => {
    assert.throws(() => createBuilder(null), /document/);
  });
});

describe('ytm ui: styles', () => {
  test('uses the §7 tokens and no pink/magenta', () => {
    const c = css();
    for (const v of [TOKENS.bg, TOKENS.surface, TOKENS.surface2, TOKENS.border, TOKENS.text, TOKENS.muted, TOKENS.accent, '#a855f7', '#6d28d9']) {
      assert.ok(c.includes(v), v);
    }
    assert.ok(!/#ff4fd8|#ff00ff|magenta|hotpink|deeppink/i.test(c));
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
    for (const t of tiles) assert.match(t.style.getPropertyValue('background'), /linear-gradient/);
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
    ui.update(baseState({ ai: { provider: 'auto', backend: 'auto', model: null, permission: false } }));
    assert.equal(ai.allowBtn.hidden, false);
    ai.allowBtn.click();
    assert.deepEqual(calls.at(-1), ['openAiSetup', {}]);
  });

  test('a state without ai (older controller) renders without errors', () => {
    const { ui } = setup();
    assert.doesNotThrow(() => ui.update(baseState()));
  });
});
