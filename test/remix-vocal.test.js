// Remix Studio phase 3: the mix chain (src/remix/mix.js) and the vocal-remix RenderPlan (src/remix/vocalRemix.js):
// JSON snapshots, bypass flags, the request check, the plan's grid / clips / hits / automation, and the analysis the
// rendered remix is stored with.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import { CEILING_DBTP, MIX_BLOCKS, defaultMix, mixChain, mixFlags, mixSettings } from '../src/remix/mix.js';
import {
  MAX_PLAN_SECONDS, VOCAL_REMIX_DEFAULTS, VOCAL_REMIX_ERRORS, buildVocalRemixPlan, checkVocalRemix, normalizeVocalRemix, remixVocalRegions, targetLoudness,
  vocalRemixAnalysis, vocalRemixKey, vocalRemixTitle,
} from '../src/remix/vocalRemix.js';
import { STYLE_IDS } from '../src/remix/beats.js';
import { validateAnalysis } from '../server/analysis-store.js';
import { localizeMessage } from '../web/i18n/index.js';
import { POP_SONG, vocalAnalysis } from './remix-fakes.js';
import { matchSnapshot } from './remix-snapshot.js';

const pop = (opts = {}) => vocalAnalysis({ ...POP_SONG, ...opts });
const spec = (over = {}) => normalizeVocalRemix({ ...over }).value;

describe('mix chain', () => {
  test('defaultMix: every block on, per-style flavour; snapshot of all nine styles', () => {
    const all = Object.fromEntries(STYLE_IDS.map((s) => [s, defaultMix(s)]));
    for (const s of STYLE_IDS) for (const b of MIX_BLOCKS) assert.equal(all[s][b].on, true, `${s}.${b}`);
    assert.ok(all['deep-house'].reverb.send > all.house.reverb.send);
    assert.ok(all.techno.sidechain.kickBassDb < all['hip-hop'].sidechain.kickBassDb);
    assert.equal(all.house.gainStaging.targetRmsDb, -18);
    assert.equal(all.house.vocalEq.hpfHz, 120);
    assert.equal(all.house.limiter.ceilingDbTP, CEILING_DBTP);
    matchSnapshot('mix-defaults', all);
  });

  test('mixChain: buses, sidechain keys, sends, returns, master; snapshot', () => {
    const chain = mixChain(mixSettings('house', { effects: 0.5, targetLufs: -11 }), { bpm: 124, vocalGainDb: 1.5 });
    assert.deepEqual(chain.buses.map((b) => b.id), ['vocals', 'bass', 'music', 'beat']);
    const bus = (id) => chain.buses.find((b) => b.id === id);
    assert.equal(bus('vocals').gainDb, 1.5);
    assert.deepEqual(bus('vocals').chain.map((b) => b.type), ['hpf', 'peak', 'highShelf', 'compressor']);
    assert.deepEqual(bus('vocals').sends.map((s) => s.bus), ['reverb', 'delay']);
    assert.equal(bus('bass').sidechain[0].key, 'kick');
    assert.equal(bus('beat').sidechain[0].key, 'vocals');
    assert.equal(bus('music').duck.key, 'vocals');
    assert.ok(bus('music').duck.hz >= 1000 && bus('music').duck.hz <= 4000, 'the dip is in 1-4 kHz');
    assert.deepEqual(chain.master.map((b) => b.type), ['compressor', 'loudness', 'limiter']);
    assert.equal(chain.master[1].targetLufs, -11);
    assert.equal(chain.master[2].ceilingDbTP, -1);
    assert.equal(chain.master[2].truePeak, true);
    // 3/4 of a beat at 124 BPM
    assert.ok(Math.abs(chain.returns[1].chain[0].seconds - 0.363) < 1e-3);
    matchSnapshot('mix-chain-house', chain);
  });

  test('every block can be bypassed; the effects slider scales the sends (0 = dry)', () => {
    for (const block of MIX_BLOCKS) {
      const s = mixSettings('techno', { bypass: { [block]: false } });
      assert.equal(s[block].on, false, block);
      assert.equal(mixFlags(s)[block], false);
      for (const other of MIX_BLOCKS) if (other !== block) assert.equal(s[other].on, true);
    }
    const off = mixChain(mixSettings('house', { bypass: { sidechain: { on: false }, limiter: false } }), { bpm: 124 });
    assert.ok(off.buses.every((b) => b.sidechain.every((x) => !x.on)));
    assert.equal(off.master[2].on, false);
    const dry = mixChain(mixSettings('house', { effects: 0 }), { bpm: 124 });
    assert.deepEqual(dry.buses[0].sends, []);
    const wet = mixSettings('house', { effects: 1 });
    assert.ok(wet.reverb.send > defaultMix('house').reverb.send);
    assert.equal(mixSettings('house', { bypass: { nonsense: false } }).limiter.on, true);
  });
});

