import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  REMIX_AUTO_LEVELS, REMIX_STYLES, DEFAULTS, classifyTrack, vocalCoverage, pickStyleForJourney, sameSong, rootIds,
  excludeRepeats, eligibleAssets, findReadyAsset, estimateRenderSec, shouldRemix, planLookahead,
} from '../src/engine/remixAdvisor.js';
import { journeyFromMood } from '../src/engine/journey.js';

const MIN = 60000;

// Tracks ---------------------------------------------------------------------------------------------------
const pop = (over = {}) => ({
  id: 'pop1', provider: 'local', title: 'Song', artist: 'Singer', genres: ['pop'], bpm: 118, energy: 0.5,
  danceability: 0.6, duration: 200, estimated: false, vocalRegions: [{ start: 10, end: 90 }, { start: 100, end: 180 }],
  structure: { introEnd: 10, beatInterval: 0.5 }, ...over,
});
const techno = (over = {}) => ({
  id: 'tek1', provider: 'local', title: 'Loop', artist: 'Producer', genres: ['techno'], bpm: 130, energy: 0.85,
  danceability: 0.8, duration: 360, estimated: false, vocalRegions: [], structure: { introEnd: 30 }, ...over,
});
const acoustic = (over = {}) => ({
  id: 'ac1', provider: 'local', title: 'Ballad', artist: 'Guitar', genres: ['acoustic'], bpm: 90, energy: 0.25,
  danceability: 0.3, duration: 220, estimated: false, vocalRegions: [{ start: 5, end: 200 }], ...over,
});
const danceVocal = (over = {}) => ({
  id: 'dv1', provider: 'local', title: 'Vocal House', artist: 'Diva', genres: ['house'], bpm: 124, energy: 0.75,
  danceability: 0.85, duration: 300, estimated: false, vocalRegions: [{ start: 2, end: 280 }], beatInterval: 0.484,
  structure: { introEnd: 2 }, ...over,
});

const clubTarget = { energy: 0.8, bpm: [124, 128], genres: ['tech house'], segmentIndex: 2, progress: 0.4 };
const runtime = { installed: true, speed: 20 };
const base = (over = {}) => ({
  level: 'auto', target: clubTarget, now: 100 * MIN, lastRemixAt: null, remixesThisSet: 0, runtime,
  secondsUntilNeeded: 600, readyAssets: [], ...over,
});

// Levels and constants -------------------------------------------------------------------------------------
test('levels and styles', () => {
  assert.deepEqual([...REMIX_AUTO_LEVELS], ['off', 'suggest', 'auto']);
  assert.equal(REMIX_STYLES.length, 9);
  assert.equal(DEFAULTS.cooldownMin, 20);
});

// classifyTrack --------------------------------------------------------------------------------------------
test('vocalCoverage merges overlaps and is null when unmeasured', () => {
  assert.equal(vocalCoverage({ duration: 100, vocalRegions: [{ start: 0, end: 30 }, { start: 20, end: 50 }] }), 0.5);
  assert.equal(vocalCoverage({ duration: 100, vocalRegions: null }), null);
  assert.equal(vocalCoverage({ vocalRegions: [{ start: 0, end: 10 }] }), null);
  assert.equal(vocalCoverage({ duration: 100, vocalRegions: [] }), 0);
});

test('classifyTrack: measured, genre-based and unknown', () => {
  const p = classifyTrack(pop());
  assert.equal(p.vocalHeavy, true);
  assert.equal(p.source.vocals, 'measured');
  assert.equal(p.electronicBeat, false);
  assert.equal(classifyTrack(techno()).electronicBeat, true);
  assert.equal(classifyTrack(techno()).vocalHeavy, false);
  assert.equal(classifyTrack(techno()).danceReady, true);
  assert.equal(classifyTrack(acoustic()).acoustic, true);
  const g = classifyTrack({ id: 'x', genres: ['R&B'] });
  assert.equal(g.vocalHeavy, true);
  assert.equal(g.source.vocals, 'genre');
  const u = classifyTrack({ id: 'y' });
  assert.deepEqual([u.vocalHeavy, u.electronicBeat, u.acoustic, u.danceReady], [false, false, false, false]);
  assert.equal(u.source.vocals, 'unknown');
  assert.equal(u.source.style, 'unknown');
});

