// Fakes for the Remix Studio server tests: a runtime whose worker "separates" and "renders" by writing small files
// (no Python), with gates to hold a stage, and a tiny music library on disk.

import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { addNotes, beatTrack } from './analysis-synth.js';

/** The vocal phrases of the fake vocal stem (seconds) that the fake `pcm` command decodes. */
export const FAKE_VOCAL_REGIONS = Object.freeze([{ start: 4, end: 10 }, { start: 16, end: 24 }]);
const PCM_SECONDS = 30;

/** Fake `pcm` output: tone-burst "vocals" for a vocals stem, a 120 BPM beat for anything else (mono, f32le). */
function fakePcm(input, sampleRate) {
  let x;
  if (/vocals\.flac$/.test(String(input))) {
    x = new Float32Array(PCM_SECONDS * sampleRate);
    for (const r of FAKE_VOCAL_REGIONS) for (let t = r.start; t < r.end - 0.05; t += 0.4) addNotes(x, sampleRate, t, Math.min(0.36, r.end - t), [60 + ((t * 5) % 7)], 0.12);
  } else {
    x = beatTrack(120, PCM_SECONDS, sampleRate, { offset: 0.25 });
  }
  const buf = Buffer.alloc(x.length * 4);
  for (let i = 0; i < x.length; i++) buf.writeFloatLE(x[i], i * 4);
  return buf;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, ms = 15000) { // generous: the full suite runs many files at once
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(5);
  }
}

/** A deferred promise. */
export function gate() {
  let open;
  const promise = new Promise((r) => { open = r; });
  return { promise, open };
}

/**
 * A fake worker + runtime. `world.hold[cmd]` (a gate) pauses that command until opened; `world.fail[cmd]` makes it
 * fail with { code }. Every request is recorded in `world.requests`.
 */
