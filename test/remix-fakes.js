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

export async function waitFor(fn, ms = 4000) {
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
          return { sampleRate: 44100, channels: 2, duration: 30, stems: ['vocals', 'drums', 'bass', 'other'], device: world.device, model: args.model };
        }
        if (cmd === 'render') {
          await writeFile(args.output, Buffer.alloc(256, 3));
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
