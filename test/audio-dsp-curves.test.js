import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dbToGain, gainToDb, softClipCurve, saturationCurve, impulseResponse, msWidthGains,
  smoothDb, loudnessGainStep, loudnessRange, towardZero, compressorParams, filterFromAmount,
  delayParams, reverbWet, widthFromAmount, bassEnhancerGains, bassEnhancerBoostDb,
  wrapHalf, beatPhase, beatPhaseError, phaseCorrectionRate,
  compressorMakeupDb, ceilingStageGains, compressorStaticOutputDb,
} from '../src/audio/dsp-curves.js';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

test('dB conversions', () => {
  near(dbToGain(0), 1);
  near(dbToGain(-6.0206), 0.5, 1e-4);
  near(gainToDb(0.5), -6.0206, 1e-4);
  assert.equal(gainToDb(0), -120);
  near(gainToDb(dbToGain(-37.5)), -37.5);
});

test('soft clipper never exceeds full scale, is odd, monotonic and unity below the knee', () => {
  const range = 4;
  const curve = softClipCurve(4096, { knee: 0.9, range });
  const n = curve.length;
  for (let i = 0; i < n; i++) {
    assert.ok(Math.abs(curve[i]) < 1, `index ${i}: ${curve[i]}`);
    if (i) assert.ok(curve[i] >= curve[i - 1], 'monotonic');
    near(curve[i], -curve[n - 1 - i], 1e-6);
  }
  // Index ↔ input level u: the engine feeds the shaper with u / range.
  const at = (u) => curve[Math.round(((u / range + 1) / 2) * (n - 1))];
  const step = (2 * range) / (n - 1);
  near(at(0.5), 0.5, step);
  near(at(-0.8), -0.8, step);
  assert.ok(at(1) < 1 && at(1) > 0.95, 'rounded at 0 dBFS input');
  assert.ok(at(4) > at(1), 'still increasing for overs');
});

test('saturation curve is bounded, odd and passes through full scale', () => {
  const c = saturationCurve(1025, 2.5);
  near(c[0], -1);
  near(c[1024], 1);
  near(c[512], 0);
  for (const v of c) assert.ok(Math.abs(v) <= 1 + 1e-6);
  assert.ok(c[512 + 100] > (100 / 512), 'gain > 1 at low level (drive)');
});

test('impulse response: length, pre-delay, decay, decorrelated, deterministic', () => {
  const sr = 48000;
  const [l, r] = impulseResponse(sr, { seconds: 2, preDelay: 0.02 });
  assert.equal(l.length, 96000);
  assert.equal(r.length, 96000);
  for (let i = 0; i < 960; i++) assert.equal(l[i], 0);
  const energy = (a, from, to) => { let e = 0; for (let i = from; i < to; i++) e += a[i] * a[i]; return e; };
  const early = energy(l, 960, 10560);
  const late = energy(l, 86400, 96000);
  assert.ok(late < early / 1000, 'tail at least 30 dB below the start');
  let peak = 0;
  for (const v of l) peak = Math.max(peak, Math.abs(v));
  near(peak, 0.5, 1e-6);
  let same = 0;
  for (let i = 960; i < 2000; i++) if (l[i] === r[i]) same++;
  assert.ok(same < 10, 'channels differ');
  const [l2] = impulseResponse(sr, { seconds: 2, preDelay: 0.02 });
  assert.deepEqual(l2, l);
});

test('M/S width gains: identity at 1, mono at 0, never louder when widening', () => {
  assert.deepEqual(msWidthGains(1), { direct: 1, cross: 0 });
  assert.deepEqual(msWidthGains(0), { direct: 0.5, cross: 0.5 });
  for (let w = 0; w <= 2.0001; w += 0.1) {
    const { direct, cross } = msWidthGains(w);
    assert.ok(direct * direct + cross * cross <= 1 + 1e-9, `power at ${w}`);
    // side/mid ratio equals the requested width
    near((direct - cross) / (direct + cross), Math.min(2, w), 1e-9);
  }
  assert.deepEqual(msWidthGains(NaN), { direct: 1, cross: 0 });
});

