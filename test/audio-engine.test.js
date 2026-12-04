// engine.js is browser code; these tests drive it with a minimal fake Web Audio context
// to check wiring, settings application, the safety loop and beat sync.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { headroomDb, applyProfile, defaultSound, getProfile } from '../src/audio/profiles.js';
import { dbToGain } from '../src/audio/dsp-curves.js';

class FakeParam {
  constructor(value) { this.value = value; this.calls = []; }
  setTargetAtTime(v, t) { this.value = v; this.calls.push(['target', v, t]); }
  setValueAtTime(v, t) { this.value = v; this.calls.push(['set', v, t]); }
  cancelScheduledValues(t) { this.calls.push(['cancel', t]); }
  linearRampToValueAtTime(v, t) { this.calls.push(['linear', v, t]); }
  exponentialRampToValueAtTime(v, t) { this.calls.push(['exp', v, t]); }
}

class FakeNode {
  constructor(kind, params = {}) {
    this.kind = kind;
    this.outputs = [];
    for (const [k, v] of Object.entries(params)) this[k] = new FakeParam(v);
  }
  connect(dest, output = 0, input = 0) { this.outputs.push({ dest, output, input }); return dest; }
}

function fakeContext({ sample = 0.1 } = {}) {
  const ctx = {
    sampleRate: 8000, currentTime: 1, state: 'running', analyserSample: sample,
    nodes: [],
    destination: new FakeNode('destination'),
    add(node) { this.nodes.push(node); return node; },
    createGain() { return this.add(new FakeNode('gain', { gain: 1 })); },
    createBiquadFilter() {
      const n = new FakeNode('biquad', { frequency: 350, Q: 1, gain: 0 });
      n.type = 'lowpass';
      return this.add(n);
    },
    createDelay(max) { const n = new FakeNode('delay', { delayTime: 0 }); n.max = max; return this.add(n); },
    createWaveShaper() { return this.add(new FakeNode('shaper')); },
    createDynamicsCompressor() {
      const n = new FakeNode('compressor', { threshold: -24, ratio: 12, attack: 0.003, release: 0.25, knee: 30 });
      n.reduction = -2.5;
      return this.add(n);
    },
    createConvolver() { return this.add(new FakeNode('convolver')); },
    createBuffer(channels, length) { return { channels, length, copyToChannel() {} }; },
    createChannelSplitter(n) { return this.add(new FakeNode('splitter')); },
    createChannelMerger(n) { return this.add(new FakeNode('merger')); },
    createAnalyser() {
      const n = new FakeNode('analyser');
      n.getFloatTimeDomainData = (buf) => {
        for (let i = 0; i < buf.length; i++) buf[i] = ctx.analyserSample * (i % 2 ? 1 : -1);
      };
      return this.add(n);
    },
    createMediaElementSource(el) { const n = new FakeNode('source'); n.element = el; return this.add(n); },
    resume() { this.state = 'running'; return Promise.resolve(); },
    close() { this.state = 'closed'; return Promise.resolve(); },
  };
  return ctx;
}

class FakeAudio {
  constructor() {
    this.listeners = {};
    this.paused = true;
    this.ended = false;
    this.duration = NaN;
    this.readyState = 0;
    this.playbackRate = 1;
    this._time = 0;
  }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn); }
  emit(type) { for (const fn of [...(this.listeners[type] ?? [])]) { this.removeEventListener(type, fn); fn(); } }
  get currentTime() { return this._time; }
  set currentTime(t) { this._time = t; queueMicrotask(() => this.emit('seeked')); }
  load() {
    queueMicrotask(() => {
      if (this.src.includes('broken')) { this.error = { code: 4, message: 'unsupported' }; this.emit('error'); return; }
      this.duration = 240; this.readyState = 4; this.emit('loadedmetadata');
    });
  }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
}

globalThis.Audio = FakeAudio;
const { createAudioEngine } = await import('../src/audio/engine.js');
const engines = [];
function makeEngine(opts) {
  const context = fakeContext(opts);
  const engine = createAudioEngine({ context });
  engines.push(engine);
  return { engine, context };
}
after(() => engines.forEach((e) => e.dispose()));

function reachable(from, to, seen = new Set()) {
  if (from === to) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  return from.outputs.some((o) => reachable(o.dest, to, seen));
}

test('importing engine.js has no side effects; API shape matches the contract', () => {
  const { engine, context } = makeEngine();
  assert.deepEqual(Object.keys(engine.decks).sort(), ['A', 'B']);
  for (const deck of Object.values(engine.decks)) {
    for (const m of ['load', 'play', 'pause', 'stop', 'position', 'duration', 'setRate', 'isPlaying', 'param']) {
      assert.equal(typeof deck[m], 'function', m);
    }
    assert.ok(deck.element instanceof FakeAudio);
    assert.equal(deck.element.crossOrigin, 'anonymous');
    assert.equal(deck.element.preservesPitch, true);
    for (const p of ['gain', 'eqLow', 'eqMid', 'eqHigh', 'hpf', 'lpf', 'echo']) assert.ok(deck.param(p) instanceof FakeParam, p);
    assert.equal(deck.param('nope'), null);
  }
  for (const m of ['setVolume', 'setEq', 'setGraphic', 'setParametric', 'setBassBoost', 'setFx', 'applySettings', 'param']) {
    assert.equal(typeof engine.master[m], 'function', m);
  }
  assert.ok(engine.master.param('bassPunch') instanceof FakeParam);
  assert.equal(typeof engine.meters, 'function');
  assert.equal(typeof engine.resume, 'function');
  assert.equal(typeof engine.beatSync, 'function');
  const source = context.nodes.find((n) => n.kind === 'source');
  assert.ok(reachable(source, context.destination), 'deck audio reaches the speakers');
});

