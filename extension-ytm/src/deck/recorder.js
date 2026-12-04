// Recording from the deck's pre-fader tap, and the 2x pre-listen capture (inside the embed iframe).
//
// Timing: the recording must line up with the deck's media clock (video.currentTime), because the beat grid
// found in it is later compared with currentTime during playback. Each audio callback reads currentTime; the
// media time of the first recorded frame is the minimum over callbacks of (currentTime − frames so far ×
// rate / sampleRate) (main-thread dispatch only ever delays a callback). A stall or seek (currentTime not
// advancing with the frames) ends a run; runs are placed on one media-time axis when assembled.

import { codedError } from '../shared/protocol.js';

// ---------------------------------------------------------------------------------------------------------
// Streaming decimation (windowed-sinc low-pass, pure)

const firCache = new Map();

/** Blackman-windowed sinc low-pass for decimation by `factor` (cut a little below the new Nyquist). */
export function decimationFir(factor) {
  if (firCache.has(factor)) return firCache.get(factor);
  const half = 8 * factor;
  const taps = 2 * half + 1;
  const cutoff = 0.45 / factor;
  const h = new Float32Array(taps);
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const m = i - half;
    const sinc = m === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * m) / (Math.PI * m);
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (taps - 1));
    h[i] = sinc * w;
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  const fir = { h, half, taps };
  firCache.set(factor, fir);
  return fir;
}

/** Fresh state for decimateInto. */
export function decimatorState(factor) {
  const { taps } = decimationFir(factor);
  return { factor, history: new Float32Array(taps - 1), index: 0 };
}

/**
 * Decimate one block by an integer `factor`, carrying filter history and phase across blocks in `state`,
 * so a stream decimated block by block equals the whole signal decimated at once. Output sample j stands
 * for input sample j × factor − half (the FIR's group delay). factor 1 returns a copy.
 */
