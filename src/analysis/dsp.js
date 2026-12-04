// Low-level DSP helpers shared by the analysis modules: radix-2 FFT, windows, decimation and small statistics.
// Pure JavaScript, no DOM/Node APIs: runs in a Web Worker and in Node.

const fftCache = new Map();

/**
 * Iterative in-place radix-2 complex FFT of size n (power of two).
 * Twiddle factors and the bit-reversal permutation are precomputed once per size and cached.
 */
export class FFT {
  constructor(n) {
    if (n < 2 || (n & (n - 1)) !== 0) throw new Error(`FFT size must be a power of two, got ${n}`);
    this.n = n;
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = -Math.sin((2 * Math.PI * i) / n);
    }
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
  }

  /** Forward transform of (re, im) in place. */
  forward(re, im) {
    const n = this.n, rev = this.rev, cs = this.cos, sn = this.sin;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    // Butterflies: combine pairs of half-size DFTs, doubling the size each pass.
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = start + j, b = a + half;
          const wr = cs[k], wi = sn[k];
          const xr = re[b] * wr - im[b] * wi;
          const xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  }
}

/** Cached FFT instance for size n. */
export function getFFT(n) {
  let f = fftCache.get(n);
  if (!f) { f = new FFT(n); fftCache.set(n, f); }
  return f;
}

export function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

const hannCache = new Map();
/** Periodic Hann window (good spectral leakage behaviour for STFT). */
export function hann(n) {
  let w = hannCache.get(n);
  if (!w) {
    w = new Float32Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    hannCache.set(n, w);
  }
  return w;
}

/**
 * Short-time magnitude spectra, delivered frame by frame to `onFrame(t, mag)`.
 * Two real frames are packed into one complex FFT (frame A in re, frame B in im) and separated using
 * conjugate symmetry, which halves the FFT cost. `mag` has n/2+1 bins, scaled so a full-scale sine ≈ 1.
 */
export function stft(x, n, hop, onFrame) {
  const frames = Math.max(1, Math.floor((x.length - n) / hop) + 1);
  const fft = getFFT(n), w = hann(n);
  const re = new Float64Array(n), im = new Float64Array(n);
  const magA = new Float32Array(n / 2 + 1), magB = new Float32Array(n / 2 + 1);
  const scale = 4 / n; // Hann coherent gain 0.5, one-sided spectrum x2
  for (let t = 0; t < frames; t += 2) {
    const oa = t * hop, ob = (t + 1) * hop, hasB = t + 1 < frames;
    for (let i = 0; i < n; i++) {
      const ia = oa + i, ib = ob + i;
      re[i] = ia < x.length ? x[ia] * w[i] : 0;
      im[i] = hasB && ib < x.length ? x[ib] * w[i] : 0;
    }
    fft.forward(re, im);
    for (let k = 0; k <= n / 2; k++) {
      const nk = (n - k) & (n - 1);
      // A[k] = (Z[k] + conj Z[n-k]) / 2 ; B[k] = (Z[k] - conj Z[n-k]) / 2i
      const ar = (re[k] + re[nk]) * 0.5, ai = (im[k] - im[nk]) * 0.5;
      const br = (im[k] + im[nk]) * 0.5, bi = (re[nk] - re[k]) * 0.5;
      magA[k] = Math.sqrt(ar * ar + ai * ai) * scale;
      magB[k] = Math.sqrt(br * br + bi * bi) * scale;
    }
    onFrame(t, magA);
    if (hasB) onFrame(t + 1, magB);
  }
  return frames;
}

/**
 * Integer-factor decimation with a windowed-sinc low-pass FIR (anti-aliasing), evaluated only at the
 * output samples so the cost is (length / factor) * taps.
 */
export function decimate(x, factor) {
  factor = Math.max(1, Math.floor(factor));
  if (factor === 1) return x;
  const half = 8 * factor, taps = 2 * half + 1;
  const cutoff = 0.45 / factor; // normalised to input rate, a bit below the new Nyquist
  const h = new Float32Array(taps);
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const m = i - half;
    const sinc = m === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * m) / (Math.PI * m);
    const win = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (taps - 1)); // Blackman
    h[i] = sinc * win;
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  const outLen = Math.floor(x.length / factor);
  const y = new Float32Array(outLen);
  const len = x.length;
  for (let o = 0; o < outLen; o++) {
    const c = o * factor;
    let acc = 0;
    if (c - half >= 0 && c + half < len) {
      for (let i = 0, j = c - half; i < taps; i++, j++) acc += h[i] * x[j];
    } else {
      for (let i = 0; i < taps; i++) {
        const j = c - half + i;
        if (j >= 0 && j < len) acc += h[i] * x[j];
      }
    }
    y[o] = acc;
  }
  return y;
}

/** Linear interpolation into an array at a fractional index (0 outside). */
export function interp(a, pos) {
  if (pos < 0 || pos > a.length - 1) return 0;
  const i = Math.floor(pos), f = pos - i;
  return f === 0 || i + 1 >= a.length ? a[i] : a[i] + f * (a[i + 1] - a[i]);
}

/** Centred moving average with window `w` samples (prefix sums, O(n)). */
export function movingAverage(a, w) {
  const n = a.length, out = new Float32Array(n);
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + a[i];
  const h = Math.max(0, Math.floor(w / 2));
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - h), hi = Math.min(n, i + h + 1);
    out[i] = (prefix[hi] - prefix[lo]) / (hi - lo);
  }
  return out;
}

export const clamp = (v, lo = 0, hi = 1) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo);

export function mean(a, from = 0, to = a.length) {
  if (to <= from) return 0;
  let s = 0;
  for (let i = from; i < to; i++) s += a[i];
  return s / (to - from);
}

/** p-th percentile (0..1) of an array-like (copies, does not mutate). */
export function percentile(a, p) {
  if (!a.length) return 0;
  const s = Float64Array.from(a).sort();
  const pos = clamp(p) * (s.length - 1);
  const i = Math.floor(pos), f = pos - i;
  return i + 1 < s.length ? s[i] + f * (s[i + 1] - s[i]) : s[i];
}

/** Power ratio -> dB with a floor so silence stays finite. */
export const powerDb = (p, floor = -100) => (p > 1e-30 ? Math.max(floor, 10 * Math.log10(p)) : floor);
/** Amplitude -> dB with a floor. */
export const ampDb = (a, floor = -100) => (a > 1e-15 ? Math.max(floor, 20 * Math.log10(a)) : floor);

/** Round to a number of decimals. */
export const round = (v, d = 3) => { const m = 10 ** d; return Math.round(v * m) / m; };
