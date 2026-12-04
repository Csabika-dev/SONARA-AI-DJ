import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  recordFrameCount, downmixInto, createRecorderCore, createChunkAssembler, recordTimeoutMs,
  RECORDER_PROCESSOR, MAX_RECORD_SECONDS,
} from '../src/audio/recorder.js';

const ramp = (n, start = 0, step = 1) => Float32Array.from({ length: n }, (_, i) => start + i * step);

test('recordFrameCount rounds seconds × rate and rejects bad input', () => {
  assert.equal(recordFrameCount(1, 48000), 48000);
  assert.equal(recordFrameCount(0.5, 44100), 22050);
  assert.equal(recordFrameCount(1 / 3, 8000), 2667);
  for (const bad of [0, -1, NaN, Infinity, undefined, '2']) assert.throws(() => recordFrameCount(bad, 48000), RangeError);
  assert.throws(() => recordFrameCount(MAX_RECORD_SECONDS + 1, 48000), RangeError);
  assert.throws(() => recordFrameCount(1, 0), RangeError);
});

test('downmixInto averages channels, copies mono and writes silence for no input', () => {
  const t = new Float32Array(6).fill(9);
  assert.equal(downmixInto(t, 1, [Float32Array.of(1, 3, 5), Float32Array.of(3, 5, 7)], 0, 3), 3);
  assert.deepEqual([...t], [9, 2, 4, 6, 9, 9]);
  downmixInto(t, 0, [Float32Array.of(0, 0.5, 0.25)], 1, 2);
  assert.deepEqual([...t.slice(0, 2)], [0.5, 0.25]);
  downmixInto(t, 2, [], 0, 3);
  assert.deepEqual([...t.slice(2, 5)], [0, 0, 0]);
  assert.equal(downmixInto(t, 5, [ramp(10)], 0, 10), 1, 'never writes past the target');
});

test('recorder core emits fixed chunks, a short final chunk, then stops', () => {
  const chunks = [];
  const core = createRecorderCore({ frames: 1000, chunkFrames: 256, emit: (c, done) => chunks.push({ c, done }) });
  let keep = true;
  let block = 0;
  while (keep) {
    const l = ramp(128, block * 128);
    const r = ramp(128, block * 128 + 2); // average = index + 1
    keep = core.process([l, r], 128);
    block += 1;
  }
  assert.equal(block, 8, '1000 frames need 8 render quanta');
  assert.deepEqual(chunks.map((x) => x.c.length), [256, 256, 256, 232]);
  assert.deepEqual(chunks.map((x) => x.done), [false, false, false, true]);
  const all = new Float32Array(1000);
  let o = 0;
  for (const { c } of chunks) { all.set(c, o); o += c.length; }
  for (let i = 0; i < 1000; i++) assert.equal(all[i], i + 1);
  assert.equal(core.process([ramp(128)], 128), false, 'no more processing once done');
  assert.equal(chunks.length, 4);
});

test('recorder core counts an empty input as silence (keeps real time)', () => {
  const chunks = [];
  const core = createRecorderCore({ frames: 300, chunkFrames: 4096, emit: (c) => chunks.push(c) });
  assert.equal(core.process([], 128), true);
  assert.equal(core.process(undefined, 128), true);
  assert.equal(core.process([ramp(128, 1, 0)], 128), false);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].length, 300);
  assert.deepEqual([...chunks[0].slice(0, 256)].every((v) => v === 0), true);
  assert.deepEqual([...chunks[0].slice(256)].every((v) => v === 1), true);
  assert.throws(() => createRecorderCore({ frames: 0, emit() {} }), RangeError);
  assert.throws(() => createRecorderCore({ frames: 10 }), TypeError);
});

test('chunk assembler fills exactly `frames`, ignores overflow, exposes partial', () => {
  const a = createChunkAssembler(5);
  a.push(Float32Array.of(1, 2));
  assert.equal(a.done, false);
  assert.deepEqual([...a.partial()], [1, 2]);
  a.push(Float32Array.of(3, 4, 5, 6, 7));
  assert.equal(a.done, true);
  assert.deepEqual([...a.result()], [1, 2, 3, 4, 5]);
  a.push(Float32Array.of(8));
  assert.deepEqual([...a.result()], [1, 2, 3, 4, 5]);
  assert.equal(a.push(null), 5);
  assert.throws(() => createChunkAssembler(0), RangeError);
});

test('recordTimeoutMs leaves slack beyond real time', () => {
  assert.equal(recordTimeoutMs(10), 20000);
  assert.ok(recordTimeoutMs(60) > 60000);
});

test('recorder-worklet.js registers a processor that posts transferable mono chunks', async () => {
  const registered = {};
  const posts = [];
  globalThis.AudioWorkletProcessor = class {
    constructor() {
      this.port = { onmessage: null, postMessage: (msg, transfer) => posts.push({ msg, transfer }) };
    }
  };
  globalThis.registerProcessor = (name, cls) => { registered[name] = cls; };
  await import('../src/audio/recorder-worklet.js');
  const Proc = registered[RECORDER_PROCESSOR];
  assert.equal(typeof Proc, 'function');

  const p = new Proc({ processorOptions: { frames: 300, chunkFrames: 256 } });
  assert.equal(p.process([[ramp(128, 0, 0), ramp(128, 1, 0)]]), true); // L=0, R=1 → 0.5
  assert.equal(p.process([[ramp(128, 0.5, 0)]]), true);
  assert.equal(p.process([[]]), false, 'empty input = silence, finishes at 300 frames');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].msg.type, 'chunk');
  assert.equal(posts[0].msg.chunk.length, 256);
  assert.equal(posts[0].msg.done, false);
  assert.deepEqual(posts[0].transfer, [posts[0].msg.chunk.buffer]);
  assert.ok([...posts[0].msg.chunk].every((v) => v === 0.5));
  assert.equal(posts[1].msg.chunk.length, 44);
  assert.equal(posts[1].msg.done, true);
  assert.ok([...posts[1].msg.chunk].every((v) => v === 0));
  assert.equal(p.process([[ramp(128)]]), false);

  const q = new Proc({ processorOptions: { frames: 10000 } });
  q.port.onmessage({ data: { type: 'stop' } });
  assert.equal(q.process([[ramp(128)]]), false, 'stop message ends processing');
});
