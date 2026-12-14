// Engine features for YouTube capture mode (CONTRACTS §6): stream decks, the recorder tap and output devices.
// Drives engine.js with fake Web Audio objects; the AudioWorklet fake runs the real recorder-worklet.js processor.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  FakeNode, FakeAudio, FakeSinkAudio, FakeStream, FakeTrack, fakeContext, fakeMediaDevices, reachable,
  runScriptProcessor, WINDOWS_DEVICES_LABELLED,
} from './audio-fakes.js';
import { LOOPER_PROCESSOR } from '../src/audio/looper.js';

// --- AudioWorklet fake backed by the real processor -------------------------------------------------------------
const processors = {};
let constructingNode = null;
globalThis.AudioWorkletProcessor = class {
  constructor() {
    const node = constructingNode;
    this.port = {
      onmessage: null,
      postMessage: (data) => queueMicrotask(() => node.port.onmessage?.({ data })),
    };
    node.processor = this;
  }
};
globalThis.registerProcessor = (name, cls) => { processors[name] = cls; };
globalThis.sampleRate = 8000; // a global in the real AudioWorkletGlobalScope
await import('../src/audio/recorder-worklet.js');

class FakeWorkletNode extends FakeNode {
  constructor(ctx, name, options) {
    super('worklet');
    this.name = name;
    this.options = options;
    this.port = {
      onmessage: null,
      postMessage: (data) => this.processor.port.onmessage?.({ data }),
    };
    constructingNode = this;
    new processors[name](options);
    constructingNode = null;
    ctx.nodes.push(this);
    if (name !== LOOPER_PROCESSOR) FakeWorkletNode.instances.push(this); // these tests are about the recorders
  }
  /** Render `blocks` quanta of a constant stereo signal (L = value, R = value). */
  render(blocks, value = 0.25) {
    let alive = true;
    for (let i = 0; i < blocks && alive; i++) {
      const ch = new Float32Array(128).fill(value);
      alive = this.processor.process([[ch, ch]]);
    }
    return alive;
  }
}
FakeWorkletNode.instances = [];

globalThis.Audio = FakeAudio;
const { createAudioEngine } = await import('../src/audio/engine.js');

const engines = [];
function makeEngine({ ctxOpts, ...opts } = {}) {
  const context = fakeContext(ctxOpts);
  const engine = createAudioEngine({ context, AudioWorkletNode: FakeWorkletNode, mediaDevices: null, ...opts });
  engines.push(engine);
  return { engine, context };
}
after(() => engines.forEach((e) => e.dispose()));

const limiterOf = (ctx) => ctx.nodes.find((n) => n.kind === 'compressor' && n.ratio.value === 20);
const silent = (n) => n.kind === 'gain' && n.gain.value === 0;

// --- stream decks ---------------------------------------------------------------------------------------------

test('attachStream replaces the <audio> source in the deck chain; detachStream restores it', () => {
  const { engine, context } = makeEngine();
  const deck = engine.decks.A;
  const elementSource = context.nodes.find((n) => n.kind === 'source');
  const limiter = limiterOf(context);
  assert.equal(deck.sourceType(), 'element');
  deck.element.paused = false;

  const stream = new FakeStream();
  deck.attachStream(stream);
  const streamSource = context.nodes.find((n) => n.kind === 'streamSource');
  assert.equal(streamSource.stream, stream);
  assert.equal(deck.sourceType(), 'stream');
  assert.equal(deck.stream, stream);
  assert.equal(deck.element.paused, true, 'element paused');
  assert.ok(reachable(streamSource, limiter), 'stream reaches the mix and the master chain');
  assert.ok(!reachable(elementSource, limiter), 'element source disconnected');
  for (const p of ['gain', 'eqLow', 'hpf', 'lpf', 'echo']) assert.ok(deck.param(p), p);

  assert.equal(deck.detachStream(), true);
  assert.equal(deck.sourceType(), 'element');
  assert.ok(!reachable(streamSource, limiter));
  assert.ok(reachable(elementSource, limiter));
  assert.equal(stream.tracks[0].stopped, false, 'tracks belong to the capture bridge');
  assert.equal(deck.detachStream(), false);
});

