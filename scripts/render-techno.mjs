// Renders a normal song in techno style to an audio file, as the live mode plays it, and measures it.
//
//   node scripts/render-techno.mjs song.mp3 [more.mp3 …] [--out dist/renders] [--from 30] [--seconds 90]
//
// Same decisions, sounds and levels as the app (src/engine/restyle.js, src/audio/synthVoice.js, drumMachine.js); the
// master bus is left out. Needs ffmpeg. Nothing is played, only written.

import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeTrack } from '../src/analysis/index.js';
import { createLagTracker, measureBeatLag } from '../src/audio/beatLag.js';
import { PUMP, VOICE_LEVEL, songShape } from '../src/audio/drumMachine.js';
import { renderVoice } from '../src/audio/synthVoice.js';
import { RESTYLES, asPlayed, createGroove, fitRestyle, grooveKit, onDrumGrid } from '../src/engine/restyle.js';
import { drumLevel } from '../src/providers/beatLayer.js';

const SR = 44100;
const { values: o, positionals: files } = parseArgs({
  allowPositionals: true,
  options: { out: { type: 'string', default: 'dist/renders' }, from: { type: 'string', default: '0' }, seconds: { type: 'string', default: '0' } },
});
if (!files.length) { console.error('usage: node scripts/render-techno.mjs <song> [more songs] [--out dir] [--from s] [--seconds s]'); process.exit(1); }

