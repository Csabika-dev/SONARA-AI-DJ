// Live DJ screen (web/ui/liveView.js): the pure helpers behind the decks, the crossfader, "How it fits" and the AI DJ
// card, the view itself on a fake DOM (two decks, transition states, Stop needs two presses), and the visualizer's
// spectrum strip in the playing deck's lane.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createFakeDocument, FakeElement } from './ytm-helpers.js';
import { setLanguage, hasKey } from '../web/i18n/index.js';
import {
  transitionPhase, keyRelation, fitReasons, journeyPhase, remixKind, aiActivity, aiBusy, remainingSeconds,
  XFADE_WINDOW_S, STOP_CONFIRM_MS,
} from '../web/ui/liveView.js';
import { createSpectrumRenderer, createVisualizer, VIZ_BANDS, VIZ_LABELS } from '../web/ui/visualizer.js';

const root = fileURLToPath(new URL('..', import.meta.url));

describe('live helpers', () => {
  test('remaining time of the playing track', () => {
    assert.equal(remainingSeconds({ position: 30, duration: 200 }), 170);
    assert.equal(remainingSeconds({ position: 250, duration: 200 }), 0);
    assert.equal(remainingSeconds({ position: 5, duration: 0 }), 0);
    assert.equal(remainingSeconds(null), 0);
  });

  test('transition phase: idle, waiting, soon (rail fills over the last window), mixing', () => {
    assert.deepEqual(transitionPhase(null), { phase: 'idle', approach: 0 });
    assert.deepEqual(transitionPhase({ inSeconds: 10 }, false), { phase: 'idle', approach: 0 });
    assert.equal(transitionPhase({ inSeconds: 200 }).phase, 'waiting');
    assert.equal(transitionPhase({ inSeconds: 200 }).approach, 0);
    const soon = transitionPhase({ inSeconds: XFADE_WINDOW_S / 2 });
    assert.equal(soon.phase, 'soon');
    assert.equal(soon.approach, 0.5);
    assert.deepEqual(transitionPhase({ inSeconds: 0 }), { phase: 'mixing', approach: 1 });
  });

  test('Camelot relations follow the harmonic wheel', () => {
    assert.equal(keyRelation('8A', '8A'), 'same');
    assert.equal(keyRelation('8A', '9A'), 'neighbour');
    assert.equal(keyRelation('12A', '1A'), 'neighbour');
    assert.equal(keyRelation('8A', '8B'), 'relative');
    assert.equal(keyRelation('8A', '10A'), 'boost');
    assert.equal(keyRelation('8A', '9B'), 'shift');
    assert.equal(keyRelation('8A', '3B'), 'change');
    assert.equal(keyRelation('8A', null), null);
    assert.equal(keyRelation('Am', '8A'), null, 'only Camelot codes');
  });

  test('"How it fits" uses only known facts, as dictionary keys with a tone', () => {
    assert.deepEqual(fitReasons(null, { bpm: 120 }), []);
    assert.deepEqual(fitReasons({ title: 'a' }, { title: 'b' }), [], 'nothing known, nothing claimed');
    const r = fitReasons({ bpm: 124, key: '8A' }, { bpm: 126, key: '9A' }, { bpm: [122, 128] });
    assert.deepEqual(r.map((x) => x.key), ['live.fit.key.neighbour', 'live.fit.tempo', 'live.fit.planIn']);
    assert.deepEqual(r[0].vars, { from: '8A', to: '9A' });
    assert.equal(r[1].vars.delta, '+1.6%');
    assert.ok(r.every((x) => x.tone === 'good'));
    const clash = fitReasons({ bpm: 124, key: '8A' }, { bpm: 124, key: '3B' }, { bpm: [130, 140] });
    assert.deepEqual(clash.map((x) => [x.key, x.tone]), [['live.fit.key.change', 'warn'], ['live.fit.tempoSame', 'good'], ['live.fit.planOut', 'neutral']]);
    for (const x of [...r, ...clash]) assert.ok(hasKey(x.key, 'en') && hasKey(x.key, 'hu'), x.key);
    for (const rel of ['same', 'neighbour', 'relative', 'boost', 'shift', 'change']) assert.ok(hasKey(`live.fit.key.${rel}`, 'hu'), rel);
  });

  test('journey phase: part n of count and the trend of the current segment', () => {
    const journey = { segments: [{ energy: [0.3, 0.6] }, { energy: [0.85, 0.85] }, { energy: [0.6, 0.6] }, { energy: [0.6, 0.3] }] };
    const at = (segmentIndex) => ({ segmentIndex, energy: 0.5, bpm: [120, 126], genres: ['house', 'tech house', 'techno', 'trance'] });
    assert.equal(journeyPhase(journey, at(0)).trend, 'build');
    assert.equal(journeyPhase(journey, at(1)).trend, 'peak');
    assert.equal(journeyPhase(journey, at(2)).trend, 'hold');
    assert.equal(journeyPhase(journey, at(3)).trend, 'cool');
    const p = journeyPhase(journey, at(1));
    assert.equal(p.index, 1);
    assert.equal(p.count, 4);
    assert.deepEqual(p.genres, ['house', 'tech house', 'techno']);
    assert.deepEqual(p.bpm, [120, 126]);
    assert.equal(journeyPhase(null, at(0)), null);
    assert.equal(journeyPhase(journey, null), null);
    for (const trend of ['build', 'peak', 'hold', 'cool']) assert.ok(hasKey(`live.ai.trend.${trend}`, 'hu'));
  });

  test('a Remix Studio asset on the deck is labelled: rx- ids, mashups by their title', () => {
    assert.equal(remixKind({ current: { trackId: 'rx-1a2b' }, track: { title: 'Song (House Remix)' } }), 'remix');
    assert.equal(remixKind({ current: { trackId: 'rx-1a2b' }, track: { title: 'A x B (Mashup)' } }), 'mashup');
    assert.equal(remixKind({ current: { trackId: '3f2a9c' }, track: { title: 'A x B (Mashup)' } }), null, 'only real assets');
    assert.equal(remixKind({ current: null, track: null }), null);
  });

  test('AI activity: remix work, prepared remixes, ideas (suggest level only), the listener queue', () => {
    assert.deepEqual(aiActivity({}), []);
    const items = aiActivity({
      remix: { auto: 'suggest', pending: [{ action: 'vocal-remix', percent: 42.4 }], prepared: ['rx-1', 'rx-2'], suggestions: [{}] },
      queue: [{ title: 'x' }],
    });
    assert.deepEqual(items.map((i) => i.key), ['live.ai.making.vocal', 'live.ai.remixReady', 'live.ai.remixIdeas', 'live.ai.queued']);
    assert.equal(items[0].vars.percent, 42);
    assert.equal(items[0].progress, 0.42);
    assert.deepEqual(aiActivity({ remix: { auto: 'auto', suggestions: [{}], pending: [{ action: 'other', percent: 5 }] } }).map((i) => i.key), ['live.ai.making.remix']);
  });

  test('AI busy: first track, analysis in flight, or a status still in progress', () => {
    assert.equal(aiBusy({ running: false }), false);
    assert.equal(aiBusy({ running: true, track: null }), true);
    assert.equal(aiBusy({ running: true, track: {}, status: 'Playing X', next: { analysis: { status: 'running' } } }), true);
    assert.equal(aiBusy({ running: true, track: {}, status: 'Choosing the next track…' }), true);
    assert.equal(aiBusy({ running: true, track: {}, status: 'Playing X', next: { analysis: { status: 'ready' } } }), false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The view on a fake DOM
// ---------------------------------------------------------------------------------------------------------------------

let saved;
beforeEach(() => {
  saved = { document: globalThis.document, Node: globalThis.Node, raf: globalThis.requestAnimationFrame, window: globalThis.window };
  const doc = createFakeDocument();
  const make = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = make(tag);
    if (el.style && typeof el.style.setProperty !== 'function') el.style.setProperty = (k, v) => { el.style[k] = v; };
    if (typeof el.toggleAttribute !== 'function') {
      el.toggleAttribute = (name, on) => { if (on) el.setAttribute(name, ''); else el.removeAttribute(name); return on; };
    }
    if (typeof el.getBoundingClientRect !== 'function') el.getBoundingClientRect = () => ({ width: 0, height: 0 });
    return el;
  };
  if (typeof doc.createElementNS !== 'function') doc.createElementNS = (ns, tag) => doc.createElement(tag);
  globalThis.document = doc;
  globalThis.Node = FakeElement;
  globalThis.requestAnimationFrame = () => 0;
  globalThis.window = { addEventListener() {}, removeEventListener() {}, requestAnimationFrame: () => 0, devicePixelRatio: 1, matchMedia: () => ({ matches: false }) };
});
afterEach(() => {
  setLanguage('en', { doc: null });
  globalThis.document = saved.document;
  globalThis.Node = saved.Node;
  globalThis.requestAnimationFrame = saved.raf;
  globalThis.window = saved.window;
});

const JOURNEY = { label: 'Club', durationMin: 60, segments: [{ from: 0, to: 0.5, energy: [0.4, 0.7], bpm: [122, 128], genres: ['house'] }, { from: 0.5, to: 1, energy: [0.7, 0.4], bpm: [122, 128], genres: ['techno'] }] };
const targetAt = () => ({ energy: 0.55, bpm: [122, 128], genres: ['house', 'tech house'], segmentIndex: 0, progress: 0.1 });

function playing(patch = {}) {
  return {
    running: true, paused: false, provider: 'local', capabilities: { eq: true, fx: true, tempo: true },
    mood: { id: 'club', label: 'Club' }, intensity: 0.5, energy: 0.46,
    track: { title: 'Morning Light', artist: 'SONARA Test', artwork: null, bpm: 124, key: '9A', energy: 0.46, position: 30, duration: 200 },
    upcoming: [{ title: 'Night Drive', artist: 'SONARA Test', artwork: null, bpm: 126, key: '10A' }, { title: 'Third', artist: 'X', artwork: null, bpm: 125, key: '10A' }],
    next: { title: 'Night Drive', artist: 'SONARA Test', analysis: { status: 'ready', progress: 1, bpm: 126, key: '10A', partial: false } },
    transition: { inSeconds: 95, style: 'bassSwap', label: 'Bass swap into Night Drive' },
    session: { startedAt: 1, elapsed: 330, tracksPlayed: 3 }, volume: 0.8, status: 'Playing Morning Light', queue: [],
    current: { trackId: 'abc', liked: null }, remix: { auto: 'off', pending: [], ready: [], prepared: [], suggestions: [] },
    ...patch,
  };
}

async function makeView() {
  const { createLiveView } = await import('../web/ui/liveView.js');
  const calls = [];
  const controller = {
    dispatch: async (cmd, args) => { calls.push([cmd, args]); return { ok: true }; },
    subscribe: () => () => {}, getState: () => null, playedLog: [],
  };
  const view = createLiveView({ controller, moodColor: () => '#8b5cf6', journeyFor: () => ({ journey: JOURNEY, targetAt }), onChangeMood: () => {} });
  return { view, calls };
}

const find = (el, cls) => {
  const stack = [el];
  while (stack.length) {
    const n = stack.shift();
    if (typeof n.className === 'string' && n.className.split(' ').includes(cls)) return n;
    stack.push(...(n.children || []));
  }
  return null;
};

describe('live view', () => {
  test('two decks, the crossfader, how it fits and the AI DJ card show what DJState says', async () => {
    const { view } = await makeView();
    view.update(playing());
    const text = view.el.textContent;
    for (const s of ['On air', 'Morning Light', 'Night Drive', '124', '9A', '10A', 'Bass swap', 'in 1:35', 'How it fits',
      'Harmonic neighbour · 9A → 10A', 'Inside the planned 122–128 BPM', 'AI DJ', 'Playing Morning Light', 'Part 1 of 2', 'building', 'Third', '−2:50']) {
      assert.ok(text.includes(s), s);
    }
    assert.equal(find(view.el, 'xfade').dataset.phase, 'waiting');
    assert.equal(find(view.el, 'deck-wave').getAttribute('aria-valuenow'), '15');
    assert.ok(find(view.el, 'deck-kind').hasAttribute('hidden'), 'no remix badge on a library track');
  });

  test('mixing: tags change on both decks and the knob moves to the middle; a remix asset is labelled', async () => {
    const { view } = await makeView();
    view.update(playing({ transition: { inSeconds: 0, style: 'blend', label: 'x' }, current: { trackId: 'rx-77', liked: null } }));
    const text = view.el.textContent;
    assert.ok(text.includes('Mixing out') && text.includes('Mixing in') && text.includes('mixing now'));
    assert.equal(find(view.el, 'xfade').dataset.phase, 'mixing');
    assert.ok(find(view.el, 'xfade-knob').classList.contains('is-center'));
    const badge = find(view.el, 'deck-kind');
    assert.ok(!badge.hasAttribute('hidden'));
    assert.equal(badge.textContent, 'Remix');
  });

  test('the mix can be rated once there was one; a second press takes it back', async () => {
    const { view, calls } = await makeView();
    view.update(playing());
    assert.equal(find(view.el, 'mix-rate').hasAttribute('hidden'), true, 'nothing to rate yet');
    view.update(playing({ mix: { id: 2, label: 'Bass swap into x', good: null } }));
    assert.equal(find(view.el, 'mix-rate').hasAttribute('hidden'), false);
    const press = async (cls) => { find(view.el, cls).dispatchEvent(new Event('click')); await new Promise((r) => setTimeout(r, 0)); };
    await press('btn-mix-good');
    view.update(playing({ mix: { id: 2, label: 'Bass swap into x', good: true } }));
    assert.equal(find(view.el, 'btn-mix-good').getAttribute('aria-pressed'), 'true');
    await press('btn-mix-good');
    await press('btn-mix-bad');
    assert.deepEqual(calls, [['rateMix', { mix: 2, good: true }], ['rateMix', { mix: 2, undo: true }], ['rateMix', { mix: 2, good: false }]]);
  });

  test('techno style: one button, with what it makes of the song', async () => {
    const { view, calls } = await makeView();
    view.update(playing({ restyle: { style: null, available: false, state: 'off', bpm: null } }));
    assert.equal(find(view.el, 'style-row').hasAttribute('hidden'), true, 'this music source cannot');
    view.update(playing({ restyle: { style: null, available: true, state: 'off', bpm: null } }));
    assert.equal(find(view.el, 'style-row').hasAttribute('hidden'), false);
    find(view.el, 'btn-techno').dispatchEvent(new Event('click'));
    await new Promise((r) => setTimeout(r, 0));
    view.update(playing({ restyle: { style: 'techno', available: true, state: 'on', bpm: 128 } }));
    assert.ok(find(view.el, 'style-state').textContent.includes('128'));
    assert.equal(find(view.el, 'btn-techno').getAttribute('aria-pressed'), 'true');
    find(view.el, 'btn-techno').dispatchEvent(new Event('click'));
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls, [['setStyle', { style: 'techno' }], ['setStyle', { style: null }]]);
  });

  test('Stop needs a second press; one stray click never ends the set', async () => {
    const { view, calls } = await makeView();
    view.update(playing());
    const stop = find(view.el, 'btn-stop');
    stop.dispatchEvent(new Event('click'));
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls.filter(([c]) => c === 'stop'), [], 'armed only');
    assert.ok(stop.classList.contains('is-armed'));
    assert.equal(stop.getAttribute('aria-label'), 'Press Stop again to end the set');
    stop.dispatchEvent(new Event('click'));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls.filter(([c]) => c === 'stop').length, 1);
    assert.ok(!stop.classList.contains('is-armed'));
    assert.ok(STOP_CONFIRM_MS >= 2000 && STOP_CONFIRM_MS <= 8000);
  });

  test('stopped and empty states say what is missing; Hungarian has no English left', async () => {
    const { view } = await makeView();
    view.update(playing({ running: false, track: null, upcoming: [], next: null, transition: null, current: null }));
    assert.ok(view.el.textContent.includes('Nothing playing'));
    assert.ok(view.el.textContent.includes('Start a set to see what comes next.'));
    setLanguage('hu', { doc: null });
    view.update(playing());
    const hu = view.el.textContent;
    for (const s of ['Most szól', 'Következik', 'Miért illik ide', 'Átmenet', 'Hangnem', 'Cél-energia']) assert.ok(hu.includes(s), s);
    assert.doesNotMatch(hu, /\b(On air|How it fits|Transition|Target energy|Part 1 of)\b/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Visualizer strip
// ---------------------------------------------------------------------------------------------------------------------

function fake2d() {
  const calls = { stroke: 0, beginPath: 0, moveTo: 0, gradients: 0 };
  const ctx = {
    calls, minY: Infinity, maxY: -Infinity, maxX: -Infinity, globalAlpha: 1,
    setTransform() {}, clearRect() {}, fillRect() {},
    createLinearGradient() { calls.gradients++; return { addColorStop() {} }; },
    createRadialGradient() { calls.gradients++; return { addColorStop() {} }; },
    beginPath() { calls.beginPath++; }, stroke() { calls.stroke++; },
    moveTo(x, y) { calls.moveTo++; this.track(x, y); }, lineTo(x, y) { this.track(x, y); },
    track(x, y) { this.minY = Math.min(this.minY, y); this.maxY = Math.max(this.maxY, y); this.maxX = Math.max(this.maxX, x); },
  };
  return ctx;
}

describe('visualizer strip (Live deck lane)', () => {
  test('one path and one stroke per frame, gradient on resize only, bars inside the lane', () => {
    const ctx = fake2d();
    const r = createSpectrumRenderer(ctx);
    r.resize({ width: 600, height: 64, dpr: 2 });
    assert.equal(ctx.calls.gradients, 1);
    const levels = new Float32Array(VIZ_BANDS).fill(1);
    r.draw(levels, 1, 1);
    r.draw(levels, 0, 0.7);
    assert.equal(ctx.calls.gradients, 1);
    assert.equal(ctx.calls.stroke, 2);
    assert.equal(ctx.calls.moveTo, VIZ_BANDS * 2);
    assert.ok(ctx.minY >= 0 && ctx.maxY <= 64 && ctx.maxX <= 600, `${ctx.minY}…${ctx.maxY}`);
    assert.equal(ctx.globalAlpha, 1);
    const tiny = fake2d();
    const t = createSpectrumRenderer(tiny);
    t.resize({ width: 0, height: 0 });
    assert.doesNotThrow(() => t.draw(levels, 0, 1));
    assert.equal(tiny.calls.stroke, 0);
  });

  test('host mode puts the strip first inside the lane and keeps the toggle contract', () => {
    const make = (tag) => {
      const el = {
        tagName: tag, children: [], attrs: {}, className: '', textContent: '', title: '', width: 300, height: 150, listeners: {},
        get firstChild() { return this.children[0] ?? null; },
        append(...n) { for (const c of n) { c.parentNode = this; this.children.push(c); } },
        insertBefore(n, ref) { n.parentNode = this; this.children.splice(this.children.indexOf(ref), 0, n); },
        setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; },
        addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
        getBoundingClientRect: () => ({ width: 0, height: 0 }),
        getContext: () => (tag === 'canvas' ? fake2d() : null),
      };
      el.classList = { toggle(c, on) { const s = new Set(el.className.split(' ').filter(Boolean)); if (on) s.add(c); else s.delete(c); el.className = [...s].join(' '); }, contains: (c) => el.className.split(' ').includes(c) };
      return el;
    };
    const doc = { visibilityState: 'visible', createElement: make, addEventListener() {}, removeEventListener() {} };
    const win = { devicePixelRatio: 1, requestAnimationFrame: () => 1, matchMedia: () => ({ matches: false }) };
    const lane = make('div');
    const played = make('div');
    lane.append(played);
    const storage = { data: new Map(), getItem(k) { return this.data.get(k) ?? null; }, setItem(k, v) { this.data.set(k, v); } };
    const viz = createVisualizer({ controller: null, host: lane, doc, win, storage, getEngine: () => null, label: (k) => VIZ_LABELS[k] });
    assert.equal(lane.children[0], viz.stage, 'strip behind the played overlay');
    assert.equal(lane.children[1], played);
    assert.ok(viz.stage.className.includes('viz-strip'));
    assert.equal(viz.stage.children[0], viz.canvas);
    assert.equal(viz.toggle.getAttribute('aria-pressed'), 'true');
    viz.destroy();
  });

  test('live.css: tokens only, purple strip, the visualizer block stays last', () => {
    const css = readFileSync(`${root}web/styles/live.css`, 'utf8');
    assert.ok(css.lastIndexOf('/* visualizer */') > css.lastIndexOf('.console'));
    assert.ok(css.includes('.viz-strip'));
    assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(\s*\d/i);
  });
});