test('classifyTrack never infers from estimated energy', () => {
  const quiet = { id: 'q', energy: 0.2, danceability: 0.2, bpm: 80 };
  assert.equal(classifyTrack(quiet).acoustic, true);
  assert.equal(classifyTrack({ ...quiet, estimated: true }).acoustic, false);
  const groove = { id: 'g', energy: 0.7, danceability: 0.8, bpm: 125 };
  assert.equal(classifyTrack(groove).danceReady, true);
  assert.equal(classifyTrack({ ...groove, estimated: true }).danceReady, false);
});

// pickStyleForJourney ----------------------------------------------------------------------------------------
test('style: journey genres name the style', () => {
  assert.equal(pickStyleForJourney({ genres: ['Tech House'] }, pop()), 'tech house');
  assert.equal(pickStyleForJourney({ genres: ['melodic techno'] }, pop()), 'melodic techno');
  assert.equal(pickStyleForJourney({ genres: ['DnB'] }, pop()), 'drum and bass');
  assert.equal(pickStyleForJourney({ genres: ['hip hop'] }, pop()), 'hip-hop');
  assert.equal(pickStyleForJourney({ genres: ['progressive'] }, pop()), 'progressive house');
  assert.equal(pickStyleForJourney({ genres: ['deep house'] }, pop()), 'deep house');
  assert.equal(pickStyleForJourney({ genres: ['rnb'] }, pop()), 'r&b');
});

test('style: energy and tempo decide without genres', () => {
  assert.equal(pickStyleForJourney({ energy: 0.9, bpm: [130, 136] }, pop({ bpm: 128 })), 'techno');
  assert.equal(pickStyleForJourney({ energy: 0.9, bpm: [172, 176] }, pop({ bpm: 87 })), 'drum and bass');
  assert.equal(pickStyleForJourney({ energy: 0.45, bpm: [118, 122] }, pop({ bpm: 120 })), 'deep house');
  assert.equal(pickStyleForJourney({ energy: 0.55, bpm: [88, 96] }, pop({ bpm: 92, genres: ['rap'] })), 'hip-hop');
  assert.equal(pickStyleForJourney({ energy: 0.3, bpm: [70, 90] }, pop({ bpm: 80, genres: ['soul'] })), 'r&b');
  // Every answer is one of the nine styles, even with no data at all.
  assert.ok(REMIX_STYLES.includes(pickStyleForJourney(null, null)));
  assert.ok(REMIX_STYLES.includes(pickStyleForJourney({ energy: 0.7, bpm: [124, 126] }, {})));
});

// sameSong / repeats ---------------------------------------------------------------------------------------
test('sameSong across originals and their remixes', () => {
  const orig = pop();
  const remix = { id: 'rx-1', title: 'Song (House Remix)', artist: 'Singer', remix: { kind: 'vocal-remix', sources: ['pop1'], status: 'ready' } };
  const mash = { id: 'rx-2', title: 'Mash', remix: { kind: 'mashup', sources: ['pop1', 'tek1'], status: 'ready' } };
  const other = { id: 'rx-3', remix: { kind: 'stem-edit', sources: ['zzz'], status: 'ready' } };
  assert.deepEqual(rootIds(mash), ['pop1', 'tek1']);
  assert.equal(sameSong(orig, remix), true);
  assert.equal(sameSong(remix, mash), true);
  assert.equal(sameSong(techno(), mash), true);
  assert.equal(sameSong(orig, other), false);
  assert.equal(sameSong(orig, { id: 'dup', title: 'Song', artist: 'singer' }), true); // duplicate upload
  assert.equal(sameSong(orig, techno()), false);
  assert.equal(sameSong(orig, null), false);
  const left = excludeRepeats([remix, mash, other, techno()], [orig]);
  assert.deepEqual(left.map((t) => t.id), ['rx-3', 'tek1']);
  assert.deepEqual(excludeRepeats([orig, techno()], [remix]).map((t) => t.id), ['tek1']);
});

