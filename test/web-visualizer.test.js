import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  VIZ_BANDS, VIZ_BARS, VIZ_STORAGE_KEY, VIZ_LABELS, loadVisualizerEnabled, saveVisualizerEnabled, vizMode, shouldAnimate,
  validBpm, beatPhase, pulseFromPhase, nudgeBeatOffset, bandRanges, fillBands, lowEnergy, syntheticBands, smoothLevels,
  createOnsetDetector, createVisualizerCore, createRingRenderer, createVisualizer, vizLabelFn, VIZ_I18N_KEYS,
} from '../web/ui/visualizer.js';
import { fakeContext, FakeNode, FakeAudio } from './audio-fakes.js';

globalThis.Audio ??= FakeAudio;
const { createAudioEngine } = await import('../src/audio/engine.js');

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), data };
}

describe('visualizer preferences', () => {
  test('on by default, remembered off/on, broken storage means on', () => {
    const s = memoryStorage();
    assert.equal(loadVisualizerEnabled(s), true);
    saveVisualizerEnabled(false, s);
    assert.equal(s.data.get(VIZ_STORAGE_KEY), 'off');
    assert.equal(loadVisualizerEnabled(s), false);
    saveVisualizerEnabled(true, s);
    assert.equal(loadVisualizerEnabled(s), true);
    const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
    assert.equal(loadVisualizerEnabled(broken), true);
    assert.doesNotThrow(() => saveVisualizerEnabled(false, broken));
    assert.equal(loadVisualizerEnabled(null), true);
  });

  test('labels are short plain strings', () => {
    for (const v of Object.values(VIZ_LABELS)) assert.ok(typeof v === 'string' && v.length > 0 && v.length < 40);
  });
});

describe('visualizer mode and loop gating', () => {
  test('plain YouTube (iframes) is always synthetic; audio needs an engine with a tap', () => {
    const engine = { visualizerTap() {} };
    assert.equal(vizMode({ provider: 'youtube', engine }), 'synthetic');
    assert.equal(vizMode({ provider: 'local', engine }), 'audio');
    assert.equal(vizMode({ provider: 'local', engine: null }), 'synthetic');
    assert.equal(vizMode({ provider: 'local', engine: {} }), 'synthetic');
  });

  test('animates only when enabled, visible, playing, not paused and motion allowed', () => {
    const on = { enabled: true, hidden: false, running: true, paused: false, reducedMotion: false };
    assert.equal(shouldAnimate(on), true);
    for (const k of ['enabled', 'running']) assert.equal(shouldAnimate({ ...on, [k]: false }), false, k);
    for (const k of ['hidden', 'paused', 'reducedMotion']) assert.equal(shouldAnimate({ ...on, [k]: true }), false, k);
  });
});

describe('beat grid', () => {
  test('phase follows BPM and position; pulse peaks on the beat', () => {
    assert.equal(validBpm(128), 128);
    assert.equal(validBpm(0), null);
    assert.equal(validBpm(NaN), null);
    assert.equal(validBpm(500), null);
    assert.equal(beatPhase(0, 120), 0);
    assert.ok(Math.abs(beatPhase(0.25, 120) - 0.5) < 1e-9);
    assert.ok(Math.abs(beatPhase(10.5, 120)) < 1e-9);
    assert.ok(Math.abs(beatPhase(0.6, 120, 0.1)) < 1e-9, 'offset shifts the grid');
    assert.equal(beatPhase(3, null), 0);
    assert.equal(pulseFromPhase(0), 1);
    assert.ok(pulseFromPhase(0.5) < 0.05);
    assert.ok(pulseFromPhase(0.1) > pulseFromPhase(0.2));
  });

  test('onsets pull the grid offset toward the heard beat and stay within one beat', () => {
    const bpm = 120; // 0.5 s per beat
    let offset = 0;
    // Real beats land at 0.1 s + n × 0.5 s
    for (let n = 0; n < 40; n++) offset = nudgeBeatOffset(offset, 0.1 + n * 0.5, bpm);
    assert.ok(Math.abs(offset - 0.1) < 0.01, `locked to 0.1 s, got ${offset}`);
    assert.ok(offset >= 0 && offset < 0.5);
    // An off-beat onset (half a beat away) is ignored
    assert.equal(nudgeBeatOffset(0, 0.25, bpm), 0);
    assert.equal(nudgeBeatOffset(0.2, 1, null), 0.2);
  });

  test('onset detector fires on a kick above the running level, with a refractory period', () => {
    const d = createOnsetDetector({ refractoryMs: 250 });
    let t = 0;
    let hits = 0;
    for (let i = 0; i < 120; i++) { t += 16; if (d.update(0.1, t)) hits++; } // steady level
    const steadyHits = hits;
    assert.ok(steadyHits <= 1, 'a steady level is not a stream of onsets');
    t += 16;
    assert.equal(d.update(0.7, t), true, 'kick');
    t += 16;
    assert.equal(d.update(0.75, t), false, 'refractory');
    for (let i = 0; i < 30; i++) { t += 16; d.update(0.1, t); }
    t += 16;
    assert.equal(d.update(0.7, t), true, 'next kick');
    d.reset();
    assert.equal(d.update(0.01, 0), false, 'below the floor');
  });
});