test('signal chain order: limiter then soft clipper last, clipper curve never exceeds 1', () => {
  const { context } = makeEngine();
  const shapers = context.nodes.filter((n) => n.kind === 'shaper');
  const clipper = shapers.find((s) => s.outputs.some((o) => reachable(o.dest, context.destination)) && s.curve.length === 4096);
  assert.ok(clipper);
  for (const v of clipper.curve) assert.ok(Math.abs(v) < 1);
  const limiter = context.nodes.find((n) => n.kind === 'compressor' && n.ratio.value === 20);
  assert.ok(limiter, 'limiter ratio 20');
  assert.equal(limiter.attack.value, 0.001);
  assert.ok(reachable(limiter, clipper), 'limiter feeds the clipper');
  assert.ok(!reachable(clipper, limiter), 'nothing after the clipper loops back');
});

test('applySettings sets headroom, EQ, bass enhancer and ceiling from the profile', () => {
  const { engine, context } = makeEngine();
  const s = applyProfile(defaultSound(), getProfile('night'));
  engine.master.applySettings(s);
  const limiter = context.nodes.find((n) => n.kind === 'compressor' && n.ratio.value === 20);
  assert.equal(limiter.threshold.value, -3);
  const headroom = context.nodes.filter((n) => n.kind === 'gain')
    .find((n) => Math.abs(n.gain.value - dbToGain(headroomDb(s))) < 1e-9 && n.gain.value < 1);
  assert.ok(headroom, 'headroom pre-gain applied');
  const graphic = context.nodes.filter((n) => n.kind === 'biquad' && n.type === 'peaking' && n.Q.value === 1.41);
  assert.equal(graphic.length, 10);
  assert.deepEqual(graphic.map((g) => g.gain.value), [...getProfile('night').graphic]);
  assert.deepEqual(engine.master.settings().graphic, [...getProfile('night').graphic]);

  engine.master.setVolume(0.5);
  assert.equal(engine.master.settings().volume, 0.5);
  engine.master.setEq({ bass: 30 });
  assert.equal(engine.master.settings().eq.bass, 12, 'clamped');
  assert.throws(() => engine.master.setFx('flanger', { enabled: true }));
  engine.master.setFx('filter', { enabled: true, amount: 0 });
  assert.ok(context.nodes.some((n) => n.kind === 'biquad' && n.type === 'lowpass' && Math.abs(n.frequency.value - 200) < 1e-6));
});

test('deck load resolves at the cue and rejects UNPLAYABLE on error', async () => {
  const { engine } = makeEngine();
  await engine.decks.A.load('/api/track/x', { cue: 12, rate: 1.03 });
  assert.equal(engine.decks.A.position(), 12);
  assert.equal(engine.decks.A.duration(), 240);
  assert.equal(engine.decks.A.element.playbackRate, 1.03);
  await assert.rejects(engine.decks.B.load('/api/track/broken'), (e) => e.code === 'UNPLAYABLE');
  await engine.decks.A.play();
  assert.equal(engine.decks.A.isPlaying(), true);
  engine.decks.A.stop();
  assert.equal(engine.decks.A.isPlaying(), false);
});

test('meter loop reports levels and trims the output when it clips', async () => {
  const { engine, context } = makeEngine({ sample: 1 }); // full-scale square wave = clipping
  await sleep(450);
  const m = engine.meters();
  assert.equal(m.clipping, true);
  assert.ok(Math.abs(m.peakDb) < 1e-6);
  assert.equal(m.limiterReductionDb, -2.5);
  assert.ok(m.trimDb <= -1, `trim ${m.trimDb}`);
  const trimmed = context.nodes.some((n) => n.kind === 'gain' && Math.abs(n.gain.value - dbToGain(m.trimDb)) < 1e-9);
  assert.ok(trimmed, 'safety trim applied to a gain node');
});

test('beatSync nudges the incoming deck by at most 0.5 % and stop() restores its rate', async () => {
  const { engine } = makeEngine();
  const { A, B } = engine.decks;
  A.element.paused = false;
  B.element.paused = false;
  B.setRate(1.02);
  A.element._time = 10;
  B.element._time = 20.1; // 0.2 beat ahead at 120 bpm
  const stop = engine.beatSync('A', 'B', { bpm: 120, offset: 0 }, { bpm: 120, offset: 0 });
  await sleep(120);
  const rate = B.element.playbackRate;
  assert.ok(rate < 1.02 && rate >= 1.02 * 0.995 - 1e-12, `rate ${rate}`);
  stop();
  assert.equal(B.element.playbackRate, 1.02);
  assert.equal(typeof engine.beatSync('A', 'B', { bpm: 0 }, { bpm: 120 }).stop, 'function');
});

