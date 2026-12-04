import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTrack, decimate } from '../src/analysis/index.js';
import { beatTrack } from './analysis-synth.js';
import {
  choosePrelistenMode, mergePartial, mergeWaveform, refineGrid, shiftAnalysis, createPrelistener, HEAD_SEC, TAIL_SEC,
} from '../extension-ytm/src/performer/prelisten.js';
import { decimateInto, decimatorState, createRecorder, assembleRuns, prelisten } from '../extension-ytm/src/deck/recorder.js';
import { CMD } from '../extension-ytm/src/shared/protocol.js';

// ---- mode choice ----------------------------------------------------------------------------------------------

test('choosePrelistenMode: full when the 2x pass fits, partial for 70 s, else none', () => {
  // 240 s track: full needs 120 + 10 = 130 s ≤ timeLeft − 20.
  assert.equal(choosePrelistenMode({ trackDuration: 240, timeLeftSec: 150 }), 'full');
  assert.equal(choosePrelistenMode({ trackDuration: 240, timeLeftSec: 149 }), 'partial');
  assert.equal(choosePrelistenMode({ trackDuration: 240, timeLeftSec: 90 }), 'partial');
  assert.equal(choosePrelistenMode({ trackDuration: 240, timeLeftSec: 89 }), 'none');
  assert.equal(choosePrelistenMode({ trackDuration: 240, timeLeftSec: 0 }), 'none');
  // Short tracks are always played whole.
  assert.equal(choosePrelistenMode({ trackDuration: 100, timeLeftSec: 80 }), 'full');
  assert.equal(choosePrelistenMode({ trackDuration: 100, timeLeftSec: 70 }), 'none');
  // Unknown duration assumes 4 minutes.
  assert.equal(choosePrelistenMode({ trackDuration: 0, timeLeftSec: 150 }), 'full');
  assert.equal(choosePrelistenMode({ trackDuration: 240, timeLeftSec: 160, margin: 40 }), 'partial');
});

// ---- merging ----------------------------------------------------------------------------------------------------

const headA = {
  duration: 45, bpm: 126, bpmConfidence: 0.8, beatInterval: 60 / 126, beatOffset: 0.4,
  key: { tonic: 'A', mode: 'minor', camelot: '8A', confidence: 0.7 }, energy: 0.6, danceability: 0.8,
  loudness: { rmsDb: -12, peakDb: -1, lufs: -9 }, waveform: new Array(200).fill(0.3),
  structure: { introEnd: 15.6, outroStart: 45, drops: [30.8], breakdowns: [], phraseBeats: 32, sections: [{ start: 0, end: 45, energy: 0.5 }] },
};
const tailA = {
  duration: 75, bpm: 125.5, beatOffset: 0.1, key: { camelot: '9A' }, energy: 0.8, waveform: new Array(200).fill(0.9),
  structure: { introEnd: 0, outroStart: 52, drops: [10], breakdowns: [{ start: 2, end: 9 }], phraseBeats: 32 },
};

test('mergePartial: grid/key/intro from the head, outro and late drops from the tail', () => {
  const m = mergePartial(headA, tailA, { tailStart: 245, duration: 320 });
  assert.equal(m.duration, 320);
  // Tempos agree within 1 %: the grid is refined across head and tail (head anchor kept).
  assert.ok(Math.abs(m.bpm - 126) < 0.1);
  assert.equal(m.beatOffset, 0.4);
  const n = (245 + 0.1 - 0.4) / m.structure.beatInterval;
  assert.ok(Math.abs(n - Math.round(n)) < 1e-3, 'the tail downbeat lies on the refined grid');
  assert.equal(m.structure.beatInterval, m.beatInterval);
  assert.equal(m.key.camelot, '8A');
  assert.equal(m.structure.introEnd, 15.6);
  assert.equal(m.structure.outroStart, 297);
  assert.deepEqual(m.structure.drops, [30.8, 255]);
  assert.deepEqual(m.structure.breakdowns, [{ start: 247, end: 254 }]);
  assert.equal(m.structure.partial, true);
  assert.equal(m.partial, true);
  assert.ok(m.energy > 0.6 && m.energy < 0.8);
  assert.equal(m.waveform.length, 200);
  assert.equal(m.waveform[0], 0.3);
  assert.equal(m.waveform[199], 0.9);
  // Between the two measured parts the overview interpolates.
  const mid = m.waveform[100];
  assert.ok(mid > 0.3 && mid < 0.9);
});