// eligibleAssets -------------------------------------------------------------------------------------------
test('only ready assets are playable, originals stay as fallback', () => {
  const ready = { id: 'rx-r', remix: { kind: 'vocal-remix', sources: ['pop1'], status: 'ready' } };
  const stale = { id: 'rx-s', remix: { kind: 'vocal-remix', sources: ['pop1'], status: 'stale' } };
  const rendering = { id: 'rx-q', remix: { kind: 'vocal-remix', sources: ['tek1'], status: 'rendering' } };
  const out = eligibleAssets([pop(), techno(), stale, rendering], [ready, stale, rendering]);
  assert.deepEqual(out.map((t) => t.id), ['pop1', 'rx-r', 'tek1']);
  assert.equal(out[1].remixOf, 'pop1');
  // Nothing ready: the originals only.
  assert.deepEqual(eligibleAssets([pop(), techno()], []).map((t) => t.id), ['pop1', 'tek1']);
  // A ready remix already in the candidates is kept once.
  assert.deepEqual(eligibleAssets([ready, pop()], [ready]).map((t) => t.id), ['rx-r', 'pop1']);
  // A remix candidate that is not in the ready list is dropped.
  assert.deepEqual(eligibleAssets([ready], []).map((t) => t.id), []);
});

test('findReadyAsset matches kind, style and partner', () => {
  const a = { id: 'rx-a', remix: { kind: 'vocal-remix', style: 'house', sources: ['pop1'], status: 'ready' } };
  const m = { id: 'rx-m', remix: { kind: 'mashup', sources: ['pop1', 'tek1'], status: 'ready' } };
  assert.equal(findReadyAsset(pop(), [a, m], { kind: 'vocal-remix', style: 'house' }), a);
  assert.equal(findReadyAsset(pop(), [a, m], { kind: 'vocal-remix', style: 'techno' }), null);
  assert.equal(findReadyAsset(pop(), [a, m], { kind: 'mashup', partnerId: 'tek1' }), m);
  assert.equal(findReadyAsset(pop(), [a, m], { kind: 'mashup', partnerId: 'other' }), null);
});

test('estimateRenderSec mirrors the job estimate', () => {
  assert.equal(estimateRenderSec({ duration: 200, speed: 20 }), Math.round(10 + 200 / 20 + 10));
  assert.equal(estimateRenderSec({ duration: 200, speed: 20, quality: 'high' }), Math.round(40 + 20));
  assert.equal(estimateRenderSec({ duration: 200, speed: null }), null);
  assert.equal(estimateRenderSec({ duration: 200, speed: null, stemsCached: true }), 20);
  assert.equal(estimateRenderSec({ duration: 200, speed: 20, kind: 'stem-edit', stemsCached: true }), 10);
  assert.equal(estimateRenderSec({ duration: 200, speed: 20, sources: 2 }), 40);
  assert.equal(estimateRenderSec({ duration: 0, speed: 20 }), null);
});

// shouldRemix: the decision table ---------------------------------------------------------------------------
const scoreAll = (score, ok = true) => () => ({ ok, score, reasons: ['Keys match'] });

