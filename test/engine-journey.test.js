import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { MOODS, getMood, GENRE_PROFILES, estimateFromGenres, normalizeGenre } from '../src/engine/moods.js';
import { journeyFromMood, journeyFromSpec, parseMoodText, targetAt } from '../src/engine/journey.js';
import { STYLES } from '../src/engine/transitions.js';

const MOOD_IDS = ['club', 'techno', 'hard-techno', 'house', 'deep-house', 'progressive-house', 'edm', 'rnb', 'hiphop', 'chill',
  'late-night', 'summer', 'melancholic', 'high-energy', 'focus', 'custom'];

const sample = (journey, intensity = 0.5, steps = 120) =>
  Array.from({ length: steps + 1 }, (_, i) => targetAt(journey, (journey.durationMin * i) / steps, intensity).energy);

function assertValidJourney(j) {
  assert.ok(j.segments.length > 0);
  assert.equal(j.segments[0].from, 0);
  assert.equal(j.segments.at(-1).to, 1);
  for (let i = 0; i < j.segments.length; i++) {
    const s = j.segments[i];
    if (i > 0) assert.equal(s.from, j.segments[i - 1].to, 'segments are contiguous');
    assert.ok(s.to >= s.from);
    for (const e of s.energy) assert.ok(e >= 0 && e <= 1);
    assert.ok(s.bpm[0] <= s.bpm[1] && s.bpm[0] >= 60 && s.bpm[1] <= 200);
    assert.ok(s.genres.length > 0);
  }
  assert.ok(j.familiarity >= 0 && j.familiarity <= 1);
  assert.ok(Array.isArray(j.searchQueries) && j.searchQueries.length > 0);
}

describe('moods', () => {
  test('all 16 mood ids exist with complete, valid fields', () => {
    assert.deepEqual(MOODS.map((m) => m.id).sort(), [...MOOD_IDS].sort());
    for (const m of MOODS) {
      assert.equal(getMood(m.id), m);
      assert.ok(m.label && m.description && m.color.startsWith('#'));
      assert.ok(m.genres.length && m.queries.length);
      assert.ok(m.bpm[0] < m.bpm[1]);
      for (const k of ['start', 'peak', 'end']) assert.ok(m.energy[k] >= 0 && m.energy[k] <= 1);
      assert.ok(['build', 'plateau', 'wave', 'steady', 'descend'].includes(m.shape));
      assert.ok(m.familiarity >= 0 && m.familiarity <= 1);
      assert.ok(m.styles.every((s) => STYLES.includes(s)));
    }
    assert.equal(getMood('nope'), undefined);
  });

  test('genre profiles cover the common genres', () => {
    for (const g of ['techno', 'hard techno', 'melodic techno', 'house', 'deep house', 'progressive house', 'tech house', 'edm',
      'big room', 'drum and bass', 'dubstep', 'trance', 'r&b', 'hip-hop', 'trap', 'lo-fi', 'ambient', 'synthwave', 'disco',
      'funk', 'pop', 'indie', 'soul', 'jazz', 'reggaeton', 'afrobeats', 'garage']) {
      assert.ok(GENRE_PROFILES[g], g);
    }
    assert.ok(Object.keys(GENRE_PROFILES).length >= 40);
  });

  test('estimateFromGenres', () => {
    assert.deepEqual(estimateFromGenres(['techno']), GENRE_PROFILES.techno);
    assert.equal(estimateFromGenres(['Hip Hop']).bpm, GENRE_PROFILES['hip-hop'].bpm, 'aliases and case');
    assert.equal(estimateFromGenres(['dark melodic techno']).bpm, GENRE_PROFILES['melodic techno'].bpm, 'longest contained genre');
    assert.deepEqual(estimateFromGenres([]), { bpm: 120, energy: 0.6, danceability: 0.65 });
    assert.deepEqual(estimateFromGenres(['polka-core']), { bpm: 120, energy: 0.6, danceability: 0.65 });
    // Tempo averages in the log domain after folding: dnb (174) + hip-hop (92) → ~ 89 or ~ 178, never ~ 133.
    const mixed = estimateFromGenres(['drum and bass', 'hip-hop']).bpm;
    assert.ok(Math.abs(mixed - 133) > 30, String(mixed));
    const hh = estimateFromGenres(['house', 'techno']);
    assert.ok(hh.energy > 0.7 && hh.energy < 0.8);
    assert.equal(normalizeGenre('  DnB '), 'drum and bass');
  });
});

