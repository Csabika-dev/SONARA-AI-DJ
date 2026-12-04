// Per-deck audio graph, inside the embed iframe (one AudioContext per deck).
//
// video ─► source ─► trim ─┬─► stage (−6 dB) ─► eqLow ─► eqMid ─► eqHigh ─► hpf ─► lpf ─► fader ─┬─► post
//                          └─► tap (pre-fader) ─► level analyser / ScriptProcessor(4096,1,1) ─► zero ─► destination
//                                                                     echoSend (post-fader) ◄──┘
//                                                   delay (¾ beat, fb 0.45, LP 3 kHz in loop) ─► post
// post ─► toneBass ─► toneMid ─► toneTreble ─► bass enhancer (sub shelf ∥ saturated LP band) ─► punch
//      ─► fx filter (LP+HP) ─► width (M/S) ─► compressor ─► dry + reverb send + delay send ─► headroom
//      ─► loudness (auto gain) ─► volume ─► limiter (−7 dB) ─► clipper (±0.5 = −6 dBFS) ─► out analyser ─► destination
//
// Gain staging: each deck is hard-limited at −6 dBFS, so the two decks summed by the OS mixer stay ≤ 0 dBFS.
// The −6 dB stage keeps normal YouTube masters out of the limiter; the tap is pre-stage so recordings and
// loudness readings see the track's real level.

import {
  clamp, dbToGain, softClipCurve, saturationCurve, impulseResponse, msWidthGains, smoothDb, loudnessGainStep,
  loudnessRange, compressorParams, filterFromAmount, delayParams, reverbWet, widthFromAmount, bassEnhancerGains,
  towardZero,
} from '../../../src/audio/dsp-curves.js';
import { clampSettings, headroomDb, defaultSound } from '../../../src/audio/profiles.js';

export const MIX_NEUTRAL = Object.freeze({ gain: 0, eqLow: 0, eqMid: 0, eqHigh: 0, hpf: 20, lpf: 20000, echo: 0, bassPunch: 0, trim: 1 });
export const PARAM_NAMES = Object.freeze(Object.keys(MIX_NEUTRAL));
const SMOOTH = 0.03;
const STAGE_DB = -6;
const CEILING = 0.5; // −6 dBFS
const CLIP_RANGE = 4;
const ECHO_FEEDBACK = 0.45;

const graphs = new WeakMap(); // video → DeckGraph (createMediaElementSource may run only once per element)

function biquad(ctx, type, frequency, { Q = 0.707, gain = 0 } = {}) {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = frequency;
  f.Q.value = Q;
  f.gain.value = gain;
  return f;
}

function gainNode(ctx, value = 1) {
  const g = ctx.createGain();
  g.gain.value = value;
  return g;
}

function chain(...nodes) {
  for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]);
  return nodes;
}

function smoothSet(ctx, param, value) {
  if (typeof param.setTargetAtTime === 'function') param.setTargetAtTime(value, ctx.currentTime, SMOOTH);
  else param.value = value;
}

/** Clipper curve whose output never exceeds ±CEILING (identity below 0.9 × CEILING). */
export function ceilingCurve(samples = 4096) {
  return softClipCurve(samples, { knee: 0.9, range: CLIP_RANGE });
}

function rmsOf(analyser, buf) {
  analyser.getFloatTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  return Math.sqrt(sum / buf.length);
}

/**
 * Build (once per <video>) the deck's graph. `context` may be injected (tests, or a shared context).
 * Returns the same DeckGraph for the same element.
 */
