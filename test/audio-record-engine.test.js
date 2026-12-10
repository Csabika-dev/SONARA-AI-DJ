// "Record this mix": the engine's master taps (post-limiter MediaStream + stereo PCM) and the master worklet processor.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { FakeAudio, fakeContext, reachable, runScriptProcessor } from './audio-fakes.js';
import { MASTER_RECORDER_PROCESSOR } from '../src/audio/recorder.js';

globalThis.Audio = FakeAudio;
const { createAudioEngine, currentAudioEngine } = await import('../src/audio/engine.js');
const engines = [];
function makeEngine(opts) {
  const context = fakeContext(opts);
  const engine = createAudioEngine({ context, ...(opts?.engine || {}) });
  engines.push(engine);
  return { engine, context };
}
after(() => engines.forEach((e) => e.dispose()));

/** The speakers stage: the gain that feeds the destination (the silent recorder sink has gain 0). */
function speakersNode(context) {
  return context.nodes.find((n) => n.kind === 'gain' && n.gain.value !== 0 && n.outputs.some((o) => o.dest === context.destination));
}

/** The engine's final mix output: the gain that feeds the speakers stage (taps hang off it, before the speakers). */
function outputNode(context) {
  const speakers = speakersNode(context);
  return context.nodes.find((n) => n.kind === 'gain' && n.outputs.some((o) => o.dest === speakers));
}

test('currentAudioEngine tracks the live engine and forgets it on dispose', async () => {
  const { engine } = makeEngine();
  assert.equal(currentAudioEngine(), engine);
  const second = createAudioEngine({ context: fakeContext() });
  assert.equal(currentAudioEngine(), second);
  await second.dispose();
  assert.equal(currentAudioEngine(), null);
});

test('masterRecordStream taps the output after the limiter and clipper, and release() disconnects it', () => {
  const { engine, context } = makeEngine();
  const before = context.nodes.length;
  const tap = engine.masterRecordStream();
  const dest = context.nodes.slice(before).find((n) => n.kind === 'streamDestination');
  assert.ok(dest, 'a MediaStreamAudioDestinationNode was created');
  assert.equal(tap.stream, dest.stream);
  const out = outputNode(context);
  assert.ok(out, 'found the output node');
  assert.ok(out.outputs.some((o) => o.dest === dest), 'the record stream hangs off the final output');
  const limiter = context.nodes.find((n) => n.kind === 'compressor' && n.ratio.value === 20);
  const clipper = context.nodes.filter((n) => n.kind === 'shaper').at(-1);
  assert.ok(reachable(limiter, dest), 'post-limiter');
  assert.ok(reachable(clipper, dest), 'post-clipper');
  const source = context.nodes.find((n) => n.kind === 'source');
  assert.ok(reachable(source, dest), 'deck audio reaches the recording');
  tap.release();
  tap.release();
  assert.ok(!out.outputs.some((o) => o.dest === dest));
  assert.ok(reachable(out, context.destination), 'the speakers keep playing');
});

test('masterRecordStream throws UNSUPPORTED without MediaStreamAudioDestinationNode', () => {
  const { engine } = makeEngine({ streamDestination: false });
  assert.throws(() => engine.masterRecordStream(), { code: 'UNSUPPORTED' });
});

test('openMasterPcmTap (ScriptProcessor path) delivers stereo chunks and stays silent', async () => {
  const { engine, context } = makeEngine({ worklet: false });
  const chunks = [];
  const tap = await engine.openMasterPcmTap((l, r) => chunks.push([l, r]));
  assert.equal(tap.path, 'script');
  assert.equal(tap.sampleRate, 8000);
  const node = context.nodes.findLast((n) => n.kind === 'scriptProcessor');
  const out = outputNode(context);
  assert.ok(out.outputs.some((o) => o.dest === node), 'fed from the final output');
  assert.ok(!reachable(node, context.destination, { avoid: (n) => n.kind === 'gain' && n.gain.value === 0 }), 'never audible');
  const silent = runScriptProcessor(node, [Float32Array.of(0.1, 0.2), Float32Array.of(-0.1, -0.2)]);
  assert.ok(silent.every((x) => x === 0));
  assert.deepEqual(chunks.map(([l, r]) => [[...l], [...r]]).flat(), [[0.1, 0.2].map(Math.fround), [-0.1, -0.2].map(Math.fround)]);
  await tap.close();
  assert.ok(!out.outputs.some((o) => o.dest === node));
  assert.equal(node.onaudioprocess, null);
  await assert.rejects(engine.openMasterPcmTap(), TypeError);
});