test('loudness auto-gain steps toward target with asymmetric rates and a gate', () => {
  near(loudnessGainStep(0, -20, { dt: 0.1 }), 0.05); // boost 0.5 dB/s
  near(loudnessGainStep(0, -8, { dt: 0.1 }), -0.2);  // cut 2 dB/s
  assert.equal(loudnessGainStep(1.5, -60, { dt: 0.1 }), 1.5, 'gate holds the gain');
  let g = 0;
  for (let i = 0; i < 1000; i++) g = loudnessGainStep(g, -30, { dt: 0.1, maxBoostDb: 6 });
  near(g, 6, 1e-9);
  g = 0;
  for (let i = 0; i < 1000; i++) g = loudnessGainStep(g, -10, { dt: 0.1 });
  near(g, -4, 1e-9);
  const r0 = loudnessRange(0), r1 = loudnessRange(1);
  assert.ok(r1.maxBoostDb > r0.maxBoostDb && r1.maxCutDb > r0.maxCutDb);
  assert.equal(towardZero(0.05, 0.1), 0);
  near(towardZero(-3, 0.1), -2.9);
  near(smoothDb(-120, -20, 0.1), -20);
  const s = smoothDb(-20, -10, 0.1, 3);
  assert.ok(s > -20 && s < -19.5);
});

test('compressor amount: 0 = no compression, 0.5 = profile, 1 = harder', () => {
  const base = { threshold: -18, ratio: 3, attack: 0.01, release: 0.2, knee: 6 };
  assert.deepEqual(compressorParams(base, 0.5), base);
  const off = compressorParams(base, 0);
  assert.equal(off.ratio, 1);
  assert.equal(off.threshold === 0 ? 0 : off.threshold, 0);
  const hard = compressorParams(base, 1);
  assert.equal(hard.threshold, -30);
  assert.equal(hard.ratio, 6);
  assert.equal(compressorParams({ ...base, ratio: 15 }, 1).ratio, 20);
});

test('filter knob: centre open, sweeps exponentially either way', () => {
  assert.deepEqual(filterFromAmount(0.5), { lpf: 20000, hpf: 20 });
  assert.deepEqual(filterFromAmount(0, false), { lpf: 20000, hpf: 20 });
  near(filterFromAmount(0).lpf, 200, 1e-6);
  near(filterFromAmount(1).hpf, 1500, 1e-6);
  near(filterFromAmount(0.25).lpf, 2000, 1e-6); // geometric midpoint
  assert.ok(filterFromAmount(0.3).lpf > filterFromAmount(0.2).lpf);
});

test('delay, reverb, width amount mappings', () => {
  assert.deepEqual(delayParams(0.8, false), { wet: 0, feedback: 0 });
  for (const a of [0.1, 0.5, 1]) assert.ok(delayParams(a).feedback < 0.7, 'stable loop');
  assert.equal(reverbWet(1, false), 0);
  near(reverbWet(0.5), 0.3);
  assert.equal(widthFromAmount(0.5), 1);
  assert.equal(widthFromAmount(1), 2);
  assert.equal(widthFromAmount(0.9, false), 1);
});

test('bass enhancer gains and their worst-case boost', () => {
  assert.deepEqual(bassEnhancerGains({ enabled: false, amount: 1, sub: 1 }), { harmonics: 0, subDb: 0 });
  assert.deepEqual(bassEnhancerGains({ enabled: true, amount: 1, sub: 1 }), { harmonics: 0.6, subDb: 6 });
  assert.equal(bassEnhancerBoostDb({ enabled: false, amount: 1, sub: 1 }), 0);
  assert.ok(bassEnhancerBoostDb({ enabled: true, amount: 1, sub: 1 }) > bassEnhancerBoostDb({ enabled: true, amount: 0.5, sub: 0.5 }));
});

