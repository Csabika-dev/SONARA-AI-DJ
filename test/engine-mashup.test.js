import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  scorePair, alignVocals, rankMashups, mashupRate, bestTranspose,
  MASHUP_MIN_SCORE, MAX_MASHUP_STRETCH, MAX_MASHUP_SEMITONES,
} from '../src/engine/mashup.js';
import { semitonesForRate, foldBpm } from '../src/engine/tempo.js';
import { toCamelot, transposeCamelot } from '../src/engine/camelot.js';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);
const onGrid = (t, offset, step, eps = 1e-3) => {
  const k = (t - offset) / step;
  return Math.abs(k - Math.round(k)) * step <= eps;
};

/** A fully analysed track. Vocal regions default to four sung blocks on the 120 BPM grid. */
function track(over = {}) {
  const bpm = over.bpm ?? 120;
  return {
    id: over.id ?? 'v',
    bpm,
    key: '8A',
    duration: 240,
    energy: 0.6,
    genres: ['house'],
    estimated: false,
    meter: 4,
    meterConfidence: 0.6,
    sectionLabels: [],
    vocalRegions: [{ start: 32.2, end: 46 }, { start: 64.1, end: 78 }, { start: 128.3, end: 142 }, { start: 160, end: 175 }],
    ...over,
    structure: { beatOffset: 0, beatInterval: 60 / bpm, phraseBeats: 32, introEnd: 16, outroStart: 224, drops: [], ...(over.structure || {}) },
  };
}
const inst = (over = {}) => track({ id: 'i', vocalRegions: [], ...over });

describe('mashupRate / bestTranspose', () => {
  test('rate brings the folded vocal tempo onto the instrumental tempo', () => {
    const r = mashupRate(120, 126);
    close(r.rate, 1.05);
    assert.equal(r.folded, false);
    const h = mashupRate(63, 126);
    close(h.rate, 1);
    assert.equal(h.folded, true);
    close(h.beatRatio, 2);
    const d = mashupRate(250, 126);
    assert.equal(d.folded, true);
    close(d.beatRatio, 0.5);
    close(foldBpm(250, 126) * d.rate, 126);
    assert.equal(mashupRate(0, 120), null);
  });

  test('best transpose stays within ±2 semitones and prefers no shift on ties', () => {
    assert.deepEqual(bestTranspose('8A', '8A').semitones, 0);
    const up = bestTranspose(toCamelot(7, 'minor'), '8A'); // G minor -> A minor: +2
    assert.equal(up.semitones, 2);
    assert.equal(up.key, '8A');
    for (let pc = 0; pc < 12; pc++) {
      for (const mode of ['major', 'minor']) {
        const b = bestTranspose(toCamelot(pc, mode), '8A');
        assert.ok(Math.abs(b.semitones) <= MAX_MASHUP_SEMITONES);
        assert.equal(b.key, transposeCamelot(toCamelot(pc, mode), b.semitones));
      }
    }
    assert.equal(bestTranspose(null, '8A'), null);
    assert.equal(bestTranspose('8A', 'nope'), null);
  });
});

