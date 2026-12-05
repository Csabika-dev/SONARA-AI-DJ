// Manual check of the vocal-remix renderer with the REAL sidecar (docs/REMIX.md §7). Needs the remix engine set up on
// this computer (Remix tab → Set up remix engine); `npm test` never runs it.
//
// It writes synthetic stems (a 124 BPM "song", or --bpm: kick and hats, a bass line, a chord pad and tone-burst
// "vocals" with a pickup) into a temporary folder, builds a vocal-remix RenderPlan with src/remix/vocalRemix.js,
// renders it with server/remix/worker.py, decodes the result back (worker `pcm`) and runs analyzeTrack on it. Checks:
//   - the analysed tempo is within ±0.1 BPM of the plan's tempo,
//   - the integrated loudness as SONARA's analysis measures it (analyzeTrack, mono downmix) is within ±1 LU of the
//     plan's target (the source's analysed loudness),
//   - the true peak is at or below −1 dBTP,
//   - the time-stretch keeps the groove locked: a click on every source beat, rendered through the same stretch
//     (a second, minimal plan), lands within ±10 ms of the plan's grid over the whole track (no drift).
// A tempo outside the style's range is stretched: try --bpm 114 (house plays it at 118, +3.5 %) or --bpm 134.
// Usage: npm run remix:check [-- --style techno] [-- --bpm 114] [-- --keep]   (exit code 1 when a check fails)

import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeTrack } from '../src/analysis/index.js';
import { buildVocalRemixPlan, normalizeVocalRemix } from '../src/remix/vocalRemix.js';
import { cleanRemixConfig } from '../server/remix/index.js';
import { createRemixRuntime } from '../server/remix/runtime.js';
import { PCM_RATE, readPcm } from '../server/remix/analyse.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SR = 44100;
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
};
const BPM = Number(arg('bpm', 124)) > 0 ? Number(arg('bpm', 124)) : 124; // the synthetic source's tempo
const BEAT = 60 / BPM;
const BAR = 4 * BEAT;
const BARS = 48;
const VOCAL_BARS = [[7.75, 15.5], [16, 23.5], [24.25, 31.5], [32, 39.5]]; // a pickup before bar 8

/** 16-bit PCM stereo WAV (both channels the same, the right one 0.9×). */
function wav(samples) {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 4);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 4, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(v * 0.9 * 32767), 46 + i * 4);
  }
  return buf;
}

function stems() {
  const n = Math.ceil((BARS * BAR + 1) * SR);
  const drums = new Float32Array(n), bass = new Float32Array(n), other = new Float32Array(n), vocals = new Float32Array(n);
  let noise = 12345;
  const rnd = () => ((noise = (noise * 1103515245 + 12345) >>> 0) / 2 ** 32) * 2 - 1;
  for (let b = 0; b < BARS * 4; b++) {
    const t0 = Math.round(b * BEAT * SR);
    for (let i = 0; i < 0.25 * SR && t0 + i < n; i++) { // kick: 150 → 50 Hz
      const t = i / SR;
      drums[t0 + i] += 0.8 * Math.sin(2 * Math.PI * (50 * t + (100 * 0.04) * (1 - Math.exp(-t / 0.04)))) * Math.exp(-t / 0.12);
    }
    const h0 = Math.round((b + 0.5) * BEAT * SR);
    for (let i = 0; i < 0.04 * SR && h0 + i < n; i++) drums[h0 + i] += 0.15 * rnd() * Math.exp(-i / SR / 0.01);
    const root = [55, 55, 41.2, 49][Math.floor(b / 8) % 4];
    for (let i = 0; i < BEAT * SR * 0.9 && t0 + i < n; i++) bass[t0 + i] += 0.35 * Math.sin(2 * Math.PI * root * i / SR) * Math.min(1, i / 200);
  }
  for (let i = 0; i < n; i++) {
    const chord = [220, 277.2, 329.6];
    other[i] = 0.06 * chord.reduce((s, f) => s + Math.sin(2 * Math.PI * f * i / SR), 0);
  }
  for (const [a, z] of VOCAL_BARS) {
    for (let t = a * BAR; t < z * BAR - 0.05; t += 0.4) {
      const f = [262, 294, 330, 392][Math.floor(t * 2.5) % 4];
      const s0 = Math.round(t * SR);
      for (let i = 0; i < 0.36 * SR && s0 + i < n; i++) {
        const tt = i / SR;
        const env = Math.min(1, tt / 0.02) * Math.min(1, (0.36 - tt) / 0.03);
        const vib = 1 + 0.004 * Math.sin(2 * Math.PI * 5.5 * tt);
        vocals[s0 + i] += 0.25 * env * (Math.sin(2 * Math.PI * f * vib * tt) + 0.4 * Math.sin(4 * Math.PI * f * vib * tt) + 0.2 * Math.sin(6 * Math.PI * f * vib * tt));
      }
    }
  }
  return { drums, bass, other, vocals, duration: n / SR };
}