test('attachStream validates the stream; re-attaching replaces the previous source', () => {
  const { engine, context } = makeEngine();
  const deck = engine.decks.B;
  assert.throws(() => deck.attachStream(null), (e) => e.code === 'NO_AUDIO_TRACK');
  assert.throws(() => deck.attachStream(new FakeStream([])), (e) => e.code === 'NO_AUDIO_TRACK');
  assert.throws(() => deck.attachStream(new FakeStream(), { transport: 5 }), TypeError);
  deck.attachStream(new FakeStream());
  deck.attachStream(new FakeStream());
  const [first, second] = context.nodes.filter((n) => n.kind === 'streamSource');
  const limiter = limiterOf(context);
  assert.ok(!reachable(first, limiter));
  assert.ok(reachable(second, limiter));
});

test('stream decks delegate transport to the performer and tolerate having none', async () => {
  const { engine } = makeEngine();
  const deck = engine.decks.A;
  deck.attachStream(new FakeStream());
  // No transport: harmless defaults.
  assert.equal(deck.position(), 0);
  assert.equal(deck.duration(), 0);
  assert.equal(deck.isPlaying(), false);
  deck.setRate(1.04);
  assert.equal(deck.rate(), 1.04);
  await deck.play();
  deck.pause();
  deck.stop();
  assert.equal(deck.element.paused, true, 'the <audio> element never plays on a stream deck');

  const calls = [];
  const transport = {
    pos: 42.5, playing: true, r: 1,
    position() { return this.pos; },
    duration: () => 200,
    rate() { return this.r; },
    setRate(r) { calls.push(['rate', r]); this.r = r; return Promise.reject(new Error('ignored')); },
    isPlaying() { return this.playing; },
    play() { calls.push(['play']); return Promise.resolve('ok'); },
    pause() { calls.push(['pause']); },
    stop() { calls.push(['stop']); },
  };
  deck.setTransport(transport);
  assert.equal(deck.position(), 42.5);
  assert.equal(deck.duration(), 200);
  assert.equal(deck.isPlaying(), true);
  assert.equal(await deck.play(), 'ok');
  deck.pause();
  deck.stop();
  deck.setRate(3);
  assert.deepEqual(calls, [['play'], ['pause'], ['stop'], ['rate', 2]]);
  assert.equal(deck.rate(), 2);
  transport.pos = NaN;
  assert.equal(deck.position(), 0, 'non-finite positions read as 0');
  deck.stream.tracks[0].readyState = 'ended';
  assert.equal(deck.isPlaying(), false, 'a dead capture is never "playing"');
  deck.detachStream();
  assert.throws(() => deck.setTransport(transport), (e) => e.code === 'NO_STREAM');
});

test('attachStream accepts the transport directly and beatSync works on stream decks', async () => {
  const { engine } = makeEngine();
  const t = (pos) => ({ p: pos, r: 1, position() { return this.p; }, rate() { return this.r; }, setRate(r) { this.r = r; }, isPlaying: () => true });
  const ta = t(10);
  const tb = t(20.1);
  engine.decks.A.attachStream(new FakeStream(), { transport: ta });
  engine.decks.B.attachStream(new FakeStream(), { transport: tb });
  const stop = engine.beatSync('A', 'B', { bpm: 120, offset: 0 }, { bpm: 120, offset: 0 });
  await sleep(120);
  assert.ok(tb.r < 1 && tb.r >= 0.995 - 1e-12, `nudged rate ${tb.r}`);
  stop();
  assert.equal(tb.r, 1);
});

test('an ended capture detaches itself and notifies onStreamEnded; load() switches back to <audio>', async () => {
  const { engine } = makeEngine();
  const deck = engine.decks.A;
  const events = [];
  const off = deck.onStreamEnded((e) => events.push(e));
  const track = new FakeTrack();
  const stream = new FakeStream([track]);
  deck.attachStream(stream);
  track.end();
  assert.equal(deck.sourceType(), 'element');
  assert.deepEqual(events, [{ stream, reason: 'ended' }]);

  deck.attachStream(new FakeStream());
  await deck.load('/api/track/x', { cue: 5 });
  assert.equal(deck.sourceType(), 'element');
  assert.equal(deck.position(), 5);
  assert.equal(events.at(-1).reason, 'load');
  off();
  deck.attachStream(new FakeStream());
  deck.detachStream();
  assert.equal(events.length, 2, 'unsubscribed');
});