export function decimateInto(input, factor, state) {
  const f = Math.max(1, Math.floor(factor));
  if (f === 1) return Float32Array.from(input);
  const { h, taps } = decimationFir(f);
  const st = state && state.factor === f ? state : decimatorState(f);
  const hist = st.history; // last taps-1 input samples
  const n = input.length;
  const firstOut = (f - (st.index % f)) % f; // offset in this block of the first input index divisible by f
  const count = firstOut < n ? Math.floor((n - 1 - firstOut) / f) + 1 : 0;
  const out = new Float32Array(count);
  const hl = taps - 1;
  for (let o = 0; o < count; o++) {
    const i = firstOut + o * f; // block index of the newest sample in the window
    let acc = 0;
    for (let k = 0; k < taps; k++) {
      const p = i - k;
      acc += h[k] * (p >= 0 ? input[p] : hist[hl + p]);
    }
    out[o] = acc;
  }
  // Keep the newest taps-1 samples as history.
  if (n >= hl) {
    hist.set(input.subarray(n - hl));
  } else {
    hist.copyWithin(0, n);
    hist.set(input, hl - n);
  }
  st.index += n;
  if (state && state !== st) Object.assign(state, st);
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Recorder

const SKIP_CHUNKS = 2; // drop the first callbacks of a run: they may straddle the start of playback

/**
 * @param graph  DeckGraph (onAudioProcess, context.sampleRate)
 * @param opts   factor (decimation), getMediaTime() → video.currentTime, getRate() → playbackRate,
 *               isPlaying() → true while the media really plays (not paused, buffering or in an ad)
 */
export function createRecorder(graph, { factor = 2, getMediaTime, getRate = () => 1, isPlaying = () => true } = {}) {
  const runs = [];
  let run = null;
  let off = null;
  let totalFrames = 0;

  function endRun() {
    if (run && run.chunks.length) runs.push(run);
    run = null;
  }

  function onChunk(input, _playbackTime, sampleRate) {
    const sr = sampleRate || graph.context?.sampleRate || 48000;
    const c = Number(getMediaTime?.());
    const rate = Number(getRate?.()) || 1;
    if (!isPlaying() || !Number.isFinite(c)) {
      endRun();
      return;
    }
    const frames = input.length;
    if (!run) {
      run = { chunks: [], frames: 0, m0: Infinity, rate, sr, skip: SKIP_CHUNKS, lastC: c, firstC: null, firstN: 0, state: decimatorState(factor), outLen: 0 };
    }
    const expected = (frames * rate) / sr;
    const advanced = c - run.lastC;
    run.lastC = c;
    if (run.skip > 0) {
      run.skip--;
      return;
    }
    if (Math.abs(advanced - expected) > 0.25 * expected + 0.05 || Math.abs(rate - run.rate) > 0.01) {
      // Seek, stall or rate change: this chunk can't be trusted to be continuous media.
      endRun();
      run = { chunks: [], frames: 0, m0: Infinity, rate, sr, skip: SKIP_CHUNKS - 1, lastC: c, firstC: null, firstN: 0, state: decimatorState(factor), outLen: 0 };
      return;
    }
    const out = decimateInto(input, factor, run.state);
    run.chunks.push(out);
    run.outLen += out.length;
    run.frames += frames;
    totalFrames += frames;
    const cand = c - (run.frames * rate) / sr; // media time of the run's first frame, + dispatch delay
    if (cand < run.m0) run.m0 = cand;
    if (run.firstC === null) {
      run.firstC = c;
      run.firstN = run.frames;
    }
    run.lastFrames = run.frames;
    run.lastMedia = c;
  }

  return {
    start() {
      if (off) return;
      off = graph.onAudioProcess(onChunk);
    },
    /** Stop and assemble: { samples, rate (record rate), speed (media s per real s), start (media s of samples[0]), runs } */
    stop() {
      if (off) off();
      off = null;
      endRun();
      return assembleRuns(runs.splice(0), factor);
    },
    frames: () => totalFrames,
    runs: () => runs.length + (run ? 1 : 0),
  };
}

/**
 * Put the runs on one media-time axis. Returns { samples, rate, speed, start, runs } where samples[i] is at
 * media time start + i × speed / rate. Gaps between runs are silence; overlaps keep the earlier run.
 */
export function assembleRuns(runs, factor = 2) {
  const valid = runs.filter((r) => r.chunks.length && Number.isFinite(r.m0));
  if (!valid.length) return { samples: new Float32Array(0), rate: 0, speed: 1, start: 0, runs: 0 };
  const { half } = factor > 1 ? decimationFir(factor) : { half: 0 };
  const sr = valid[0].sr;
  const rate = sr / factor;
  // Nominal speed, refined by the longest run's measured media advance when it is long enough.
  let speed = valid[0].rate;
  const longest = valid.reduce((a, b) => (b.frames > a.frames ? b : a));
  const realSec = (longest.lastFrames - longest.firstN) / sr;
  if (realSec >= 10) {
    const measured = (longest.lastMedia - longest.firstC) / realSec;
    if (Math.abs(measured / longest.rate - 1) < 0.02) speed = measured;
  }
  const mediaPerSample = speed / rate; // media seconds per decimated sample
  for (const r of valid) r.start = r.m0 - (half * r.rate) / sr; // FIR group delay
  valid.sort((a, b) => a.start - b.start);
  const start = valid[0].start;
  const last = valid[valid.length - 1];
  const total = Math.max(...valid.map((r) => Math.round((r.start - start) / mediaPerSample) + r.outLen), Math.round((last.start - start) / mediaPerSample) + last.outLen);
  const samples = new Float32Array(total);
  let written = 0;
  for (const r of valid) {
    let pos = Math.max(written, Math.round((r.start - start) / mediaPerSample));
    let skip = pos - Math.round((r.start - start) / mediaPerSample);
    for (const ch of r.chunks) {
      if (skip >= ch.length) {
        skip -= ch.length;
        continue;
      }
      const part = skip > 0 ? ch.subarray(skip) : ch;
      skip = 0;
      samples.set(part.subarray(0, Math.max(0, total - pos)), pos);
      pos += part.length;
    }
    written = Math.max(written, pos);
  }
  return { samples, rate, speed, start: Math.max(0, start), runs: valid.length };
}

// ---------------------------------------------------------------------------------------------------------
// Pre-listen

const POLL_MS = 250;
const STALL_MS = 20000;
const END_MARGIN = 0.45; // media seconds before the end at which the capture stops (the agent pauses at −0.25)

/**
 * Play `videoId` at 2x on this (idle, silent) deck and record it.
 * ops (supplied by the agent, which owns the player):
 *   load(videoId) → Promise   resolves once the content (not an ad) is playing
 *   seek(sec) → Promise       resolves once playing again at the new position
 *   setPlayback(rate, preservesPitch), pause(), isAd() → boolean
 * Returns { segments: [{ start (track s), samples, sampleRate (per TRACK second) }], duration }.
 *
 * Rate bookkeeping: at 2x without pitch correction, one real second of recording holds two seconds of the
 * track, so the recording is the original track at HALF the context rate (48 kHz context → 24 kHz track-time
 * rate). sampleRate = recordRate / speed. That is already close to the 22 kHz analyzeTrack works at, so no
 * decimation is needed (factor 1).
 */
export async function prelisten({ video, graph, videoId, mode = 'full', head = 45, tail = 75, onProgress = () => {}, signal, isCurrent = () => true, ops, timers = globalThis, factor = 1 }) {
  if (!graph || graph.nofx) throw codedError('Pre-listen needs the audio graph (no-FX mode has no tap)', 'NO_TAP');
  if (!ops?.load) throw new Error('prelisten: ops.load is required');
  const checkAbort = () => {
    if (signal?.aborted) throw codedError('Pre-listen aborted', 'ABORTED');
  };
  const isPlaying = () => !video.paused && !video.seeking && (video.readyState ?? 4) >= 3 && !ops.isAd?.();
  const segments = [];
  graph.resetMix();
  ops.setPlayback?.(2, false);
  try {
    checkAbort();
    await ops.load(videoId);
    checkAbort();
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    if (!duration) throw codedError('The video has no duration', 'MEDIA');
    const partial = mode === 'partial' && duration > head + tail + 5;
    // 'tail': only the last `tail` seconds (used for the track that is already playing: only its outro matters).
    const tailOnly = mode === 'tail' && duration > tail + 5;
    const plan = tailOnly
      ? [{ from: duration - tail, to: duration - END_MARGIN, weight: 1 }]
      : partial
        ? [{ from: 0, to: head, weight: head / (head + tail) }, { from: duration - tail, to: duration - END_MARGIN, weight: tail / (head + tail) }]
        : [{ from: 0, to: duration - END_MARGIN, weight: 1 }];
    let done = 0;
    for (const part of plan) {
      if (part.from > 0) {
        await ops.seek(part.from);
        checkAbort();
      }
      const rec = createRecorder(graph, { factor, getMediaTime: () => video.currentTime, getRate: () => video.playbackRate, isPlaying });
      rec.start();
      try {
        await waitForPosition({ video, graph, target: part.to, signal, timers, onProgress: (x) => onProgress(Math.min(1, done + part.weight * x)), from: part.from, ended: () => video.ended || (video.paused && video.currentTime >= part.to - 0.6) });
      } finally {
        const res = rec.stop();
        if (res.samples.length) segments.push({ start: res.start, samples: res.samples, sampleRate: res.rate / res.speed });
      }
      done += part.weight;
    }
    onProgress(1);
    return { segments, duration };
  } finally {
    // A superseded (aborted) run must not touch the deck: whatever replaced it owns the player and the fader
    // now, and the abort already restored the deck.
    if (!signal?.aborted && isCurrent()) {
      try {
        ops.setPlayback?.(1, true);
        ops.pause?.();
      } catch {
        /* the frame may be going away */
      }
      graph.resetMix();
    }
  }
}

/** Resolve when currentTime ≥ target (or the media ended); reject on abort or a 20 s stall. */
function waitForPosition({ video, graph, target, signal, timers, onProgress, from = 0, ended }) {
  return new Promise((resolve, reject) => {
    let lastT = video.currentTime;
    let lastMove = Date.now();
    let finished = false;
    const finish = (fn) => {
      if (finished) return;
      finished = true;
      timers.clearInterval(timer);
      offAudio?.();
      signal?.removeEventListener?.('abort', onAbort);
      fn();
    };
    const check = () => {
      if (finished) return;
      const t = video.currentTime;
      if (t !== lastT) {
        lastT = t;
        lastMove = Date.now();
      }
      const span = Math.max(1e-3, target - from);
      onProgress(Math.max(0, Math.min(1, (t - from) / span)));
      if (t >= target || ended()) return finish(resolve);
      if (Date.now() - lastMove > STALL_MS) finish(() => reject(codedError('Playback stalled during pre-listen', 'STALLED')));
    };
    const onAbort = () => finish(() => reject(codedError('Pre-listen aborted', 'ABORTED')));
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const timer = timers.setInterval(check, POLL_MS);
    // The audio callback keeps running in hidden tabs, where timers slow to 1 Hz.
    let n = 0;
    const offAudio = graph.onAudioProcess(() => {
      if (++n % 2 === 0) check();
    });
    check();
  });
}
