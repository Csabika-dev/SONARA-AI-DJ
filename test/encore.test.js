import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { planEncore } from '../src/engine/encore.js';
import { createRewinder } from '../src/providers/rewind.js';
import { DJSession } from '../src/engine/session.js';

const song = (o = {}) => ({
  id: 'a', title: 'A', duration: 200, bpm: 100, key: '8A', meter: 4, energy: 0.6, estimated: false, genres: ['pop'],
  structure: { beatOffset: 0.4, beatInterval: 0.6, introEnd: 19.6, outroStart: 172.4, drops: [60.4], breakdowns: [{ start: 100, end: 119.6 }], phraseBeats: 32 },
  ...o,
});
const near = (a, b, e = 1e-6) => assert.ok(Math.abs(a - b) < e, `${a} ≈ ${b}`);
const wholeBars = ({ at, to, bar }) => near((at - to) / bar, Math.round((at - to) / bar));

describe('encore: where a song jumps back', () => {
  test('from its outro back to its drop, on downbeats', () => {
    const p = planEncore(song());
    near(p.at, 173.2);
    near(p.to, 60.4);
    near(p.bar, 2.4);
    wholeBars(p);
  });

  test('too late for the outro: shortly before the end; without a drop: whole phrases back', () => {
    const late = planEncore(song(), { from: 180 });
    near(late.at, 192.4);
    near(late.to, 60.4);
    const plain = planEncore(song({ structure: { ...song().structure, drops: [] } }));
    near(plain.at - plain.to, 3 * 19.2);
    wholeBars(plain);
  });

  test('no jump without a beat to jump on, on a wandering beat or in a short song', () => {
    assert.equal(planEncore(song({ bpm: 0, structure: {} })), null);
    assert.equal(planEncore(song({ driftMs: 120 })), null);
    assert.equal(planEncore(song({ duration: 50 })), null);
    assert.equal(planEncore(song(), { from: 199 }), null);
  });
});

// --- the jump itself, on a fake audio clock -----------------------------------------------------------------

function rig({ latency = 0.12, rate = 1.25, failSeek = false, nudge = false } = {}) {
  let t = 100;
  const timers = [];
  const deck = { base: 150, at: 100, rate };
  const pos = () => deck.base + (t - deck.at) * deck.rate;
  const lat = Array.isArray(latency) ? [...latency] : null;
  const loops = [], holds = [];
  const r = createRewinder({
    now: () => t,
    heard: () => pos(),
    rate: () => rate,
    loopParam: () => ({ setValueAtTime: (v, at) => loops.push([v, at]) }),
    seek: (d, s) => {
      if (failSeek) return Promise.reject(new Error('tab gone'));
      timers.push({ at: t + (lat ? lat.shift() ?? 0.05 : latency), fn: () => { deck.base = s; deck.at = t; } });
      return Promise.resolve();
    },
    hold: (on) => holds.push(on),
    setRate: nudge ? (d, v) => { deck.base = pos(); deck.at = t; deck.rate = v; } : null,
    timers: { setTimeout: (fn, ms) => timers.push({ at: t + ms / 1000, fn }) },
  });
  async function drive(promise) {
    let done = false;
    promise.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 20000 && !done; i++) {
      await new Promise((ok) => setImmediate(ok));
      if (done || !timers.length) continue;
      timers.sort((a, b) => a.at - b.at);
      const next = timers.shift();
      t = Math.max(t, next.at);
      next.fn();
    }
    return promise;
  }
  return { r, drive, loops, holds, pos, now: () => t };
}

describe('rewind: a jump nobody hears', () => {
  test('the loop holds the beat, the song lands on it, the loop lets go on a downbeat', async () => {
    const { r, drive, loops, holds, pos, now } = rig();
    const plan = { at: 151.5, to: 151.5 - 48, bar: 2.4 };
    const done = await drive(r('A', plan));
    const barReal = 2.4 / 1.25;
    const [[len, start], [zero, release]] = loops;
    near(len, barReal);
    near(start, 100 + 1.5 / 1.25, 1e-3);
    assert.equal(zero, 0);
    near((release - start) / barReal, done.bars, 1e-9);
    assert.ok(Math.abs(done.offMs) <= 15, `${done.offMs} ms`);
    // Where the song is now, against where the old beat says it should be, 48 s earlier:
    const want = plan.at + (now() - start) * 1.25 - 48;
    assert.ok(Math.abs(pos() - want) / 1.25 < 0.015);
    assert.deepEqual(holds, [true, false]);
  });

  test('a seek that takes a different time each go: a short speed change sets it right', async () => {
    const { r, drive, pos, now, loops } = rig({ latency: [0.21, 0.03, 0.09], nudge: true });
    const plan = { at: 151.5, to: 103.5, bar: 2.4 };
    const done = await drive(r('A', plan));
    assert.ok(Math.abs(done.offMs) <= 15, `${done.offMs} ms`);
    const want = plan.at + (now() - loops[0][1]) * 1.25 - 48;
    assert.ok(Math.abs(pos() - want) / 1.25 < 0.016);
  });

  test('a failing seek still ends the loop and gives the drums back', async () => {
    const { r, drive, loops, holds } = rig({ failSeek: true });
    await assert.rejects(drive(r('A', { at: 151, to: 100, bar: 2.4 })), /tab gone/);
    assert.equal(loops.at(-1)[0], 0);
    assert.deepEqual(holds, [true, false]);
  });

  test('refused when the jump point is behind or far ahead, or there is no looper', async () => {
    const { r } = rig();
    await assert.rejects(r('A', { at: 149, to: 100, bar: 2.4 }), { code: 'LATE' });
    await assert.rejects(r('A', { at: 180, to: 100, bar: 2.4 }), { code: 'LATE' });
    const bare = createRewinder({ now: () => 0, heard: () => 0, rate: () => 1, loopParam: () => null, seek() {} });
    await assert.rejects(bare('A', { at: 1, to: 0, bar: 2 }), { code: 'NO_LOOP' });
  });
});

