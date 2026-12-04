import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GRAPHIC_BANDS, PROFILES, PROFILE_IDS, getProfile, defaultSound, applyProfile,
  clampSettings, headroomDb, saveCustomProfile, slugify,
} from '../src/audio/profiles.js';

const EXPECTED_IDS = ['club', 'hard-bass', 'subwoofer', 'techno', 'festival', 'studio', 'balanced', 'night'];

test('graphic bands are the 10 ISO octave centres', () => {
  assert.deepEqual(GRAPHIC_BANDS, [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]);
});

test('all 8 built-in profiles exist with contract ids and unique names', () => {
  assert.deepEqual(PROFILE_IDS, EXPECTED_IDS);
  assert.equal(new Set(PROFILES.map((p) => p.name)).size, 8);
});

test('every profile value is in range', () => {
  for (const p of PROFILES) {
    assert.equal(typeof p.name, 'string');
    assert.ok(p.description.length > 10, p.id);
    assert.equal(p.graphic.length, 10, p.id);
    for (const g of p.graphic) assert.ok(g >= -12 && g <= 12, `${p.id} graphic ${g}`);
    assert.ok(p.bass.amount >= 0 && p.bass.amount <= 1, p.id);
    assert.ok(p.bass.sub >= 0 && p.bass.sub <= 1, p.id);
    assert.ok(p.width >= 0 && p.width <= 2, p.id);
    const c = p.compressor;
    assert.ok(c.threshold <= 0 && c.threshold >= -60, p.id);
    assert.ok(c.ratio >= 1 && c.ratio <= 20, p.id);
    assert.ok(c.attack > 0 && c.attack <= 1, p.id);
    assert.ok(c.release > 0 && c.release <= 1, p.id);
    assert.ok(c.knee >= 0 && c.knee <= 40, p.id);
    assert.ok(p.reverb >= 0 && p.reverb <= 1, p.id);
    assert.equal(typeof p.loudness, 'boolean');
    assert.ok(p.ceilingDb < 0 && p.ceilingDb >= -6, p.id);
  }
});

test('profiles are frozen so nobody mutates the built-ins', () => {
  assert.ok(Object.isFrozen(PROFILES[0]));
  assert.ok(Object.isFrozen(PROFILES[0].graphic));
});

test('profiles are musically distinct where it matters', () => {
  const night = getProfile('night');
  const club = getProfile('club');
  assert.equal(night.ceilingDb, -3);
  assert.ok(night.bass.sub < club.bass.sub, 'night has reduced sub');
  assert.ok(night.compressor.ratio > Math.max(...PROFILES.filter((p) => p.id !== 'night').map((p) => p.compressor.ratio)));
  assert.ok(getProfile('subwoofer').bass.sub >= Math.max(...PROFILES.map((p) => p.bass.sub)));
  assert.ok(getProfile('hard-bass').bass.amount >= Math.max(...PROFILES.map((p) => p.bass.amount)));
  assert.ok(getProfile('festival').width >= Math.max(...PROFILES.map((p) => p.width)));
  assert.ok(getProfile('studio').graphic.every((g) => g === 0));
});

test('defaultSound has the contract shape and balanced profile', () => {
  const s = defaultSound();
  assert.equal(s.profile, 'balanced');
  assert.equal(s.volume, 0.8);
  assert.deepEqual(s.eq, { bass: 0, mid: 0, treble: 0 });
  assert.equal(s.bassBoost.enabled, false);
  assert.equal(s.bassBoost.amount, 0.5);
  assert.deepEqual(s.graphic, [...getProfile('balanced').graphic]);
  assert.equal(s.parametric.length, 2);
  for (const b of s.parametric) assert.deepEqual(Object.keys(b).sort(), ['freq', 'gain', 'q']);
  assert.deepEqual(Object.keys(s.fx).sort(), ['compressor', 'delay', 'filter', 'loudness', 'reverb', 'width']);
  for (const f of Object.values(s.fx)) assert.deepEqual(Object.keys(f).sort(), ['amount', 'enabled']);
  assert.deepEqual(defaultSound(), s, 'deterministic');
  assert.notEqual(defaultSound().graphic, s.graphic, 'fresh arrays each call');
});