const TABLE = [
  ['off level', { level: 'off', track: pop() }, 'none', /off/],
  ['unknown level counts as off', { level: 'yes', track: pop() }, 'none', /off/],
  ['no track', { track: null }, 'none', /No track/],
  ['already a remix', { track: pop({ remix: { kind: 'vocal-remix', sources: ['x'], status: 'ready' } }) }, 'none', /Already a remix/],
  ['YouTube track', { track: pop({ provider: 'youtube' }) }, 'none', /music folder/],
  ['vocal-heavy pop -> vocal remix', { track: pop() }, 'vocal-remix', /Vocal-heavy/],
  ['genre-only vocal track -> vocal remix', { track: { id: 'g', provider: 'local', genres: ['pop'], duration: 200 } }, 'vocal-remix', /genre/],
  ['techno -> preserved', { track: techno() }, 'none', /electronic track/],
  ['dance with vocals, short intro -> stem edit', { track: danceVocal() }, 'stem-edit', /extended intro/],
  ['dance with vocals, long intro -> none', { track: danceVocal({ structure: { introEnd: 30 } }) }, 'none', /mixes well/],
  ['acoustic, big energy gap -> optional vocal remix (suggest)', { level: 'suggest', track: acoustic() }, 'vocal-remix', /Acoustic/],
  ['acoustic in auto -> only suggested', { track: acoustic() }, 'none', /Optional/],
  ['acoustic, small gap -> none', { track: acoustic({ energy: 0.7 }) }, 'none', /energy already fits/],
  ['acoustic, estimated energy -> none', { track: acoustic({ estimated: true }) }, 'none', /energy already fits/],
  ['unknown track -> none', { track: { id: 'u', provider: 'local', duration: 200 } }, 'none', /Not enough analysis/],
  ['calm soul target is still calm (alias does not count)', { track: pop(), target: { energy: 0.2, bpm: [70, 90], genres: ['soul'] } }, 'none', /calm/],
  ['calm rap target is still calm', { track: pop(), target: { energy: 0.2, bpm: [80, 90], genres: ['rap'] } }, 'none', /calm/],
  ['calm target with a house genre still remixes', { track: pop(), target: { energy: 0.3, bpm: [118, 122], genres: ['deep house'] } }, 'vocal-remix', /deep house/],
  ['dance with vocals, short intro, no grid -> none', { track: danceVocal({ beatInterval: undefined, estimated: true }) }, 'none', /mixes well/],
  ['calm journey -> none', { track: pop(), target: { energy: 0.3, bpm: [90, 100], genres: ['ambient'] } }, 'none', /calm/],
  ['compatible pair -> mashup', { track: pop(), pool: [techno()], scorePair: scoreAll(0.9) }, 'mashup', /Compatible pair/],
  ['pair below auto threshold -> vocal remix', { track: pop(), pool: [techno()], scorePair: scoreAll(0.7) }, 'vocal-remix', /Vocal-heavy/],
  ['pair accepted at suggest threshold', { level: 'suggest', track: pop(), pool: [techno()], scorePair: scoreAll(0.7) }, 'mashup', /Compatible/],
  ['refused pair -> vocal remix', { track: pop(), pool: [techno()], scorePair: scoreAll(0.95, false) }, 'vocal-remix', /Vocal-heavy/],
  ['scorer throws -> vocal remix', { track: pop(), pool: [techno()], scorePair: () => { throw new Error('x'); } }, 'vocal-remix', /Vocal-heavy/],
  ['cap reached', { track: pop(), remixesThisSet: 6 }, 'none', /limit/],
  ['custom cap', { track: pop(), remixesThisSet: 2, maxPerSet: 2 }, 'none', /limit/],
  ['cooldown active', { track: pop(), lastRemixAt: 100 * MIN - 10 * MIN }, 'none', /cooldown/],
  ['cooldown over', { track: pop(), lastRemixAt: 100 * MIN - 20 * MIN }, 'vocal-remix', /Vocal-heavy/],
  ['runtime missing -> original', { track: pop(), runtime: { installed: false } }, 'none', /not set up/],
  ['speed unknown -> original', { track: pop(), runtime: { installed: true, speed: null } }, 'none', /Render time unknown/],
  ['speed unknown but stems cached', { track: pop(), runtime: { installed: true, speed: null }, stemsCached: true }, 'vocal-remix', /Style/],
  ['too slow for the deadline', { track: pop(), runtime: { installed: true, speed: 1 }, secondsUntilNeeded: 120 }, 'none', /Not enough time/],
  ['ready asset beats missing runtime', {
    track: pop(), runtime: { installed: false },
    readyAssets: [{ id: 'rx-1', remix: { kind: 'vocal-remix', style: 'tech house', sources: ['pop1'], status: 'ready' } }],
  }, 'vocal-remix', /ready/],
];

for (const [name, over, action, reason] of TABLE) {
  test(`shouldRemix: ${name}`, () => {
    const r = shouldRemix(base(over));
    assert.equal(r.action, action, JSON.stringify(r.reasons));
    assert.ok(Array.isArray(r.reasons) && r.reasons.length > 0);
    assert.match(r.reasons.join(' | '), reason);
  });
}

test('shouldRemix: result shape for a render', () => {
  const r = shouldRemix(base({ track: pop(), level: 'suggest' }));
  assert.equal(r.style, 'tech house');
  assert.equal(r.confirm, true);
  assert.equal(r.ready, false);
  assert.equal(r.needsRender, true);
  assert.equal(r.estimateSec, estimateRenderSec({ duration: 200, speed: 20 }));
  const a = shouldRemix(base({ track: pop() }));
  assert.equal(a.confirm, false);
  const m = shouldRemix(base({ track: pop(), pool: [techno(), pop({ id: 'pop1-dup' })], scorePair: scoreAll(0.9) }));
  assert.equal(m.partner.id, 'tek1'); // the same song is never its own partner
  assert.equal(m.score, 0.9);
  const ready = shouldRemix(base({
    track: pop(), readyAssets: [{ id: 'rx-1', remix: { kind: 'vocal-remix', style: 'tech house', sources: ['pop1'], status: 'ready' } }],
  }));
  assert.equal(ready.ready, true);
  assert.equal(ready.needsRender, false);
  assert.equal(ready.asset.id, 'rx-1');
  // A stale asset is not ready.
  const stale = shouldRemix(base({
    track: pop(), readyAssets: [{ id: 'rx-1', remix: { kind: 'vocal-remix', style: 'tech house', sources: ['pop1'], status: 'stale' } }],
  }));
  assert.equal(stale.ready, false);
});