function ffmpeg(args, input) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { input, maxBuffer: 1 << 30, windowsHide: true });
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr || r.error}`);
  return r.stdout;
}
const floats = (b) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length & ~3)));
const RAW = ['-f', 'f32le', '-ac', '2', '-ar', String(SR)];
const rms = (x, a = 0, b = x.length) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, b - a)); };

/** Level (RMS) between about 400 and 4000 Hz, where the voice has to be heard over the drums. */
function voiceBand(x) {
  let low = 0, smooth = 0, s = 0;
  const a = 1 - Math.exp((-2 * Math.PI * 400) / SR), b = 1 - Math.exp((-2 * Math.PI * 4000) / SR);
  for (const v of x) { low += a * (v - low); smooth += b * (v - low - smooth); s += smooth * smooth; }
  return Math.sqrt(s / x.length);
}

mkdirSync(o.out, { recursive: true });
for (const file of files) {
  const name = path.parse(file).name;
  const pcm = floats(ffmpeg(['-i', file, ...RAW, '-']));
  const mono = Float32Array.from({ length: pcm.length >> 1 }, (_, i) => (pcm[2 * i] + pcm[2 * i + 1]) / 2);
  const a = analyzeTrack(mono, SR);
  const track = {
    id: name, duration: mono.length / SR, bpm: a.bpm, key: a.key?.camelot ?? null, meter: a.meter?.beats ?? 4, driftMs: a.drift?.ms ?? 0, mix: a.mix,
    structure: { beatOffset: a.beatOffset, beatInterval: a.beatInterval, ...a.structure },
  };
  const fit = fitRestyle(track, 'techno');
  if (!fit.ok) { console.log(`${name}: stays as it is (${fit.reason})`); continue; }
  const played = asPlayed(track, fit), grid = onDrumGrid(track, fit).structure;
  const x = floats(ffmpeg([...RAW, '-i', '-', '-af', `atempo=${fit.rate}`, ...RAW, '-'], Buffer.from(pcm.buffer)));
  const n = x.length >> 1;
  const heard = Float32Array.from({ length: n }, (_, i) => (x[2 * i] + x[2 * i + 1]) / 2);

  // The song's beat against its grid, every 5 s, as the app measures it while playing.
  const tracker = createLagTracker({ expected: 0 });
  const lags = [];
  for (let t = 0; t + 6 < n / SR; t += 5) {
    tracker.add(measureBeatLag(heard.subarray(t * SR, (t + 6) * SR), {
      sampleRate: SR, position: t * fit.rate, rate: fit.rate, beatInterval: grid.beatInterval, beatOffset: grid.beatOffset, expected: tracker.expected,
    }));
    lags.push({ t: t + 6, lag: tracker.value });
  }
  const lagAt = (t) => lags.filter((l) => l.t <= t && l.lag !== null).at(-1)?.lag ?? 0;

  const groove = createGroove(played, { intensity: 0.6 });
  const kit = grooveKit(played);
  const level = drumLevel(rms(heard));
  const beat = 60 / fit.bpm, drums = [new Float32Array(n), new Float32Array(n)], pump = new Float32Array(n).fill(1);
  const carve = [], cache = new Map();
  const bars = Math.ceil((n / SR - played.structure.beatOffset) / (4 * beat));
  for (let b = 0; b < bars; b++) {
    const t = played.structure.beatOffset + b * 4 * beat;
    const at = t + lagAt(t);
    const bar = groove.bar(b);
    carve.push({ at, ...bar });
    for (const h of bar.hits) {
      const key = `${h.voice}|${h.pitch ?? 1}|${h.bars ?? ''}`;
      if (!cache.has(key)) cache.set(key, renderVoice(kit[h.voice], SR, { pitch: h.pitch, length: h.bars ? h.bars * 4 * beat : undefined }));
      const shot = cache.get(key), i0 = Math.round((at + ((h.step + h.offset) * beat) / 4) * SR), g = h.velocity * VOICE_LEVEL[h.voice] * level;
      for (let i = Math.max(0, -i0); i < shot.length && i0 + i < n; i++) { drums[0][i0 + i] += shot[i] * g; drums[1][i0 + i] += shot[i] * g; }
      if (h.voice !== 'kick') continue;
      for (let i = 0; i < PUMP.release * beat * SR && i0 + i < n; i++) {
        const s = i / SR;
        if (i0 + i >= 0) pump[i0 + i] = s < PUMP.attack ? 1 - ((1 - PUMP.floor) * s) / PUMP.attack : PUMP.floor + ((1 - PUMP.floor) * (s - PUMP.attack)) / (PUMP.release * beat - PUMP.attack);
      }
    }
  }
  // The songs' bus: two low cuts in a row, level, pump.
  const out = new Float32Array(2 * n), song = new Float32Array(n), z = new Float64Array(8);
  let k = -1, c = null;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    while (k + 1 < carve.length && carve[k + 1].at <= t) k++;
    const bar = carve[Math.max(0, k)], into = Math.min(1, Math.max(0, (t - bar.at) / (4 * beat)));
    const s = k < 0 ? { hz: 20, level: 1 } : songShape(bar.role, RESTYLES.techno.carve, bar.progress + into / bar.bars);
    if (i % 32 === 0) {
      const w = (2 * Math.PI * s.hz) / SR, cos = Math.cos(w), al = Math.sin(w) / Math.SQRT2;
      c = [(1 + cos) / 2 / (1 + al), -(1 + cos) / (1 + al), (-2 * cos) / (1 + al), (1 - al) / (1 + al)];
    }
    for (let ch = 0; ch < 2; ch++) {
      let v = x[2 * i + ch];
      for (let f = 0; f < 2; f++) {
        const p = ch * 4 + f * 2, y = c[0] * v + z[p];
        z[p] = c[1] * v - c[2] * y + z[p + 1];
        z[p + 1] = c[0] * v - c[3] * y;
        v = y;
      }
      v *= s.level * pump[i];
      if (ch === 0) song[i] = v;
      out[2 * i + ch] = v + drums[ch][i];
    }
  }
  const from = Math.floor(Number(o.from) * SR), to = Number(o.seconds) > 0 ? Math.min(n, from + Number(o.seconds) * SR) : n;
  const target = path.join(o.out, `techno-${name.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 40)}.mp3`);
  // Stands in for the app's limiter.
  ffmpeg([...RAW, '-i', '-', '-af', 'volume=-3dB,alimiter=limit=0.89:level=false', '-b:a', '256k', target], Buffer.from(out.slice(2 * from, 2 * to).buffer));
  const known = lags.filter((l) => l.lag !== null), spread = known.map((l) => l.lag * 1000).sort((p, q) => p - q);
  const db = (v) => (20 * Math.log10(Math.max(1e-6, v))).toFixed(1);
  console.log(`${target}\n  ${a.bpm} → ${fit.bpm} BPM (speed ${fit.rate.toFixed(2)}×, drums ×${fit.fold}), ${track.key}, drift ${a.drift?.ms} ms`
    + `\n  beat found in ${known.length} of ${lags.length} checks, ${spread.length ? `${Math.round(spread[0])}…${Math.round(spread.at(-1))} ms from the grid` : 'never'}`
    + `\n  drums ${db(rms(drums[0]))} dB, song under them ${db(rms(song))} dB, original ${db(rms(heard))} dB; voice range: song ${db(voiceBand(song))}, drums ${db(voiceBand(drums[0]))} dB`
    + `\n  ${groove.runs.map((r) => `${r.role} ${r.bars}`).join(', ')}`);
}