describe('scorePair', () => {
  test('a well matched pair is accepted with sane fields', () => {
    const r = scorePair(track({ bpm: 122 }), inst({ bpm: 124 }));
    assert.equal(r.ok, true, JSON.stringify(r.reasons));
    assert.ok(r.score >= MASHUP_MIN_SCORE && r.score <= 1);
    close(r.rate, 124 / 122, 1e-5);
    assert.equal(r.targetBpm, 124);
    assert.equal(r.semitones, 0);
    assert.equal(r.refuse, undefined);
    assert.ok(r.reasons.every((x) => typeof x.code === 'string' && typeof x.text === 'string' && x.text.length));
  });

  test('deterministic', () => {
    assert.deepEqual(scorePair(track({ bpm: 121 }), inst()), scorePair(track({ bpm: 121 }), inst()));
  });

  test('monotonic in tempo distance', () => {
    const scores = [124, 126, 129, 132, 136].map((b) => scorePair(track({ bpm: b }), inst({ bpm: 124 })).score);
    for (let i = 1; i < scores.length; i++) assert.ok(scores[i] <= scores[i - 1], `${scores}`);
    assert.ok(scores[scores.length - 1] < scores[1]);
  });

  test('monotonic in key distance (pitch shift is penalised per semitone)', () => {
    const am = scorePair(track({ key: '8A' }), inst({ key: '8A' }));
    const one = scorePair(track({ key: toCamelot(10, 'minor') }), inst({ key: '8A' })); // A#m -> -1
    const two = scorePair(track({ key: toCamelot(11, 'minor') }), inst({ key: '8A' })); // Bm -> -2
    assert.equal(one.semitones, -1);
    assert.equal(two.semitones, -2);
    assert.ok(am.score > one.score && one.score > two.score, `${am.score} ${one.score} ${two.score}`);
  });

  test('half / double tempo folding is accepted, slightly below a straight match', () => {
    const straight = scorePair(track({ bpm: 124 }), inst({ bpm: 124 }));
    const half = scorePair(track({ bpm: 62 }), inst({ bpm: 124 }));
    const dbl = scorePair(track({ bpm: 128 }), inst({ bpm: 64 }));
    assert.equal(half.ok, true);
    assert.equal(half.folded, true);
    close(half.rate, 1);
    close(half.beatRatio, 2);
    assert.ok(half.reasons.some((x) => x.code === 'tempo-folded'));
    assert.ok(half.score < straight.score);
    assert.equal(dbl.ok, true);
    close(dbl.beatRatio, 0.5);
  });

  test('stretch and shift round-trip with semitonesForRate', () => {
    for (const [vk, vb] of [[toCamelot(7, 'minor'), 118], [toCamelot(10, 'minor'), 130], ['8A', 62]]) {
      const v = track({ key: vk, bpm: vb });
      const r = scorePair(v, inst({ bpm: 124 }));
      assert.equal(r.ok, true, JSON.stringify(r.reasons));
      close(semitonesForRate(r.pitchRatio), r.semitones, 1e-9);
      close(2 ** (semitonesForRate(r.pitchRatio) / 12), r.pitchRatio, 1e-12);
      assert.equal(transposeCamelot(v.key, r.semitones), '8A');
      close(foldBpm(vb, 124) * r.rate, 124, 1e-3);
      // Without key-lock, the stretch alone would shift the pitch by semitonesForRate(rate): small within ±12 %.
      assert.ok(Math.abs(semitonesForRate(r.rate)) <= semitonesForRate(1 + MAX_MASHUP_STRETCH) + 1e-9);
    }
  });

  const refusals = [
    ['same-track', () => { const t = track(); return [t, t]; }],
    ['not-analysed', () => [track({ estimated: true }), inst()]],
    ['not-analysed', () => [null, inst()]],
    ['tempo-unknown', () => [track({ bpm: 0 }), inst()]],
    ['tempo-too-far', () => [track({ bpm: 141 }), inst({ bpm: 124 })]],
    ['key-unknown', () => [track({ key: null }), inst()]],
    ['key-clash', () => [track({ key: toCamelot(6, 'major') }), inst({ key: '8A' })]],
    ['meter-mismatch', () => [track({ meter: 3 }), inst({ meter: 4 })]],
    ['meter-uncertain', () => [track({ meterConfidence: 0.05 }), inst()]],
    ['meter-uncertain', () => [track(), inst({ meterConfidence: null })]],
    ['drift', () => [track({ drift: true }), inst()]],
    ['drift', () => [track(), inst({ drift: { detected: true, ms: 60 } })]],
    ['vocals-unknown', () => [track({ vocalRegions: null }), inst()]],
    ['too-few-vocals', () => [track({ vocalRegions: [{ start: 30, end: 40 }] }), inst()]],
    ['inst-vocals-unknown', () => [track(), inst({ vocalRegions: null })]],
    ['inst-too-vocal', () => [track(), inst({ vocalRegions: [{ start: 0, end: 230 }] })]],
  ];
  for (const [code, make] of refusals) {
    test(`refuses: ${code}`, () => {
      const [v, i] = make();
      const r = scorePair(v, i);
      assert.equal(r.ok, false);
      assert.equal(r.score, 0);
      assert.ok(r.reasons.some((x) => x.code === code), `${code} not in ${r.reasons.map((x) => x.code)}`);
    });
  }

  test('drift can be flagged through opts (library Tracks do not carry it yet)', () => {
    assert.equal(scorePair(track(), inst()).ok, true);
    assert.equal(scorePair(track(), inst(), { drift: true }).refuse, 'drift');
    assert.equal(scorePair(track(), inst(), { drift: (t) => t.id === 'i' }).refuse, 'drift');
    assert.equal(scorePair(track(), inst(), { drift: (t) => t.id === 'zz' }).ok, true);
    assert.equal(scorePair(track({ analysis: { drift: { detected: true, ms: 40 } } }), inst()).refuse, 'drift');
    const pool = [track({ id: 'a' }), inst({ id: 'b' }), inst({ id: 'c' })];
    const all = rankMashups(pool, { limit: 50 });
    assert.ok(all.some((p) => p.inst.id === 'b'));
    const some = rankMashups(pool, { limit: 50, drift: (t) => t.id === 'b' });
    assert.ok(some.length > 0 && some.every((p) => p.inst.id !== 'b' && p.vocal.id !== 'b'));
  });

  test('accepts just inside the 12 % stretch limit and the limit cannot be loosened', () => {
    assert.equal(scorePair(track({ bpm: 139 }), inst({ bpm: 124 })).ok, true);
    assert.equal(scorePair(track({ bpm: 141 }), inst({ bpm: 124 }), { maxStretch: 0.5 }).refuse, 'tempo-too-far');
    assert.equal(scorePair(track({ bpm: 130 }), inst({ bpm: 124 }), { maxStretch: 0.02 }).refuse, 'tempo-too-far');
  });

  test('an instrumental stem makes a sung instrumental track usable', () => {
    const sung = inst({ vocalRegions: [{ start: 0, end: 230 }] });
    assert.equal(scorePair(track(), sung, { instStem: true }).ok, true);
    assert.equal(scorePair(track(), sung, { instStem: (t) => t.id === 'i' }).ok, true);
    assert.equal(scorePair(track(), inst({ vocalRegions: null }), { instStem: true }).ok, true);
  });

  test('energy and genre fit raise the score', () => {
    const near = scorePair(track({ energy: 0.6 }), inst({ energy: 0.62 })).score;
    const far = scorePair(track({ energy: 0.1 }), inst({ energy: 0.9 })).score;
    assert.ok(near > far);
    const same = scorePair(track({ genres: ['house'] }), inst({ genres: ['house'] })).score;
    const other = scorePair(track({ genres: ['metal'] }), inst({ genres: ['house'] })).score;
    assert.ok(same > other);
  });
});