describe('journeyFromMood', () => {
  test('every mood gives a valid journey', () => {
    for (const id of MOOD_IDS) {
      const j = journeyFromMood(id, { durationMin: 90 });
      assertValidJourney(j);
      assert.equal(j.moodId, id);
      assert.equal(j.durationMin, 90);
    }
    assert.equal(journeyFromMood('unknown-mood').moodId, 'custom');
    assert.equal(journeyFromMood('club').durationMin, 60);
  });

  test('build: warms up, climbs, breathes, peaks', () => {
    const j = journeyFromMood('club');
    const e = sample(j);
    const first = e[0];
    const peak = Math.max(...e);
    assert.ok(peak - first >= 0.3, 'climbs substantially');
    const peakIdx = e.indexOf(peak);
    assert.ok(peakIdx > e.length / 2, 'peak comes in the second half');
    // A breather: somewhere before the peak the energy dips, then rises again.
    const dipped = e.some((v, i) => i > 0 && i < peakIdx && v < e[i - 1] - 1e-9);
    assert.ok(dipped, 'has a breather before the peak');
    assert.ok(e.at(-1) < peak, 'eases out a little at the end');
    // Tempo rises with energy.
    assert.ok(targetAt(j, 50).bpm[0] >= targetAt(j, 0).bpm[0]);
  });

  test('plateau: reaches the peak quickly and holds it', () => {
    const j = journeyFromMood('high-energy');
    const mood = getMood('high-energy');
    const e = sample(j);
    const held = e.slice(Math.ceil(e.length * 0.12), Math.floor(e.length * 0.88));
    assert.ok(held.every((v) => v >= mood.energy.peak - 0.07), `min ${Math.min(...held)}`);
  });

  test('wave: rises and releases repeatedly', () => {
    const e = sample(journeyFromMood('house'), 0.5, 240);
    let peaks = 0;
    for (let i = 1; i < e.length - 1; i++) if (e[i] > e[i - 1] && e[i] >= e[i + 1]) peaks++;
    assert.ok(peaks >= 3, `peaks: ${peaks}`);
  });

  test('descend: winds down', () => {
    const j = journeyFromMood('late-night');
    assert.ok(targetAt(j, 59).energy < targetAt(j, 15).energy - 0.1);
  });

  test('targetAt shape, progress and segment index', () => {
    const j = journeyFromMood('techno');
    const t = targetAt(j, 0);
    assert.deepEqual(Object.keys(t).sort(), ['bpm', 'energy', 'genres', 'progress', 'segmentIndex']);
    assert.equal(t.segmentIndex, 0);
    assert.equal(t.progress, 0);
    assert.equal(targetAt(j, 30).progress, 0.5);
    assert.equal(targetAt(j, 59.9).segmentIndex, j.segments.length - 1);
    assert.equal(targetAt(j, -5).progress, 0, 'negative time clamps');
  });

  test('intensity offsets energy by up to ±0.25', () => {
    const j = journeyFromMood('deep-house');
    for (const m of [0, 20, 40]) {
      const base = targetAt(j, m, 0.5).energy;
      assert.ok(Math.abs(targetAt(j, m, 1).energy - Math.min(1, base + 0.25)) < 0.002);
      assert.ok(Math.abs(targetAt(j, m, 0).energy - Math.max(0, base - 0.25)) < 0.002);
      assert.ok(Math.abs(targetAt(j, m, 0.7).energy - (base + 0.1)) < 0.002);
    }
    assert.equal(targetAt(journeyFromMood('hard-techno'), 30, 1).energy, 1, 'clamped at 1');
    assert.equal(targetAt(journeyFromMood('focus'), 30, 0).energy >= 0, true);
  });

  test('after the planned duration the set keeps a gentle wave and never stops', () => {
    const j = journeyFromMood('club', { durationMin: 60 });
    const finalEnergy = j.segments.at(-1).energy[1];
    const after = Array.from({ length: 200 }, (_, i) => targetAt(j, 60 + i * 0.5));
    for (const t of after) {
      assert.ok(Math.abs(t.energy - finalEnergy) <= 0.0701);
      assert.equal(t.segmentIndex, j.segments.length - 1);
      assert.equal(t.progress, 1);
      assert.ok(t.genres.length > 0);
    }
    const energies = after.map((t) => t.energy);
    assert.ok(Math.max(...energies) - Math.min(...energies) > 0.1, 'it moves');
  });
});