test('setMuted silences a deck in the mix without touching automation; reset() keeps it muted', () => {
  const { engine, context } = makeEngine();
  const deck = engine.decks.B;
  deck.setMuted(true);
  assert.equal(deck.isMuted(), true);
  deck.reset();
  const streamless = context.nodes.filter((n) => n.kind === 'source')[1];
  const limiter = limiterOf(context);
  assert.ok(!reachable(streamless, limiter, { avoid: silent }), 'every path to the mix is silenced');
  assert.equal(deck.param('gain').value, 1, 'fader untouched');
  deck.setMuted(false);
  assert.ok(reachable(streamless, limiter, { avoid: silent }));
});

// --- recorder -------------------------------------------------------------------------------------------------

test('record() taps the deck through the AudioWorklet and never routes into the mix', async () => {
  const { engine, context } = makeEngine();
  const deck = engine.decks.A;
  deck.attachStream(new FakeStream());
  deck.setMuted(true); // pre-listen: silent in the mix, still recorded
  const before = FakeWorkletNode.instances.length;
  const p = deck.record({ seconds: 0.1 }); // 800 frames at 8 kHz
  await sleep(0);
  const node = FakeWorkletNode.instances[before];
  assert.ok(node, 'worklet node created');
  assert.match(String(context.audioWorklet.modules[0]), /\/src\/audio\/recorder-worklet\.js$/);
  assert.equal(node.name, 'sonara-recorder');
  assert.equal(node.options.processorOptions.frames, 800);

  const streamSource = context.nodes.find((n) => n.kind === 'streamSource');
  assert.ok(reachable(streamSource, node, { avoid: silent }), 'tap is before the mute gate');
  assert.ok(!reachable(node, limiterOf(context)), 'recorder never reaches the master chain');
  assert.ok(reachable(node, context.destination), 'connected so it renders');
  assert.ok(!reachable(node, context.destination, { avoid: silent }), '…only through a silent sink');

  assert.equal(node.render(10), false, '7 quanta suffice');
  const samples = await p;
  assert.equal(samples.length, 800);
  assert.equal(samples.sampleRate, 8000);
  assert.ok(samples.every((v) => v === 0.25));
  assert.equal(engine.recorderPath(), 'worklet');
  assert.equal(node.outputs.length, 0, 'tap disconnected afterwards');
  assert.ok(!reachable(streamSource, node));
});

test('record() falls back to a ScriptProcessor when AudioWorklet is unavailable', async () => {
  const { engine, context } = makeEngine({ ctxOpts: { worklet: false } });
  const deck = engine.decks.B;
  const p = deck.record({ seconds: 1 }); // 8000 frames
  await sleep(0);
  const sp = context.nodes.find((n) => n.kind === 'scriptProcessor');
  assert.ok(sp);
  assert.equal(sp.bufferSize, 4096);
  assert.ok(!reachable(sp, context.destination, { avoid: silent }), 'silent sink only');
  assert.ok(!reachable(sp, limiterOf(context)));
  const l = new Float32Array(4096).fill(0.2);
  const r = new Float32Array(4096).fill(0.4);
  const out = runScriptProcessor(sp, [l, r]);
  assert.ok(out.every((v) => v === 0), 'output buffer cleared');
  runScriptProcessor(sp, [l, r]);
  const samples = await p;
  assert.equal(samples.length, 8000);
  assert.ok(samples.every((v) => Math.abs(v - 0.3) < 1e-6));
  assert.equal(engine.recorderPath(), 'script');
  assert.equal(sp.onaudioprocess, null);
});

test('record() also falls back when the worklet module fails to load', async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    const { engine, context } = makeEngine({ ctxOpts: { workletError: new Error('404') } });
    const p = engine.decks.A.record({ seconds: 0.01 });
    await sleep(0);
    const sp = context.nodes.find((n) => n.kind === 'scriptProcessor');
    runScriptProcessor(sp, [new Float32Array(4096)]);
    assert.equal((await p).length, 80);
  } finally {
    console.warn = warn;
  }
});

