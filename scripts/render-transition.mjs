// Renders transitions to audio files so they can be compared by ear, and measures them.
//
//   node scripts/render-transition.mjs songA.mp3 songB.mp3 [--out dist/renders] [--intensity 0.6] [--takes 3]
//   node scripts/render-transition.mjs --demo          two synthetic house tracks (no music files needed)
//
// For each pair: `…-recipe.mp3` is the fixed recipe of transitions.js with the timing SONARA had before performance.js
// (started by a 250 ms timer, slow beat lock), `…-take1..n.mp3` are consecutive performances, each knowing the ones
// before it. The signal path mirrors src/audio/engine.js: same filters, looper core, echo, reverb response and beat lock
// maths; the master bus (loudness, limiter, bass enhancer) is left out. Needs ffmpeg. Nothing is played, only written.

import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeTrack } from '../src/analysis/index.js';
import { planTransition } from '../src/engine/transitions.js';
import { createLooperCore } from '../src/audio/looper.js';
import { beatPhaseError, impulseResponse, phaseCorrectionRate, EXP_MIN } from '../src/audio/dsp-curves.js';

const SR = 44100;
const BLOCK = 32; // filter coefficients are updated this often
const BEFORE_S = 8;
const AFTER_S = 8;
const MEDIA_LATENCY_S = 0.03; // an <audio> element needs a moment to start
const DEFAULTS = { gain: 1, eqLow: 0, eqMid: 0, eqHigh: 0, hpf: 20, lpf: 20000, echo: 0, reverb: 0, loop: 0 };
const ALL = { tempo: true, eq: true, fx: true, loops: true, reverb: true };

// --- files ---------------------------------------------------------------------------------------------------