test('openMasterPcmTap (worklet path) uses the master processor and waits for its tail on close', async () => {
  const created = [];
  class FakeWorkletNode {
    constructor(ctx, name, options) {
      this.name = name;
      this.options = options;
      this.outputs = [];
      this.sent = [];
      this.port = { onmessage: null, postMessage: (m) => { this.sent.push(m); if (m.type === 'stop') queueMicrotask(() => this.port.onmessage?.({ data: { type: 'end' } })); } };
      created.push(this);
    }
    connect(dest) { this.outputs.push({ dest }); return dest; }
    disconnect() { this.outputs = []; }
  }
  const { engine, context } = makeEngine({ engine: { AudioWorkletNode: FakeWorkletNode } });
  const chunks = [];
  const tap = await engine.openMasterPcmTap((l, r) => chunks.push([l, r]));
  assert.equal(tap.path, 'worklet');
  assert.ok(context.audioWorklet.modules[0].endsWith('/recorder-worklet.js'));
  const node = created[0];
  assert.equal(node.name, MASTER_RECORDER_PROCESSOR);
  assert.equal(node.options.channelCount, 2);
  node.port.onmessage({ data: { type: 'stereo', left: Float32Array.of(1), right: Float32Array.of(2) } });
  assert.equal(chunks.length, 1);
  await tap.close();
  assert.deepEqual(node.sent, [{ type: 'stop' }]);
  assert.equal(node.port.onmessage, null);
  assert.deepEqual(node.outputs, []);
});

test('the master worklet processor streams stereo chunks until stop, then flushes the tail', async () => {
  const registered = {};
  globalThis.AudioWorkletProcessor = class {
    constructor() { this.posts = []; this.port = { onmessage: null, postMessage: (msg, transfer) => this.posts.push({ msg, transfer }) }; }
  };
  globalThis.registerProcessor = (name, cls) => { registered[name] = cls; };
  await import('../src/audio/recorder-worklet.js');
  const Proc = registered[MASTER_RECORDER_PROCESSOR];
  assert.equal(typeof Proc, 'function');
  const p = new Proc({ processorOptions: { chunkFrames: 256 } });
  const block = (v) => new Float32Array(128).fill(v);
  assert.equal(p.process([[block(0.25), block(-0.25)]]), true);
  assert.equal(p.process([[block(0.5)]]), true);
  assert.equal(p.process([[block(0.75), block(0.75)]]), true);
  assert.equal(p.posts.length, 1);
  const first = p.posts[0];
  assert.equal(first.msg.type, 'stereo');
  assert.equal(first.msg.left.length, 256);
  assert.equal(first.msg.right[0], -0.25);
  assert.equal(first.msg.right[200], 0.5, 'mono input on both sides');
  assert.deepEqual(first.transfer, [first.msg.left.buffer, first.msg.right.buffer]);
  p.port.onmessage({ data: { type: 'stop' } });
  assert.equal(p.posts[1].msg.left.length, 128);
  assert.deepEqual(p.posts[2].msg, { type: 'end', frames: 384 });
  assert.equal(p.process([[block(1)]]), false);
  p.port.onmessage({ data: { type: 'stop' } });
  assert.equal(p.posts.length, 3, 'a second stop is ignored');
});

test('setLocalMute silences only the speakers: taps keep the full mix (casting)', () => {
  const { engine, context } = makeEngine();
  const tap = engine.masterRecordStream();
  const speakers = speakersNode(context);
  const out = outputNode(context);
  assert.equal(engine.localMuted(), false);
  engine.setLocalMute(true);
  assert.equal(engine.localMuted(), true);
  assert.equal(speakers.gain.value, 0, 'speakers silent');
  assert.ok(out.outputs.some((o) => o.dest !== speakers), 'the cast tap still hangs off the mix output');
  engine.setLocalMute(false);
  assert.equal(speakers.gain.value, 1);
  tap.release();
});