test('applyProfile maps profile fields into settings without mutating input', () => {
  const base = defaultSound();
  const snapshot = structuredClone(base);
  const s = applyProfile({ ...base, volume: 0.3 }, getProfile('festival'));
  assert.deepEqual(base, snapshot);
  assert.equal(s.profile, 'festival');
  assert.equal(s.volume, 0.3, 'volume is the user\'s');
  assert.deepEqual(s.graphic, [...getProfile('festival').graphic]);
  assert.deepEqual(s.bassBoost, { enabled: true, amount: 0.6, sub: 0.4 });
  assert.equal(s.fx.width.enabled, true);
  assert.equal(s.fx.width.amount, 1.35 / 2);
  assert.equal(s.fx.reverb.amount, 0.2);
  assert.equal(s.dynamics.ceilingDb, -1);
  const night = applyProfile(s, getProfile('night'));
  assert.equal(night.dynamics.ceilingDb, -3);
  assert.deepEqual(night.dynamics.compressor, { ...getProfile('night').compressor });
  const studio = applyProfile(s, getProfile('studio'));
  assert.equal(studio.bassBoost.enabled, false);
  assert.equal(studio.fx.loudness.enabled, false);
  assert.equal(studio.fx.width.enabled, false);
});

test('clampSettings forces every value into range and fills gaps', () => {
  const s = clampSettings({
    volume: 3, eq: { bass: 40, mid: -40, treble: NaN },
    bassBoost: { enabled: 1, amount: 9, sub: -1 },
    graphic: [20, -20, 'x'],
    parametric: [{ freq: 5, gain: 30, q: 0.01 }, { freq: 99999, gain: -30, q: 50 }],
    fx: { reverb: { enabled: true, amount: 2 }, filter: { amount: -1 } },
    dynamics: { compressor: { threshold: 10, ratio: 100, attack: -1, release: 5, knee: 99 }, ceilingDb: 3 },
  });
  assert.equal(s.volume, 1);
  assert.deepEqual(s.eq, { bass: 12, mid: -12, treble: 0 });
  assert.deepEqual(s.bassBoost, { enabled: true, amount: 1, sub: 0 });
  assert.deepEqual(s.graphic, [12, -12, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(s.parametric, [{ freq: 20, gain: 12, q: 0.3 }, { freq: 20000, gain: -12, q: 10 }]);
  assert.deepEqual(s.fx.reverb, { enabled: true, amount: 1 });
  assert.deepEqual(s.fx.filter, { enabled: false, amount: 0 });
  assert.equal(s.fx.delay.enabled, false);
  assert.deepEqual(s.dynamics.compressor, { threshold: 0, ratio: 20, attack: 0, release: 1, knee: 40 });
  assert.equal(s.dynamics.ceilingDb, 0);
  assert.deepEqual(clampSettings(null).graphic.length, 10);
});

test('headroomDb is 0 when flat and never positive', () => {
  const flat = applyProfile(defaultSound(), getProfile('studio'));
  assert.equal(headroomDb(flat), 0);
  assert.ok(!Object.is(headroomDb(flat), -0));
  for (const p of PROFILES) assert.ok(headroomDb(applyProfile(defaultSound(), p)) <= 0, p.id);
  const cuts = { ...flat, eq: { bass: -12, mid: 12, treble: 12 }, graphic: new Array(10).fill(-12) };
  assert.equal(headroomDb(cuts), 0, 'cuts and high boosts need no low-end headroom');
});

test('headroomDb gets more negative with more low-end boost (monotonic)', () => {
  const flat = applyProfile(defaultSound(), getProfile('studio'));
  let prev = headroomDb(flat);
  for (let db = 1; db <= 12; db++) {
    const h = headroomDb({ ...flat, eq: { ...flat.eq, bass: db } });
    assert.ok(h < prev, `bass ${db}: ${h} < ${prev}`);
    prev = h;
  }
  let prevBoost = 0;
  for (const amount of [0, 0.25, 0.5, 0.75, 1]) {
    const h = headroomDb({ ...flat, bassBoost: { enabled: true, amount, sub: amount } });
    assert.ok(h <= prevBoost);
    prevBoost = h;
  }
  assert.ok(prevBoost < -3);
  const g = (v) => headroomDb({ ...flat, graphic: [v, v, v, 0, 0, 0, 0, 0, 0, 0] });
  assert.ok(g(6) < g(3) && g(3) < g(0));
  const p = (gain) => headroomDb({ ...flat, parametric: [{ freq: 60, gain, q: 1 }, flat.parametric[1]] });
  assert.ok(p(8) < p(4));
  const maxed = {
    ...flat, eq: { bass: 12, mid: 0, treble: 0 }, graphic: [12, 12, 12, 12, 0, 0, 0, 0, 0, 0],
    parametric: [{ freq: 50, gain: 12, q: 1 }, { freq: 100, gain: 12, q: 1 }],
    bassBoost: { enabled: true, amount: 1, sub: 1 },
  };
  assert.equal(headroomDb(maxed), -18, 'capped');
  assert.ok(headroomDb(applyProfile(defaultSound(), getProfile('hard-bass'))) < headroomDb(defaultSound()));
});

test('saveCustomProfile produces a valid custom-<slug> profile that round-trips', () => {
  const s = applyProfile(defaultSound(), getProfile('techno'));
  s.eq = { bass: 3, mid: -1, treble: 2 };
  s.graphic[0] = 5;
  const p = saveCustomProfile('  My Würzburg Bass!! ', s);
  assert.equal(p.id, 'custom-my-wurzburg-bass');
  assert.equal(p.name, 'My Würzburg Bass!!');
  assert.equal(p.custom, true);
  assert.equal(p.graphic[0], 5);
  assert.deepEqual(p.bass, { amount: 0.55, sub: 0.45 });
  assert.ok(Math.abs(p.width - 1.15) < 1e-9);
  assert.deepEqual(p.compressor, { ...getProfile('techno').compressor });
  const back = applyProfile(defaultSound(), p);
  assert.equal(back.profile, p.id);
  assert.deepEqual(back.graphic, s.graphic);
  assert.deepEqual(back.eq, s.eq);
  assert.deepEqual(back.bassBoost, s.bassBoost);
  assert.equal(getProfile(p.id, [p]), p);
  assert.equal(saveCustomProfile('', s).id, 'custom-custom');
  assert.equal(slugify(''), 'profile');
  assert.equal(slugify('   '), 'profile');
  assert.match(slugify('***'), /^p-[0-9a-f]{8}$/);
  assert.notEqual(slugify('***'), slugify('!!!'));
  assert.ok(slugify('a'.repeat(100)).length <= 40);
});

test('custom profile ids: Latin names keep readable slugs, non-Latin names never collide', () => {
  // Existing (Latin / accented Latin) ids are unchanged.
  assert.equal(slugify('Living Room'), 'living-room');
  assert.equal(slugify('Nappali Erős Basszus'), 'nappali-eros-basszus');
  const s = defaultSound();
  const a = saveCustomProfile('Гостиная', s);
  const b = saveCustomProfile('Спальня', s);
  assert.notEqual(a.id, b.id, 'different Cyrillic names → different ids');
  assert.match(a.id, /^custom-p-[0-9a-f]{8}$/);
  assert.equal(saveCustomProfile('Гостиная', s).id, a.id, 'stable for the same name');
  assert.notEqual(saveCustomProfile('寝室', s).id, saveCustomProfile('居間', s).id);
  assert.notEqual(saveCustomProfile('Σπίτι', s).id, saveCustomProfile('Γραφείο', s).id);
  // Mixed names keep their Latin part but still differ by the non-Latin part.
  const m1 = slugify('Гостиная 2');
  const m2 = slugify('Спальня 2');
  assert.notEqual(m1, m2);
  assert.match(m1, /^2-[0-9a-f]{8}$/);
  for (const id of [a.id, b.id, m1, slugify('ж'.repeat(100) + 'x'.repeat(100))]) {
    assert.match(id.replace(/^custom-/, ''), /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(id.replace(/^custom-/, '').length <= 40);
  }
});