export function createDeckGraph(video, { context, AudioContextImpl = globalThis.AudioContext || globalThis.webkitAudioContext } = {}) {
  const existing = graphs.get(video);
  if (existing && !existing.disposed) return existing;
  const ctx = context ?? new AudioContextImpl({ latencyHint: 'playback' });

  const source = ctx.createMediaElementSource(video);
  const trim = gainNode(ctx, 1);
  const stage = gainNode(ctx, dbToGain(STAGE_DB));
  const eqLow = biquad(ctx, 'lowshelf', 200);
  const eqMid = biquad(ctx, 'peaking', 1000, { Q: 0.7 });
  const eqHigh = biquad(ctx, 'highshelf', 3500);
  const hpf = biquad(ctx, 'highpass', 20);
  const lpf = biquad(ctx, 'lowpass', 20000);
  const fader = gainNode(ctx, 0);
  const post = gainNode(ctx, 1);
  chain(source, trim, stage, eqLow, eqMid, eqHigh, hpf, lpf, fader, post);

  // Echo (DJ echo out): post-fader send so the tail rings on after the fader closes.
  const echoSend = gainNode(ctx, 0);
  const echoDelay = ctx.createDelay(4);
  echoDelay.delayTime.value = 0.375;
  const echoFeedback = gainNode(ctx, ECHO_FEEDBACK);
  const echoTone = biquad(ctx, 'lowpass', 3000);
  const echoReturn = gainNode(ctx, 1);
  chain(fader, echoSend, echoDelay, echoTone, echoFeedback, echoDelay);
  chain(echoTone, echoReturn, post);

  // Tap: pre-stage, pre-fader, mono, feeds the recorder, heartbeat, level meter and silent-graph check.
  const tap = gainNode(ctx, 1);
  const level = ctx.createAnalyser();
  level.fftSize = 2048;
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  processor.channelCount = 1;
  processor.channelCountMode = 'explicit';
  processor.channelInterpretation = 'speakers';
  const zero = gainNode(ctx, 0);
  chain(trim, tap, processor, zero, ctx.destination);
  tap.connect(level);

  // User sound (identical on both decks).
  const toneBass = biquad(ctx, 'lowshelf', 120);
  const toneMid = biquad(ctx, 'peaking', 1000, { Q: 0.7 });
  const toneTreble = biquad(ctx, 'highshelf', 6000);
  const enhIn = gainNode(ctx);
  const enhOut = gainNode(ctx);
  const sub = biquad(ctx, 'lowshelf', 50);
  chain(enhIn, sub, enhOut);
  const lp1 = biquad(ctx, 'lowpass', 120);
  const lp2 = biquad(ctx, 'lowpass', 120);
  const drive = gainNode(ctx, 2);
  const shaper = ctx.createWaveShaper();
  shaper.curve = saturationCurve(2048, 2.5);
  shaper.oversample = '4x';
  const harmonicsHp = biquad(ctx, 'highpass', 90);
  const harmonics = gainNode(ctx, 0);
  chain(enhIn, lp1, lp2, drive, shaper, harmonicsHp, harmonics, enhOut);
  const punch = biquad(ctx, 'lowshelf', 100); // 'bassPunch' (dB) for drops / cuts
  const fxLpf = biquad(ctx, 'lowpass', 20000);
  const fxHpf = biquad(ctx, 'highpass', 20);
  chain(post, toneBass, toneMid, toneTreble, enhIn);
  chain(enhOut, punch, fxLpf, fxHpf);

  const widthIn = gainNode(ctx);
  widthIn.channelCount = 2;
  widthIn.channelCountMode = 'explicit';
  widthIn.channelInterpretation = 'speakers';
  const split = ctx.createChannelSplitter(2);
  const merge = ctx.createChannelMerger(2);
  const ll = gainNode(ctx, 1), rl = gainNode(ctx, 0), lr = gainNode(ctx, 0), rr = gainNode(ctx, 1);
  widthIn.connect(split);
  split.connect(ll, 0); ll.connect(merge, 0, 0);
  split.connect(rl, 1); rl.connect(merge, 0, 0);
  split.connect(lr, 0); lr.connect(merge, 0, 1);
  split.connect(rr, 1); rr.connect(merge, 0, 1);
  fxHpf.connect(widthIn);

  const compressor = ctx.createDynamicsCompressor();
  merge.connect(compressor);
  const fxOut = gainNode(ctx);
  compressor.connect(fxOut);
  const reverbSend = gainNode(ctx, 0);
  const reverbLowCut = biquad(ctx, 'highpass', 200);
  const convolver = ctx.createConvolver();
  const [irL, irR] = impulseResponse(ctx.sampleRate, { seconds: 1.8 });
  const ir = ctx.createBuffer(2, irL.length, ctx.sampleRate);
  ir.copyToChannel(irL, 0);
  ir.copyToChannel(irR, 1);
  convolver.buffer = ir;
  chain(compressor, reverbSend, reverbLowCut, convolver, fxOut);
  const delaySend = gainNode(ctx, 0);
  const fxDelay = ctx.createDelay(2);
  fxDelay.delayTime.value = 0.375;
  const fxFeedback = gainNode(ctx, 0);
  const damp = biquad(ctx, 'lowpass', 5000);
  chain(compressor, delaySend, fxDelay, damp, fxFeedback, fxDelay);
  damp.connect(fxOut);

  const headroom = gainNode(ctx, 1);
  const loudness = gainNode(ctx, 1);
  const volume = gainNode(ctx, 0.64);
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -7;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.001;
  limiter.release.value = 0.12;
  const clipIn = gainNode(ctx, 1 / (CEILING * CLIP_RANGE));
  const clipper = ctx.createWaveShaper();
  clipper.curve = ceilingCurve();
  clipper.oversample = '4x';
  const clipOut = gainNode(ctx, CEILING);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  chain(fxOut, headroom, loudness, volume, limiter, clipIn, clipper, clipOut, analyser, ctx.destination);

  const params = {
    gain: fader.gain, eqLow: eqLow.gain, eqMid: eqMid.gain, eqHigh: eqHigh.gain, hpf: hpf.frequency, lpf: lpf.frequency,
    echo: echoSend.gain, bassPunch: punch.gain, trim: trim.gain,
  };

  let settings = clampSettings(defaultSound());
  let levelDb = -120;
  let loudnessDb = 0;
  const buf = new Float32Array(2048);
  const listeners = new Set();
  processor.onaudioprocess = (e) => {
    if (!listeners.size) return;
    const input = e.inputBuffer.getChannelData(0);
    for (const fn of [...listeners]) {
      try {
        fn(input, e.playbackTime, ctx.sampleRate);
      } catch (err) {
        console.error('[sonara deck] audio tap listener failed', err);
      }
    }
  };

  function applySound(next) {
    settings = clampSettings(next);
    const s = settings;
    smoothSet(ctx, toneBass.gain, s.eq.bass);
    smoothSet(ctx, toneMid.gain, s.eq.mid);
    smoothSet(ctx, toneTreble.gain, s.eq.treble);
    const bb = bassEnhancerGains(s.bassBoost);
    smoothSet(ctx, harmonics.gain, bb.harmonics);
    smoothSet(ctx, sub.gain, bb.subDb);
    // Only the tone/bass stages exist per deck, so headroom counts those (graphic/parametric are not used here).
    smoothSet(ctx, headroom.gain, dbToGain(headroomDb({ ...s, graphic: new Array(10).fill(0), parametric: [] })));
    const f = filterFromAmount(s.fx.filter.amount, s.fx.filter.enabled);
    smoothSet(ctx, fxLpf.frequency, f.lpf);
    smoothSet(ctx, fxHpf.frequency, f.hpf);
    const { direct, cross } = msWidthGains(widthFromAmount(s.fx.width.amount, s.fx.width.enabled));
    for (const g of [ll, rr]) smoothSet(ctx, g.gain, direct);
    for (const g of [rl, lr]) smoothSet(ctx, g.gain, cross);
    const c = compressorParams(s.dynamics.compressor, s.fx.compressor.enabled ? s.fx.compressor.amount : 0);
    smoothSet(ctx, compressor.threshold, c.threshold);
    smoothSet(ctx, compressor.ratio, c.ratio);
    compressor.attack.value = c.attack;
    compressor.release.value = c.release;
    compressor.knee.value = c.knee;
    smoothSet(ctx, reverbSend.gain, reverbWet(s.fx.reverb.amount, s.fx.reverb.enabled));
    const d = delayParams(s.fx.delay.amount, s.fx.delay.enabled);
    smoothSet(ctx, delaySend.gain, d.wet);
    smoothSet(ctx, fxFeedback.gain, d.feedback);
    setVolume(s.volume);
  }

  function setVolume(v) {
    settings = { ...settings, volume: clamp(Number.isFinite(v) ? v : settings.volume, 0, 1) };
    smoothSet(ctx, volume.gain, settings.volume * settings.volume); // squared taper ≈ perceived loudness
  }

  function setEchoBeat(seconds) {
    const t = clamp(0.75 * (Number(seconds) > 0 ? seconds : 0.5), 0.05, 3.9);
    smoothSet(ctx, echoDelay.delayTime, t);
    smoothSet(ctx, fxDelay.delayTime, clamp(t, 0.05, 1.9));
  }

  function resetMix(at = ctx.currentTime) {
    for (const name of PARAM_NAMES) {
      const p = params[name];
      p.cancelScheduledValues(at);
      p.setValueAtTime(MIX_NEUTRAL[name], at);
    }
  }

  /** Called ~10×/s by the agent: the slow loudness normaliser (per track, measured pre-fader). */
  function tick(dt = 0.1) {
    if (ctx.state !== 'running') return;
    const r = rmsOf(level, buf);
    const db = r > 0 ? 20 * Math.log10(r) : -120;
    levelDb = smoothDb(levelDb, db, dt, 3);
    const { enabled, amount } = settings.fx.loudness;
    loudnessDb = enabled ? loudnessGainStep(loudnessDb, levelDb, { dt, ...loudnessRange(amount) }) : towardZero(loudnessDb, dt);
    smoothSet(ctx, loudness.gain, dbToGain(loudnessDb));
  }

  const graph = {
    context: ctx,
    analyser,
    nofx: false,
    disposed: false,
    param: (name) => params[name] ?? null,
    setEchoBeat,
    applySound,
    setVolume,
    resetMix,
    tick,
    sound: () => settings,
    rms: () => rmsOf(level, buf),
    outputRms: () => rmsOf(analyser, buf),
    onAudioProcess(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async resume() {
      try {
        if (ctx.state !== 'running') await ctx.resume();
      } catch {
        /* blocked by autoplay policy */
      }
      return ctx.state === 'running' ? 'running' : 'suspended';
    },
    dispose() {
      graph.disposed = true;
      listeners.clear();
      processor.onaudioprocess = null;
      try {
        source.disconnect();
      } catch {
        /* already */
      }
      graphs.delete(video);
      return context ? Promise.resolve() : Promise.resolve(ctx.close?.()).catch(() => {});
    },
  };
  applySound(settings);
  resetMix();
  graphs.set(video, graph);
  return graph;
}

// ---------------------------------------------------------------------------------------------------------
// No-FX fallback: no MediaElementSource; the fader is video.volume.

/**
 * AudioParam-like automation lane on an arbitrary clock (`clock.currentTime` in seconds), with Web Audio
 * semantics for setValueAtTime / linear / exponential ramps / cancelScheduledValues.
 */
export function createParamLane(clock, initial = 0) {
  let events = []; // { time, value, type: 'set'|'linear'|'exp' }
  let base = initial;
  function valueAt(t) {
    let prevT = -Infinity;
    let prevV = base;
    for (const e of events) {
      if (t < e.time) {
        if (e.type !== 'set' && Number.isFinite(prevT) && e.time > prevT) {
          const x = (t - prevT) / (e.time - prevT);
          if (e.type === 'linear') return prevV + (e.value - prevV) * x;
          const a = Math.max(1e-4, prevV);
          const b = Math.max(1e-4, e.value);
          return a * Math.pow(b / a, x);
        }
        return prevV;
      }
      prevT = e.time;
      prevV = e.value;
    }
    return prevV;
  }
  function add(e) {
    events.push(e);
    events.sort((a, b) => a.time - b.time);
  }
  return {
    get value() {
      return valueAt(clock.currentTime);
    },
    set value(v) {
      base = v;
      events = events.filter((e) => e.time > clock.currentTime);
    },
    setValueAtTime(value, time) {
      add({ time, value, type: 'set' });
    },
    linearRampToValueAtTime(value, time) {
      add({ time, value, type: 'linear' });
    },
    exponentialRampToValueAtTime(value, time) {
      add({ time, value, type: 'exp' });
    },
    setTargetAtTime(value, time) {
      add({ time, value, type: 'set' });
    },
    cancelScheduledValues(time) {
      // Web Audio semantics: events at or after `time` are removed; earlier ones keep defining the value.
      events = events.filter((e) => e.time < time);
    },
    valueAt,
  };
}

/** Volume-only "graph" for nofx mode. The agent calls tick() regularly to push the lane into video.volume. */
export function createVolumeGraph(video, { perf = globalThis.performance } = {}) {
  const clock = {
    get currentTime() {
      return (perf?.now?.() ?? Date.now()) / 1000;
    },
    state: 'running',
  };
  const gain = createParamLane(clock, 0);
  let vol = 0.8;
  const listeners = new Set();
  function tick() {
    // Same −6 dBFS ceiling as a full-graph deck (a plain element has no limiter, so scale it): two decks summed
    // stay ≤ 0 dBFS whichever mode each one is in. It also matches the full graph's −6 dB stage in loudness.
    const g = clamp(gain.value, 0, 1) * vol * vol * CEILING;
    try {
      if (Math.abs(video.volume - g) > 0.002) video.volume = g;
      if (video.muted && g > 0) video.muted = false;
    } catch {
      /* detached */
    }
  }
  return {
    context: clock,
    analyser: null,
    nofx: true,
    disposed: false,
    param: (name) => (name === 'gain' ? gain : null),
    setEchoBeat() {},
    applySound(s) {
      vol = clampSettings(s).volume;
    },
    setVolume(v) {
      vol = clamp(Number.isFinite(v) ? v : vol, 0, 1);
    },
    resetMix(at = clock.currentTime) {
      gain.cancelScheduledValues(at);
      gain.setValueAtTime(0, at);
      tick();
    },
    tick,
    sound: () => null,
    rms: () => 0,
    outputRms: () => 0,
    onAudioProcess(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    resume: async () => 'running',
    dispose() {
      this.disposed = true;
      return Promise.resolve();
    },
  };
}

/**
 * True when the graph's pre-fader signal is all zeros over `windowMs` while the video advances unmuted
 * (a tainted MediaElementSource, or an engine difference): the agent then asks for the nofx reload.
 */
export async function silentGraphCheck(graph, video, { windowMs = 2500, stepMs = 100, timers = globalThis } = {}) {
  if (!graph || graph.nofx) return false;
  const t0 = video.currentTime;
  let peak = 0;
  const steps = Math.max(1, Math.round(windowMs / stepMs));
  for (let i = 0; i < steps; i++) {
    await new Promise((r) => timers.setTimeout(r, stepMs));
    peak = Math.max(peak, graph.rms());
    if (peak > 1e-5) return false;
  }
  const advanced = video.currentTime - t0;
  if (video.muted || video.paused) return false;
  return advanced > (windowMs / 1000) * 0.5;
}