/** A click (2 ms decaying burst) on every source beat, over `seconds`. */
function clicks(seconds) {
  const n = Math.ceil(seconds * SR);
  const x = new Float32Array(n);
  for (let b = 0; b * BEAT < seconds; b++) {
    const s0 = Math.round(b * BEAT * SR);
    for (let i = 0; i < 0.002 * SR && s0 + i < n; i++) x[s0 + i] += 0.8 * (i % 2 ? -1 : 1) * Math.exp(-i / (0.0005 * SR));
  }
  return x;
}

/** Onset times (s) of the clicks in mono PCM: the first sample over half the window's peak, near each expected time. */
function onsets(pcm, rate, expected) {
  return expected.map((t) => {
    const a = Math.max(0, Math.round((t - 0.03) * rate)), b = Math.min(pcm.length, Math.round((t + 0.03) * rate));
    let peak = 0;
    for (let i = a; i < b; i++) peak = Math.max(peak, Math.abs(pcm[i]));
    if (!(peak > 0)) return null;
    for (let i = a; i < b; i++) if (Math.abs(pcm[i]) >= peak / 2) return i / rate;
    return null;
  });
}

/** Renders the click track through the plan's stretch alone. → { stretch, n, medianMs, maxMs, firstMs, lastMs } */
async function grooveCheck(worker, dir, plan, seconds) {
  const stemsDir = path.join(dir, 'clicks');
  await mkdir(stemsDir, { recursive: true });
  await writeFile(path.join(stemsDir, 'vocals.wav'), wav(clicks(seconds)));
  const stretch = plan.stretch;
  const probe = {
    version: plan.version, kind: 'vocal-remix', stretch, bpm: plan.bpm, beat: plan.beat, beatsPerBar: plan.beatsPerBar,
    duration: seconds / stretch, stems: ['vocals'], source: plan.source,
    clips: [{ stem: 'vocals', from: 0, to: seconds, at: 0, gainDb: 0, fadeIn: 0, fadeOut: 0 }],
    kit: {}, hits: [], automation: [], mix: { buses: [{ id: 'vocals', sources: ['vocals'], chain: [] }], returns: [], master: [] },
  };
  const output = path.join(dir, 'clicks.flac');
  await worker.request('render', { plan: probe, stemsDir, output });
  const pcmFile = path.join(dir, 'clicks.f32');
  await worker.request('pcm', { input: output, output: pcmFile, sampleRate: SR });
  const pcm = await readPcm(pcmFile);
  const expected = [];
  for (let b = 1; (b + 1) * BEAT < seconds; b++) expected.push((b * BEAT) / stretch);
  const found = onsets(pcm, SR, expected);
  const errs = found.map((t, i) => (t === null ? Infinity : Math.abs(t - expected[i]) * 1000));
  const sorted = [...errs].sort((x, y) => x - y);
  return {
    stretch, n: errs.length, medianMs: sorted[Math.floor(sorted.length / 2)], maxMs: sorted.at(-1),
    firstMs: errs.slice(0, 8).reduce((m, v) => Math.max(m, v), 0), lastMs: errs.slice(-8).reduce((m, v) => Math.max(m, v), 0),
  };
}

