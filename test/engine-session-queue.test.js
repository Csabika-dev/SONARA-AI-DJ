// DJSession: journeys handed in as a spec and the play-next queue (docs/FREE-AI.md §3.4).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DJSession, QUEUE_MAX, QUEUE_UNSUPPORTED, STORAGE_KEY } from '../src/engine/session.js';

const flush = async (rounds = 30) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
};
const unplayable = (msg = 'cannot play') => Object.assign(new Error(msg), { code: 'UNPLAYABLE' });

function makeTrack(id, o = {}) {
  return {
    id, provider: 'local', title: `Song ${id}`, artist: `Artist ${id}`, album: '', duration: 300, artwork: null,
    genres: ['techno'], bpm: 128, key: '8A', energy: 0.65, danceability: 0.75, popularity: 0.3, estimated: false,
    structure: { beatOffset: 0, introEnd: 30, outroStart: 240, drops: [], breakdowns: [], phraseBeats: 32 },
    ...o,
  };
}

class FakeCatalog {
  id = 'local';
  capabilities = { tempo: true, eq: true, fx: true };
  prepareCalls = [];
  lookupCalls = [];
  failPrepare = new Set();
  constructor(tracks, extra = []) {
    this.tracks = tracks;
    this.extra = extra; // known to lookup() but never discovered
  }
  async discover(target, { exclude }) {
    return this.tracks.filter((t) => !exclude.has(t.id));
  }
  async prepare(track) {
    this.prepareCalls.push(track.id);
    if (this.failPrepare.has(track.id)) throw unplayable('analysis failed');
    return { ...[...this.tracks, ...this.extra].find((t) => t.id === track.id), prepared: true };
  }
  async lookup(refs) {
    this.lookupCalls.push(refs.map((r) => r.id));
    const all = [...this.tracks, ...this.extra];
    return refs.map((r) => all.find((t) => t.id === r.id)).filter(Boolean);
  }
}

class FakePerformer {
  capabilities = { tempo: true, eq: true, fx: true };
  decks = { A: { track: null, pos: 0, playing: false }, B: { track: null, pos: 0, playing: false } };
  log = [];
  async load(deck, track, { cue = 0 } = {}) {
    this.log.push(['load', deck, track.id]);
    this.decks[deck] = { track, pos: cue, playing: false };
  }
  play(deck) { this.decks[deck].playing = true; }
  pause() {}
  resume() {}
  stop(deck) { this.decks[deck].playing = false; }
  position(deck) { return this.decks[deck].pos; }
  duration(deck) { return this.decks[deck].track?.duration ?? 0; }
  isPlaying(deck) { return this.decks[deck].playing; }
  runTransition(plan, { from, to }) {
    this.decks[to].playing = true;
    this.decks[to].pos = plan.inCue;
    this.decks[from].playing = false;
    return Promise.resolve();
  }
  automate() {}
  onError() {}
  onEnded() {}
}

function setup({ tracks = Array.from({ length: 12 }, (_, i) => makeTrack(`t${i + 1}`)), extra = [], planner = null, storage = null } = {}) {
  const catalog = new FakeCatalog(tracks, extra);
  const performer = new FakePerformer();
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const session = new DJSession({ catalog, performer, planner, clock, storage, rng: () => 0.5 });
  return { session, catalog, performer, clock };
}

/** Moves the playing deck to `seconds` and ticks (drives transitions). */
function playTo(env, seconds) {
  const deck = ['A', 'B'].find((d) => env.performer.decks[d].playing);
  env.performer.decks[deck].pos = seconds;
  env.session.tick();
}

const SPEC = {
  label: 'Sunset to midnight',
  segments: [
    { share: 0.4, genres: ['deep house'], energyStart: 0.35, energyEnd: 0.55, bpmMin: 118, bpmMax: 123 },
    { share: 0.6, genres: ['melodic techno'], energyStart: 0.55, energyEnd: 0.85, bpmMin: 122, bpmMax: 126 },
  ],
  familiarity: 0.5,
  searchQueries: ['Bicep Glue'],
};

describe('session: a journey spec skips the planner', () => {
  test('start({ spec }) builds the journey from the spec without calling the planner', async () => {
    let calls = 0;
    const planner = { planJourney: async () => { calls++; return null; } };
    const env = setup({ planner });
    await env.session.start({ moodId: 'custom', text: 'sunset', spec: SPEC });
    const st = env.session.getState();
    assert.equal(calls, 0);
    assert.equal(st.journey.label, 'Sunset to midnight');
    assert.deepEqual(st.journey.segments.map((s) => s.genres), [['deep house'], ['melodic techno']]);
    assert.deepEqual(st.journey.segments[0].bpm, [118, 123]);
  });

  test('start({ spec }) ignores a restored journey for the same mood', async () => {
    const storage = { map: new Map(), get(k) { return this.map.get(k) ?? null; }, set(k, v) { this.map.set(k, v); } };
    const first = setup({ storage });
    await first.session.start({ moodId: 'custom', text: 'sunset' });
    first.session.stop();
    assert.ok(storage.get(STORAGE_KEY), 'a session was saved');
    const env = setup({ storage });
    await env.session.start({ moodId: 'custom', text: 'sunset', spec: SPEC });
    assert.equal(env.session.getState().journey.label, 'Sunset to midnight');
  });

  test('setMood({ spec }) replaces the journey mid-set, planner untouched', async () => {
    let calls = 0;
    const planner = { planJourney: async () => { calls++; return null; } };
    const env = setup({ planner });
    await env.session.start({ moodId: 'techno' });
    const before = calls;
    await env.session.setMood({ moodId: 'custom', text: 'sunset', spec: SPEC });
    assert.equal(calls, before);
    assert.equal(env.session.getState().journey.label, 'Sunset to midnight');
    assert.equal(env.session.getState().mood.id, 'custom');
  });
});

