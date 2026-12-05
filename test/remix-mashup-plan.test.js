// Remix Studio phase 4: the mashup RenderPlan (src/remix/mashupPlan.js). Pure, no audio.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  MASHUP_REFUSALS, buildMashupPlan, mashupAnalysis, mashupKey, mashupTitle, mashupTrack, normalizeMashup, scoreMashup,
} from '../src/remix/mashupPlan.js';
import { POP_SONG, vocalAnalysis } from './remix-fakes.js';

const VOCAL = vocalAnalysis({ bpm: 124, offset: 0.3, meterConfidence: 0.6, ...POP_SONG });
const INST = vocalAnalysis({ bpm: 126, offset: 0.5, meterConfidence: 0.6, bars: 112, labels: [[0, 16, 'intro'], [16, 48, 'verse'], [48, 64, 'drop'], [96, 112, 'outro']], lufs: -10 });
const A = mashupTrack({ id: 'a'.repeat(16), title: 'Vocal Song' }, VOCAL);
const B = mashupTrack({ id: 'b'.repeat(16), title: 'Beat Song' }, INST);

describe('mashup request', () => {
  test('defaults and checks', () => {
    const r = normalizeMashup({});
    assert.equal(r.ok, true);
    assert.deepEqual(r.value, { kind: 'mashup', quality: 'fast', vocalLevel: 0, effects: 0.5, seed: 1, mix: {} });
    assert.equal(normalizeMashup({ vocalLevel: 9 }).ok, false);
    assert.equal(normalizeMashup({ effects: 2 }).ok, false);
    assert.equal(normalizeMashup({ mix: { nope: false } }).ok, false);
    assert.deepEqual(normalizeMashup({ mix: { reverb: false } }).value.mix, { reverb: { on: false } });
  });

  test('key depends on both sources and the settings; title names both', () => {
    const spec = normalizeMashup({}).value;
    const ids = { vocalTrackId: 'a', vocalFingerprint: '1-1', instTrackId: 'b', instFingerprint: '2-2' };
    assert.notEqual(mashupKey(spec, ids), mashupKey(spec, { ...ids, vocalTrackId: 'b', instTrackId: 'a' }));
    assert.notEqual(mashupKey(spec, ids), mashupKey({ ...spec, vocalLevel: 2 }, ids));
    assert.equal(mashupTitle('One', 'Two'), 'One x Two (Mashup)');
  });

  test('refusal codes are the scorer’s', () => {
    assert.ok(MASHUP_REFUSALS.includes('key-clash') && MASHUP_REFUSALS.includes('no-slot'));
    const clash = mashupTrack({ id: 'c'.repeat(16) }, { ...INST, key: { tonic: 'D#', mode: 'major', camelot: '5B', confidence: 0.8 } });
    assert.equal(scoreMashup(A, clash).refuse, 'key-clash');
    const drifting = mashupTrack({ id: 'd'.repeat(16) }, { ...INST, drift: { detected: true, ms: 40 } });
    assert.equal(scoreMashup(A, drifting).refuse, 'drift');
    assert.equal(scoreMashup(A, A).refuse, 'same-track');
  });

  test('a vocal track without measured regions is provisional until the stems exist', () => {
    const noRegions = mashupTrack({ id: 'a'.repeat(16) }, { ...VOCAL, vocalRegions: undefined });
    assert.equal(scoreMashup(noRegions, B).refuse, 'vocals-unknown');
    assert.equal(scoreMashup(noRegions, B, { provisional: true }).ok, true);
  });
});

