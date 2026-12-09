// DJSession: YouTube Music radio mode (setRadio / start({ radio })): the seed plays first, discovery gets the radio
// option, no planner is asked, and leaving radio mode drops the radio's unplayed candidates.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DJSession, RADIO_UNSUPPORTED, radioSeed } from '../src/engine/session.js';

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
  id = 'youtube';
  radio = true;
  discoverCalls = [];
  capabilities = { tempo: true, eq: true, fx: true };
  prepareCalls = [];
  lookupCalls = [];
  failPrepare = new Set();
  constructor(tracks, extra = []) {
    this.tracks = tracks;
    this.extra = extra; // known to lookup() but never discovered
  }
  async discover(target, { exclude, radio }) {
    this.discoverCalls.push(radio ?? null);
    const list = radio ? this.radioTracks : this.tracks;
    return list.filter((t) => !exclude.has(t.id));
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


const SEED = 'seedVideo01';

function setup({ radioSupported = true } = {}) {
  const tracks = Array.from({ length: 10 }, (_, i) => makeTrack(`mood${i}`));
  const catalog = new FakeCatalog(tracks, [makeTrack(SEED, { title: 'Seed song' })]);
  catalog.radioTracks = Array.from({ length: 10 }, (_, i) => makeTrack(`radio${i}`));
  if (!radioSupported) catalog.radio = false;
  const performer = new FakePerformer();
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const planner = { calls: 0, async planJourney() { this.calls++; return null; } };
  const session = new DJSession({ catalog, performer, planner, clock, rng: () => 0.5 });
  return { session, catalog, performer, planner };
}

describe('radio seed', () => {
  test('radioSeed keeps a video id and short text, and refuses anything else', () => {
    assert.deepEqual(radioSeed({ id: ` ${SEED} `, title: 'T', artist: 'A', extra: 1 }), { id: SEED, title: 'T', artist: 'A' });
    assert.equal(radioSeed({ id: 'short' }), null);
    assert.equal(radioSeed(null), null);
    assert.equal(radioSeed({ id: SEED, title: 'x'.repeat(500) }).title.length, 200);
  });
});

describe('DJSession radio mode', () => {
  test('start({ radio }) plays the seed first, passes the radio to discovery and asks no planner', async () => {
    const { session, catalog, performer, planner } = setup();
    await session.start({ moodId: 'club', radio: { id: SEED, title: 'Seed song', artist: 'Artist' } });
    await flush();
    assert.equal(planner.calls, 0, 'radio mode needs no AI plan');
    assert.equal(performer.log[0][2], SEED, 'the seed song plays first');
    const radio = catalog.discoverCalls.find(Boolean);
    assert.equal(radio.seed.id, SEED);
    assert.ok(Array.isArray(radio.recent));
    assert.deepEqual(session.getState().radio, { id: SEED, title: 'Seed song', artist: 'Artist' });
    const next = session.getState().upcoming[0];
    assert.match(next.title, /^Song radio/, 'the next track comes from the radio');
  });

  test('a normal start asks the planner and has no radio', async () => {
    const { session, planner, catalog } = setup();
    await session.start({ moodId: 'club' });
    assert.equal(planner.calls, 1);
    assert.equal(session.getState().radio, null);
    assert.ok(catalog.discoverCalls.every((r) => r === null));
  });

  test('setRadio while playing queues the seed next; setRadio(null) goes back to the mood', async () => {
    const { session, catalog } = setup();
    await session.start({ moodId: 'club' });
    await flush();
    await session.setRadio({ id: SEED, title: 'Seed song' });
    await flush();
    assert.equal(session.getState().radio.id, SEED);
    assert.equal(session.getState().upcoming[0].title, 'Seed song', 'the seed is prepared next');
    assert.ok(catalog.discoverCalls.some((r) => r?.seed.id === SEED));
    assert.ok(session.getState().running, 'the music keeps playing');

    await session.setRadio(null);
    await flush();
    assert.equal(session.getState().radio, null);
    assert.equal(catalog.discoverCalls.at(-1), null, 'discovery is the mood search again');
    assert.match(session.getState().upcoming[0].title, /^Song mood/, 'radio candidates are gone');
  });

  test('a mood change and stop() end radio mode', async () => {
    const { session } = setup();
    await session.start({ moodId: 'club', radio: { id: SEED } });
    await session.setMood({ moodId: 'techno' });
    assert.equal(session.getState().radio, null);
    await session.setRadio({ id: SEED });
    session.stop();
    assert.equal(session.getState().radio, null);
  });

  test('a catalog without radio support refuses, and a bad seed is refused', async () => {
    const { session } = setup({ radioSupported: false });
    await assert.rejects(session.start({ moodId: 'club', radio: { id: SEED } }), new RegExp(RADIO_UNSUPPORTED));
    await session.start({ moodId: 'club' });
    await assert.rejects(session.setRadio({ id: SEED }), new RegExp(RADIO_UNSUPPORTED));
    await assert.rejects(session.setRadio({ id: 'nope' }), /video id/);
  });
});