describe('alignVocals', () => {
  const check = (a, v, i) => {
    const vg = { offset: v.structure.beatOffset, bar: 4 * v.structure.beatInterval };
    const iphrase = 32 * i.structure.beatInterval;
    let prev = -Infinity;
    for (const c of a.clips) {
      assert.ok(onGrid(c.srcDownbeat, vg.offset, vg.bar), `src downbeat ${c.srcDownbeat}`);
      assert.ok(onGrid(c.srcEnd, vg.offset, vg.bar), `src end ${c.srcEnd}`);
      assert.ok(onGrid(c.dstDownbeat, i.structure.beatOffset, iphrase), `dst downbeat ${c.dstDownbeat}`);
      assert.ok(c.pickup >= 0 && c.pickup <= vg.bar / 2 + 1e-6);
      close(c.srcStart, c.srcDownbeat - c.pickup, 1e-3);
      close(c.dstStart, c.dstDownbeat - c.pickup / a.rate, 1e-3);
      close(c.dstEnd - c.dstDownbeat, (c.srcEnd - c.srcDownbeat) / a.rate, 1e-3);
      assert.ok(c.dstStart >= prev - 1e-6, 'clips overlap');
      assert.ok(c.dstStart >= 0 && c.dstEnd <= a.length + 1e-6);
      assert.ok(Number.isInteger(c.bars) && c.bars >= 1);
      prev = c.dstEnd;
      // Never cut inside a vocal region.
      for (const r of v.vocalRegions) {
        if (r.end > c.srcStart && r.start < c.srcEnd) assert.ok(r.start >= c.srcStart - 1e-6 && r.end <= c.srcEnd + 1e-6, `cut ${JSON.stringify(r)}`);
      }
    }
  };

  test('clips start on downbeats, sit on phrase slots and never overlap', () => {
    const v = track({ bpm: 120 }), i = inst({ bpm: 124 });
    const a = alignVocals(v, i, { rate: 124 / 120 });
    assert.equal(a.ok, true);
    assert.ok(a.clips.length >= 2, JSON.stringify(a));
    check(a, v, i);
    assert.deepEqual(alignVocals(v, i, { rate: 124 / 120 }), a);
  });

  test('anacrusis: a clip starts at the region onset, its downbeat lands on the phrase', () => {
    // A one-beat pickup (0.5 s at 120 BPM) before the downbeat at 64 s.
    const v = track({ vocalRegions: [{ start: 63.5, end: 76 }] });
    const i = inst({ bpm: 120 });
    const a = alignVocals(v, i, { rate: 1 });
    assert.equal(a.clips.length, 1);
    const c = a.clips[0];
    close(c.pickup, 0.5, 1e-6);
    close(c.srcStart, 63.5, 1e-6);
    close(c.srcDownbeat, 64, 1e-6);
    close(c.dstStart, c.dstDownbeat - 0.5, 1e-6);
    check(a, v, i);
  });

  test('a late entry (after the downbeat) is anchored on the earlier downbeat without pickup', () => {
    const v = track({ vocalRegions: [{ start: 64.3, end: 76 }] });
    const a = alignVocals(v, inst({ bpm: 120 }), { rate: 1 });
    assert.equal(a.clips[0].pickup, 0);
    close(a.clips[0].srcStart, 64, 1e-6);
  });

  test('whole phrases: a block entering a bar into the phrase is cut from the phrase start and to the phrase end', () => {
    // 120 BPM: bar 2 s, phrase 16 s. Singing from 66.1 (bar 2 of the phrase at 64) to 75.
    const v = track({ vocalRegions: [{ start: 66.1, end: 75 }] });
    const i = inst({ bpm: 120 });
    const a = alignVocals(v, i, { rate: 1 });
    check(a, v, i);
    close(a.clips[0].srcStart, 64, 1e-6);
    close(a.clips[0].srcEnd, 80, 1e-6);
    assert.equal(a.clips[0].bars, 8);
  });

  test('a long sung block is one clip spanning whole phrases (never cut mid region)', () => {
    const v = track({ vocalRegions: [{ start: 32, end: 50 }, { start: 50.3, end: 70 }] });
    const i = inst({ bpm: 120 });
    const a = alignVocals(v, i, { rate: 1 });
    assert.equal(a.clips.length, 1);
    assert.equal(a.clips[0].slotBars % 8, 0);
    check(a, v, i);
  });

  test('pickup of the next block never overlaps the previous clip', () => {
    // Second region starts 0.4 s before the downbeat at 48, first ends at 47.3: blocks must merge.
    const v = track({ vocalRegions: [{ start: 33, end: 47.3 }, { start: 47.6, end: 60 }] });
    const i = inst({ bpm: 120 });
    const a = alignVocals(v, i, { rate: 1, restPhrases: 0 });
    check(a, v, i);
    assert.equal(a.clips.length, 1);
  });

  test('arrangement: instrumental intro, entry on a phrase boundary, outro and builds stay instrumental', () => {
    const i = inst({
      bpm: 120,
      sectionLabels: [
        { start: 0, end: 32, label: 'intro' }, { start: 32, end: 64, label: 'verse' }, { start: 64, end: 80, label: 'build' },
        { start: 80, end: 112, label: 'drop' }, { start: 112, end: 208, label: 'verse' }, { start: 208, end: 240, label: 'outro' },
      ],
      structure: { introEnd: 32, outroStart: 208 },
    });
    const v = track({ sectionLabels: [{ start: 60, end: 80, label: 'chorus' }] });
    const a = alignVocals(v, i, { rate: 1 });
    assert.ok(a.clips.length >= 1);
    check(a, v, i);
    assert.ok(a.entry >= 32, `entry ${a.entry}`);
    for (const c of a.clips) {
      assert.ok(c.dstEnd <= 208 + 1e-6, 'vocal in the outro');
      assert.ok(c.dstEnd <= 64 + 1e-6 || c.dstDownbeat >= 80 - 1e-6, 'vocal over the build');
    }
    const chorus = a.clips.find((c) => c.label === 'chorus');
    assert.ok(chorus && chorus.instLabel === 'drop', JSON.stringify(a.clips));
    assert.equal(a.arrangement[0].role, 'intro');
    assert.equal(a.arrangement[a.arrangement.length - 1].role, 'outro');
    assert.ok(a.arrangement.some((x) => x.role === 'build'));
    assert.ok(a.arrangement.some((x) => x.role === 'vocal'));
    for (let k = 1; k < a.arrangement.length; k++) close(a.arrangement[k].start, a.arrangement[k - 1].end, 1e-6);
  });

  test('breathing room: at least one free phrase between clips by default', () => {
    const v = track(), i = inst({ bpm: 120 });
    const a = alignVocals(v, i, { rate: 1 });
    assert.ok(a.clips.length >= 2);
    const phrase = 16;
    for (let k = 1; k < a.clips.length; k++) {
      const prevSlotEnd = a.clips[k - 1].dstDownbeat + a.clips[k - 1].slotBars * 2;
      assert.ok(a.clips[k].dstDownbeat >= prevSlotEnd + phrase - 1e-6);
    }
  });

  test('without an instrumental stem, clips avoid the instrumental track\'s own vocals', () => {
    const i = inst({ bpm: 120, vocalRegions: [{ start: 48, end: 112 }] });
    const v = track();
    const a = alignVocals(v, i, { rate: 1 });
    check(a, v, i);
    for (const c of a.clips) assert.ok(c.dstEnd <= 48 + 1e-6 || c.dstDownbeat >= 112 - 1e-6, JSON.stringify(c));
    const s = alignVocals(v, i, { rate: 1, instStem: true });
    assert.ok(s.clips.some((c) => c.dstDownbeat >= 48 && c.dstDownbeat < 112));
  });

  test('an instStem predicate returning false still keeps clips off the instrumental\'s own vocals', () => {
    const i = inst({ bpm: 120, vocalRegions: [{ start: 48, end: 112 }] });
    const v = track();
    const a = alignVocals(v, i, { rate: 1, instStem: (t) => t.id === 'someone-else' });
    assert.ok(a.clips.length > 0);
    for (const c of a.clips) assert.ok(c.dstEnd <= 48 + 1e-6 || c.dstDownbeat >= 112 - 1e-6, JSON.stringify(c));
    const s = alignVocals(v, i, { rate: 1, instStem: (t) => t.id === 'i' });
    assert.ok(s.clips.some((c) => c.dstDownbeat >= 48 && c.dstDownbeat < 112));
  });

  for (const ibpm of [124, 127, 123.7, 131]) {
    for (const restPhrases of [0, 1]) {
      test(`arrangement matches the clips at ${ibpm} BPM with a beat offset (restPhrases ${restPhrases})`, () => {
        const v = track({ bpm: 122, duration: 300, vocalRegions: [{ start: 32.2, end: 46 }, { start: 64.1, end: 78 }, { start: 128.3, end: 142 }, { start: 160, end: 175 }, { start: 200, end: 214 }] });
        const i = inst({ bpm: ibpm, duration: 300, structure: { beatOffset: 0.37, introEnd: 0, outroStart: 300 } });
        const a = alignVocals(v, i, { restPhrases });
        assert.equal(a.ok, true);
        check(a, v, i);
        assert.ok(a.clips.length >= 2, JSON.stringify(a.clips));
        const phrase = 32 * 60 / ibpm;
        const off = 0.37;
        // Expected role per phrase index from the clips' [dstDownbeat, dstEnd) spans.
        const vocalK = new Set();
        for (const c of a.clips) {
          const k0 = Math.round((c.dstDownbeat - off) / phrase);
          const n = Math.max(1, Math.ceil((c.dstEnd - c.dstDownbeat) / phrase - 1e-3));
          for (let k = k0; k < k0 + n; k++) vocalK.add(k);
        }
        let seenRest = 0;
        for (const sec of a.arrangement) {
          if (sec.phrases === 0) continue;
          const k0 = Math.round((sec.start - off) / phrase);
          for (let k = k0; k < k0 + sec.phrases; k++) {
            if (sec.role === 'vocal') assert.ok(vocalK.has(k), `phrase ${k} wrongly vocal: ${JSON.stringify(a.arrangement)}`);
            else assert.ok(!vocalK.has(k), `phrase ${k} should be vocal: ${JSON.stringify(a.arrangement)}`);
          }
        }
        for (let n = 1; n < a.clips.length; n++) {
          const kPrevEnd = Math.round((a.clips[n - 1].dstDownbeat - off) / phrase) + a.clips[n - 1].slotBars / 8;
          const kNext = Math.round((a.clips[n].dstDownbeat - off) / phrase);
          assert.ok(kNext - kPrevEnd >= restPhrases, 'rest phrases respected');
          for (let k = kPrevEnd; k < kNext; k++) {
            const sec = a.arrangement.find((x) => x.phrases > 0 && Math.round((x.start - off) / phrase) <= k && k < Math.round((x.start - off) / phrase) + x.phrases);
            assert.equal(sec.role, 'instrumental', `rest phrase ${k}: ${JSON.stringify(a.arrangement)}`);
            seenRest++;
          }
        }
        if (restPhrases) assert.ok(seenRest > 0);
        // Intro: the phrase(s) before the entry are not vocal.
        const kEntry = Math.round((a.entry - off) / phrase);
        assert.ok(kEntry >= 1);
        assert.ok(!vocalK.has(kEntry - 1));
        if (restPhrases === 0) {
          // Adjacent placement is allowed: some clip pair should sit back to back (or at least no gap forced).
          const back = a.clips.some((c, n) => n > 0 && Math.round((c.dstDownbeat - off) / phrase) === Math.round((a.clips[n - 1].dstDownbeat - off) / phrase) + a.clips[n - 1].slotBars / 8);
          assert.ok(back, JSON.stringify(a.clips));
        }
      });
    }
  }

  test('half-time vocal: stretched spans follow the rate and still land on phrases', () => {
    const v = track({ bpm: 62 }), i = inst({ bpm: 124 });
    const r = scorePair(v, i);
    const a = alignVocals(v, i, { rate: r.rate, semitones: r.semitones });
    assert.equal(a.ok, true);
    check(a, v, i);
  });

  test('vocal grid offset and stretched rate', () => {
    const v = track({ bpm: 118, structure: { beatOffset: 0.37 }, vocalRegions: [{ start: 41, end: 55 }, { start: 90.2, end: 110 }] });
    const i = inst({ bpm: 126, structure: { beatOffset: 0.21 } });
    const a = alignVocals(v, i);
    close(a.rate, 126 / 118, 1e-9);
    assert.ok(a.clips.length >= 1);
    check(a, v, i);
  });

  test('empty and insufficient data', () => {
    assert.equal(alignVocals(null, inst()).ok, false);
    assert.equal(alignVocals(track(), null).ok, false);
    assert.equal(alignVocals(track({ vocalRegions: [] }), inst()).reason, 'no-vocals');
    assert.equal(alignVocals(track({ vocalRegions: null }), inst()).reason, 'no-vocals');
    assert.equal(alignVocals(track({ bpm: 0 }), inst()).reason, 'not-analysed');
    const short = alignVocals(track(), inst({ duration: 20, structure: { introEnd: 0, outroStart: 20 } }));
    assert.equal(short.ok, false);
    assert.deepEqual(short.clips, []);
    const noRoom = alignVocals(track(), inst({ vocalRegions: [{ start: 0, end: 240 }] }));
    assert.equal(noRoom.ok, false);
    assert.equal(noRoom.reason, 'no-slot');
    assert.ok(noRoom.unplaced > 0);
  });
});

