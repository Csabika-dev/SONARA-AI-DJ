// Run: node --test mobile/test/
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_RESTORE,
  SEND_INTERVAL_MS,
  VOLUME_STEP,
  clamp01,
  pxToValue,
  rubberBand,
  stepFrom,
  toPercent,
  toggleMute,
  volumeIconLevel,
} from '../src/volume.js';

describe('volume constants', () => {
  test('5 % steps, half volume restore, 70 ms send interval', () => {
    assert.equal(VOLUME_STEP, 0.05);
    assert.equal(DEFAULT_RESTORE, 0.5);
    assert.equal(SEND_INTERVAL_MS, 70);
  });
});

describe('clamp01', () => {
  test('keeps 0..1, clamps outside, NaN and junk give 0', () => {
    assert.equal(clamp01(0.42), 0.42);
    assert.equal(clamp01(-0.3), 0);
    assert.equal(clamp01(1.7), 1);
    assert.equal(clamp01(NaN), 0);
    assert.equal(clamp01(undefined), 0);
    assert.equal(clamp01(null), 0);
    assert.equal(clamp01('abc'), 0);
    assert.equal(clamp01(Infinity), 1);
    assert.equal(clamp01(-Infinity), 0);
  });
});

describe('pxToValue', () => {
  test('horizontal: left 0, right 1', () => {
    assert.equal(pxToValue(0, 200), 0);
    assert.equal(pxToValue(50, 200), 0.25);
    assert.equal(pxToValue(200, 200), 1);
  });

  test('vertical: bottom 0, top 1', () => {
    assert.equal(pxToValue(240, 240, { vertical: true }), 0);
    assert.equal(pxToValue(0, 240, { vertical: true }), 1);
    assert.equal(pxToValue(60, 240, { vertical: true }), 0.75);
  });

  test('clamps past the ends', () => {
    assert.equal(pxToValue(-30, 200), 0);
    assert.equal(pxToValue(260, 200), 1);
    assert.equal(pxToValue(-30, 200, { vertical: true }), 1);
    assert.equal(pxToValue(300, 200, { vertical: true }), 0);
  });

  test('length 0, negative or NaN input gives 0', () => {
    assert.equal(pxToValue(10, 0), 0);
    assert.equal(pxToValue(10, -5), 0);
    assert.equal(pxToValue(NaN, 100), 0);
    assert.equal(pxToValue(10, NaN), 0);
  });
});

describe('rubberBand', () => {
  test('0 stays 0', () => {
    assert.equal(rubberBand(0), 0);
    assert.equal(rubberBand(NaN), 0);
  });

  test('never reaches k and grows with distance', () => {
    for (const d of [1, 10, 40, 400, 1e6]) {
      const r = rubberBand(d);
      assert.ok(r > 0 && r < 40, `${d} -> ${r}`);
    }
    assert.ok(rubberBand(80) > rubberBand(20));
    assert.ok(rubberBand(10, 20) < 20);
    assert.equal(rubberBand(40), 20); // half way at d = k
  });

  test('sign symmetric', () => {
    for (const d of [3, 25, 120]) assert.equal(rubberBand(-d), -rubberBand(d));
  });
});

