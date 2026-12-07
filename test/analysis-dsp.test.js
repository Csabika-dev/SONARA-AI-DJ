// Low-level DSP kernels (src/analysis/dsp.js, loudness.js) against straightforward reference implementations:
// the optimised loops (fused FFT passes, folded FIR, step-wise loudness) must give the same numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FFT, getFFT, decimate, stft } from '../src/analysis/dsp.js';
import { integratedLoudness } from '../src/analysis/loudness.js';
import { rng } from './analysis-synth.js';

function dft(xr, xi) {
  const n = xr.length, re = new Float64Array(n), im = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    let r = 0, m = 0;
    for (let i = 0; i < n; i++) {
      const a = (-2 * Math.PI * k * i) / n, c = Math.cos(a), s = Math.sin(a);
      r += xr[i] * c - xi[i] * s; m += xr[i] * s + xi[i] * c;
    }
    re[k] = r; im[k] = m;
  }
  return { re, im };
}

test('FFT matches a direct DFT for every size (even and odd number of passes, complex input)', () => {
  const r = rng(42);
  for (let n = 2; n <= 512; n *= 2) {
    const re = Float64Array.from({ length: n }, () => r() * 2 - 1), im = Float64Array.from({ length: n }, () => r() * 2 - 1);
    const ref = dft(re, im);
    new FFT(n).forward(re, im);
    for (let k = 0; k < n; k++) {
      assert.ok(Math.abs(re[k] - ref.re[k]) < 1e-9 && Math.abs(im[k] - ref.im[k]) < 1e-9, `n=${n} bin ${k}`);
    }
  }
});

test('getFFT caches one plan per size', () => {
  assert.equal(getFFT(1024), getFFT(1024));
  assert.notEqual(getFFT(1024), getFFT(2048));
});

test('stft: a full-scale sine reads ~1 at its bin in every frame, including the zero-padded last frame', () => {
  const n = 256, hop = 128, len = n * 8 + 77, bin = 16;
  const x = Float32Array.from({ length: len }, (_, i) => Math.sin((2 * Math.PI * bin * i) / n));
  const peaks = [];
  const frames = stft(x, n, hop, (t, mag) => { peaks[t] = mag[bin]; });
  assert.equal(frames, Math.floor((len - n) / hop) + 1);
  assert.equal(peaks.length, frames);
  for (const p of peaks) assert.ok(Math.abs(p - 1) < 1e-3, `peak ${p}`);
});

/** Direct-form FIR decimation as originally written (every tap multiplied separately). */
function decimateRef(x, factor) {
  const half = 8 * factor, taps = 2 * half + 1, cutoff = 0.45 / factor;
  const h = new Float32Array(taps);
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const m = i - half;
    const sinc = m === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * m) / (Math.PI * m);
    const win = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (taps - 1));
    h[i] = sinc * win; sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  const y = new Float32Array(Math.floor(x.length / factor));
  for (let o = 0; o < y.length; o++) {
    let acc = 0;
    for (let i = 0; i < taps; i++) { const j = o * factor - half + i; if (j >= 0 && j < x.length) acc += h[i] * x[j]; }
    y[o] = acc;
  }
  return y;
}

test('decimate (folded symmetric FIR) matches the direct-form filter', () => {
  const r = rng(9);
  const x = Float32Array.from({ length: 20000 }, (_, i) => 0.5 * Math.sin(i * 0.031) + 0.3 * (r() * 2 - 1));
  for (const f of [2, 3, 4, 8]) {
    const a = decimate(x, f), b = decimateRef(x, f);
    assert.equal(a.length, b.length);
    let md = 0;
    for (let i = 0; i < a.length; i++) md = Math.max(md, Math.abs(a[i] - b[i]));
    assert.ok(md < 1e-6, `factor ${f}: max diff ${md}`);
  }
  assert.equal(decimate(x, 1), x);
});

test('integratedLoudness: a -20 dBFS 1 kHz sine reads about -20 LUFS (K-weighting is ~0 dB at 1 kHz), at any rate', () => {
  for (const sr of [22050, 44100, 48000]) {
    const amp = 10 ** (-20 / 20) * Math.SQRT2; // RMS -20 dBFS
    const x = Float32Array.from({ length: sr * 5 + 123 }, (_, i) => amp * Math.sin((2 * Math.PI * 1000 * i) / sr));
    const l = integratedLoudness(x, sr);
    assert.ok(Math.abs(l - -20) < 0.2, `${sr}: ${l}`);
  }
});

test('integratedLoudness: gating drops silence, clips shorter than a block still measure', () => {
  const sr = 22050, amp = 0.1 * Math.SQRT2;
  const tone = (n) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * 1000 * i) / sr));
  const x = new Float32Array(sr * 10);
  x.set(tone(sr * 4), 0);                       // 4 s of tone, then 6 s of silence
  const gated = integratedLoudness(x, sr), plain = integratedLoudness(tone(sr * 4), sr);
  assert.ok(Math.abs(gated - plain) < 0.3, `${gated} vs ${plain}`);
  const short = integratedLoudness(tone(Math.round(sr * 0.2)), sr);
  assert.ok(short > -25 && short < -15, `short clip ${short}`);
  assert.equal(integratedLoudness(new Float32Array(sr), sr), -100);
});