test('record() rejects ABORTED with partial samples, and validates input', async () => {
  const { engine } = makeEngine();
  const deck = engine.decks.A;
  await assert.rejects(deck.record({ seconds: 0 }), RangeError);
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(deck.record({ seconds: 1, signal: pre.signal }), (e) => e.code === 'ABORTED' && e.name === 'AbortError');

  const ac = new AbortController();
  const before = FakeWorkletNode.instances.length;
  const p = deck.record({ seconds: 2, signal: ac.signal });
  await sleep(0);
  const node = FakeWorkletNode.instances[before];
  node.render(64); // 8192 frames → two 4096 chunks
  await sleep(0);
  ac.abort();
  await assert.rejects(p, (e) => e.code === 'ABORTED' && e.partial.length === 8192 && e.partial.sampleRate === 8000);
  assert.equal(node.processor.stopped, true, 'worklet told to stop');
});

test('record() rejects STREAM_ENDED when the stream goes away, RECORD_TIMEOUT when nothing renders', async () => {
  const { engine } = makeEngine();
  const deck = engine.decks.B;
  deck.attachStream(new FakeStream());
  const p = deck.record({ seconds: 1 });
  await sleep(0);
  deck.detachStream();
  await assert.rejects(p, (e) => e.code === 'STREAM_ENDED' && e.partial.length === 0);

  await assert.rejects(deck.record({ seconds: 1, timeoutMs: 20 }), (e) => e.code === 'RECORD_TIMEOUT');
});

test('record() rejects RECORDER_UNAVAILABLE without worklet or ScriptProcessor', async () => {
  const { engine } = makeEngine({ ctxOpts: { worklet: false, scriptProcessor: false } });
  await assert.rejects(engine.decks.A.record({ seconds: 1 }), (e) => e.code === 'RECORDER_UNAVAILABLE');
});

test('two decks can record at the same time', async () => {
  const { engine } = makeEngine();
  const before = FakeWorkletNode.instances.length;
  const pa = engine.decks.A.record({ seconds: 0.016 });
  const pb = engine.decks.B.record({ seconds: 0.016 });
  await sleep(0);
  const [na, nb] = FakeWorkletNode.instances.slice(before);
  na.render(1, 0.1);
  nb.render(1, 0.7);
  const [a, b] = await Promise.all([pa, pb]);
  assert.ok(a.every((v) => Math.abs(v - 0.1) < 1e-6));
  assert.ok(b.every((v) => Math.abs(v - 0.7) < 1e-6));
});

// --- output devices through the engine ------------------------------------------------------------------------

test('engine output device API: list, set (context path), report', async () => {
  const md = fakeMediaDevices({ devices: WINDOWS_DEVICES_LABELLED });
  const { engine, context } = makeEngine({ ctxOpts: { setSinkId: true }, mediaDevices: md });
  const list = await engine.listOutputDevices();
  assert.deepEqual(list.map((d) => d.deviceId), ['', 'spk1', 'usb2']);
  const r = await engine.setOutputDevice('usb2');
  assert.deepEqual(r, { deviceId: 'usb2', label: 'Headset (USB)', path: 'context' });
  assert.equal(context.sinkId, 'usb2');
  assert.deepEqual(engine.outputDevice(), r);
  assert.equal(engine.outputCapabilities().contextSink, true);
  assert.deepEqual(await engine.requestDeviceLabels(), list, 'labels already visible: no prompt');
  assert.equal(md.gumCalls, 0);
});

test('engine output fallback routes the final output node (after the clipper) to the <audio> sink', async () => {
  const { engine, context } = makeEngine({
    mediaDevices: fakeMediaDevices({ devices: WINDOWS_DEVICES_LABELLED }),
    createAudioElement: () => new FakeSinkAudio(),
  });
  const r = await engine.setOutputDevice('spk1');
  assert.equal(r.path, 'element');
  const limiter = limiterOf(context);
  const msd = context.nodes.find((n) => n.kind === 'streamDestination');
  assert.ok(reachable(limiter, msd), 'master reaches the stream destination');
  assert.ok(!reachable(limiter, context.destination), 'and no longer the context destination');
  await engine.setOutputDevice('default');
  assert.ok(reachable(limiter, context.destination));
});

test('dispose rejects running recordings and detaches streams', async () => {
  const context = fakeContext();
  const engine = createAudioEngine({ context, AudioWorkletNode: FakeWorkletNode, mediaDevices: null });
  engine.decks.A.attachStream(new FakeStream());
  const p = engine.decks.A.record({ seconds: 1 });
  await sleep(0);
  await engine.dispose();
  await assert.rejects(p, (e) => e.code === 'DISPOSED');
  assert.equal(engine.decks.A.sourceType(), 'element');
});