test('shouldRemix: mashup through an injected rankMashups', () => {
  const rankMashups = (pool) => [{ vocal: pool[0], inst: pool[1], ok: true, score: 0.8, reasons: [] }];
  const r = shouldRemix(base({ track: pop(), pool: [techno()], rankMashups }));
  assert.equal(r.action, 'mashup');
  assert.equal(r.partner.id, 'tek1');
});

test('shouldRemix: uses the journey through targetAt', () => {
  const journey = journeyFromMood('club', { durationMin: 60 });
  const early = shouldRemix(base({ target: undefined, journey, elapsedMin: 30, track: pop() }));
  assert.equal(early.action, 'vocal-remix');
  assert.match(early.reasons[0], /Journey segment \d+ \(50 %\)/);
  assert.ok(REMIX_STYLES.includes(early.style));
  // No target at all: still decides from the track alone.
  assert.equal(shouldRemix(base({ target: undefined, track: pop() })).action, 'vocal-remix');
});

// planLookahead ---------------------------------------------------------------------------------------------
test('planLookahead: at least 2 tracks ahead with deadlines', () => {
  const queue = [pop({ id: 'a' }), pop({ id: 'b', title: 'B' }), pop({ id: 'c', title: 'C' })];
  const session = { queue, now: 1_000_000, position: { remainingSec: 200 } };
  const reqs = planLookahead(session, { ...base(), lookahead: 1, cooldownMin: 0 });
  assert.deepEqual(reqs.map((r) => r.trackId), ['a', 'b']); // lookahead never below 2
  assert.equal(reqs[0].secondsUntilNeeded, 180); // 200 s left minus 20 s overlap
  assert.equal(reqs[0].deadline, 1_000_000 + 180_000 - DEFAULTS.safetySec * 1000);
  assert.equal(reqs[1].secondsUntilNeeded, 180 + 180); // + track a (200 s) minus overlap
  assert.ok(reqs[1].deadline > reqs[0].deadline);
  for (const r of reqs) assert.equal(r.decision.needsRender, true);
});

test('planLookahead: planned remixes count for cooldown and cap', () => {
  const queue = [pop({ id: 'a' }), pop({ id: 'b' }), pop({ id: 'c' })];
  const session = { queue, now: 0, position: { remainingSec: 100 } };
  const withCooldown = planLookahead(session, { ...base(), lookahead: 3 });
  assert.deepEqual(withCooldown.map((r) => r.trackId), ['a']); // b and c would play inside the 20 min cooldown
  const capped = planLookahead(session, { ...base(), lookahead: 3, cooldownMin: 0, maxPerSet: 2, remixesThisSet: 1 });
  assert.deepEqual(capped.map((r) => r.trackId), ['a']);
});

test('planLookahead: no request when not in time, ready, or off', () => {
  const session = { queue: [pop({ id: 'a' }), techno()], now: 0, position: { remainingSec: 40 } };
  // 20 s until needed: a render never fits, so the original plays; techno is preserved.
  assert.deepEqual(planLookahead(session, base()), []);
  const ready = [{ id: 'rx-1', remix: { kind: 'vocal-remix', style: 'tech house', sources: ['a'], status: 'ready' } }];
  assert.deepEqual(planLookahead({ ...session, position: { remainingSec: 600 } }, base({ readyAssets: ready })), []);
  assert.deepEqual(planLookahead({ ...session, position: { remainingSec: 600 } }, base({ level: 'off' })), []);
  assert.deepEqual(planLookahead({}, base()), []);
});

test('planLookahead: stemsCachedFor per track', () => {
  const session = { queue: [pop({ id: 'a' })], now: 0, position: { remainingSec: 600 } };
  const ctx = base({ runtime: { installed: true, speed: null }, stemsCachedFor: (t) => t.id === 'a' });
  const reqs = planLookahead(session, ctx);
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].decision.estimateSec, estimateRenderSec({ duration: 200, stemsCached: true }));
});