describe('journeyFromSpec', () => {
  test('validates and clamps every field', () => {
    const j = journeyFromSpec({
      label: 'Test',
      segments: [
        { share: 2, genres: ['Techno', 'TECHNO', 5, 'Deep-House'], energyStart: 1.5, energyEnd: -1, bpmMin: 300, bpmMax: 20 },
        { share: 2, genres: [], energyStart: 'x', bpmMin: 120, bpmMax: 128 },
        { share: -1 },
      ],
      familiarity: 7,
      searchQueries: ['  techno  ', '', 42],
    }, { text: 'my vibe', durationMin: 30 });
    assertValidJourney(j);
    assert.equal(j.label, 'Test');
    assert.equal(j.text, 'my vibe');
    assert.equal(j.moodId, 'custom');
    assert.equal(j.durationMin, 30);
    assert.deepEqual(j.segments[0].genres, ['techno', 'deep house']);
    assert.deepEqual(j.segments[0].energy, [1, 0]);
    assert.deepEqual(j.segments[0].bpm, [60, 200]);
    assert.equal(j.segments[0].to, 0.5, 'shares normalised, negatives dropped');
    assert.deepEqual(j.segments[1].bpm, [120, 128]);
    assert.equal(j.familiarity, 1);
    assert.deepEqual(j.searchQueries, ['techno']);
  });

  test('invalid specs fall back to the mood preset', () => {
    for (const bad of [null, {}, { segments: [] }, { segments: 'x' }, { segments: [null] }]) {
      const j = journeyFromSpec(bad, { moodId: 'house' });
      assertValidJourney(j);
      assert.equal(j.label, 'House');
    }
  });
});

describe('parseMoodText', () => {
  const journey = (text) => journeyFromSpec(parseMoodText(text), { text });

  test('"Start with melodic house and gradually build into energetic techno."', () => {
    const spec = parseMoodText('Start with melodic house and gradually build into energetic techno.');
    const segs = spec.segments;
    assert.ok(segs[0].genres.includes('melodic house'));
    assert.ok(segs.at(-1).genres.includes('techno'));
    assert.ok(!segs.at(-1).genres.includes('melodic house'));
    assert.ok(segs.at(-1).energyEnd >= 0.8);
    assert.ok(segs.at(-1).energyEnd - segs[0].energyStart >= 0.25, 'it builds');
    for (let i = 1; i < segs.length; i++) assert.ok(segs[i].energyStart >= segs[i - 1].energyStart, 'never steps back');
    assert.ok(segs.at(-1).bpmMax >= 128, 'techno tempo at the end');
    assert.ok(spec.searchQueries.includes('energetic techno'));
    assert.match(spec.label, /melodic house/i);
    assertValidJourney(journey('Start with melodic house and gradually build into energetic techno.'));
  });

  test('"Something for a late-night drive."', () => {
    const spec = parseMoodText('Something for a late-night drive.');
    const genres = spec.segments.flatMap((s) => s.genres);
    assert.ok(genres.includes('synthwave') || genres.includes('deep house'));
    for (const s of spec.segments) {
      assert.ok(s.energyStart >= 0.3 && s.energyStart <= 0.65);
      assert.ok(s.energyEnd >= 0.3 && s.energyEnd <= 0.65);
    }
    assertValidJourney(journey('Something for a late-night drive.'));
  });

  test('"A high-energy club set that never loses momentum."', () => {
    const spec = parseMoodText('A high-energy club set that never loses momentum.');
    const j = journeyFromSpec(spec, { text: 'x' });
    const e = sample(j);
    assert.ok(Math.min(...e) >= 0.78, `never drops: min ${Math.min(...e)}`);
    assert.ok(spec.segments[0].genres.some((g) => ['tech house', 'house', 'techno'].includes(g)));
    // Never loses momentum: no segment ends lower than it started.
    for (const s of spec.segments) assert.ok(s.energyEnd >= s.energyStart);
  });

  test('"Start chill and gradually get more intense."', () => {
    const spec = parseMoodText('Start chill and gradually get more intense.');
    const segs = spec.segments;
    assert.ok(segs[0].energyStart <= 0.4);
    assert.ok(segs.at(-1).energyEnd >= 0.75);
    assert.ok(segs[0].genres.some((g) => ['chillout', 'downtempo', 'lo-fi'].includes(g)));
    assert.ok(!segs.at(-1).genres.includes('lo-fi'));
    const e = sample(journeyFromSpec(spec, {}));
    for (let i = 1; i < e.length; i++) assert.ok(e[i] >= e[i - 1] - 1e-9, 'gradual, monotone build');
  });

  test('other phrasings and familiarity words', () => {
    const from = parseMoodText('from deep house to tech house');
    assert.ok(from.segments[0].genres.includes('deep house'));
    assert.ok(from.segments.at(-1).genres.includes('tech house'));
    assert.equal(parseMoodText('Party hits everyone knows').familiarity, 0.75);
    assert.equal(parseMoodText('underground techno').familiarity, 0.1);
    const wind = parseMoodText('Start with techno and wind down to ambient');
    assert.ok(wind.segments.at(-1).energyEnd < wind.segments[0].energyStart);
    const empty = parseMoodText('');
    assert.ok(empty.segments.length > 0);
    assertValidJourney(journeyFromSpec(empty, {}));
  });
});