export function fakeRemixWorld({ device = 'cuda', ready = true, speed = 20 } = {}) {
  const world = {
    requests: [], priorities: [], hold: {}, fail: {}, aborted: [], ready, device, speed, setup: { state: 'idle' },
  };
  const worker = {
    async request(cmd, args, { onProgress, signal } = {}) {
      world.requests.push({ cmd, args });
      if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { code: 'aborted' });
      let onAbort;
      const aborted = new Promise((_, reject) => {
        onAbort = () => {
          world.aborted.push(cmd);
          reject(Object.assign(new Error('Cancelled'), { code: 'aborted' }));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      aborted.catch(() => {});
      const run = async () => {
        onProgress?.({ stage: cmd, frac: 0.5 });
        if (world.hold[cmd]) await Promise.race([world.hold[cmd].promise, aborted]);
        if (world.fail[cmd]) throw Object.assign(new Error(world.fail[cmd].message || 'failed'), { code: world.fail[cmd].code });
        if (cmd === 'separate') {
          await mkdir(args.outDir, { recursive: true });
          for (const s of ['vocals', 'drums', 'bass', 'other']) await writeFile(path.join(args.outDir, `${s}.flac`), Buffer.alloc(64, 2));
          return { sampleRate: 44100, channels: 2, duration: world.separateSeconds ?? 30, stems: ['vocals', 'drums', 'bass', 'other'], device: world.device, model: args.model };
        }
        if (cmd === 'render') {
          await writeFile(args.output, Buffer.alloc(256, 3));
          if (args.plan?.kind === 'mashup') {
            const p = args.plan;
            return { duration: p.duration, sampleRate: 44100, gainDb: 1, peakDb: -1.2, truePeakDb: -1.02, loudnessDb: p.master.targetLufs, targetLufs: p.master.targetLufs, hits: 0 };
          }
          if (args.plan?.kind === 'vocal-remix') {
            const p = args.plan;
            return { duration: p.duration, sampleRate: 44100, gainDb: 2, peakDb: -1.3, truePeakDb: -1.05, loudnessDb: p.master.targetLufs, targetLufs: p.master.targetLufs, hits: p.hits.length };
          }
          return { duration: 30.01, sampleRate: 44100, gainDb: 1.5, peakDb: -1.2, loudnessDb: -10 };
        }
        if (cmd === 'pcm') {
          const rate = args.sampleRate || 22050;
          await writeFile(args.output, fakePcm(args.input, rate));
          return { sampleRate: rate, samples: PCM_SECONDS * rate, duration: PCM_SECONDS };
        }
        return {};
      };
      try {
        return await run();
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    },
  };
  world.worker = worker;
  world.runtime = {
    get ready() { return world.ready; },
    get device() { return world.ready ? world.device : null; },
    get speed() { return world.speed; },
    setupState: () => ({ ...world.setup }),
    async ensureWorker() {
      if (!world.ready) throw Object.assign(new Error('Set up the remix engine first'), { code: 'not-installed' });
      return worker;
    },
    setPriority(level) { world.priorities.push(level); },
    async state() { return { installed: world.ready, device: world.device, setup: { ...world.setup } }; },
    setup() { world.setup = { state: 'running', stage: 'check' }; return { ...world.setup }; },
    cancelSetup() { world.setup = { state: 'cancelled' }; return { ok: true, setup: { ...world.setup } }; },
    load: async () => null,
    stop() {},
  };
  return world;
}

/** A temp data dir and music dir with a few "audio" files (contents do not matter: nothing decodes them here). */
export async function fakeMusic(names = ['Artist - Song.mp3', 'Other - Track.flac']) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sonara-remix-'));
  const musicDir = path.join(root, 'music');
  const dataDir = path.join(root, 'data');
  await mkdir(musicDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  for (const n of names) await writeFile(path.join(musicDir, n), Buffer.alloc(2048, 9));
  return { root, musicDir, dataDir };
}

/** A plausible stored analysis (120 BPM, first downbeat at 0.25 s). */
export const SOURCE_ANALYSIS = Object.freeze({
  duration: 30, bpm: 120, beatInterval: 0.5, beatOffset: 0.25,
  key: { tonic: 'A', mode: 'minor', camelot: '8A', confidence: 0.8 }, energy: 0.6, danceability: 0.7,
  loudness: { rmsDb: -12, peakDb: -0.5, lufs: -9 },
  structure: { introEnd: 4.25, outroStart: 26.25, drops: [8.25], breakdowns: [], phraseBeats: 32, sections: [] },
});

/**
 * A synthetic stored analysis for the vocal-remix planners: `bpm`, first downbeat `offset` (s), `bars` long, vocal
 * regions as [startBar, endBar] pairs (fractions allowed: a pickup is e.g. [15.75, 30]) and section labels as
 * [startBar, endBar, label] (bars count from the first downbeat; 4/4 unless `meter` is given).
 */
export function vocalAnalysis({ bpm = 124, offset = 0.3, bars = 96, meter = 4, meterConfidence = 0.1, vocals = [], labels = [], danceability = 0.5, bpmConfidence = 0.9, lufs = -11, drift = false } = {}) {
  const beat = 60 / bpm;
  const bar = beat * meter;
  const at = (b) => Math.round((offset + b * bar) * 1000) / 1000;
  const duration = Math.round((offset + bars * bar + 1) * 1000) / 1000;
  return {
    duration, bpm, beatInterval: beat, beatOffset: offset, bpmConfidence, danceability, energy: 0.6,
    loudness: { rmsDb: -11, peakDb: -0.3, lufs },
    key: { tonic: 'A', mode: 'minor', camelot: '8A', confidence: 0.8 },
    meter: { beats: meter, confidence: meterConfidence }, drift: { detected: drift, ms: drift ? 40 : 2 },
    structure: { introEnd: at(16), outroStart: at(bars - 16), drops: [], breakdowns: [], phraseBeats: 32, sections: [] },
    sectionLabels: labels.map(([a, b, label]) => ({ start: at(a), end: Math.min(duration, at(b)), label, confidence: 0.6 })),
    vocalRegions: vocals.map(([a, b]) => ({ start: at(a), end: at(b), confidence: 0.8 })),
    version: 2,
  };
}

/** A pop-shaped song: 16 intro bars, verse/chorus × 2, a bridge, a last chorus, an outro; vocals with pickups. */
export const POP_SONG = Object.freeze({
  bars: 112,
  vocals: [[15.75, 30], [32.5, 47.5], [48.5, 62], [64, 79.5], [80, 87], [88.5, 95.5]],
  labels: [[0, 16, 'intro'], [16, 32, 'verse'], [32, 48, 'chorus'], [48, 64, 'verse'], [64, 80, 'chorus'], [80, 88, 'breakdown'], [88, 96, 'chorus'], [96, 112, 'outro']],
});