test('output stage follows the ceiling: limiter makeup cancelled, soft clipper scaled to ceilingDb', () => {
  const { engine, context } = makeEngine();
  const limiter = context.nodes.find((n) => n.kind === 'compressor' && n.ratio.value === 20);
  const clipper = context.nodes.find((n) => n.kind === 'shaper' && n.curve?.length === 4096 && reachable(n, context.destination));
  const makeup = limiter.outputs[0].dest;
  const clipIn = context.nodes.find((n) => n.kind === 'gain' && n.outputs.some((o) => o.dest === clipper));
  const clipOut = clipper.outputs[0].dest;
  assert.equal(makeup.kind, 'gain');
  assert.ok(reachable(makeup, clipper));
  for (const id of ['night', 'subwoofer', 'club']) {
    const s = applyProfile(defaultSound(), getProfile(id));
    engine.master.applySettings(s);
    const c = s.dynamics.ceilingDb;
    assert.equal(limiter.threshold.value, c);
    // Web Audio makeup = 0.6·|c|·(1 − 1/20) dB; the fixed gain after the limiter removes it.
    const outAtThresholdDb = c + 0.6 * Math.abs(c) * (1 - 1 / 20) + 20 * Math.log10(makeup.gain.value);
    assert.ok(Math.abs(outAtThresholdDb - c) < 1e-9, `${id}: limiter output at threshold ${outAtThresholdDb} vs ceiling ${c}`);
    assert.ok(Math.abs(clipIn.gain.value - 1 / (4 * dbToGain(c))) < 1e-12, `${id}: clipIn`);
    assert.ok(Math.abs(clipOut.gain.value - dbToGain(c)) < 1e-12, `${id}: clipOut`);
    const maxOut = Math.max(...clipper.curve) * clipOut.gain.value;
    assert.ok(20 * Math.log10(maxOut) <= c + 1e-6, `${id}: clipper asymptote at the ceiling`);
  }
});

test('lowpass/highpass biquads use a flat Butterworth Q (dB units), peaking Q stays linear', () => {
  const { context } = makeEngine();
  const passes = context.nodes.filter((n) => n.kind === 'biquad' && (n.type === 'lowpass' || n.type === 'highpass'));
  assert.ok(passes.length >= 10, `found ${passes.length}`);
  const butterworthDb = 20 * Math.log10(Math.SQRT1_2); // -3.0103 dB = linear 0.7071
  for (const f of passes) assert.ok(Math.abs(f.Q.value - butterworthDb) < 1e-9, `${f.type} @ ${f.frequency.value}: Q ${f.Q.value}`);
  // Peak of a 2nd-order LP/HP at the Spec's alpha = sin(w0)/(2·10^(Q/20)): linear Q ≤ 0.7071 ⇒ no resonant bump.
  assert.ok(10 ** (butterworthDb / 20) <= Math.SQRT1_2 + 1e-12);
  assert.ok(context.nodes.some((n) => n.kind === 'biquad' && n.type === 'peaking' && n.Q.value === 1.41));
});

test('a newer deck load supersedes a pending one: no stale seek, old promise rejects SUPERSEDED', async () => {
  const { engine } = makeEngine();
  const deck = engine.decks.A;
  const first = deck.load('/api/track/old', { cue: 95 });
  const second = deck.load('/api/track/new', { cue: 0 });
  await assert.rejects(first, (e) => e.code === 'SUPERSEDED');
  await second;
  assert.equal(deck.position(), 0, 'new track starts at its own cue, not the stale one');
  assert.equal(deck.element.src, '/api/track/new');
  for (const type of ['loadedmetadata', 'seeked', 'error']) {
    assert.equal((deck.element.listeners[type] ?? []).length, 0, `no leftover ${type} listeners`);
  }
  // Two non-zero cues: the newest one wins.
  const a = deck.load('/api/track/x', { cue: 30 });
  const b = deck.load('/api/track/y', { cue: 12 });
  await assert.rejects(a, (e) => e.code === 'SUPERSEDED');
  await b;
  assert.equal(deck.position(), 12);
});

test('a profile switch that changes the ceiling keeps the active safety trim', async () => {
  const { engine, context } = makeEngine({ sample: 1 }); // full scale = clipping → trim
  await sleep(450);
  const trimmed = engine.meters().trimDb;
  assert.ok(trimmed <= -1, `trim ${trimmed}`);
  context.analyserSample = 0.01; // clean from now on
  engine.master.applySettings(applyProfile(defaultSound(), getProfile('subwoofer')));
  await sleep(250);
  assert.equal(engine.meters().trimDb, trimmed, 'trim not reset by the ceiling change');
  const trimGain = context.nodes.some((n) => n.kind === 'gain' && Math.abs(n.gain.value - dbToGain(trimmed)) < 1e-9);
  assert.ok(trimGain, 'safety trim gain still applied');
});
