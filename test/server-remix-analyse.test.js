// server/remix/analyse.js: src/analysis in a Node worker_thread (same results as in-process), timeout, cancel,
// failures, and the raw PCM reader for the sidecar's `pcm` output.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { analyzeTrack, detectVocalRegions } from '../src/analysis/index.js';
import { createAnalyser, readPcm, PCM_RATE } from '../server/remix/analyse.js';
import { addNotes, beatTrack } from './analysis-synth.js';

const SR = 22050;
const dirs = [];
after(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); });

const evalWorker = (code) => () => new Worker(code, { eval: true });

test('analyse in a worker_thread gives exactly the in-process result (with vocals)', async () => {
  const mix = beatTrack(124, 20, SR, { offset: 0.2 });
  const voc = new Float32Array(20 * SR);
  addNotes(voc, SR, 5, 6, [60], 0.15);
  const expected = analyzeTrack(mix, SR, { vocals: { samples: voc, sampleRate: SR } });
  const analyser = createAnalyser();
  const got = await analyser.analyse(Float32Array.from(mix), SR, { vocals: { samples: Float32Array.from(voc), sampleRate: SR } });
  assert.deepEqual(got, expected);
  assert.equal(got.vocalRegions.length, 1);
  assert.equal(analyser.running, 0);
  assert.deepEqual(await analyser.vocalRegions(Float32Array.from(voc), SR), detectVocalRegions(voc, SR));
});

test('the server is not blocked while the worker analyses', async () => {
  const analyser = createAnalyser();
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 5);
  await analyser.analyse(beatTrack(128, 60, SR), SR);
  clearInterval(timer);
  assert.ok(ticks >= 3, `the event loop kept running (${ticks} ticks)`);
});

test('a worker that never answers is terminated after the timeout', async () => {
  const analyser = createAnalyser({ timeoutMs: 80, createWorker: evalWorker('setInterval(() => {}, 1000)') });
  const start = Date.now();
  await assert.rejects(analyser.analyse(new Float32Array(SR), SR), (err) => err.code === 'timeout');
  assert.ok(Date.now() - start < 2000);
  assert.equal(analyser.running, 0);
});

test('cancel (AbortSignal) stops the analysis; an aborted signal never starts one', async () => {
  let created = 0;
  const analyser = createAnalyser({ createWorker: (url) => { created++; return evalWorker('setInterval(() => {}, 1000)')(url); } });
  const ctrl = new AbortController();
  const p = analyser.vocalRegions(new Float32Array(SR), SR, { signal: ctrl.signal });
  ctrl.abort();
  await assert.rejects(p, (err) => err.code === 'aborted');
  await assert.rejects(analyser.analyse(new Float32Array(SR), SR, { signal: ctrl.signal }), (err) => err.code === 'aborted');
  assert.equal(created, 1);
  assert.equal(analyser.running, 0);
});

test('analysis errors, worker crashes and bad input', async () => {
  const failing = createAnalyser({ createWorker: evalWorker("require('node:worker_threads').parentPort.once('message', () => require('node:worker_threads').parentPort.postMessage({ ok: false, error: 'boom' }))") });
  await assert.rejects(failing.analyse(new Float32Array(SR), SR), (err) => err.code === 'analysis' && /boom/.test(err.message));
  const crashing = createAnalyser({ createWorker: evalWorker('process.exit(3)') });
  await assert.rejects(crashing.analyse(new Float32Array(SR), SR), (err) => err.code === 'analysis');
  const noWorker = createAnalyser({ createWorker: () => { throw new Error('no threads'); } });
  await assert.rejects(noWorker.analyse(new Float32Array(SR), SR), (err) => err.code === 'analysis');
  const analyser = createAnalyser();
  await assert.rejects(analyser.analyse([0, 1], SR), TypeError);
  await assert.rejects(analyser.analyse(new Float32Array(4), 0), TypeError);
  // a bad vocal stem is refused before any worker starts
  await assert.rejects(analyser.analyse(new Float32Array(SR), SR, { vocals: { samples: new Float32Array(4), sampleRate: -1 } }), TypeError);
});

test('readPcm reads float32 little-endian PCM and can remove the file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-pcm-'));
  dirs.push(dir);
  const file = path.join(dir, 'a.f32');
  const buf = Buffer.alloc(12);
  [0.5, -0.25, 1].forEach((v, i) => buf.writeFloatLE(v, i * 4));
  await writeFile(file, buf);
  assert.deepEqual(Array.from(await readPcm(file)), [0.5, -0.25, 1]);
  assert.deepEqual(Array.from(await readPcm(file, { remove: true })), [0.5, -0.25, 1]);
  assert.equal(existsSync(file), false);
  await writeFile(file, Buffer.alloc(6));
  await assert.rejects(readPcm(file), (err) => err.code === 'pcm');
  assert.equal(PCM_RATE, 22050);
});