test('refineGrid: a 0.03-BPM head error is removed using the tail anchor; disagreeing tempos keep an outro grid', () => {
  const trueBeat = 60 / 128.03;
  const head = { bpm: 128, beatInterval: 60 / 128, beatOffset: 0.25 };
  const tailStart = 200;
  const k = Math.ceil((tailStart - 0.25) / trueBeat);
  const tail = { bpm: 128, beatOffset: 0.25 + k * trueBeat - tailStart };
  const g = refineGrid(head, tail, tailStart);
  assert.ok(Math.abs(g.beatInterval - trueBeat) < 2e-6);
  assert.ok(Math.abs(380 * (g.beatInterval - trueBeat)) < 0.001, 'no drift 380 beats out');
  assert.equal(refineGrid(head, { bpm: 140, beatOffset: 0.1 }, tailStart), null);
  const m = mergePartial({ ...headA }, { ...tailA, bpm: 140 }, { tailStart: 245, duration: 320 });
  assert.equal(m.bpm, 126, 'head tempo kept');
  assert.deepEqual(m.structure.outroGrid, { beatInterval: 60 / 140, beatOffset: 245.1, from: 245 });
});

test('mergePartial without a tail keeps the head and marks it partial', () => {
  const m = mergePartial(headA, null, { tailStart: 245, duration: 320 });
  assert.equal(m.structure.outroStart, 320);
  assert.equal(m.structure.partial, true);
  assert.throws(() => mergePartial(null, tailA, { tailStart: 1, duration: 2 }));
});

test('mergeWaveform handles missing input', () => {
  assert.equal(mergeWaveform(null, null, { headDur: 1, tailStart: 2, duration: 3 }), null);
  assert.deepEqual(mergeWaveform([0.5], null, { headDur: 0, tailStart: 2, duration: 0 }), [0.5]);
});

test('shiftAnalysis moves every time onto the track axis', () => {
  const s = shiftAnalysis(headA, 0.35);
  assert.equal(s.beatOffset, 0.75);
  assert.equal(s.duration, 45.35);
  assert.equal(s.structure.introEnd, 15.95);
  assert.deepEqual(s.structure.drops, [31.15]);
  assert.deepEqual(s.structure.sections, [{ start: 0.35, end: 45.35, energy: 0.5 }]);
  assert.equal(shiftAnalysis(headA, 0), headA);
});

// ---- prelistener (performer side) ----------------------------------------------------------------------------------

function fakeDecks(handler) {
  const calls = [];
  return {
    calls,
    send(deck, type, payload, opts) {
      calls.push({ deck, type, payload, opts });
      return handler(deck, type, payload, opts);
    },
  };
}

test('createPrelistener: full mode on the idle deck, analysis shifted to track time', async () => {
  const samples = new Float32Array(1000);
  const decks = fakeDecks(async (deck, type) => {
    assert.equal(type, CMD.PRELISTEN);
    return { segments: [{ start: 0.34, samples: samples.buffer, sampleRate: 48000 }], duration: 200.5 };
  });
  const seen = [];
  const analyzer = { analyze: async (s, rate) => (seen.push([s.length, rate]), { ...headA, duration: 199 }) };
  const states = [];
  const p = createPrelistener({ decks, analyzer, getIdleDeck: () => 'B', getLiveTimeLeft: () => 200, onState: (s) => states.push(s.phase) });
  const a = await p.analyze({ id: 'v1', videoId: 'v1', duration: 200, title: 'T' });
  assert.equal(decks.calls[0].deck, 'B');
  assert.deepEqual(decks.calls[0].payload, { videoId: 'v1', mode: 'full', head: HEAD_SEC, tail: TAIL_SEC });
  assert.equal(decks.calls[0].opts.timeoutMs, 130000);
  assert.deepEqual(seen, [[1000, 48000]]);
  assert.equal(a.beatOffset, 0.74);
  assert.equal(a.duration, 200.5);
  assert.deepEqual(states, ['listening', 'analysing', 'done']);
});

test('createPrelistener: partial mode analyses head and tail and merges them', async () => {
  const decks = fakeDecks(async () => ({
    segments: [
      { start: 0.3, samples: new Float32Array(10), sampleRate: 48000 },
      { start: 245.2, samples: new Float32Array(20), sampleRate: 48000 },
    ],
    duration: 320,
  }));
  const results = [headA, tailA];
  const analyzer = { analyze: async () => results.shift() };
  const p = createPrelistener({ decks, analyzer, getIdleDeck: () => 'A', getLiveTimeLeft: () => 100 });
  const a = await p.analyze({ videoId: 'v2', duration: 320 });
  assert.equal(decks.calls[0].payload.mode, 'partial');
  assert.equal(a.structure.partial, true);
  assert.equal(a.beatOffset, 0.7);
  assert.equal(a.structure.outroStart, 297.2);
});