test('beat phase error wraps into [-0.5, 0.5)', () => {
  for (const x of [-3.7, -0.5, -0.49, 0, 0.49, 0.5, 0.75, 12.25]) {
    const w = wrapHalf(x);
    assert.ok(w >= -0.5 && w < 0.5, `${x} → ${w}`);
    near(x - w, Math.round(x - w), 1e-9); // differs from x by whole beats only
  }
  const grid = { bpm: 120, offset: 0.1 }; // 0.5 s per beat
  near(beatPhase(0.35, grid), 0.5);
  assert.equal(beatPhaseError(10.1, grid, 20.1, grid), 0, 'on the beat');
  near(beatPhaseError(10.1, grid, 20.15, grid), 0.1, 1e-9);   // incoming 0.1 beat ahead
  near(beatPhaseError(10.1, grid, 20.05, grid), -0.1, 1e-9);  // behind
  near(beatPhaseError(10.1, grid, 20.55, grid), -0.1, 1e-9);  // 0.9 ahead ≡ 0.1 behind
  near(beatPhaseError(10.1, grid, 20.1 + 0.5 * 7 + 0.05, grid), 0.1, 1e-9); // whole beats ignored
  // Different tempos: positions are in each track's own time.
  near(beatPhaseError(0, { bpm: 128, offset: 0 }, 60 / 126 / 4, { bpm: 126, offset: 0 }), 0.25, 1e-9);
});

test('phase correction nudges at most ±0.5 % in the right direction', () => {
  assert.equal(phaseCorrectionRate(1.02, 0.005), 1.02, 'dead-band');
  const ahead = phaseCorrectionRate(1, 0.05);
  assert.ok(ahead < 1, 'incoming ahead → slow down');
  assert.ok(phaseCorrectionRate(1, -0.05) > 1);
  near(phaseCorrectionRate(1, 0.5), 0.995);
  near(phaseCorrectionRate(1, -0.5), 1.005);
  near(phaseCorrectionRate(1.04, 0.4), 1.04 * 0.995);
  assert.equal(phaseCorrectionRate(1, NaN), 1);
});

test('limiter stage: compensation cancels the compressor makeup gain and the whole stage holds the ceiling', () => {
  // Web Audio's automatic makeup for a hard knee: 0.6·|T|·(1 − 1/ratio).
  near(compressorMakeupDb(-1, 20), 0.57);
  near(compressorMakeupDb(-3, 20), 1.71);
  near(compressorMakeupDb(-6, 20), 3.42);
  assert.equal(compressorMakeupDb(0, 20), 0);
  const range = 4;
  const curve = softClipCurve(4096, { knee: 0.9, range });
  const shaper = (x) => { // WaveShaper lookup with linear interpolation, input clamped to [-1, 1]
    const pos = ((Math.max(-1, Math.min(1, x)) + 1) / 2) * (curve.length - 1);
    const i = Math.floor(pos);
    const f = pos - i;
    return i >= curve.length - 1 ? curve[curve.length - 1] : curve[i] * (1 - f) + curve[i + 1] * f;
  };
  for (const ceilingDb of [-1, -1.5, -3, -6]) {
    const g = ceilingStageGains(ceilingDb, { ratio: 20, range });
    // Uncompensated, a peak at the threshold leaves the limiter 0.57·|ceiling| dB above the ceiling.
    assert.ok(compressorStaticOutputDb(ceilingDb, ceilingDb, 20) > ceilingDb + 0.5);
    // Compensated: exactly at the ceiling.
    near(compressorStaticOutputDb(ceilingDb, ceilingDb, 20) + gainToDb(g.makeup), ceilingDb, 1e-9);
    near(g.clipOut, dbToGain(ceilingDb));
    // Full static stage for inputs up to ceiling + 18 dB: never above the ceiling, transparent well below it.
    for (let inDb = ceilingDb - 20; inDb <= ceilingDb + 18; inDb += 0.25) {
      const limited = dbToGain(compressorStaticOutputDb(inDb, ceilingDb, 20)) * g.makeup;
      const out = g.clipOut * shaper(limited * g.clipIn);
      assert.ok(gainToDb(out) <= ceilingDb + 1e-6, `ceiling ${ceilingDb}: in ${inDb} → ${gainToDb(out)}`);
      if (inDb <= ceilingDb - 3) near(gainToDb(out), inDb, 0.01);
    }
  }
});