async function main() {
  const style = arg('style', 'house');
  const keep = process.argv.includes('--keep');
  const dataDir = path.join(ROOT, 'data');
  let config = {};
  try { config = JSON.parse(await readFile(path.join(dataDir, 'config.json'), 'utf8')); } catch { /* defaults */ }
  const rt = createRemixRuntime({ dataDir, runtimeDir: cleanRemixConfig(config.remix).runtimeDir });
  await rt.load?.();
  const worker = await rt.ensureWorker().catch((err) => {
    console.error(`The remix engine is not set up on this computer (${err.message}). Set it up in the Remix tab first.`);
    process.exit(2);
  });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-remix-check-'));
  try {
    const s = stems();
    const stemsDir = path.join(dir, 'stems');
    await mkdir(stemsDir, { recursive: true });
    for (const name of ['vocals', 'drums', 'bass', 'other']) await writeFile(path.join(stemsDir, `${name}.wav`), wav(s[name]));
    const at = (bar) => Math.round(bar * BAR * 1000) / 1000;
    const analysis = {
      duration: s.duration, bpm: BPM, beatInterval: BEAT, beatOffset: 0, bpmConfidence: 0.95, danceability: 0.5,
      loudness: { lufs: -11 }, meter: { beats: 4, confidence: 0.1 }, drift: { detected: false, ms: 1 },
      structure: { phraseBeats: 32, sections: [] },
      sectionLabels: [{ start: 0, end: at(8), label: 'intro' }, { start: at(8), end: at(24), label: 'verse' }, { start: at(24), end: at(40), label: 'chorus' }, { start: at(40), end: s.duration, label: 'outro' }],
      vocalRegions: VOCAL_BARS.map(([a, z]) => ({ start: at(a), end: at(z) })),
    };
    const spec = normalizeVocalRemix({ style, length: 'short' });
    if (!spec.ok) throw new Error(spec.error);
    const plan = buildVocalRemixPlan(spec.value, analysis);
    console.log(`Plan: ${style}, ${plan.bpm} BPM, ${plan.bars} bars (${plan.duration.toFixed(1)} s), ${plan.hits.length} drum hits, drums ${plan.drums}`);
    const output = path.join(dir, 'remix.flac');
    const started = Date.now();
    const res = await worker.request('render', { plan, stemsDir, output }, { onProgress: ({ frac }) => process.stdout.write(`\rRendering… ${Math.round(frac * 100)}%  `) });
    console.log(`\nRendered in ${((Date.now() - started) / 1000).toFixed(1)} s:`, res);
    const pcmFile = path.join(dir, 'remix.f32');
    await worker.request('pcm', { input: output, output: pcmFile, sampleRate: PCM_RATE });
    const measured = analyzeTrack(await readPcm(pcmFile), PCM_RATE);
    const lufs = measured.loudness?.lufs;
    const groove = await grooveCheck(worker, dir, plan, s.duration);
    const checks = [
      ['tempo within ±0.1 BPM', Math.abs(measured.bpm - plan.bpm) <= 0.1, `analysed ${measured.bpm} BPM, plan ${plan.bpm} BPM (source ${BPM}, stretch ${plan.stretch})`],
      ['loudness within ±1 LU', Number.isFinite(lufs) && Math.abs(lufs - plan.master.targetLufs) <= 1, `analyzeTrack ${lufs} LUFS (mono), target ${plan.master.targetLufs} LUFS; worker ${res.loudnessDb} mono, ${res.stereoLoudnessDb} stereo`],
      ['true peak ≤ −1 dBTP', res.truePeakDb <= -1, `${res.truePeakDb} dBTP (sample peak ${res.peakDb} dBFS)`],
      ['groove locked (±10 ms)', groove.maxMs <= 10, `${groove.n} source beats through stretch ${groove.stretch}: median ${groove.medianMs.toFixed(1)} ms, max ${groove.maxMs.toFixed(1)} ms (first bars ${groove.firstMs.toFixed(1)}, last bars ${groove.lastMs.toFixed(1)})`],
    ];
    let ok = true;
    for (const [name, pass, detail] of checks) {
      console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}: ${detail}`);
      ok &&= pass;
    }
    if (keep) console.log(`Kept: ${output}`);
    process.exitCode = ok ? 0 : 1;
  } finally {
    rt.stop?.();
    if (!keep) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(`Check failed: ${err.code ? `${err.code}: ` : ''}${err.message}`);
  process.exitCode = 1;
});