describe('session: enqueue', () => {
  test('needs a catalog with lookup and a running set', async () => {
    const env = setup();
    await assert.rejects(env.session.enqueue([{ id: 't1' }]), /start a set/);
    delete env.catalog.lookup;
    env.catalog.lookup = undefined;
    await env.session.start({ moodId: 'techno' });
    await assert.rejects(env.session.enqueue([{ id: 't1' }]), (e) => e.message === QUEUE_UNSUPPORTED);
  });

  test('queued tracks play next, in order, before the pool; each leaves the queue when it starts', async () => {
    const extra = [makeTrack('x1'), makeTrack('x2')];
    const env = setup({ extra });
    await env.session.start({ moodId: 'techno' });
    await flush();
    const current = env.session.getState().track.title;
    const out = await env.session.enqueue([{ id: 'x1' }, { id: 'x2' }, { id: 'nope' }]);
    assert.deepEqual(out, { queued: 2, skipped: [{ id: 'nope', reason: 'not found' }] });
    await flush();
    let st = env.session.getState();
    assert.deepEqual(st.queue, [{ title: 'Song x1', artist: 'Artist x1' }, { title: 'Song x2', artist: 'Artist x2' }]);
    assert.equal(st.upcoming[0].title, 'Song x1', 'the prepared next track was replaced by the queue head');
    assert.equal(st.upcoming[1].title, 'Song x2');
    assert.equal(st.track.title, current);

    playTo(env, 240);
    await flush();
    st = env.session.getState();
    assert.equal(st.track.title, 'Song x1');
    assert.deepEqual(st.queue, [{ title: 'Song x2', artist: 'Artist x2' }]);
    assert.equal(st.upcoming[0].title, 'Song x2');

    playTo(env, 240);
    await flush();
    st = env.session.getState();
    assert.equal(st.track.title, 'Song x2');
    assert.deepEqual(st.queue, []);
    assert.ok(st.upcoming[0] && !st.upcoming[0].title.startsWith('Song x'), 'back to the pool');
  });

  test('skips duplicates, the playing track and a full queue; replace clears first', async () => {
    const extra = Array.from({ length: QUEUE_MAX + 2 }, (_, i) => makeTrack(`q${i}`));
    const env = setup({ extra });
    await env.session.start({ moodId: 'techno' });
    await flush();
    const playingId = env.performer.decks.A.track.id;
    let out = await env.session.enqueue([{ id: 'q0' }, { id: 'q0' }, { id: playingId }]);
    assert.equal(out.queued, 1);
    assert.deepEqual(out.skipped, [{ id: 'q0', reason: 'already queued' }, { id: playingId, reason: 'playing now' }]);
    out = await env.session.enqueue(extra.slice(1).map((t) => ({ id: t.id })));
    assert.equal(out.queued, QUEUE_MAX - 1);
    assert.equal(out.skipped.length, 2);
    assert.ok(out.skipped.every((s) => s.reason === 'queue full'));
    out = await env.session.enqueue([{ id: 'q5' }], { replace: true });
    assert.equal(out.queued, 1);
    assert.equal(env.session.queue.length, 1);
    out = await env.session.enqueue([], { replace: true });
    assert.deepEqual(out, { queued: 0, skipped: [] });
    assert.equal(env.session.queue.length, 0);
  });

  test('a queued track that fails to prepare is dropped and the next queued one plays', async () => {
    const extra = [makeTrack('bad'), makeTrack('good')];
    const env = setup({ extra });
    env.catalog.failPrepare.add('bad');
    await env.session.start({ moodId: 'techno' });
    await flush();
    await env.session.enqueue([{ id: 'bad' }, { id: 'good' }]);
    await flush();
    const st = env.session.getState();
    assert.equal(st.upcoming[0].title, 'Song good');
    assert.deepEqual(st.queue, [{ title: 'Song good', artist: 'Artist good' }]);
  });

  test('stop clears the queue; a mood change keeps it', async () => {
    const extra = [makeTrack('x1')];
    const env = setup({ extra });
    await env.session.start({ moodId: 'techno' });
    await flush();
    await env.session.enqueue([{ id: 'x1' }]);
    await env.session.setMood({ moodId: 'house' });
    await flush();
    assert.equal(env.session.getState().queue.length, 1);
    assert.equal(env.session.getState().upcoming[0].title, 'Song x1');
    env.session.stop();
    assert.deepEqual(env.session.getState().queue, []);
  });
});