// --- the DJ ---------------------------------------------------------------------------------------------------

const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

async function dj({ ready = false } = {}) {
  const tracks = Array.from({ length: 8 }, (_, i) => song({ id: `t${i}`, title: `T${i}`, artist: `X${i}`, bpm: 96 + i }));
  const loads = [], styled = [], rewinds = [], transitions = [], waiting = [];
  const decks = { A: 0, B: 0 };
  const performer = {
    capabilities: { tempo: true, eq: true, fx: true, restyle: true, loops: true },
    load: async (deck, track, o) => { loads.push({ deck, track, ...o }); decks[deck] = o.cue; },
    play() {}, stop() {}, pause() {}, resume() {}, automate() {}, onError() {}, onEnded() {},
    position: (d) => decks[d], duration: () => 200, isPlaying: () => true,
    runTransition: async (plan) => { transitions.push(plan); },
    restyle: (deck, o) => styled.push({ deck, ...o }), drumming: () => true,
    rewind: async (deck, plan) => { rewinds.push({ deck, ...plan }); decks[deck] = plan.to; return { offMs: 3, bars: 2 }; },
  };
  const clock = { t: 1e6, now() { return this.t; } };
  let first = true;
  // The first song is ready at once; the next ones only when the test says so (a long pre-listen).
  const prepare = (t) => {
    if (ready || first) { first = false; return Promise.resolve(t); }
    return new Promise((ok) => waiting.push(() => ok(t)));
  };
  const catalog = { id: 'local', capabilities: { tempo: true, eq: true, fx: true }, discover: async () => tracks, prepare };
  const session = new DJSession({ catalog, performer, clock, rng: () => 0.5, log() {} });
  await session.start({ moodId: 'techno' });
  await flush();
  return { session, loads, styled, rewinds, transitions, decks, waiting };
}

describe('session: the song plays on when the next one is late', () => {
  test('it goes techno, jumps back on its beat, and the next song still comes', async () => {
    const { session, styled, rewinds, transitions, decks, waiting } = await dj();
    assert.ok(waiting.length > 0, 'the next song is still being prepared');
    decks.A = 120;
    session.tick();
    assert.equal(styled.length, 0, 'too early to decide');
    decks.A = 140;
    session.tick();
    assert.equal(styled.length, 1);
    assert.equal(styled[0].style, 'techno');
    assert.ok(styled[0].fit.ok && styled[0].over > 0);
    assert.equal(session.getState().status, 'The next song is not ready yet: playing this one on in techno style');
    assert.equal(session.getState().restyle.style, null, 'the choice for the other songs stays as it was');
    assert.equal(rewinds.length, 0, 'not yet: the jump is at the outro');

    decks.A = 172.5;
    session.tick();
    await flush();
    assert.equal(rewinds.length, 1);
    near(rewinds[0].at, 173.2);
    near(rewinds[0].to, 60.4);
    assert.equal(decks.A, rewinds[0].to);

    waiting.forEach((go) => go());
    await flush();
    decks.A = 199;
    session.tick();
    await flush();
    assert.equal(transitions.length, 1, 'the mix into the next song');
    const after = styled.at(-1);
    assert.equal(after.deck, 'B');
    assert.equal(after.fit, null, 'the drums stop with the song that had them');
  });

  test('nothing happens when the next song is ready in time', async () => {
    const { session, styled, rewinds, decks } = await dj({ ready: true });
    decks.A = 150;
    session.tick();
    decks.A = 172.5;
    session.tick();
    await flush();
    assert.equal(rewinds.length, 0);
    assert.equal(styled.length, 0);
  });
});