function ffmpeg(args, input) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { input, maxBuffer: 1 << 30, windowsHide: true });
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr || r.error}`);
  return r.stdout;
}

const floats = (buf) => new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + (buf.length & ~3)));

function decode(file) {
  const pcm = floats(ffmpeg(['-i', file, '-f', 'f32le', '-ac', '2', '-ar', String(SR), '-']));
  return deinterleave(pcm);
}

function deinterleave(pcm) {
  const n = pcm.length >> 1;
  const l = new Float32Array(n), r = new Float32Array(n);
  for (let i = 0; i < n; i++) { l[i] = pcm[2 * i]; r[i] = pcm[2 * i + 1]; }
  return [l, r];
}

function interleave([l, r], gain = 1) {
  const pcm = new Float32Array(l.length * 2);
  for (let i = 0; i < l.length; i++) { pcm[2 * i] = l[i] * gain; pcm[2 * i + 1] = r[i] * gain; }
  return Buffer.from(pcm.buffer);
}

const RAW = ['-f', 'f32le', '-ac', '2', '-ar', String(SR), '-i', '-'];
const encode = (file, channels, gain) => ffmpeg([...RAW, '-b:a', '256k', file], interleave(channels, gain));

/** Time-stretch without changing the pitch, as the browser does with preservesPitch. */
const stretch = (channels, rate) => (Math.abs(rate - 1) < 1e-4 ? channels
  : deinterleave(floats(ffmpeg([...RAW, '-af', `atempo=${rate}`, '-f', 'f32le', '-'], interleave(channels)))));

function describeTrack(id, channels) {
  const mono = channels[0].map((x, i) => (x + channels[1][i]) / 2);
  const a = analyzeTrack(mono, SR);
  return {
    id, title: id, duration: mono.length / SR, bpm: a.bpm, key: a.key?.camelot ?? null, energy: a.energy, meter: a.meter?.beats ?? 4,
    estimated: false, mix: a.mix, structure: { beatOffset: a.beatOffset, ...a.structure },
  };
}

// --- automation ------------------------------------------------------------------------------------------------

/** One parameter over time, with the ramp rules of the Web Audio API (see scheduleEvents). */
function lane(events, deck, param) {
  const points = [{ t: 0, v: DEFAULTS[param], ramp: 'set' }];
  for (const e of events) {
    if (e.deck === deck && e.param === param) points.push({ t: e.t, v: e.ramp === 'exp' ? Math.max(EXP_MIN, e.value) : e.value, ramp: e.ramp });
  }
  let k = 0;
  return (t) => { // t never goes back
    while (k + 1 < points.length && points[k + 1].t <= t) k++;
    const a = points[k], b = points[k + 1];
    if (!b || b.ramp === 'set' || b.t <= a.t || t < 0) return a.v;
    const x = (t - a.t) / (b.t - a.t);
    return b.ramp === 'exp' && a.v > 0 && b.v > 0 ? a.v * (b.v / a.v) ** x : a.v + (b.v - a.v) * x;
  };
}

// --- filters (formulas of the Web Audio specification) -----------------------------------------------------------

function coefficients(type, f, { gain = 0, q = 0 }) {
  const w = (2 * Math.PI * Math.min(f, SR / 2 - 1)) / SR, c = Math.cos(w), s = Math.sin(w), A = 10 ** (gain / 40);
  const alphaS = (s / 2) * Math.SQRT2, r = 2 * Math.sqrt(A) * alphaS;
  const alphaDb = s / (2 * 10 ** (q / 20)), alpha = s / (2 * q);
  const raw = {
    lowshelf: () => [A * (A + 1 - (A - 1) * c + r), 2 * A * (A - 1 - (A + 1) * c), A * (A + 1 - (A - 1) * c - r), A + 1 + (A - 1) * c + r, -2 * (A - 1 + (A + 1) * c), A + 1 + (A - 1) * c - r],
    highshelf: () => [A * (A + 1 + (A - 1) * c + r), -2 * A * (A - 1 + (A + 1) * c), A * (A + 1 + (A - 1) * c - r), A + 1 - (A - 1) * c + r, 2 * (A - 1 - (A + 1) * c), A + 1 - (A - 1) * c - r],
    peaking: () => [1 + alpha * A, -2 * c, 1 - alpha * A, 1 + alpha / A, -2 * c, 1 - alpha / A],
    highpass: () => [(1 + c) / 2, -1 - c, (1 + c) / 2, 1 + alphaDb, -2 * c, 1 - alphaDb],
    lowpass: () => [(1 - c) / 2, 1 - c, (1 - c) / 2, 1 + alphaDb, -2 * c, 1 - alphaDb],
    bandpass: () => [alpha, 0, -alpha, 1 + alpha, -2 * c, 1 - alpha],
  }[type]();
  return raw.map((x) => x / raw[3]);
}

class Biquad {
  constructor(type) { this.type = type; this.z = [0, 0, 0, 0]; }
  tune(f, o) {
    const key = `${f}|${o.gain}|${o.q}`;
    if (key !== this.key) { this.key = key; this.k = coefficients(this.type, f, o); }
  }
  run(x, ch) {
    const [b0, b1, b2, , a1, a2] = this.k, z = this.z, i = ch * 2;
    const y = b0 * x + z[i];
    z[i] = b1 * x - a1 * y + z[i + 1];
    z[i + 1] = b2 * x - a2 * y;
    return y;
  }
}

const BUTTERWORTH = 20 * Math.log10(Math.SQRT1_2);

function fft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len, half = len >> 1;
    for (let k = 0; k < half; k++) {
      const c = Math.cos(ang * k), s = Math.sin(ang * k);
      for (let i = k; i < n; i += len) {
        const j = i + half, xr = re[j] * c - im[j] * s, xi = re[j] * s + im[j] * c;
        re[j] = re[i] - xr; im[j] = im[i] - xi; re[i] += xr; im[i] += xi;
      }
    }
  }
}

function convolve(x, ir) {
  let n = 1;
  while (n < x.length + ir.length) n *= 2;
  const ar = new Float64Array(n), ai = new Float64Array(n), br = new Float64Array(n), bi = new Float64Array(n);
  ar.set(x); br.set(ir);
  fft(ar, ai); fft(br, bi);
  for (let i = 0; i < n; i++) { const r = ar[i] * br[i] - ai[i] * bi[i]; ai[i] = ar[i] * bi[i] + ai[i] * br[i]; ar[i] = r; }
  fft(ar, ai, true);
  return Float32Array.from({ length: x.length }, (_, i) => ar[i] / n);
}

// --- rendering ---------------------------------------------------------------------------------------------------

/** One deck's channel strip over the whole render → { out: [L, R], low: RMS per 50 ms below ~150 Hz }. */
function strip(source, events, deck, t0) {
  const n = source[0].length;
  const v = Object.fromEntries(Object.keys(DEFAULTS).map((p) => [p, lane(events, deck, p)]));
  const looper = createLooperCore({ sampleRate: SR });
  const f = { low: new Biquad('lowshelf'), mid: new Biquad('peaking'), high: new Biquad('highshelf'), hpf: new Biquad('highpass'), lpf: new Biquad('lowpass') };
  const meter = new Biquad('lowpass');
  meter.tune(150, { q: BUTTERWORTH });
  const bus = () => [new Float32Array(n), new Float32Array(n)];
  const out = bus(), echo = bus(), reverb = bus();
  const window = Math.round(SR * 0.05), low = new Float32Array(Math.ceil(n / window));
  const loops = new Float32Array(BLOCK), looped = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
  for (let i = 0; i + BLOCK <= n; i += BLOCK) {
    const t = i / SR - t0;
    for (let k = 0; k < BLOCK; k++) loops[k] = v.loop(t + k / SR);
    looper.process(source.map((c) => c.subarray(i, i + BLOCK)), looped, loops, BLOCK);
    f.low.tune(200, { gain: v.eqLow(t) });
    f.mid.tune(1000, { gain: v.eqMid(t), q: 0.7 });
    f.high.tune(3500, { gain: v.eqHigh(t) });
    f.hpf.tune(v.hpf(t), { q: BUTTERWORTH });
    f.lpf.tune(v.lpf(t), { q: BUTTERWORTH });
    const e = v.echo(t), r = v.reverb(t);
    for (let k = 0; k < BLOCK; k++) {
      const g = v.gain(t + k / SR);
      for (let c = 0; c < 2; c++) {
        let x = looped[c][k];
        for (const stage of [f.low, f.mid, f.high, f.hpf, f.lpf]) x = stage.run(x, c);
        x *= g;
        out[c][i + k] = x;
        echo[c][i + k] = x * e;
        reverb[c][i + k] = x * r;
        low[Math.floor((i + k) / window)] += meter.run(x, c) ** 2;
      }
    }
  }
  return { out, echo, reverb, low: low.map((x) => Math.sqrt(x / window / 2)) };
}

function addEcho(mix, sends, seconds) {
  const d = Math.round(seconds * SR);
  for (let c = 0; c < 2; c++) {
    const line = new Float32Array(mix[c].length), tone = new Biquad('bandpass');
    tone.tune(1800, { q: 0.5 });
    for (let i = 0; i < line.length; i++) {
      const wet = i >= d ? tone.run(line[i - d], 0) : 0;
      line[i] = sends.reduce((s, x) => s + x[c][i], 0) + wet * 0.5;
      mix[c][i] += wet;
    }
  }
}

const REVERB = impulseResponse(SR);
function addReverb(mix, sends) {
  const power = REVERB.reduce((s, ch) => s + ch.reduce((x, v) => x + v * v, 0), 0) / (2 * REVERB[0].length);
  const scale = (0.00125 / Math.sqrt(power)) * (44100 / SR); // ConvolverNode.normalize
  for (let c = 0; c < 2; c++) {
    const pre = new Biquad('highpass');
    pre.tune(250, { q: BUTTERWORTH });
    const input = Float32Array.from(mix[c], (_, i) => pre.run(sends.reduce((s, x) => s + x[c][i], 0), 0));
    const wet = convolve(input, REVERB[c]);
    for (let i = 0; i < wet.length; i++) mix[c][i] += wet[i] * scale;
  }
}

/** `late`: seconds after `outStart` at which the plan really starts. */
function render(a, b, plan, { late, catchUp, echoTime }) {
  const start = plan.outStart + late;                       // in A's time
  const from = Math.max(0, start - BEFORE_S);
  const t0 = start - from;                                  // render time of plan time 0
  const length = plan.events.at(-1).t;
  const n = Math.ceil((t0 + length + AFTER_S) * SR / BLOCK) * BLOCK;
  const play = plan.events.find((e) => e.param === 'play').t;

  const srcA = a.pcm.map((c) => { const x = new Float32Array(n); const i = Math.round(from * SR); x.set(c.subarray(i, Math.min(c.length, i + n))); return x; });
  const stop = Math.round((t0 + length) * SR);
  srcA.forEach((c) => c.fill(0, stop));

  // B: stretched to the plan's rate, then read with the beat lock's small corrections on top.
  const stretched = stretch(b.pcm.map((c) => c.subarray(Math.round(plan.inCue * SR))), plan.inRate);
  const srcB = [new Float32Array(n), new Float32Array(n)];
  const begin = Math.round((t0 + play + MEDIA_LATENCY_S) * SR), tick = Math.round(SR * 0.05);
  const matched = Math.abs(b.track.bpm * plan.inRate - a.track.bpm) / a.track.bpm < 0.01;
  const handover = plan.handover ?? play + (length - play) / 2;
  let pos = 0, nudge = 1, atHandover = null;
  for (let i = begin; i < n; i++) {
    if (matched && i < stop && (i - begin) % tick === 0) {
      const error = beatPhaseError(from + i / SR, { bpm: a.track.bpm, offset: a.track.structure.beatOffset },
        plan.inCue + (pos / SR) * plan.inRate, { bpm: b.track.bpm, offset: b.track.structure.beatOffset });
      nudge = phaseCorrectionRate(1, error, Math.abs(error) > 0.04 ? catchUp : undefined);
      if (i / SR - t0 <= handover) atHandover = error;
    }
    const k = Math.floor(pos), x = pos - k;
    if (k + 1 >= stretched[0].length) break;
    for (let c = 0; c < 2; c++) srcB[c][i] = stretched[c][k] * (1 - x) + stretched[c][k + 1] * x;
    pos += nudge;
  }

  const A = strip(srcA, plan.events, 'out', t0), B = strip(srcB, plan.events, 'in', t0);
  const mix = A.out.map((c, ch) => c.map((x, i) => x + B.out[ch][i]));
  addEcho(mix, [A.echo, B.echo], echoTime);
  addReverb(mix, [A.reverb, B.reverb]);
  return { mix, measures: measure(mix, A, B, { t0, length, atHandover }) };
}

const db = (x) => 20 * Math.log10(Math.max(1e-6, x));

function measure(mix, A, B, { t0, length, atHandover }) {
  const peak = (low) => [...low].sort((x, y) => y - x)[Math.floor(low.length * 0.1)];
  const la = peak(A.low) / 3, lb = peak(B.low) / 3;                // "this deck's bass is clearly there"
  let clash = 0;
  for (let i = 0; i < A.low.length; i++) if (A.low[i] > la && B.low[i] > lb) clash += 0.05;
  const loud = (t, seconds) => { // RMS in dB
    let s = 0, k = 0;
    for (let i = Math.max(0, Math.round(t * SR)); i < Math.min(mix[0].length, (t + seconds) * SR); i++) { s += mix[0][i] ** 2 + mix[1][i] ** 2; k += 2; }
    return db(Math.sqrt(s / Math.max(1, k)));
  };
  const around = (loud(0, t0) + loud(t0 + length, AFTER_S)) / 2;
  let min = Infinity, max = -Infinity;
  for (let t = t0; t < t0 + length; t += 0.25) { const l = loud(t, 1.5) - around; min = Math.min(min, l); max = Math.max(max, l); }
  return {
    beatError: atHandover === null ? null : Math.round(Math.abs(atHandover) * 1000) / 1000,
    bassClash: Math.round(clash * 10) / 10, quietest: Math.round(min * 10) / 10, loudest: Math.round(max * 10) / 10,
  };
}

// --- demo material -------------------------------------------------------------------------------------------------

/** A plain house track: 8 bars of drums, body with bass and chords, 4 bars of drums at the end. */
function house({ bpm, bass, chord, swing = 0, bars = 48 }) {
  const beat = 60 / bpm, n = Math.round((bars * 4 * beat + 0.5) * SR), x = new Float32Array(n);
  let seed = bpm * 1000;
  const noise = () => { seed = (seed * 16807) % 2147483647; return seed / 1073741823.5 - 1; };
  const add = (t, seconds, f) => { const i0 = Math.round(t * SR); for (let i = 0; i < seconds * SR && i0 + i < n; i++) x[i0 + i] += f(i / SR); };
  for (let b = 0; b < bars * 4; b++) {
    const t = 0.1 + b * beat, bar = Math.floor(b / 4), body = bar >= 8 && bar < bars - 4;
    add(t, 0.28, (s) => 0.8 * Math.exp(-s * 13) * Math.sin(2 * Math.PI * (48 * s + 3.2 * (1 - Math.exp(-s * 38)))));
    if (b % 2) add(t, 0.15, (s) => 0.22 * Math.exp(-s * 28) * noise());
    let last = 0;
    add(t + beat / 2, 0.06, (s) => { const w = noise(), h = w - last; last = w; return 0.12 * Math.exp(-s * 60) * h; });
    if (!body) continue;
    const root = bass[bar % bass.length];
    for (const o of [0.5, 0.75 + swing]) add(t + o * beat, beat * 0.24, (s) => 0.3 * Math.min(1, s * 200) * Math.exp(-s * 5) * Math.sin(2 * Math.PI * root * s + 0.8 * Math.sin(2 * Math.PI * root * s)));
    if (b % 4 === 0 || b % 4 === 2) for (const r of chord) add(t + beat * 0.5, beat * 0.8, (s) => 0.06 * Math.min(1, s * 100) * Math.exp(-s * 3) * (((s * root * 4 * r) % 1) * 2 - 1));
  }
  return [x, x.slice()];
}

// --- command line ----------------------------------------------------------------------------------------------------

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: { out: { type: 'string', default: 'dist/renders' }, intensity: { type: 'string', default: '0.6' }, takes: { type: 'string', default: '3' }, demo: { type: 'boolean' } },
});
if (!o.demo && positionals.length !== 2) {
  console.error('usage: node scripts/render-transition.mjs <songA> <songB> | --demo   [--out dir] [--intensity 0..1] [--takes n]');
  process.exit(1);
}
const load = (pcm, name) => ({ pcm, track: describeTrack(name, pcm) });
const slug = (f) => path.parse(f).name.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 32);
const [a, b] = o.demo
  ? [load(house({ bpm: 124, bass: [55, 55, 65.4, 49], chord: [1, 1.2, 1.5] }), 'demo-a'), load(house({ bpm: 126, bass: [55, 73.4, 65.4, 65.4], chord: [1, 1.25, 1.5], swing: 0.04 }), 'demo-b')]
  : positionals.map((f) => load(decode(f), slug(f)));
mkdirSync(o.out, { recursive: true });
for (const { track: t } of [a, b]) {
  console.log(`${t.title}: ${t.bpm} BPM, ${t.key}, energy ${t.energy}, body ${t.structure.introEnd}–${t.structure.outroStart} of ${t.duration.toFixed(1)} s`);
}

const options = { capabilities: ALL, intensity: Number(o.intensity) };
const results = [];
const write = (name, plan, how) => {
  const { mix, measures } = render(a, b, plan, how);
  const peak = mix.reduce((m, c) => c.reduce((x, v) => Math.max(x, Math.abs(v)), m), 0);
  const file = path.join(o.out, `${slug(a.track.id)}--${slug(b.track.id)}-${name}.mp3`);
  encode(file, mix, peak > 0.97 ? 0.97 / peak : 1);
  results.push({ name, ...measures });
  console.log(`\n${file}\n  ${plan.style}: ${plan.reason ?? ''}\n  starts ${plan.outStart.toFixed(1)} s, new track from ${plan.inCue.toFixed(1)} s, ${plan.duration.toFixed(1)} s long`);
};
// Before: the 250 ms timer plus 50 ms of scheduling lead start it 50–300 ms late; the average is used here.
write('recipe', planTransition(a.track, b.track, options), { late: 0.175, echoTime: 0.375 });
const memory = [];
for (let i = 0; i < Number(o.takes); i++) {
  const plan = planTransition(a.track, b.track, { ...options, perform: { memory, seed: i } });
  if (!plan.moves) { console.log('\nNo performance possible for this pair: the recipe is used.'); break; }
  write(`take${i + 1}`, plan, { late: 0, catchUp: { gain: 0.2, maxNudge: 0.02 }, echoTime: plan.echoTime });
  memory.unshift(plan.moves);
}
console.log('\nbeatError: beats apart at the handover · bassClash: seconds with both bass lines · quietest/loudest: dB against the music around the mix');
console.table(results);
