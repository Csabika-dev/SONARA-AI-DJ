import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scheduleEvents, equalPowerCurve, equalPowerGains } from '../src/audio/automation.js';
import { EXP_MIN } from '../src/audio/dsp-curves.js';

/** AudioParam double that records calls and rejects invalid exponential ramps like Web Audio. */
function fakeParam(value = 1) {
  const calls = [];
  return {
    value,
    calls,
    setValueAtTime: (v, t) => calls.push(['set', v, t]),
    linearRampToValueAtTime: (v, t) => calls.push(['linear', v, t]),
    exponentialRampToValueAtTime: (v, t) => {
      if (!(v > 0)) throw new RangeError('exponential ramp target must be > 0');
      calls.push(['exp', v, t]);
    },
    cancelScheduledValues: (t) => calls.push(['cancel', t]),
  };
}

function rig(initial = {}) {
  const params = {};
  const resolve = (deck, name) => {
    if (name === 'unsupported') return null;
    const key = `${deck}.${name}`;
    params[key] ??= fakeParam(initial[key] ?? 1);
    return params[key];
  };
  return { params, resolve };
}

test('set / linear / exp are scheduled at absolute times with an anchor first', () => {
  const { params, resolve } = rig({ 'in.gain': 0, 'out.lpf': 20000 });
  scheduleEvents([
    { t: 4, deck: 'out', param: 'lpf', value: 400, ramp: 'exp' },
    { t: 0, deck: 'in', param: 'gain', value: 0, ramp: 'set' },
    { t: 2, deck: 'in', param: 'gain', value: 1, ramp: 'linear' },
    { t: 1, deck: 'out', param: 'eqLow', value: -40, ramp: 'set' },
  ], resolve, 100);

  assert.deepEqual(params['in.gain'].calls, [
    ['cancel', 100], ['set', 0, 100], ['set', 0, 100], ['linear', 1, 102],
  ]);
  assert.deepEqual(params['out.lpf'].calls, [['cancel', 100], ['set', 20000, 100], ['exp', 400, 104]]);
  assert.deepEqual(params['out.eqLow'].calls, [['cancel', 100], ['set', 1, 100], ['set', -40, 101]]);
});

test('exp ramps are clamped above zero and never start from zero', () => {
  const { params, resolve } = rig({ 'out.gain': 1, 'in.gain': 0 });
  assert.doesNotThrow(() => scheduleEvents([
    { t: 0, deck: 'out', param: 'gain', value: 0, ramp: 'exp' },
    { t: 1, deck: 'in', param: 'gain', value: 1, ramp: 'exp' },
  ], resolve, 10));
  const out = params['out.gain'].calls;
  assert.deepEqual(out.at(-1), ['exp', EXP_MIN, 10]);
  const inc = params['in.gain'].calls;
  assert.deepEqual(inc, [['cancel', 10], ['set', 0, 10], ['set', EXP_MIN, 10], ['exp', 1, 11]]);
  for (const c of [...out, ...inc]) if (c[0] === 'exp') assert.ok(c[1] > 0);
});

test('exp after a ramp to 0 lifts the start to EXP_MIN at the previous point', () => {
  const { params, resolve } = rig({ 'in.gain': 1 });
  scheduleEvents([
    { t: 1, deck: 'in', param: 'gain', value: 0, ramp: 'linear' },
    { t: 3, deck: 'in', param: 'gain', value: 1, ramp: 'exp' },
  ], resolve, 0);
  assert.deepEqual(params['in.gain'].calls.slice(2), [['linear', 0, 1], ['set', EXP_MIN, 1], ['exp', 1, 3]]);
});

test('exp on signed (dB) values falls back to linear instead of flipping sign', () => {
  const { params, resolve } = rig({ 'out.eqLow': 0 });
  scheduleEvents([{ t: 2, deck: 'out', param: 'eqLow', value: -40, ramp: 'exp' }], resolve, 5);
  assert.deepEqual(params['out.eqLow'].calls.at(-1), ['linear', -40, 7]);
});

test('play/stop are returned with absolute times, sorted, and not scheduled', () => {
  const { params, resolve } = rig();
  const actions = scheduleEvents([
    { t: 16, deck: 'out', param: 'stop', value: 0, ramp: 'set' },
    { t: 0, deck: 'in', param: 'play', value: 0, ramp: 'set' },
    { t: 8, deck: 'out', param: 'gain', value: 0, ramp: 'linear' },
  ], resolve, 50.05);
  assert.deepEqual(actions, [
    { at: 50.05, deck: 'in', action: 'play' },
    { at: 66.05, deck: 'out', action: 'stop' },
  ]);
  assert.equal(params['in.play'], undefined);
  assert.equal(params['out.stop'], undefined);
});

test('unsupported params and invalid events are skipped', () => {
  const { params, resolve } = rig();
  const actions = scheduleEvents([
    { t: 0, deck: 'master', param: 'unsupported', value: 1, ramp: 'set' },
    { t: NaN, deck: 'in', param: 'gain', value: 1, ramp: 'set' },
    { t: 1, deck: 'in', param: 'gain', value: NaN, ramp: 'set' },
    null,
  ], resolve, 0);
  assert.deepEqual(actions, []);
  assert.deepEqual(Object.keys(params), []);
  assert.deepEqual(scheduleEvents(undefined, resolve, 0), []);
});

test('equal-power curve keeps constant power and runs end to end', () => {
  const { out, in: fadeIn } = equalPowerCurve(65);
  assert.equal(out.length, 65);
  assert.ok(Math.abs(out[0] - 1) < 1e-6 && Math.abs(fadeIn[0]) < 1e-6);
  assert.ok(Math.abs(out[64]) < 1e-6 && Math.abs(fadeIn[64] - 1) < 1e-6);
  for (let i = 0; i < 65; i++) {
    assert.ok(Math.abs(out[i] ** 2 + fadeIn[i] ** 2 - 1) < 1e-6, `step ${i}`);
    if (i) assert.ok(out[i] <= out[i - 1] && fadeIn[i] >= fadeIn[i - 1]);
  }
  const mid = equalPowerGains(0.5);
  assert.ok(Math.abs(mid.out - Math.SQRT1_2) < 1e-12 && Math.abs(mid.in - Math.SQRT1_2) < 1e-12);
  assert.equal(equalPowerCurve(1).out.length, 2);
});