describe('spectrum bands', () => {
  test('band ranges are log spaced, ordered, non-empty and inside the bins', () => {
    const r = bandRanges(1024, 48000, VIZ_BANDS);
    assert.equal(r.length, VIZ_BANDS * 2);
    for (let b = 0; b < VIZ_BANDS; b++) {
      const s = r[b * 2], e = r[b * 2 + 1];
      assert.ok(e > s, `band ${b} non-empty`);
      assert.ok(e <= 1024);
      if (b) assert.ok(s >= r[(b - 1) * 2], 'ascending');
    }
    // 40 Hz at 23.4 Hz per bin → bin 1; 14 kHz top → around bin 597
    assert.equal(r[0], 1);
    assert.ok(r[VIZ_BANDS * 2 - 1] <= 600 && r[VIZ_BANDS * 2 - 1] > 550);
  });

  test('fillBands writes 0…1 levels in place and returns the mean', () => {
    const ranges = bandRanges(1024, 48000, VIZ_BANDS);
    const out = new Float32Array(VIZ_BANDS);
    assert.equal(fillBands(new Uint8Array(1024), ranges, out), 0);
    const full = new Uint8Array(1024).fill(255);
    const mean = fillBands(full, ranges, out);
    for (const v of out) assert.ok(v > 0.7 && v <= 1);
    assert.ok(mean > 0.7 && mean <= 1);
    const bass = new Uint8Array(1024);
    bass.fill(230, 0, 6);
    fillBands(bass, ranges, out);
    assert.ok(lowEnergy(out) > 0.5, 'bass shows in the low bands');
    assert.equal(out[VIZ_BANDS - 1], 0);
  });

  test('synthetic bands stay gentle and bass heavy; smoothing attacks fast and releases slowly', () => {
    const out = new Float32Array(VIZ_BANDS);
    for (const t of [0, 1.3, 7.7]) {
      syntheticBands(out, t, 1);
      for (const v of out) assert.ok(v >= 0 && v <= 0.75, `gentle: ${v}`);
      assert.ok(out[0] > out[VIZ_BANDS - 1]);
    }
    const levels = new Float32Array(2);
    smoothLevels(levels, Float32Array.of(1, 0), 1 / 60);
    assert.ok(levels[0] > 0.3, 'fast attack');
    levels.fill(1);
    smoothLevels(levels, Float32Array.of(0, 0), 1 / 60);
    assert.ok(levels[0] > 0.9, 'slow release');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Core loop
// ---------------------------------------------------------------------------------------------------------------------

function fakeRaf() {
  const queue = new Map();
  let id = 0;
  return {
    raf: (fn) => { id++; queue.set(id, fn); return id; },
    caf: (i) => queue.delete(i),
    pending: () => queue.size,
    step(ts) { const fns = [...queue.values()]; queue.clear(); for (const fn of fns) fn(ts); },
  };
}

function recordingRender() {
  const r = { draws: [], clears: 0 };
  r.draw = (levels, pulse, intensity) => r.draws.push({ levels: levels.slice(), pulse, intensity, ref: levels });
  r.clear = () => { r.clears++; };
  return r;
}

function fakeEngine({ fill = 0 } = {}) {
  const e = { taps: 0, released: 0, fill };
  e.analyser = { frequencyBinCount: 1024, getByteFrequencyData: (b) => b.fill(e.fill) };
  e.visualizerTap = () => { e.taps++; return { analyser: e.analyser, sampleRate: 48000, release: () => { e.released++; } }; };
  return e;
}

const playing = (patch = {}) => ({
  running: true, paused: false, provider: 'local',
  track: { title: 'T', artist: 'A', bpm: 120, position: 10, duration: 200 }, ...patch,
});

describe('visualizer core', () => {
  test('runs a rAF loop only while playing; pause, hide and disable stop it', () => {
    const f = fakeRaf();
    const render = recordingRender();
    const core = createVisualizerCore({ render, getEngine: () => null, raf: f.raf, caf: f.caf });
    assert.equal(core.running(), false);
    core.setState(playing(), 0);
    assert.equal(core.running(), true);
    f.step(16); f.step(32);
    assert.equal(render.draws.length, 2);
    assert.equal(f.pending(), 1, 'one frame queued at a time');

    core.setState(playing({ paused: true }), 40);
    assert.equal(core.running(), false);
    assert.equal(f.pending(), 0);
    core.setState(playing(), 50);
    assert.equal(core.running(), true);
    core.setHidden(true);
    assert.equal(core.running(), false);
    core.setHidden(false);
    assert.equal(core.running(), true);
    const clears = render.clears;
    core.setEnabled(false);
    assert.equal(core.running(), false);
    assert.ok(render.clears > clears, 'turning it off clears the canvas');
    core.setEnabled(true);
    core.setState({ running: false, paused: false, track: null }, 60);
    assert.equal(core.running(), false);
    core.destroy();
    assert.equal(f.pending(), 0);
  });

  test('no allocation per frame: the same levels buffer every draw', () => {
    const f = fakeRaf();
    const render = recordingRender();
    const engine = fakeEngine({ fill: 120 });
    const core = createVisualizerCore({ render, getEngine: () => engine, raf: f.raf, caf: f.caf });
    core.setState(playing(), 0);
    for (let i = 1; i <= 5; i++) f.step(i * 16);
    assert.ok(render.draws.every((d) => d.ref === core.levels));
  });

  test('audio mode reads the master analyser; beats come from the BPM grid', () => {
    const f = fakeRaf();
    const render = recordingRender();
    const engine = fakeEngine({ fill: 200 });
    const core = createVisualizerCore({ render, getEngine: () => engine, raf: f.raf, caf: f.caf });
    core.setState(playing({ track: { title: 'T', artist: 'A', bpm: 120, position: 10 } }), 0);
    assert.equal(engine.taps, 1);
    core.frame(0);      // position 10.0 s: on the beat
    const onBeat = render.draws.at(-1);
    core.frame(250);    // 10.25 s: half a beat later
    const offBeat = render.draws.at(-1);
    assert.equal(core.mode(), 'audio');
    assert.equal(onBeat.intensity, 1);
    assert.ok(onBeat.pulse > 0.9, `on beat ${onBeat.pulse}`);
    assert.ok(offBeat.pulse < 0.1, `off beat ${offBeat.pulse}`);
    assert.ok(offBeat.levels[0] > 0.3, `levels follow the analyser (${offBeat.levels[0]})`);
  });

  test('without BPM, a kick in the analyser triggers the pulse', () => {
    const render = recordingRender();
    const engine = fakeEngine({ fill: 40 });
    const f = fakeRaf();
    const core = createVisualizerCore({ render, getEngine: () => engine, raf: f.raf, caf: f.caf });
    core.setState(playing({ track: { title: 'T', artist: 'A', bpm: null, position: 0 } }), 0);
    let t = 0;
    for (let i = 0; i < 60; i++) core.frame((t += 16));
    const before = render.draws.at(-1).pulse;
    engine.fill = 250;
    core.frame((t += 16));
    const after = render.draws.at(-1).pulse;
    assert.ok(before < 0.2, `quiet ${before}`);
    assert.ok(after > 0.8, `kick ${after}`);
  });

  test('plain YouTube: no tap, gentle synthetic animation driven by the BPM', () => {
    const render = recordingRender();
    const engine = fakeEngine({ fill: 200 });
    const f = fakeRaf();
    const core = createVisualizerCore({ render, getEngine: () => engine, raf: f.raf, caf: f.caf });
    core.setState(playing({ provider: 'youtube' }), 0);
    assert.equal(engine.taps, 0, 'iframe audio is unreachable: never tap');
    core.frame(0);
    assert.equal(core.mode(), 'synthetic');
    const d = render.draws.at(-1);
    assert.equal(d.intensity, 0.7);
    assert.ok(d.pulse > 0.9, 'BPM grid still drives the pulse');
    for (const v of d.levels) assert.ok(v <= 0.75);
  });

  test('a silent analyser falls back to synthetic; the tap is released when turned off or destroyed', () => {
    const render = recordingRender();
    const engine = fakeEngine({ fill: 0 });
    const f = fakeRaf();
    const core = createVisualizerCore({ render, getEngine: () => engine, raf: f.raf, caf: f.caf });
    core.setState(playing(), 0);
    core.frame(16);
    assert.equal(core.mode(), 'synthetic');
    assert.ok(render.draws.at(-1).levels.some((v) => v > 0), 'still animates');
    engine.fill = 180;
    core.frame(32);
    assert.equal(core.mode(), 'audio');
    core.setEnabled(false);
    assert.equal(engine.released, 1);
    core.setEnabled(true);
    assert.equal(engine.taps, 2);
    core.destroy();
    assert.equal(engine.released, 2);
  });

  test('a new engine is picked up; a broken engine never throws', () => {
    const render = recordingRender();
    let engine = fakeEngine({ fill: 100 });
    const f = fakeRaf();
    const core = createVisualizerCore({ render, getEngine: () => engine, raf: f.raf, caf: f.caf });
    core.setState(playing(), 0);
    const first = engine;
    engine = fakeEngine({ fill: 100 });
    core.refresh();
    assert.equal(first.released, 1);
    assert.equal(engine.taps, 1);
    engine = { visualizerTap() { throw new Error('boom'); } };
    assert.doesNotThrow(() => core.refresh());
    assert.doesNotThrow(() => core.frame(100));
    const throwing = createVisualizerCore({ render, getEngine: () => { throw new Error('no'); }, raf: f.raf, caf: f.caf });
    assert.doesNotThrow(() => throwing.setState(playing(), 0));
    throwing.destroy();
    core.destroy();
  });

  test('reduced motion: one static frame, no loop, no tap', () => {
    const render = recordingRender();
    const engine = fakeEngine({ fill: 100 });
    const f = fakeRaf();
    const core = createVisualizerCore({ render, getEngine: () => engine, raf: f.raf, caf: f.caf, reducedMotion: true });
    core.setState(playing(), 0);
    assert.equal(core.running(), false);
    assert.equal(f.pending(), 0);
    assert.equal(engine.taps, 0);
    assert.equal(render.draws.length, 1);
    assert.equal(render.draws[0].pulse, 0);
    core.setReducedMotion(false);
    assert.equal(core.running(), true);
    core.destroy();
  });

  test('the beat clock advances between state updates but not while paused', () => {
    const render = recordingRender();
    const f = fakeRaf();
    const core = createVisualizerCore({ render, getEngine: () => null, raf: f.raf, caf: f.caf });
    core.setState(playing({ track: { title: 'T', artist: 'A', bpm: 120, position: 10.25 } }), 1000);
    core.frame(1250); // 10.5 s: on a beat
    assert.ok(render.draws.at(-1).pulse > 0.9);
    core.setState(playing({ paused: true, track: { title: 'T', artist: 'A', bpm: 120, position: 10.25 } }), 2000);
    core.frame(2250);
    assert.ok(render.draws.at(-1).pulse < 0.1, 'paused: position stays at 10.25 s (off beat)');
    core.destroy();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------------------------------------------------

function fake2d() {
  const calls = { moveTo: 0, lineTo: 0, stroke: 0, beginPath: 0, fillRect: 0, clearRect: 0, gradients: 0 };
  const ctx = {
    calls, globalAlpha: 1, maxX: -Infinity, minX: Infinity,
    setTransform() {}, clearRect() { calls.clearRect++; }, fillRect() { calls.fillRect++; },
    beginPath() { calls.beginPath++; }, stroke() { calls.stroke++; },
    moveTo(x) { calls.moveTo++; this.minX = Math.min(this.minX, x); this.maxX = Math.max(this.maxX, x); },
    lineTo(x) { calls.lineTo++; this.minX = Math.min(this.minX, x); this.maxX = Math.max(this.maxX, x); },
    createRadialGradient() { calls.gradients++; return { stops: [], addColorStop(o, c) { this.stops.push(c); } }; },
  };
  return ctx;
}

describe('ring renderer', () => {
  test('one path and one stroke per frame; gradients only on resize; bars stay inside the canvas', () => {
    const ctx = fake2d();
    const r = createRingRenderer(ctx);
    r.resize({ width: 408, height: 408, artSize: 300, dpr: 2 });
    assert.equal(ctx.calls.gradients, 2);
    const levels = new Float32Array(VIZ_BANDS).fill(1);
    r.draw(levels, 1, 1);
    r.draw(levels, 0.5, 1);
    assert.equal(ctx.calls.gradients, 2, 'no gradient per frame');
    assert.equal(ctx.calls.stroke, 2);
    assert.equal(ctx.calls.beginPath, 2);
    assert.equal(ctx.calls.moveTo, VIZ_BARS * 2);
    assert.ok(ctx.minX >= 0 && ctx.maxX <= 408, `inside: ${ctx.minX}…${ctx.maxX}`);
    assert.equal(ctx.globalAlpha, 1, 'alpha restored');
  });

  test('purple palette only (no pink)', () => {
    const ctx = fake2d();
    const r = createRingRenderer(ctx);
    const grads = [];
    ctx.createRadialGradient = () => { const g = { stops: [], addColorStop(o, c) { this.stops.push(c); } }; grads.push(g); return g; };
    r.resize({ width: 300, height: 300, artSize: 220 });
    for (const c of grads.flatMap((g) => g.stops)) {
      assert.ok(!/#(ec4899|f472b6|db2777|ff69b4)|pink/i.test(c), c);
    }
  });

  test('a canvas too small to fit bars draws nothing and never throws', () => {
    const ctx = fake2d();
    const r = createRingRenderer(ctx);
    r.resize({ width: 0, height: 0, artSize: 0 });
    assert.doesNotThrow(() => r.draw(new Float32Array(VIZ_BANDS), 0, 1));
    assert.equal(ctx.calls.stroke, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Engine tap and wiring
// ---------------------------------------------------------------------------------------------------------------------

function reachable(from, to, seen = new Set()) {
  if (from === to) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  return from.outputs.some((o) => reachable(o.dest, to, seen));
}

describe('engine visualizer tap', () => {
  test('one shared analyser on the master output (after the limiter), silent, released with the last holder', async () => {
    const context = fakeContext();
    const engine = createAudioEngine({ context });
    try {
      const analysersBefore = context.nodes.filter((n) => n.kind === 'analyser').length;
      const a = engine.visualizerTap();
      const b = engine.visualizerTap();
      assert.equal(a.analyser, b.analyser, 'shared');
      assert.equal(context.nodes.filter((n) => n.kind === 'analyser').length, analysersBefore + 1);
      assert.equal(a.analyser.fftSize, 2048);
      const limiter = context.nodes.find((n) => n.kind === 'compressor' && n.ratio.value === 20);
      assert.ok(reachable(limiter, a.analyser), 'analyser sits after the limiter');
      // Its only output is the silent record sink (gain 0)
      assert.equal(a.analyser.outputs.length, 1);
      assert.equal(a.analyser.outputs[0].dest.gain.value, 0);
      const feeders = context.nodes.filter((n) => n.outputs.some((o) => o.dest === a.analyser));
      assert.equal(feeders.length, 1);
      a.release();
      a.release(); // idempotent
      assert.equal(feeders[0].outputs.some((o) => o.dest === a.analyser), true, 'still held by b');
      b.release();
      assert.equal(feeders[0].outputs.some((o) => o.dest === a.analyser), false, 'disconnected');
      const c = engine.visualizerTap();
      assert.notEqual(c.analyser, a.analyser, 'a fresh analyser after full release');
      c.release();
    } finally {
      await engine.dispose();
    }
  });

  test('no AnalyserNode support → null', async () => {
    const context = fakeContext();
    const engine = createAudioEngine({ context });
    try {
      context.createAnalyser = undefined;
      assert.equal(engine.visualizerTap(), null);
    } finally {
      await engine.dispose();
    }
  });
});

class FakeEl {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.parentNode = null; this.attrs = {}; this.listeners = {};
    this.className = ''; this.textContent = ''; this.title = ''; this.width = 300; this.height = 150;
    const el = this;
    this.classList = {
      toggle(c, on) { const set = new Set(el.className.split(' ').filter(Boolean)); if (on) set.add(c); else set.delete(c); el.className = [...set].join(' '); },
      contains: (c) => el.className.split(' ').includes(c),
    };
  }
  append(...nodes) { for (const n of nodes) { n.parentNode?.children.splice(n.parentNode.children.indexOf(n), 1); n.parentNode = this; this.children.push(n); } }
  insertBefore(node, ref) { node.parentNode = this; this.children.splice(this.children.indexOf(ref), 0, node); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  click() { for (const fn of this.listeners.click ?? []) fn(); }
  getBoundingClientRect() { return { width: 0, height: 0 }; }
  getContext() { return this.tagName === 'canvas' ? fake2d() : null; }
}

function fakeDom() {
  const doc = {
    visibilityState: 'visible', listeners: {},
    createElement: (tag) => new FakeEl(tag),
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    removeEventListener() {},
  };
  const win = { devicePixelRatio: 1, requestAnimationFrame: () => 1, matchMedia: () => ({ matches: false }) };
  return { doc, win };
}

describe('visualizer DOM', () => {
  test('wraps the artwork in a stage with the canvas behind it; the toggle persists and follows state', () => {
    const { doc, win } = fakeDom();
    const hero = new FakeEl('div');
    const art = new FakeEl('div');
    hero.append(art);
    const storage = memoryStorage();
    let listener = null;
    const controller = { subscribe: (fn) => { listener = fn; return () => { listener = null; }; }, getState: () => ({ running: false }) };
    const engine = fakeEngine({ fill: 100 });
    const viz = createVisualizer({ controller, art, doc, win, storage, getEngine: () => engine, label: (k) => VIZ_LABELS[k] });
    assert.equal(hero.children[0], viz.stage);
    assert.deepEqual(viz.stage.children, [viz.canvas, art], 'canvas first (behind), artwork on top');
    assert.equal(viz.canvas.getAttribute('aria-hidden'), 'true');
    assert.equal(viz.toggle.textContent, 'Visualizer');
    assert.equal(viz.toggle.getAttribute('aria-pressed'), 'true');

    listener(playing());
    assert.equal(viz.core.running(), true);
    assert.equal(engine.taps, 1);

    viz.toggle.click();
    assert.equal(viz.toggle.getAttribute('aria-pressed'), 'false');
    assert.equal(viz.toggle.title, VIZ_LABELS.show);
    assert.ok(viz.stage.classList.contains('viz-off'));
    assert.equal(storage.data.get(VIZ_STORAGE_KEY), 'off');
    assert.equal(viz.core.running(), false);
    assert.equal(engine.released, 1);

    doc.visibilityState = 'hidden';
    viz.toggle.click();
    for (const fn of doc.listeners.visibilitychange) fn();
    assert.equal(viz.core.running(), false, 'background tab: no frames');
    doc.visibilityState = 'visible';
    for (const fn of doc.listeners.visibilitychange) fn();
    assert.equal(viz.core.running(), true);
    viz.destroy();
    assert.equal(listener, null, 'unsubscribed');
    assert.equal(viz.core.running(), false);

    const again = createVisualizer({ controller, art: new FakeEl('div'), doc, win, storage, getEngine: () => null, label: (k) => VIZ_LABELS[k] });
    assert.equal(again.enabled(), true, 'remembered on');
    again.destroy();
  });

  test('labels go through i18n t() only when the English dictionary has the key', () => {
    const fake = { t: (k) => `T:${k}`, hasKey: (k) => k === VIZ_I18N_KEYS.toggle };
    const label = vizLabelFn(fake);
    assert.equal(label('toggle'), 'T:viz.toggle');
    assert.equal(label('show'), VIZ_LABELS.show);
    assert.equal(vizLabelFn(null)('hide'), VIZ_LABELS.hide);
  });
});

describe('visualizer wiring', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  test('Live view hook is tiny and marked', () => {
    const src = readFileSync(`${root}web/ui/liveView.js`, 'utf8');
    const hooks = src.split('\n').filter((l) => l.includes('// visualizer hook'));
    assert.ok(hooks.length >= 1 && hooks.length <= 3, `hook lines: ${hooks.length}`);
    assert.ok(hooks.some((l) => l.includes('createVisualizer')));
  });

  test('CSS block sits at the end of web/styles/live.css, marked, purple only', () => {
    const css = readFileSync(`${root}web/styles/live.css`, 'utf8');
    const at = css.lastIndexOf('/* visualizer */');
    assert.ok(at > 0, 'marked block');
    const block = css.slice(at);
    assert.ok(block.includes('.viz-canvas'));
    assert.ok(!/pink|#ec4899|#f472b6/i.test(block));
  });

  test('FakeNode stays compatible (sanity for the fakes this file uses)', () => {
    assert.equal(typeof new FakeNode('x').connect, 'function');
  });
});