describe('stepFrom', () => {
  test('moves one step and stays on the 5 % grid', () => {
    assert.equal(stepFrom(0.5), 0.55);
    assert.equal(stepFrom(0.5, -VOLUME_STEP), 0.45);
    assert.equal(stepFrom(0.53, 0.05), 0.55);
    assert.equal(stepFrom(0.53, -0.05), 0.5);
    assert.equal(stepFrom(0.15, 0.05), 0.2); // float noise: 0.15 / 0.05 is 2.999…
    assert.equal(stepFrom(0.7, -0.05), 0.65);
  });

  test('clamps at both ends', () => {
    assert.equal(stepFrom(1), 1);
    assert.equal(stepFrom(0.98), 1);
    assert.equal(stepFrom(0, -0.05), 0);
    assert.equal(stepFrom(0.02, -0.05), 0);
    assert.equal(stepFrom(1.4, 0.05), 1);
    assert.equal(stepFrom(-1, 0.05), 0.05);
  });

  test('NaN value starts from 0, zero delta just rounds', () => {
    assert.equal(stepFrom(NaN), 0.05);
    assert.equal(stepFrom(0.333, 0), 0.33);
    assert.equal(stepFrom(0.4, NaN), 0.4);
  });

  test('results have at most 2 decimals', () => {
    let v = 0;
    for (let i = 0; i < 25; i++) {
      v = stepFrom(v);
      assert.equal(v, Math.round(v * 100) / 100);
    }
    assert.equal(v, 1);
  });
});

describe('toPercent', () => {
  test('integer 0..100', () => {
    assert.equal(toPercent(0), 0);
    assert.equal(toPercent(0.555), 56);
    assert.equal(toPercent(1), 100);
    assert.equal(toPercent(2), 100);
    assert.equal(toPercent(-1), 0);
    assert.equal(toPercent(NaN), 0);
  });
});

describe('volumeIconLevel', () => {
  test('mute, low, mid, high', () => {
    assert.equal(volumeIconLevel(0), 'mute');
    assert.equal(volumeIconLevel(-0.2), 'mute');
    assert.equal(volumeIconLevel(NaN), 'mute');
    assert.equal(volumeIconLevel(0.01), 'low');
    assert.equal(volumeIconLevel(0.004), 'mute', 'shows as 0 %, so it is muted');
    assert.equal(volumeIconLevel(0.32), 'low');
    assert.equal(volumeIconLevel(0.33), 'mid');
    assert.equal(volumeIconLevel(0.65), 'mid');
    assert.equal(volumeIconLevel(0.66), 'high');
    assert.equal(volumeIconLevel(1), 'high');
  });
});

describe('toggleMute', () => {
  test('muting remembers the level', () => {
    assert.deepEqual(toggleMute({ value: 0.7, remembered: 0.2 }), { next: 0, remembered: 0.7 });
    assert.deepEqual(toggleMute({ value: 3 }), { next: 0, remembered: 1 });
  });

  test('unmuting restores the remembered level', () => {
    assert.deepEqual(toggleMute({ value: 0, remembered: 0.35 }), { next: 0.35, remembered: 0.35 });
  });

  test('unmuting with nothing remembered uses the default', () => {
    assert.equal(toggleMute({ value: 0 }).next, DEFAULT_RESTORE);
    assert.equal(toggleMute({ value: 0, remembered: 0 }).next, DEFAULT_RESTORE);
    assert.equal(toggleMute({ value: 0, remembered: NaN }).next, DEFAULT_RESTORE);
    assert.equal(toggleMute({ value: NaN, remembered: -1 }).next, DEFAULT_RESTORE);
    assert.equal(toggleMute().next, DEFAULT_RESTORE);
  });

  test('a remembered level below one step is too quiet to restore', () => {
    assert.equal(toggleMute({ value: 0, remembered: 0.02 }).next, DEFAULT_RESTORE);
    assert.equal(toggleMute({ value: 0, remembered: 0.049 }).next, DEFAULT_RESTORE);
    assert.equal(toggleMute({ value: 0, remembered: 0.05 }).next, 0.05);
  });

  test('a level that shows as 0 % counts as muted, so the chip unmutes', () => {
    assert.equal(toggleMute({ value: 0.004, remembered: 0.6 }).next, 0.6);
    assert.equal(toggleMute({ value: 0.004 }).next, DEFAULT_RESTORE);
  });

  test('mute then unmute is a round trip', () => {
    const muted = toggleMute({ value: 0.62 });
    const back = toggleMute({ value: muted.next, remembered: muted.remembered });
    assert.equal(back.next, 0.62);
  });
});
