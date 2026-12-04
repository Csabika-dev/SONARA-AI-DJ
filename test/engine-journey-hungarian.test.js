// "Describe a vibe" in Hungarian: parseMoodText maps Hungarian keywords onto the concepts it already knows.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { journeyFromSpec, parseMoodText, targetAt, translateHungarianVibe } from '../src/engine/journey.js';

const avgEnergy = (spec) => spec.segments.reduce((s, g) => s + g.share * (g.energyStart + g.energyEnd) / 2, 0);
const allGenres = (spec) => new Set(spec.segments.flatMap((g) => g.genres));

describe('parseMoodText: Hungarian synonyms', () => {
  test('"nyugis" (and its suffixed forms) reads as chill: low energy, chill genres', () => {
    for (const text of ['nyugis', 'valami nyugisat', 'Nyugis vasárnap délután']) {
      const spec = parseMoodText(text);
      assert.ok(avgEnergy(spec) < 0.45, `${text}: energy ${avgEnergy(spec)}`);
      assert.ok(allGenres(spec).has('chillout') || allGenres(spec).has('lo-fi'), text);
    }
  });

  test('"pörgős" is high energy and "buli" is a party: pörgős buli plans a loud tech house / techno set', () => {
    const chill = parseMoodText('nyugis');
    const party = parseMoodText('pörgős buli');
    assert.ok(avgEnergy(party) > 0.75, `energy ${avgEnergy(party)}`);
    assert.ok(avgEnergy(party) > avgEnergy(chill) + 0.3);
    assert.ok(allGenres(parseMoodText('buli')).has('tech house'));
  });

  test('"késő esti" is late night: deep house / minimal, medium energy', () => {
    const spec = parseMoodText('késő esti hangulat');
    const g = allGenres(spec);
    assert.ok(g.has('deep house') && g.has('minimal techno'), [...g].join(','));
    assert.ok(avgEnergy(spec) > 0.35 && avgEnergy(spec) < 0.65);
  });

  test('"kezdj …, aztán fokozatosan építkezz …" is a two-phase gradual build', () => {
    const spec = parseMoodText('Kezdj nyugisan, aztán fokozatosan építkezz technóig');
    assert.equal(spec.segments.length, 3, 'start, bridge, end');
    assert.deepEqual(spec.segments.map((s) => s.share), [0.3, 0.4, 0.3], '"fokozatosan" (gradually) spends longer in the bridge');
    assert.ok(spec.segments[0].genres.includes('chillout'));
    assert.ok(spec.segments[2].genres.includes('techno'));
    assert.ok(spec.segments[2].energyEnd > spec.segments[0].energyStart + 0.3, 'it builds');
    const j = journeyFromSpec(spec, { moodId: 'custom', text: 'x' });
    assert.ok(targetAt(j, j.durationMin * 0.95).energy > targetAt(j, j.durationMin * 0.05).energy + 0.2);
  });

  test('genre words with Hungarian suffixes are recognised (house-zal, kemény technóig)', () => {
    const spec = parseMoodText('kezdj deep house-zal és építkezz kemény technóig');
    assert.ok(spec.segments[0].genres.includes('deep house'));
    assert.ok(spec.segments.at(-1).genres.includes('hard techno'));
    assert.ok(spec.segments.at(-1).energyEnd > spec.segments[0].energyStart);
  });

  test('wind-down words ("levezetés") lower the energy at the end', () => {
    const spec = parseMoodText('kezdj pörgősen, majd vezesd le nyugisan');
    assert.ok(spec.segments.at(-1).energyEnd < spec.segments[0].energyStart, JSON.stringify(spec.segments.map((s) => [s.energyStart, s.energyEnd])));
  });

  test('a Hungarian description keeps the listener\'s own words as the label', () => {
    assert.equal(parseMoodText('kezdj nyugisan, aztán építkezz').label, 'Kezdj nyugisan, aztán építkezz');
    assert.equal(parseMoodText('pörgős buli').label, 'Pörgős buli');
  });

  test('English descriptions are untouched by the Hungarian table', () => {
    assert.equal(translateHungarianVibe('start melodic, build into peak-time techno, never lose momentum'), null);
    assert.equal(translateHungarianVibe('late night drive with a strand of synthwave'), null);
    assert.equal(parseMoodText('start melodic, build into peak-time techno').label, 'Melodic → peak-time techno');
  });

  test('lengthened stems: "kezdj lazán…" opens chill like "nyugisan"; "lazább", "naplementében", "zenét" translate', () => {
    assert.equal(translateHungarianVibe('kezdj lazán, aztán fokozatosan építkezz technóig'),
      'start with chill, then move to gradually build techno');
    const spec = parseMoodText('kezdj lazán, aztán fokozatosan építkezz technóig');
    assert.ok(spec.segments[0].genres.includes('chillout'), spec.segments[0].genres.join(','));
    assert.ok(spec.segments[2].genres.includes('techno'));
    assert.notEqual(translateHungarianVibe('lazább house'), null);
    assert.ok(avgEnergy(parseMoodText('lazább house')) < 0.45);
    assert.equal(translateHungarianVibe('naplementében'), 'sunset');
    assert.equal(translateHungarianVibe('éjjel'), 'late night');
    assert.equal(translateHungarianVibe('éjszakára'), 'late night');
    assert.equal(translateHungarianVibe('esti'), 'night');
    assert.equal(translateHungarianVibe('estimated tempo'), null, 'English words that start like "este" stay');
  });

  test('"egyre …-abb/-ebb" builds up: rising energy, not a flat hard-techno set', () => {
    for (const text of ['egyre pörgősebb', 'egyre keményebb techno', 'egyre gyorsabb', 'egyre inkább techno']) {
      const spec = parseMoodText(text);
      const first = spec.segments[0].energyStart;
      const last = spec.segments.at(-1).energyEnd;
      assert.ok(last > first + 0.2, `${text}: ${first} -> ${last}`);
    }
    const harder = parseMoodText('egyre keményebb techno');
    assert.ok(!allGenres(harder).has('hard techno'), [...allGenres(harder)].join(','));
    assert.ok(allGenres(harder).has('techno'));
    assert.ok(parseMoodText('egyre pörgősebb').segments.at(-1).energyEnd > 0.8);
    assert.equal(translateHungarianVibe('egyre lazább'), 'wind down to softer chill', '"egyre" with a softer word winds down');
  });

  test('translateHungarianVibe: whole words only, suffixes included', () => {
    assert.equal(translateHungarianVibe('nyugisan'), 'chill');
    assert.equal(translateHungarianVibe('majdnem nyugis'), 'majdnem chill', '"majd" (then) does not eat "majdnem"');
    assert.equal(translateHungarianVibe('fokozatosan építkezz'), 'gradually build');
  });
});