describe('vocal remix: request', () => {
  test('normalizeVocalRemix: defaults, rounding, bypass flags; bad input refused', () => {
    const v = normalizeVocalRemix({});
    assert.equal(v.ok, true);
    assert.deepEqual(v.value, { kind: 'vocal-remix', ...VOCAL_REMIX_DEFAULTS, mix: {} });
    const r = normalizeVocalRemix({ style: 'techno', intensity: 0.33, vocalLevel: 2.3, mix: { reverb: { on: false }, limiter: true, delay: false } });
    assert.equal(r.value.intensity, 0.35);
    assert.equal(r.value.vocalLevel, 2.5);
    assert.deepEqual(r.value.mix, { reverb: { on: false }, delay: { on: false } });
    for (const bad of [{ style: 'polka' }, { intensity: 2 }, { energy: '1' }, { vocalLevel: 20 }, { length: 'forever' }, { drums: 'more' }, { seed: 1.5 }, { mix: { warp: false } }, { mix: { reverb: 'off' } }, { quality: 'ultra' }, null]) {
      assert.equal(normalizeVocalRemix(bad).ok, false, JSON.stringify(bad));
    }
  });

  test('recipe key and title: same request → same key; any change (or another file) → another', () => {
    const k = vocalRemixKey(spec(), { trackId: 'a', fingerprint: '1' });
    assert.equal(k, vocalRemixKey(spec(), { trackId: 'a', fingerprint: '1' }));
    assert.notEqual(k, vocalRemixKey(spec({ seed: 2 }), { trackId: 'a', fingerprint: '1' }));
    assert.notEqual(k, vocalRemixKey(spec({ mix: { reverb: false } }), { trackId: 'a', fingerprint: '1' }));
    assert.notEqual(k, vocalRemixKey(spec(), { trackId: 'a', fingerprint: '2' }));
    assert.equal(vocalRemixTitle('Song', 'deep-house'), 'Song (Deep house Remix)');
  });

  test('checkVocalRemix: refusals before anything runs', () => {
    assert.equal(checkVocalRemix(spec(), pop()).ok, true);
    assert.equal(checkVocalRemix(spec(), null).code, 'needs-analysis');
    assert.equal(checkVocalRemix(spec(), pop({ drift: true })).code, 'drift');
    assert.equal(checkVocalRemix(spec(), pop({ meter: 3, meterConfidence: 0.2 })).code, 'meter-uncertain');
    assert.equal(checkVocalRemix(spec({ style: 'drum-and-bass' }), pop()).code, 'style-tempo');
    assert.equal(checkVocalRemix(spec({ drums: 'replace' }), pop({ meterConfidence: 0, bpmConfidence: 0.2 })).code, 'meter-uncertain');
    assert.equal(checkVocalRemix(spec({ drums: 'blend' }), pop({ meterConfidence: 0, bpmConfidence: 0.2 })).ok, true);
    assert.equal(checkVocalRemix(spec(), pop({ vocals: [] })).code, 'no-vocals');
    // analysis units (mono downmix LUFS): −19…−9, −12 when unknown
    assert.equal(targetLoudness(pop({ lufs: -3 })), -9);
    assert.equal(targetLoudness(pop({ lufs: -25 })), -19);
    assert.equal(targetLoudness(pop({ lufs: -12.7 })), -12.7);
    assert.equal(targetLoudness({}), -12);
  });
});