// Review fixes ------------------------------------------------------------------------------------------------
test('eligibleAssets: a mashup with an already played partner is not brought back', () => {
  const A = { id: 'a', title: 'A', artist: 'X' };
  const B = { id: 'b', title: 'B', artist: 'Y' };
  const mash = { id: 'rx1', remix: { kind: 'mashup', sources: ['a', 'b'], status: 'ready' } };
  const solo = { id: 'rx2', remix: { kind: 'vocal-remix', sources: ['a'], status: 'ready' } };
  const out = eligibleAssets(excludeRepeats([A, B], [B]), [mash, solo], [B]);
  assert.deepEqual(out.map((t) => t.id), ['a', 'rx2']);
  // A ready remix candidate made from a played song is dropped too.
  assert.deepEqual(eligibleAssets([mash, A], [mash], [B]).map((t) => t.id), ['a']);
  // Without played the old behaviour stays.
  assert.deepEqual(eligibleAssets([A], [mash]).map((t) => t.id), ['a', 'rx1']);
});

test('classifyTrack: rock and punk tags are not electronic', () => {
  for (const g of ['garage rock', 'hardcore punk', 'dance-punk', 'disco', 'club']) {
    assert.equal(classifyTrack({ id: 'r', genres: [g] }).electronicBeat, false, g);
  }
  for (const g of ['UK Garage', 'Happy Hardcore', 'nu-disco', 'hardcore techno', 'DnB']) {
    assert.equal(classifyTrack({ id: 'e', genres: [g] }).electronicBeat, true, g);
  }
  // A garage rock track with vocals is a vocal-remix candidate, not preserved.
  const r = shouldRemix(base({ track: pop({ genres: ['garage rock'] }) }));
  assert.equal(r.action, 'vocal-remix');
});

test('shouldRemix: a ready optional remix is not auto-played, only suggested', () => {
  const asset = { id: 'rx-ac', remix: { kind: 'vocal-remix', style: 'tech house', sources: ['ac1'], status: 'ready' } };
  const auto = shouldRemix(base({ track: acoustic(), readyAssets: [asset] }));
  assert.equal(auto.action, 'none');
  assert.match(auto.reasons.join(' '), /Optional/);
  const sug = shouldRemix(base({ level: 'suggest', track: acoustic(), readyAssets: [asset] }));
  assert.equal(sug.action, 'vocal-remix');
  assert.equal(sug.ready, true);
  assert.equal(sug.confirm, true);
  assert.equal(sug.optional, true);
});

test('shouldRemix: stem-edit grid comes from top-level beatInterval or analysed bpm', () => {
  assert.equal(shouldRemix(base({ track: danceVocal({ bpm: undefined }) })).action, 'stem-edit');
  assert.equal(shouldRemix(base({ track: danceVocal({ beatInterval: undefined }) })).action, 'stem-edit');
  assert.equal(shouldRemix(base({ track: danceVocal({ beatInterval: undefined, bpm: undefined }) })).action, 'none');
});

test('shouldRemix: mashup estimate counts separation for each uncached source', () => {
  const ctx = { track: pop(), pool: [techno()], scorePair: scoreAll(0.9) };
  const both = shouldRemix(base({ ...ctx, stemsCachedFor: () => true }));
  assert.equal(both.action, 'mashup');
  assert.equal(both.estimateSec, estimateRenderSec({ duration: 360, stemsCached: true }));
  const vocalOnly = shouldRemix(base({ ...ctx, stemsCached: true }));
  assert.equal(vocalOnly.estimateSec, estimateRenderSec({ duration: 360, speed: 20, sources: 1 }));
  const none = shouldRemix(base(ctx));
  assert.equal(none.estimateSec, estimateRenderSec({ duration: 360, speed: 20, sources: 2 }));
  assert.ok(none.estimateSec > vocalOnly.estimateSec && vocalOnly.estimateSec > both.estimateSec);
  // Partner stems not cached and speed unknown: no estimate, the original plays.
  const unknown = shouldRemix(base({ ...ctx, stemsCached: true, runtime: { installed: true, speed: null } }));
  assert.equal(unknown.action, 'none');
  assert.match(unknown.reasons.join(' '), /Render time unknown/);
});