test('createPrelistener: null without an idle deck or time; UNPLAYABLE is thrown; other failures give null', async () => {
  const analyzer = { analyze: async () => headA };
  const never = fakeDecks(async () => assert.fail('should not be called'));
  assert.equal(await createPrelistener({ decks: never, analyzer, getIdleDeck: () => null, getLiveTimeLeft: () => 500 }).analyze({ videoId: 'x' }), null);
  assert.equal(await createPrelistener({ decks: never, analyzer, getIdleDeck: () => 'A', getLiveTimeLeft: () => 30 }).analyze({ videoId: 'x', duration: 200 }), null);
  assert.equal(await createPrelistener({ decks: never, analyzer, getIdleDeck: () => 'A', getLiveTimeLeft: () => 500 }).analyze({}), null);

  const unplayable = fakeDecks(async () => {
    throw Object.assign(new Error('embedding disabled'), { code: 'UNPLAYABLE' });
  });
  await assert.rejects(
    createPrelistener({ decks: unplayable, analyzer, getIdleDeck: () => 'A', getLiveTimeLeft: () => 500 }).analyze({ videoId: 'x', duration: 200, title: 'Song' }),
    (err) => err.code === 'UNPLAYABLE' && /Song/.test(err.message),
  );
  const logs = [];
  const timeout = fakeDecks(async () => {
    throw Object.assign(new Error('slow'), { code: 'TIMEOUT' });
  });
  assert.equal(await createPrelistener({ decks: timeout, analyzer, getIdleDeck: () => 'A', getLiveTimeLeft: () => 500, log: (l, m) => logs.push(m) }).analyze({ videoId: 'x', duration: 200 }), null);
  assert.match(logs[0], /estimates/);
  const empty = fakeDecks(async () => ({ segments: [], duration: 10 }));
  assert.equal(await createPrelistener({ decks: empty, analyzer, getIdleDeck: () => 'A', getLiveTimeLeft: () => 500 }).analyze({ videoId: 'x', duration: 200 }), null);
  const badAnalyzer = { analyze: async () => { throw new Error('worker crashed'); } };
  const ok = fakeDecks(async () => ({ segments: [{ start: 0, samples: new Float32Array(5), sampleRate: 48000 }], duration: 10 }));
  assert.equal(await createPrelistener({ decks: ok, analyzer: badAnalyzer, getIdleDeck: () => 'A', getLiveTimeLeft: () => 500 }).analyze({ videoId: 'x', duration: 200 }), null);
});

test('createPrelistener: jobs queue one at a time; abort sends PRELISTEN_ABORT', async () => {
  let active = 0;
  let maxActive = 0;
  const decks = fakeDecks(async (deck, type) => {
    if (type === CMD.PRELISTEN_ABORT) return {};
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 10));
    active--;
    return { segments: [{ start: 0, samples: new Float32Array(4), sampleRate: 48000 }], duration: 100 };
  });
  const p = createPrelistener({ decks, analyzer: { analyze: async () => headA }, getIdleDeck: () => 'B', getLiveTimeLeft: () => 500 });
  const jobs = [p.analyze({ videoId: 'a', duration: 100 }), p.analyze({ videoId: 'b', duration: 100 }), p.analyze({ videoId: 'c', duration: 100 })];
  assert.ok(p.isBusy());
  await Promise.all(jobs);
  assert.equal(maxActive, 1);
  assert.ok(!p.isBusy());

  const ctl = new AbortController();
  const slow = fakeDecks((deck, type) => (type === CMD.PRELISTEN_ABORT ? Promise.resolve({}) : new Promise((resolve) => setTimeout(() => resolve({ segments: [], duration: 1 }), 20))));
  const q = createPrelistener({ decks: slow, analyzer: { analyze: async () => headA }, getIdleDeck: () => 'B', getLiveTimeLeft: () => 500 });
  const job = q.analyze({ videoId: 'z', duration: 100 }, { signal: ctl.signal });
  await new Promise((r) => setTimeout(r, 1));
  ctl.abort();
  assert.equal(await job, null);
  assert.ok(slow.calls.some((c) => c.type === CMD.PRELISTEN_ABORT));
});

// ---- streaming decimation ------------------------------------------------------------------------------------------