describe('rankMashups', () => {
  const pool = [
    track({ id: 'a', bpm: 124, key: '8A' }),
    inst({ id: 'b', bpm: 125, key: '8A', energy: 0.8 }),
    inst({ id: 'c', bpm: 123, key: '8A', energy: 0.3 }),
    track({ id: 'd', bpm: 150, key: '8A' }),
    track({ id: 'e', bpm: 124, key: toCamelot(6, 'major') }),
    track({ id: 'f', bpm: 124, key: '8A', drift: true }),
  ];

  test('sorted, never under the threshold, never refused pairs', () => {
    const list = rankMashups(pool, { limit: 50 });
    assert.ok(list.length > 0);
    for (let k = 1; k < list.length; k++) assert.ok(list[k].rank <= list[k - 1].rank);
    for (const p of list) {
      assert.ok(p.score >= MASHUP_MIN_SCORE);
      assert.notEqual(p.vocal.id, p.inst.id);
      assert.ok(!['d', 'e', 'f'].includes(p.vocal.id) && !['d', 'e', 'f'].includes(p.inst.id), `${p.vocal.id}|${p.inst.id}`);
      assert.equal(scorePair(p.vocal, p.inst).ok, true);
    }
    assert.deepEqual(rankMashups(pool, { limit: 50 }), list);
  });

  test('fixed vocal / inst side, limit and minScore', () => {
    const v = rankMashups(pool, { vocal: pool[0] });
    assert.ok(v.every((p) => p.vocal === pool[0]));
    const i = rankMashups(pool, { inst: pool[1] });
    assert.ok(i.every((p) => p.inst === pool[1]));
    assert.equal(rankMashups(pool, { limit: 1 }).length, 1);
    assert.deepEqual(rankMashups(pool, { minScore: 1.01 }), []);
    const lowered = rankMashups(pool, { minScore: 0, limit: 50 });
    assert.ok(lowered.every((p) => p.score >= MASHUP_MIN_SCORE));
  });

  test('journey target reorders by the instrumental\'s energy', () => {
    const hot = rankMashups(pool, { vocal: pool[0], journeyTarget: { energy: 0.85 } });
    const cool = rankMashups(pool, { vocal: pool[0], journeyTarget: { energy: 0.25 } });
    assert.equal(hot[0].inst.id, 'b');
    assert.equal(cool[0].inst.id, 'c');
  });

  test('empty pool', () => {
    assert.deepEqual(rankMashups([]), []);
    assert.deepEqual(rankMashups(null), []);
  });
});