describe('mashup plan', () => {
  const score = scoreMashup(A, B);
  const plan = buildMashupPlan(A, B, score, { spec: normalizeMashup({ vocalLevel: 1.5 }).value, instAnalysis: INST });
  const vocalClips = plan.clips.filter((c) => c.stem === 'vocals');

  test('scores and builds', () => {
    assert.equal(score.ok, true, JSON.stringify(score.reasons));
    assert.equal(plan.kind, 'mashup');
    assert.equal(plan.stretch, 1, 'the bed is never stretched');
    assert.equal(plan.bpm, 126);
    assert.ok(vocalClips.length >= 2);
    assert.equal(plan.master.targetLufs, -10);
    assert.equal(plan.master.ceilingDbTP, -1);
  });

  test('the bed is B’s drums, bass and other from 0, unstretched', () => {
    const bed = plan.clips.filter((c) => c.stem !== 'vocals');
    assert.deepEqual(bed.map((c) => c.stem).sort(), ['bass', 'drums', 'other']);
    for (const c of bed) {
      assert.equal(c.at, 0);
      assert.equal(c.rate, undefined);
    }
    assert.equal(plan.stemSources.vocals, 'vocal');
    assert.equal(plan.stemSources.drums, 'inst');
  });

  test('every vocal clip is stretched on its own, its downbeat on one of B’s phrase starts', () => {
    const phrase = (60 / 126) * 32;
    let prevEnd = -Infinity;
    for (const c of vocalClips) {
      assert.ok(Math.abs(c.rate - 126 / 124) < 1e-4, `rate ${c.rate}`);
      assert.equal(c.semitones, 0);
      assert.ok(Number.isFinite(c.grid0) && c.grid0 >= c.from - 1e-6, 'source downbeat inside the clip');
      const k = (c.dstDownbeat - 0.5) / phrase;
      assert.ok(Math.abs(k - Math.round(k)) < 1e-3, `downbeat ${c.dstDownbeat} on a phrase start`);
      // the source downbeat maps exactly onto the destination downbeat
      assert.ok(Math.abs(c.at + (c.grid0 - c.from) / c.rate - c.dstDownbeat) < 2e-3);
      assert.ok(c.at >= prevEnd - 1e-3, 'clips never overlap');
      prevEnd = c.at + (c.to - c.from) / c.rate;
      assert.ok(c.fadeIn > 0 && c.fadeOut > 0);
    }
  });

  test('mix: vocal chain and level, B’s other ducked under the vocal, no kick ducking', () => {
    const bus = (id) => plan.mix.buses.find((b) => b.id === id);
    assert.equal(bus('vocals').gainDb, 1.5);
    assert.ok(bus('vocals').chain.some((b) => b.type === 'compressor' && b.on));
    assert.ok(bus('vocals').sends.some((s) => s.bus === 'reverb'));
    const other = bus('other');
    assert.equal(other.sidechain[0].key, 'vocals');
    assert.ok(other.sidechain[0].depthDb < 0 && other.sidechain[0].on);
    assert.equal(other.duck.key, 'vocals');
    assert.ok(plan.mix.buses.every((b) => b.sidechain.every((s) => s.key !== 'kick')));
    assert.equal(bus('beat'), undefined);
    const lim = plan.mix.master.find((b) => b.type === 'limiter');
    assert.equal(lim.ceilingDbTP, -1);
    assert.equal(lim.truePeak, true);
  });

  test('effects off and bypassed blocks', () => {
    const dry = buildMashupPlan(A, B, score, { spec: normalizeMashup({ effects: 0, mix: { sidechain: false } }).value, instAnalysis: INST });
    const other = dry.mix.buses.find((b) => b.id === 'other');
    assert.equal(other.sidechain[0].on, false);
    assert.equal(dry.mix.buses.find((b) => b.id === 'vocals').sends.length, 0);
  });

  test('refused scores throw their code', () => {
    assert.throws(() => buildMashupPlan(A, B, { ok: false, refuse: 'key-clash' }), (e) => e.code === 'key-clash');
    const short = mashupTrack({ id: 'e'.repeat(16) }, vocalAnalysis({ bpm: 126, meterConfidence: 0.6, bars: 20 }));
    assert.throws(() => buildMashupPlan(A, short, { ok: true, rate: 1, semitones: 0 }), (e) => e.code === 'no-slot');
  });

  test('the asset analysis is B’s grid and key with A’s vocals on the mashup timeline', () => {
    const { analysis } = mashupAnalysis({ loudness: { lufs: -10.2 }, bpm: 126 }, plan, INST, VOCAL, { duration: plan.duration });
    assert.equal(analysis.bpm, 126);
    assert.equal(analysis.beatOffset, 0.5);
    assert.equal(analysis.key.camelot, '8A');
    assert.equal(analysis.loudness.lufs, -10.2);
    assert.ok(analysis.vocalRegions.length >= 2);
    const first = vocalClips[0];
    assert.ok(analysis.vocalRegions[0].start >= first.at - 1e-3);
  });
});