test('decimateInto: block-by-block equals whole-signal decimation (same FIR as src/analysis)', () => {
  const n = 20000;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = Math.sin(i * 0.01) + 0.3 * Math.sin(i * 0.7) + (i % 97 === 0 ? 1 : 0);
  const state = decimatorState(2);
  const parts = [];
  for (const size of [4096, 1, 3, 4095, 777, 4096]) {
    const start = parts.reduce((s, p) => s + p.inLen, 0);
    const block = x.subarray(start, start + size);
    parts.push({ inLen: block.length, out: decimateInto(block, 2, state) });
  }
  const done = parts.reduce((s, p) => s + p.inLen, 0);
  parts.push({ inLen: n - done, out: decimateInto(x.subarray(done), 2, state) });
  const streamed = Float32Array.from(parts.flatMap((p) => [...p.out]));
  assert.equal(streamed.length, n / 2);
  // Output j stands for input 2j − 16 (group delay). Compare with src/analysis decimate (centered FIR).
  const ref = decimate(x, 2);
  for (let j = 20; j < 9000; j += 37) assert.ok(Math.abs(streamed[j + 8] - ref[j]) < 1e-5, `sample ${j}`);
  assert.deepEqual([...decimateInto(new Float32Array([1, 2]), 1)], [1, 2]);
});

test('decimateInto suppresses content above the new Nyquist', () => {
  const sr = 48000;
  const x = new Float32Array(48000);
  for (let i = 0; i < x.length; i++) x[i] = Math.sin((2 * Math.PI * 20000 * i) / sr);
  const y = decimateInto(x, 2, decimatorState(2));
  let peak = 0;
  for (let i = 100; i < y.length; i++) peak = Math.max(peak, Math.abs(y[i]));
  assert.ok(peak < 0.01, `alias peak ${peak}`);
});

// ---- recorder on a fake graph --------------------------------------------------------------------------------------