describe('vocal remix: RenderPlan', () => {
  test('the plan: tempo, grid, kick on every beat of the target tempo, clips, automation; snapshot', () => {
    const a = pop();
    const plan = buildVocalRemixPlan(spec({ style: 'house', seed: 3 }), a);
    assert.equal(plan.kind, 'vocal-remix');
    assert.equal(plan.bpm, 124);
    assert.equal(plan.beatOffset, 0);
    assert.ok(Math.abs(plan.duration - plan.bars * plan.beat * 4) < 1e-3);
    // every kick on the remix's beat grid
    const kicks = plan.hits.filter((h) => h.voice === 'kick');
    assert.ok(kicks.length > 100);
    for (const h of kicks) {
      const beats = h.t / plan.beat;
      assert.ok(Math.abs(beats - Math.round(beats)) < 1e-4, `kick at ${h.t}`);
    }
    // only the voices the hits use, each a recipe
    assert.deepEqual(Object.keys(plan.kit).sort(), [...new Set(plan.hits.map((h) => h.voice))].sort());
    assert.ok(plan.hits.some((h) => h.voice === 'riser' && h.length > 0));
    assert.ok(plan.hits.every((h) => h.t >= 0 && h.t < plan.duration));
    // the beat is silent nowhere in the intro, and the stems are silent there
    const gain = (target) => plan.automation.find((x) => x.target === target && x.param === 'gain');
    assert.deepEqual(gain('other').points[0], [0, 0]);
    assert.equal(gain('vocals'), undefined, 'the vocal clip itself sets where vocals play');
    assert.ok(plan.automation.some((x) => x.param === 'hpf' && x.target === 'music'), 'a filter sweep through the build');
    for (const x of plan.automation) {
      for (let i = 1; i < x.points.length; i++) assert.ok(x.points[i][0] >= x.points[i - 1][0], 'points in time order');
    }
    assert.equal(plan.mix.master.at(-1).ceilingDbTP, -1);
    assert.equal(plan.master.targetLufs, -11);
    assert.deepEqual(plan, buildVocalRemixPlan(spec({ style: 'house', seed: 3 }), a), 'deterministic');
    // the snapshot keeps the hits as a digest (thousands of them)
    const { hits, ...rest } = plan;
    const digest = createHash('sha256').update(JSON.stringify(hits)).digest('hex').slice(0, 16);
    matchSnapshot('plan-house-pop', { ...rest, hits: { count: hits.length, digest, first: hits.slice(0, 12) } });
  });

  test('half time, double time and a stretched tempo give kicks on the remix grid; 3/4 uses 12-step bars', () => {
    const cases = [
      [spec({ style: 'hip-hop' }), vocalAnalysis({ ...POP_SONG, bpm: 176 })], // half time
      [spec({ style: 'drum-and-bass' }), vocalAnalysis({ ...POP_SONG, bpm: 87 })], // double time
      [spec({ style: 'tech-house' }), vocalAnalysis({ ...POP_SONG, bpm: 116 })], // stretched to 122
      [spec({ style: 'deep-house' }), vocalAnalysis({ ...POP_SONG, bpm: 120, meter: 3, meterConfidence: 0.9 })],
    ];
    for (const [s, a] of cases) {
      const plan = buildVocalRemixPlan(s, a);
      const kicks = plan.hits.filter((h) => h.voice === 'kick');
      assert.ok(kicks.length > 10, s.style);
      // on the pattern's 16th grid (never swung); a four-on-the-floor style also on every remix beat
      const stepS = 60 / plan.fit.patternBpm / 4;
      for (const h of kicks) {
        const steps = h.t / stepS;
        assert.ok(Math.abs(steps - Math.round(steps)) < 1e-3, `${s.style}: kick at ${h.t}`);
        if (s.style !== 'hip-hop' && s.style !== 'drum-and-bass') {
          const beats = h.t / plan.beat;
          assert.ok(Math.abs(beats - Math.round(beats)) < 1e-4, `${s.style}: kick at ${h.t}`);
        }
      }
      // the first kick of every section is on its downbeat
      for (const sec of plan.arrangement.filter((x) => x.layers.beat > 0 && x.section !== 'breakdown')) {
        const t0 = sec.startBar * plan.beat * plan.beatsPerBar;
        assert.ok(kicks.some((h) => Math.abs(h.t - t0) < 1e-4), `${s.style}: a kick on bar ${sec.startBar}`);
      }
      if (s.style === 'tech-house') assert.ok(Math.abs(plan.bpm - 122) < 1e-6 && plan.stretch > 1);
      if (s.style === 'deep-house') {
        assert.equal(plan.beatsPerBar, 3);
        assert.equal(plan.phraseBeats, 24);
        for (const sec of plan.arrangement) assert.equal((sec.startBar * 3) % 24, 0);
      }
    }
  });

  test('throws the refusal codes', () => {
    assert.throws(() => buildVocalRemixPlan(spec(), pop({ vocals: [] })), (e) => e.code === 'no-vocals');
    assert.throws(() => buildVocalRemixPlan(spec(), pop({ drift: true })), (e) => e.code === 'drift');
  });

  test('a plan longer than MAX_PLAN_SECONDS is refused before the hits are generated (a forged analysis)', () => {
    // about 52 min of sung bars at 124 BPM, extended length: far past what any real (≤ 20 min) source gives
    const huge = vocalAnalysis({ bars: 1640, vocals: [[16, 1620]], labels: [[0, 16, 'intro'], [16, 1620, 'chorus']] });
    assert.throws(() => buildVocalRemixPlan(spec({ length: 'extended' }), huge), (e) => e.code === 'too-long');
    assert.ok(MAX_PLAN_SECONDS >= 40 * 60);
  });

  test('the uncertain-meter refusal says why: a new beat would drift, or (asked for) the drums can’t be replaced', () => {
    const waltz = checkVocalRemix(spec({ drums: 'blend' }), pop({ meter: 3, meterConfidence: 0.2 }));
    assert.equal(waltz.code, 'meter-uncertain');
    assert.match(waltz.error, /a new beat would not stay in time/);
    assert.doesNotMatch(waltz.error, /replace/);
    const replace = checkVocalRemix(spec({ drums: 'replace' }), pop({ meterConfidence: 0, bpmConfidence: 0.2 }));
    assert.equal(replace.code, 'meter-uncertain');
    assert.match(replace.error, /can’t replace its drums/);
    // every refusal text is translated
    for (const text of Object.values(VOCAL_REMIX_ERRORS)) assert.notEqual(localizeMessage(text, 'hu'), text, text);
  });

  test('vocalRemixAnalysis: the plan’s exact grid and sections over the measured analysis; valid for the store', () => {
    const a = pop();
    const plan = buildVocalRemixPlan(spec(), a);
    const measured = { ...vocalAnalysis({ bpm: 123.96, bars: 10 }), duration: plan.duration, sectionLabels: [], vocalRegions: undefined };
    const { analysis, verify } = vocalRemixAnalysis(measured, plan, a, { duration: plan.duration });
    assert.equal(analysis.bpm, 124);
    assert.equal(analysis.beatOffset, 0);
    assert.deepEqual(analysis.meter, { beats: 4, confidence: 1 });
    assert.deepEqual(verify, { analysedBpm: 123.96, bpmError: 0.04, lufs: measured.loudness.lufs });
    assert.equal(analysis.structure.introEnd, Math.round(plan.introBars * plan.beat * 4 * 1e6) / 1e6);
    assert.ok(analysis.structure.drops.length >= 2);
    assert.deepEqual(analysis.sectionLabels.map((s) => s.label).slice(0, 4), ['intro', 'verse', 'build', 'drop']);
    assert.equal(analysis.vocalRegions.length, a.vocalRegions.length);
    assert.deepEqual(analysis.key, a.key);
    const v = validateAnalysis(analysis);
    assert.equal(v.ok, true, v.error);
    // without a measured analysis (the analysis failed): still a valid, exact grid
    const bare = vocalRemixAnalysis(null, plan, a, { duration: plan.duration });
    assert.equal(validateAnalysis(bare.analysis).ok, true);
    assert.equal(bare.verify.analysedBpm, null);
  });

  test('remixVocalRegions: source regions mapped through the vocal clip (stretch included)', () => {
    const plan = { stretch: 2, duration: 100, clips: [{ stem: 'vocals', from: 10, to: 30, at: 5 }, { stem: 'bass', from: 0, to: 50, at: 0 }] };
    assert.deepEqual(remixVocalRegions(plan, [{ start: 12, end: 16, confidence: 0.9 }, { start: 40, end: 44 }]), [{ start: 6, end: 8, confidence: 0.9 }]);
  });
});