function fakeGraph(sampleRate = 48000) {
  const listeners = new Set();
  return {
    context: { sampleRate, currentTime: 0 },
    nofx: false,
    resets: 0,
    resetMix() {
      this.resets++;
    },
    onAudioProcess(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    feed(block) {
      for (const fn of [...listeners]) fn(block, 0, sampleRate);
    },
    listeners: () => listeners.size,
  };
}

/** Simulates a <video> playing `track` at `rate` into the graph tap, 4096 frames per callback. */
function simulatePlayback({ graph, track, sr, rate = 2, from = 0, until, jitter = () => 0, onBlock = () => {}, video }) {
  let media = from;
  const block = 4096;
  while (media < until) {
    const out = new Float32Array(block);
    for (let i = 0; i < block; i++) {
      const idx = Math.floor((media + (i * rate) / sr) * sr);
      out[i] = idx < track.length ? track[idx] : 0;
    }
    media += (block * rate) / sr;
    video.currentTime = media + jitter() * rate; // read slightly later than the block end
    graph.feed(out);
    onBlock(media);
  }
  video.currentTime = media;
}

test('createRecorder: media start from the minimum over callbacks, runs split on seeks', () => {
  const sr = 48000;
  const graph = fakeGraph(sr);
  const video = { currentTime: 10, playbackRate: 2 };
  const track = new Float32Array(sr * 60).fill(0.1);
  const rec = createRecorder(graph, { factor: 2, getMediaTime: () => video.currentTime, getRate: () => video.playbackRate });
  rec.start();
  let k = 0;
  simulatePlayback({ graph, track, sr, from: 10, until: 20, video, jitter: () => ((k++ * 7) % 10) / 1000 });
  const res = rec.stop();
  assert.equal(graph.listeners(), 0);
  assert.equal(res.runs, 1);
  assert.equal(res.rate, 24000);
  // Skipped 2 callbacks: the run starts 2 × 4096 × 2 / 48000 s after 10, minus the FIR group delay.
  const expected = 10 + (2 * 4096 * 2) / sr - (16 * 2) / sr;
  assert.ok(Math.abs(res.start - expected) < 0.001, `start ${res.start} vs ${expected}`);
  assert.ok(Math.abs(res.speed - 2) < 0.002);

  // A seek in the middle ends the run; the next run continues on the same media axis.
  const rec2 = createRecorder(graph, { factor: 2, getMediaTime: () => video.currentTime, getRate: () => 2 });
  rec2.start();
  simulatePlayback({ graph, track, sr, from: 0, until: 5, video });
  simulatePlayback({ graph, track, sr, from: 8, until: 12, video });
  const res2 = rec2.stop();
  assert.equal(res2.runs, 2);
  const mediaPerSample = res2.speed / res2.rate;
  assert.ok(Math.abs(res2.start + res2.samples.length * mediaPerSample - 12) < 0.2);
});

test('assembleRuns with nothing recorded', () => {
  const r = assembleRuns([], 2);
  assert.equal(r.samples.length, 0);
});

// ---- deck-side prelisten with a synthetic track, analysed like the extension does ------------------------------------

test('prelisten at 2x: recorded at R, the track is at R / 2; analyzeTrack recovers tempo and beat grid on the track axis', async () => {
  const sr = 48000;
  const bpm = 122;
  const offset = 0.37;
  const seconds = 40;
  const track = beatTrack(bpm, seconds, sr, { offset });
  const graph = fakeGraph(sr);
  const video = { currentTime: 0, duration: seconds, paused: true, seeking: false, readyState: 4, playbackRate: 1, ended: false };
  const playback = [];
  let jitterSeed = 1;
  const jitter = () => ((jitterSeed = (jitterSeed * 16807) % 2147483647) / 2147483647) * 0.012;
  const ops = {
    async load() {
      video.paused = false;
      video.currentTime = 0;
      // Drive the "audio thread" asynchronously, like real callbacks.
      setTimeout(() => simulatePlayback({ graph, track, sr, rate: 2, from: 0, until: seconds - 0.4, video, jitter }), 0);
    },
    async seek() {},
    setPlayback: (rate, preserve) => {
      playback.push([rate, preserve]);
      video.playbackRate = rate; // the agent's rate keeper does this
    },
    pause: () => {
      video.paused = true;
    },
    isAd: () => false,
  };
  const progress = [];
  const res = await prelisten({ video, graph, videoId: 'syn', mode: 'full', ops, onProgress: (f) => progress.push(f), timers: globalThis });
  assert.deepEqual(playback, [[2, false], [1, true]]);
  assert.equal(graph.resets, 2);
  assert.equal(res.duration, seconds);
  assert.equal(res.segments.length, 1);
  const seg = res.segments[0];
  assert.ok(Math.abs(seg.sampleRate - 24000) < 25, `sampleRate ${seg.sampleRate}`);
  assert.equal(progress.at(-1), 1);

  const a = shiftAnalysis(analyzeTrack(seg.samples, seg.sampleRate), seg.start);
  assert.ok(Math.abs(a.bpm - bpm) < 0.6, `bpm ${a.bpm}`);
  const beat = 60 / bpm;
  const phase = (((a.beatOffset - offset) % beat) + beat) % beat;
  const err = Math.min(phase, beat - phase);
  // analyzeTrack itself places synthetic kicks ~15 ms late; the capture must not add more than a few ms.
  const direct = analyzeTrack(track, sr);
  const dphase = (((direct.beatOffset - offset) % beat) + beat) % beat;
  const directErr = Math.min(dphase, beat - dphase);
  assert.ok(Math.abs(err - directErr) < 0.006, `capture adds ${((err - directErr) * 1000).toFixed(1)} ms (total ${(err * 1000).toFixed(1)} ms)`);
});

test('prelisten partial: head and tail segments; refuses without a tap', async () => {
  const sr = 48000;
  const seconds = 200;
  const track = new Float32Array(sr * seconds);
  for (let i = 0; i < track.length; i++) track[i] = 0.2 * Math.sin(i * 0.05);
  const graph = fakeGraph(sr);
  const video = { currentTime: 0, duration: seconds, paused: true, seeking: false, readyState: 4, playbackRate: 2, ended: false };
  const ops = {
    async load() {
      video.paused = false;
      setTimeout(() => simulatePlayback({ graph, track, sr, from: 0, until: 46, video }), 0);
    },
    async seek(sec) {
      video.currentTime = sec;
      setTimeout(() => simulatePlayback({ graph, track, sr, from: sec, until: seconds - 0.3, video }), 0);
    },
    setPlayback() {},
    pause() {},
    isAd: () => false,
  };
  const res = await prelisten({ video, graph, videoId: 'p', mode: 'partial', head: 45, tail: 75, ops });
  assert.equal(res.segments.length, 2);
  assert.ok(res.segments[0].start < 1);
  assert.ok(Math.abs(res.segments[1].start - (seconds - 75)) < 1, `tail start ${res.segments[1].start}`);
  await assert.rejects(prelisten({ video, graph: { nofx: true }, videoId: 'p', ops }), (e) => e.code === 'NO_TAP');
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(prelisten({ video, graph, videoId: 'p', ops, signal: ctl.signal }), (e) => e.code === 'ABORTED');
});
