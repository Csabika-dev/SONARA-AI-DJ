import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DJSession, STORAGE_KEY, DISCOVERY_BACKOFF_MS, EMPTY_DISCOVERY_WAIT_MS, SETUP_RETRY_MS, SETUP_ERROR_CODES, isSetupError } from '../src/engine/session.js';
import { phraseGrid } from '../src/engine/transitions.js';

// ---------------------------------------------------------------------------------------------------------
// Fakes

const flush = async (rounds = 30) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
};

const unplayable = (msg = 'cannot play') => Object.assign(new Error(msg), { code: 'UNPLAYABLE' });

function makeTrack(id, o = {}) {
  return {
    id, provider: 'local', title: `Song ${id}`, artist: `Artist ${id}`, album: '', duration: 300, artwork: `/art/${id}`,
    genres: ['techno'], bpm: 128, key: '8A', energy: 0.65, danceability: 0.75, popularity: 0.3, estimated: false,
    structure: { beatOffset: 0, introEnd: 30, outroStart: 240, drops: [], breakdowns: [], phraseBeats: 32 },
    ...o,
  };
}

function library(count, o = {}) {
  return Array.from({ length: count }, (_, i) => makeTrack(`t${i + 1}`, { energy: 0.55 + (i % 5) * 0.05, ...o }));
}

class FakeClock {
  t = 1_000_000;
  now() { return this.t; }
  advance(ms) { this.t += ms; }
}

class FakeStorage {
  map = new Map();
  get(k) { return this.map.has(k) ? this.map.get(k) : null; }
  set(k, v) { this.map.set(k, v); }
}

class FakeCatalog {
  id = 'local';
  capabilities = { tempo: true, eq: true, fx: true };
  discoverCalls = [];
  prepareCalls = [];
  failDiscover = 0;
  failPrepare = new Set();
  constructor(tracks, { byGenre = false } = {}) {
    this.tracks = tracks;
    this.byGenre = byGenre;
  }
  async discover(target, { journey, exclude, limit = 40 }) {
    this.discoverCalls.push({ target, journey, exclude: new Set(exclude), limit });
    if (this.failDiscover > 0) {
      this.failDiscover--;
      throw new Error('network down');
    }
    return this.tracks
      .filter((t) => !exclude.has(t.id))
      .filter((t) => !this.byGenre || t.genres.some((g) => target.genres.includes(g)))
      .slice(0, limit)
      .map((t) => ({ ...t, structure: null, estimated: true })); // discovery returns unanalysed tracks
  }
  async prepare(track) {
    this.prepareCalls.push(track.id);
    if (this.failPrepare.has(track.id)) throw unplayable('analysis failed');
    const full = this.tracks.find((t) => t.id === track.id);
    return { ...full, prepared: true };
  }
}

class FakePerformer {
  capabilities = { tempo: true, eq: true, fx: true };
  decks = { A: { track: null, pos: 0, playing: false }, B: { track: null, pos: 0, playing: false } };
  log = [];
  transitions = [];
  automations = [];
  failLoad = new Set();
  paused = false;
  holdTransitions = false;
  #pending = [];
  async load(deck, track, { cue = 0, rate = 1 } = {}) {
    this.log.push(['load', deck, track.id, cue, rate]);
    if (this.failLoad.has(track.id)) throw unplayable('decode error');
    this.decks[deck] = { track, pos: cue, playing: false, cue, rate };
  }
  play(deck) { this.log.push(['play', deck]); this.decks[deck].playing = true; }
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  stop(deck) { this.log.push(['stop', deck]); this.decks[deck].playing = false; }
  position(deck) { return this.decks[deck].pos; }
  duration(deck) { return this.decks[deck].track?.duration ?? 0; }
  isPlaying(deck) { return this.decks[deck].playing; }
  runTransition(plan, { from, to }) {
    this.transitions.push({ plan, from, to });
    const finish = () => {
      this.decks[to].playing = true;
      this.decks[to].pos = plan.inCue;
      this.decks[from].playing = false;
    };
    if (!this.holdTransitions) {
      finish();
      return Promise.resolve();
    }
    return new Promise((resolve) => this.#pending.push(() => { finish(); resolve(); }));
  }
  releaseTransitions() { for (const f of this.#pending.splice(0)) f(); }
  automate(deck, events, at) { this.automations.push({ deck, events, at }); }
  onError(fn) { this.errorFn = fn; }
  onEnded(fn) { this.endedFn = fn; }
  loadsOn(deck) { return this.log.filter((l) => l[0] === 'load' && l[1] === deck); }
}

function setup({ tracks = library(20), planner = null, storage = null, catalogOpts, rng = () => 0.5 } = {}) {
  const catalog = new FakeCatalog(tracks, catalogOpts);
  const performer = new FakePerformer();
  const clock = new FakeClock();
  const logs = [];
  const session = new DJSession({ catalog, performer, planner, clock, storage, rng, log: (l) => logs.push(l) });
  const states = [];
  session.on('state', (s) => states.push(s));
  return { session, catalog, performer, clock, logs, states };
}

// Advance the playhead of the playing deck and tick.
function playTo(env, seconds) {
  const s = env.session.getState();
  const deck = ['A', 'B'].find((d) => env.performer.decks[d].playing && env.performer.decks[d].track?.title === s.track?.title);
  env.performer.decks[deck].pos = seconds;
  env.session.tick();
  return deck;
}

// ---------------------------------------------------------------------------------------------------------

describe('session: start and the normal flow', () => {
  test('start → journey planned, first track prepared, loaded and playing on deck A', async () => {
    const env = setup();
    const ok = await env.session.start({ moodId: 'techno' });
    assert.equal(ok, true);
    const st = env.session.getState();
    assert.equal(st.running, true);
    assert.equal(st.paused, false);
    assert.equal(st.provider, 'local');
    assert.deepEqual(st.capabilities, { tempo: true, eq: true, fx: true, loops: false, reverb: false });
    assert.deepEqual(st.mood, { id: 'techno', label: 'Techno' });
    assert.ok(st.track && st.track.title.startsWith('Song'));
    assert.equal(st.session.tracksPlayed, 1);
    assert.equal(env.performer.decks.A.playing, true);
    assert.equal(env.catalog.discoverCalls.length, 1);
    assert.deepEqual(env.catalog.discoverCalls[0].target.genres, st.journey.segments[0].genres);
    assert.ok(env.catalog.prepareCalls.length >= 1, 'prepared before loading');
    assert.equal(env.performer.loadsOn('A')[0][3], 0, 'first track starts at 0');
    assert.ok(env.states.length > 0, 'state events emitted');
    for (const k of ['running', 'paused', 'provider', 'capabilities', 'mood', 'intensity', 'energy', 'track', 'upcoming', 'transition', 'session', 'status']) {
      assert.ok(k in st, k);
    }
  });

  test('preloads the next track on the idle deck with a phrase-aligned plan', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const st = env.session.getState();
    assert.equal(st.upcoming.length >= 1, true);
    assert.ok(st.transition);
    const loadB = env.performer.loadsOn('B');
    assert.equal(loadB.length, 1);
    assert.equal(loadB[0][2] !== env.performer.decks.A.track.id, true);
    assert.equal(env.performer.decks.B.playing, false, 'cued, not playing');
    const grid = phraseGrid(env.performer.decks.A.track);
    const outStart = st.transition.inSeconds; // position is 0
    assert.ok(Math.abs((outStart - grid.offset) / grid.phrase - Math.round((outStart - grid.offset) / grid.phrase)) < 1e-3);
    assert.ok(outStart >= 200 && outStart <= 240, 'the mix starts at the outro or leads up to it');
    assert.match(st.transition.label, /into Song/);
  });

  test('transitions exactly when the playhead reaches outStart, then plans the following track', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const first = env.session.getState().track.title;
    const nextTitle = env.session.getState().upcoming[0].title;
    const outStart = env.session.getState().transition.inSeconds; // position is 0
    playTo(env, outStart - 0.5);
    await flush();
    assert.equal(env.performer.transitions.length, 0, 'not before outStart');
    playTo(env, outStart);
    await flush();
    assert.equal(env.performer.transitions.length, 1);
    const { plan, from, to } = env.performer.transitions[0];
    assert.deepEqual([from, to], ['A', 'B']);
    assert.ok(['blend', 'bassSwap', 'filter', 'echoOut', 'cut'].includes(plan.style));
    const st = env.session.getState();
    assert.equal(st.track.title, nextTitle);
    assert.notEqual(st.track.title, first);
    assert.equal(st.session.tracksPlayed, 2);
    assert.equal(env.performer.loadsOn('A').length, 2, 'the following track is cued on deck A');
    assert.ok(st.upcoming.length >= 1);
  });

  test('plays a long set without repeating tracks or back-to-back artists', async () => {
    const tracks = library(30).map((t, i) => ({ ...t, artist: `Artist ${i % 10}` }));
    const env = setup({ tracks });
    await env.session.start({ moodId: 'techno' });
    await flush();
    const played = [env.session.getState().track.title];
    const artists = [env.session.getState().track.artist];
    for (let i = 0; i < 12; i++) {
      playTo(env, 240);
      await flush();
      played.push(env.session.getState().track.title);
      artists.push(env.session.getState().track.artist);
    }
    assert.equal(new Set(played).size, played.length, 'no repeats');
    for (let i = 1; i < artists.length; i++) assert.notEqual(artists[i], artists[i - 1]);
  });

  test('a library smaller than the replay window keeps playing, least recently played first', async () => {
    const env = setup({ tracks: library(4) });
    await env.session.start({ moodId: 'techno' });
    await flush();
    const played = [env.session.getState().track.title];
    for (let i = 0; i < 9; i++) {
      playTo(env, 240);
      await flush();
      played.push(env.session.getState().track.title);
    }
    assert.equal(env.session.getState().session.tracksPlayed, 10, 'never ran dry');
    assert.equal(new Set(played.slice(0, 4)).size, 4, 'every track once before any replay');
    for (let i = 4; i < played.length; i++) {
      assert.ok(!played.slice(i - 3, i).includes(played[i]), `track ${i} repeats one of the last 3`);
    }
  });

  test('a restored session that already heard the whole library still finds music', async () => {
    const storage = new FakeStorage();
    const first = setup({ tracks: library(3), storage });
    await first.session.start({ moodId: 'techno' });
    await flush();
    for (let i = 0; i < 3; i++) { playTo(first, 240); await flush(); }
    first.session.stop();
    const again = setup({ tracks: library(3), storage });
    again.clock.t = first.clock.t + 60_000;
    assert.equal(await again.session.start({ moodId: 'techno' }), true);
    assert.ok(again.session.getState().track, 'playing a replay');
  });

  test('a track heard in a restored session comes back once the rest is heard (no ping-pong between pool tracks)', async () => {
    const storage = new FakeStorage();
    const first = setup({ tracks: library(4), storage });
    await first.session.start({ moodId: 'techno' });
    await flush();
    const heardBefore = first.session.getState().track.title; // only this one was heard before the reload
    first.session.stop();
    const again = setup({ tracks: library(4), storage });
    again.clock.t = first.clock.t + 60_000;
    await again.session.start({ moodId: 'techno' });
    await flush();
    const played = [again.session.getState().track.title];
    for (let i = 0; i < 6; i++) {
      again.clock.advance(EMPTY_DISCOVERY_WAIT_MS + 1000);
      playTo(again, 120); // mid-track tick, like the real 250 ms loop
      await flush();
      playTo(again, 240);
      await flush();
      played.push(again.session.getState().track.title);
    }
    assert.ok(!played.slice(0, 3).includes(heardBefore), 'unheard tracks first');
    assert.ok(played.slice(3, 5).includes(heardBefore), `the earlier heard track returns before any replay of this run: ${played.join(', ')}`);
  });

  test('skip: quick transition on the next bar line', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    env.performer.decks.A.pos = 100;
    env.session.tick();
    const ok = await env.session.skip();
    assert.equal(ok, true);
    const st = env.session.getState();
    assert.ok(st.transition.inSeconds < 2, 'within one bar');
    assert.match(st.status, /^Skipping/);
    playTo(env, 101.9);
    await flush();
    assert.equal(env.performer.transitions.length, 1);
    const { plan } = env.performer.transitions[0];
    assert.ok(plan.outStart >= 100 && plan.outStart <= 102);
    assert.ok(plan.duration <= 16 * 60 / 128 + 0.01, 'short overlap');
    assert.equal(env.session.getState().session.tracksPlayed, 2);
  });

  test('skip before anything is prepared waits for the next track, then mixes on the bar line', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    const ok = await env.session.skip(); // planning may still be in flight
    assert.equal(ok, true);
    await flush();
    // Position 0 is a bar line, so the quick transition starts right away.
    assert.equal(env.performer.transitions.length, 1);
    assert.equal(env.performer.transitions[0].plan.outStart, 0);
    assert.equal(env.session.getState().session.tracksPlayed, 2);
  });

  test('pause/resume: no transitions while paused, paused time excluded from the timeline', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    env.clock.advance(60_000);
    env.session.pause();
    assert.equal(env.performer.paused, true);
    assert.equal(env.session.getState().paused, true);
    env.clock.advance(10 * 60_000);
    env.performer.decks.A.pos = 250;
    env.session.tick();
    await flush();
    assert.equal(env.performer.transitions.length, 0);
    assert.equal(env.session.getState().session.elapsed, 60);
    env.session.resume();
    assert.equal(env.performer.paused, false);
    assert.equal(env.session.getState().session.elapsed, 60);
    assert.ok(Math.abs(env.session.getState().journey.elapsedMin - 1) < 1e-6);
    env.session.tick();
    await flush();
    assert.equal(env.performer.transitions.length, 1);
  });

  test('stop halts both decks and saves memory', async () => {
    const storage = new FakeStorage();
    const env = setup({ storage });
    await env.session.start({ moodId: 'techno' });
    await flush();
    env.session.stop();
    const st = env.session.getState();
    assert.equal(st.running, false);
    assert.equal(st.track, null);
    assert.ok(env.performer.log.some((l) => l[0] === 'stop' && l[1] === 'A'));
    assert.ok(env.performer.log.some((l) => l[0] === 'stop' && l[1] === 'B'));
    assert.ok(storage.get(STORAGE_KEY));
    env.session.tick(); // harmless after stop
    assert.equal(env.performer.transitions.length, 0);
  });

  test('schedules a drop build through performer.automate', async () => {
    const tracks = library(10, { structure: { beatOffset: 0, introEnd: 30, outroStart: 240, drops: [90], breakdowns: [], phraseBeats: 32 } });
    const env = setup({ tracks });
    await env.session.start({ moodId: 'techno', intensity: 0.7 });
    await flush();
    playTo(env, 10);
    assert.equal(env.performer.automations.length, 1);
    const { deck, at, events } = env.performer.automations[0];
    assert.equal(deck, 'A');
    assert.ok(Math.abs(at - (90 - 16 * 60 / 128)) < 0.01);
    assert.ok(events.length > 0);
    playTo(env, 20);
    assert.equal(env.performer.automations.length, 1, 'once per drop');
  });

  test('uses the planner when available, falls back when it fails', async () => {
    const spec = { label: 'Planned by Claude', segments: [{ share: 1, genres: ['techno'], energyStart: 0.6, energyEnd: 0.8, bpmMin: 124, bpmMax: 132 }], familiarity: 0.2, searchQueries: ['techno'] };
    const calls = [];
    const env = setup({ planner: { planJourney: async (args) => { calls.push(args); return spec; } } });
    await env.session.start({ moodId: 'custom', text: 'dark warehouse techno' });
    assert.deepEqual(calls[0], { moodId: 'custom', text: 'dark warehouse techno' });
    const st = env.session.getState();
    assert.equal(st.journey.label, 'Planned by Claude');
    assert.deepEqual(st.mood, { id: 'custom', label: 'Planned by Claude', text: 'dark warehouse techno' });

    const env2 = setup({ planner: { planJourney: async () => { throw new Error('no key'); } } });
    assert.equal(await env2.session.start({ text: 'Start chill and gradually get more intense.' }), true);
    assert.equal(env2.session.getState().mood.id, 'custom');
    assert.equal(env2.session.getState().journey.label, 'Chill → intense');
    assert.ok(env2.logs.some((l) => l.level === 'warn' && /Planner failed/.test(l.message)));
  });

  test('tick never throws, even when the performer does', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    env.performer.position = () => { throw new Error('boom'); };
    env.session.on('state', () => { throw new Error('listener bug'); });
    assert.doesNotThrow(() => env.session.tick());
    await flush();
  });
});

describe('session: mood, intensity and memory', () => {
  test('setMood replans the journey without stopping the current track', async () => {
    const tracks = [
      ...library(12),
      ...Array.from({ length: 12 }, (_, i) => makeTrack(`c${i + 1}`, { genres: ['chillout', 'downtempo'], bpm: 90, energy: 0.3 })),
    ];
    const env = setup({ tracks, catalogOpts: { byGenre: true } });
    await env.session.start({ moodId: 'techno' });
    await flush();
    const playing = env.session.getState().track.title;
    const before = env.performer.log.length;
    await env.session.setMood({ moodId: 'chill' });
    await flush();
    const st = env.session.getState();
    assert.equal(st.track.title, playing, 'current track keeps playing');
    assert.equal(env.performer.decks.A.playing, true);
    assert.ok(!env.performer.log.slice(before).some((l) => l[0] === 'stop' && l[1] === 'A'));
    assert.deepEqual(st.mood, { id: 'chill', label: 'Chill' });
    assert.ok(env.catalog.discoverCalls.at(-1).target.genres.includes('chillout'), 'discovers for the new mood');
    assert.ok(st.upcoming[0].title.startsWith('Song c'), `next is a chill track: ${st.upcoming[0].title}`);
    assert.ok(st.journey.elapsedMin < 0.01, 'new journey starts now');
  });

  test('setIntensity re-plans the next track', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno', intensity: 0.5 });
    await flush();
    const loads = env.performer.loadsOn('B').length;
    env.session.setIntensity(0.9);
    await flush();
    assert.equal(env.session.getState().intensity, 0.9);
    assert.equal(env.performer.loadsOn('B').length, loads + 1);
    assert.ok(env.session.getState().transition);
  });

  test('memory: an unexpired session continues its journey and avoids its played tracks', async () => {
    const storage = new FakeStorage();
    const tracks = library(20);
    const first = setup({ storage, tracks });
    await first.session.start({ moodId: 'techno' });
    await flush();
    first.clock.advance(20 * 60_000);
    playTo(first, 240);
    await flush();
    first.session.stop();
    const saved = JSON.parse(storage.get(STORAGE_KEY));
    assert.equal(saved.playedIds.length, 2);
    assert.ok(saved.history.every((h) => 'id' in h && 'artist' in h && 'energy' in h));
    assert.ok(Math.abs(saved.elapsedMin - 20) < 1e-6);

    const second = setup({ storage, tracks });
    second.clock.t = first.clock.t + 30 * 60_000;
    await second.session.start({ moodId: 'techno' });
    const st = second.session.getState();
    assert.ok(Math.abs(st.journey.elapsedMin - 20) < 1e-6, 'journey timeline continues');
    const firstId = second.performer.decks.A.track.id;
    assert.ok(!saved.playedIds.includes(firstId), 'played tracks avoided');
    assert.ok(second.catalog.discoverCalls[0].exclude.has(saved.playedIds[0]));
  });

  test('memory: expired sessions (> 2 h) and different moods start fresh timelines', async () => {
    const storage = new FakeStorage();
    const tracks = library(20);
    const first = setup({ storage, tracks });
    await first.session.start({ moodId: 'techno' });
    first.clock.advance(10 * 60_000);
    first.session.stop();

    const other = setup({ storage, tracks });
    other.clock.t = first.clock.t + 60_000;
    await other.session.start({ moodId: 'house' });
    assert.ok(other.session.getState().journey.elapsedMin < 0.01, 'different mood: new timeline');
    assert.ok(other.catalog.discoverCalls[0].exclude.size >= 1, 'but still avoids played tracks');
    other.session.stop();

    const late = setup({ storage, tracks });
    late.clock.t = first.clock.t + 3 * 60 * 60_000;
    await late.session.start({ moodId: 'techno' });
    assert.equal(late.catalog.discoverCalls[0].exclude.size, 0);
    assert.ok(late.session.getState().journey.elapsedMin < 0.01);
  });
});

describe('session: playback recovery', () => {
  test('prepare failure → tries the next candidate (up to 5)', async () => {
    const tracks = library(4);
    const env = setup({ tracks });
    for (const t of tracks.slice(0, 3)) env.catalog.failPrepare.add(t.id);
    assert.equal(await env.session.start({ moodId: 'techno' }), true);
    assert.equal(env.performer.decks.A.track.id, 't4');
    assert.ok(env.logs.filter((l) => l.level === 'warn' && /Skipping/.test(l.message)).length >= 3);

    const none = setup({ tracks: library(8) });
    for (const t of none.catalog.tracks) none.catalog.failPrepare.add(t.id);
    assert.equal(await none.session.start({ moodId: 'techno' }), false);
    assert.equal(none.catalog.prepareCalls.length, 5, 'gives up after 5 attempts');
    assert.match(none.session.getState().status, /Looking for playable music/);
  });

  test('load UNPLAYABLE on the idle deck → another candidate, playback uninterrupted', async () => {
    const env = setup({ tracks: library(6) });
    await env.session.start({ moodId: 'techno' });
    await flush();
    const current = env.performer.decks.A.track.id;
    const keeper = env.catalog.tracks.map((t) => t.id).filter((id) => id !== current).at(-1);
    // Every other track now fails to load; a re-plan has to work through them.
    for (const t of env.catalog.tracks) if (![keeper, current].includes(t.id)) env.performer.failLoad.add(t.id);
    env.session.setIntensity(0.6);
    await flush();
    const st = env.session.getState();
    assert.equal(st.upcoming[0].title, `Song ${keeper}`);
    assert.ok(env.logs.filter((l) => /decode error/.test(l.message)).length >= 1, 'failures logged');
    assert.equal(env.performer.decks.A.playing, true);
    assert.ok(!env.performer.log.some((l) => l[0] === 'stop' && l[1] === 'A'));
    assert.ok(!env.performer.log.some((l) => l[0] === 'load' && l[1] === 'A' && l[2] !== current), 'deck A untouched');
  });

  test('deck error mid-play → resume at the same position once, then fall back to the prepared track', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const track = env.performer.decks.A.track;
    playTo(env, 123.5);
    env.performer.errorFn('A', new Error('stalled'));
    await flush();
    const reload = env.performer.loadsOn('A').at(-1);
    assert.deepEqual([reload[2], reload[3]], [track.id, 123.5], 'reloaded at the same position');
    assert.equal(env.performer.decks.A.playing, true);
    assert.equal(env.performer.transitions.length, 0);

    env.performer.errorFn('A', new Error('stalled again'));
    await flush();
    assert.equal(env.performer.transitions.length, 1, 'second failure: transition to the prepared track');
    const { plan } = env.performer.transitions[0];
    assert.equal(plan.style, 'echoOut');
    assert.equal(plan.outStart, 123.5);
    assert.notEqual(env.session.getState().track.title, track.title);
  });

  test('deck error when the resume itself fails → immediate fallback transition', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    env.performer.failLoad.add(env.performer.decks.A.track.id);
    env.performer.errorFn('A', new Error('decode'));
    await flush();
    assert.equal(env.performer.transitions.length, 1);
    assert.equal(env.session.getState().session.tracksPlayed, 2);
  });

  test('YouTube-style performer: fallback transition is a crossfade', async () => {
    const env = setup();
    env.performer.capabilities = { tempo: false, eq: false, fx: false };
    await env.session.start({ moodId: 'techno' });
    await flush();
    env.performer.failLoad.add(env.performer.decks.A.track.id);
    env.performer.errorFn('A', new Error('150'));
    await flush();
    assert.equal(env.performer.transitions[0].plan.style, 'crossfade');
  });

  test('deck error with nothing prepared → loads the best candidate immediately', async () => {
    const tracks = library(1);
    const env = setup({ tracks });
    await env.session.start({ moodId: 'techno' });
    await flush();
    assert.equal(env.session.getState().upcoming.length, 0, 'nothing to prepare yet');
    tracks.push(makeTrack('fresh'));
    env.performer.failLoad.add('t1');
    env.clock.advance(EMPTY_DISCOVERY_WAIT_MS); // the catalog was exhausted a moment ago
    env.performer.errorFn('A', new Error('gone'));
    await flush();
    assert.equal(env.session.getState().track.title, 'Song fresh');
    assert.equal(env.performer.decks.B.playing, true);
    assert.equal(env.performer.decks.A.playing, false);
  });

  test('error on the idle deck → the prepared track is replaced', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const bad = env.session.getState().upcoming[0].title;
    env.performer.errorFn('B', new Error('cue failed'));
    await flush();
    const st = env.session.getState();
    assert.notEqual(st.upcoming[0].title, bad);
    assert.equal(env.performer.decks.A.playing, true);
  });

  test('onEnded before the planned transition → next track starts immediately', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const next = env.session.getState().upcoming[0].title;
    env.performer.decks.A.pos = 180;
    env.performer.decks.A.playing = false;
    env.performer.endedFn('A');
    await flush();
    assert.equal(env.performer.transitions.length, 1);
    const { plan } = env.performer.transitions[0];
    assert.equal(plan.duration, 0);
    assert.equal(plan.events[0].param, 'play');
    assert.equal(env.session.getState().track.title, next);
    env.performer.endedFn('A'); // the old deck's late "ended" is ignored
    await flush();
    assert.equal(env.performer.transitions.length, 1);
  });

  test('onEnded with nothing prepared → best candidate loaded and played', async () => {
    const tracks = library(1);
    const env = setup({ tracks });
    await env.session.start({ moodId: 'techno' });
    await flush();
    tracks.push(makeTrack('late'));
    env.performer.endedFn('A');
    await flush();
    // The catalog was exhausted moments ago, so discovery waits; the session keeps retrying from tick().
    env.clock.advance(EMPTY_DISCOVERY_WAIT_MS);
    env.session.tick();
    await flush();
    assert.equal(env.session.getState().track.title, 'Song late');
    assert.equal(env.performer.decks.B.playing, true);
  });

  test('an exhausted catalog is not asked again on every tick', async () => {
    const env = setup({ tracks: library(1) });
    await env.session.start({ moodId: 'techno' });
    await flush();
    const calls = env.catalog.discoverCalls.length;
    for (let i = 0; i < 20; i++) {
      env.clock.advance(250);
      env.session.tick();
      await flush(3);
    }
    assert.equal(env.catalog.discoverCalls.length, calls, 'quiet for 5 s');
    env.clock.advance(EMPTY_DISCOVERY_WAIT_MS);
    env.session.tick();
    await flush();
    // One discovery round: unheard tracks, then (nothing to play) replays as well.
    assert.equal(env.catalog.discoverCalls.length, calls + 2);
  });

  test('ended/error events during a running transition are ignored', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    env.performer.holdTransitions = true;
    playTo(env, 240);
    await flush();
    env.performer.endedFn('A');
    env.performer.errorFn('A', new Error('x'));
    await flush();
    assert.equal(env.performer.transitions.length, 1);
    assert.equal(env.session.getState().transition.inSeconds, 0);
    env.performer.releaseTransitions();
    await flush();
    assert.equal(env.session.getState().session.tracksPlayed, 2);
  });

  test('discovery failure → retries with backoff 2 s, 5 s, 15 s…', async () => {
    const env = setup();
    env.catalog.failDiscover = 3;
    assert.equal(await env.session.start({ moodId: 'techno' }), false);
    assert.equal(env.catalog.discoverCalls.length, 1);
    assert.ok(env.logs.some((l) => /Discovery failed/.test(l.message)));
    const tickAt = async (ms) => { env.clock.advance(ms); env.session.tick(); await flush(); };
    await tickAt(DISCOVERY_BACKOFF_MS[0] - 1);
    assert.equal(env.catalog.discoverCalls.length, 1, 'waits 2 s');
    await tickAt(1);
    assert.equal(env.catalog.discoverCalls.length, 2);
    await tickAt(DISCOVERY_BACKOFF_MS[1] - 1);
    assert.equal(env.catalog.discoverCalls.length, 2, 'then 5 s');
    await tickAt(1);
    assert.equal(env.catalog.discoverCalls.length, 3);
    await tickAt(DISCOVERY_BACKOFF_MS[2] - 1);
    assert.equal(env.catalog.discoverCalls.length, 3, 'then 15 s');
    await tickAt(1);
    assert.equal(env.catalog.discoverCalls.length, 4);
    assert.equal(env.session.getState().running, true);
    assert.ok(env.session.getState().track, 'plays once discovery recovers');
    assert.equal(env.performer.decks.A.playing, true);
  });

  test('discovery failure mid-set → keeps mixing from earlier candidates', async () => {
    const env = setup({ tracks: library(12) });
    await env.session.start({ moodId: 'techno' });
    await flush();
    env.catalog.failDiscover = 1000;
    for (let i = 0; i < 6; i++) {
      env.clock.advance(60_000);
      playTo(env, 240);
      await flush();
    }
    assert.equal(env.session.getState().session.tracksPlayed, 7);
    assert.ok(env.logs.some((l) => /Discovery failed/.test(l.message)));
  });
});

describe('session: capture-mode setup errors and ads', () => {
  const setupError = (code, message) => Object.assign(new Error(message), { code });

  test('a setup error (NOT_PAIRED) never marks tracks unplayable; status explains it; retried after SETUP_RETRY_MS', async () => {
    const env = setup({ tracks: library(6) });
    const realLoad = env.performer.load.bind(env.performer);
    let broken = true;
    env.performer.load = async (deck, track, opts) => {
      env.performer.log.push(['load', deck, track.id, opts?.cue, opts?.rate]);
      if (broken) throw setupError('NOT_PAIRED', 'Click the SONARA icon while SONARA is in front');
      return realLoad(deck, track, opts);
    };
    assert.equal(await env.session.start({ moodId: 'techno' }), false);
    assert.equal(env.performer.loadsOn('A').length, 1, 'stops after the first setup error instead of burning 5 candidates');
    assert.match(env.session.getState().status, /SONARA icon/);
    assert.ok(!env.logs.some((l) => /Skipping/.test(l.message)), 'no track marked unplayable');

    // Held while the setup is broken: ticks do not hammer the extension.
    env.session.tick();
    await flush();
    assert.equal(env.performer.loadsOn('A').length, 1);
    env.clock.advance(SETUP_RETRY_MS + 1);
    env.session.tick();
    await flush();
    assert.equal(env.performer.loadsOn('A').length, 2, 'retried once the hold expired');
    assert.match(env.session.getState().status, /SONARA icon/);

    broken = false;
    env.clock.advance(SETUP_RETRY_MS + 1);
    env.session.tick();
    await flush();
    assert.equal(env.performer.decks.A.playing, true);
    assert.equal(env.performer.loadsOn('A')[2][2], env.performer.loadsOn('A')[0][2], 'the same first pick plays: it was never blacklisted');
  });

  test('isSetupError covers the capture codes and nothing track-related', () => {
    for (const code of ['NOT_PAIRED', 'EXTENSION_NOT_FOUND', 'STREAM_ENDED', 'DECK_LOST', 'CAPTURE_TIMEOUT']) assert.ok(isSetupError({ code }), code);
    for (const code of ['UNPLAYABLE', 'AD', 'STALLED', undefined]) assert.ok(!isSetupError({ code }), String(code));
    assert.ok(SETUP_ERROR_CODES.has('NOT_PAIRED'));
    assert.ok(isSetupError({ setup: true }));
  });

  test('an ad on the incoming deck (runTransition rejects AD) postpones the mix; the current track keeps playing', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const first = env.session.getState().track.title;
    const nextTitle = env.session.getState().upcoming[0].title;
    let ads = 1;
    const realRun = env.performer.runTransition.bind(env.performer);
    env.performer.runTransition = (plan, decks) => {
      env.performer.transitions.push({ plan, ...decks, rejected: ads > 0 });
      if (ads-- > 0) return Promise.reject(Object.assign(new Error('An ad started on deck B'), { code: 'AD' }));
      env.performer.transitions.pop();
      return realRun(plan, decks);
    };
    playTo(env, 240);
    await flush();
    assert.equal(env.performer.transitions.length, 1);
    let st = env.session.getState();
    assert.equal(st.track.title, first, 'still on the first track');
    assert.equal(env.performer.decks.A.playing, true);
    assert.ok(!env.performer.log.some((l) => l[0] === 'stop' && l[1] === 'A'), 'deck A was not stopped');
    assert.ok(!env.performer.log.some((l) => l[0] === 'play' && l[1] === 'B'), 'no hard switch into the ad');
    assert.equal(st.upcoming[0].title, nextTitle, 'the prepared track stays prepared');
    assert.match(st.status, /ad/i);
    assert.ok(st.transition.inSeconds >= 8 - 1e-6, `retry later (${st.transition.inSeconds} s)`);

    playTo(env, 245);
    await flush();
    assert.equal(env.performer.transitions.length, 1, 'not yet');
    playTo(env, 260);
    await flush();
    assert.equal(env.performer.transitions.length, 2, 'retried');
    st = env.session.getState();
    assert.equal(st.track.title, nextTitle);
  });

  test('AD after the outgoing track already stopped → switches directly as before', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const nextTitle = env.session.getState().upcoming[0].title;
    env.performer.runTransition = () => {
      env.performer.decks.A.playing = false;
      return Promise.reject(Object.assign(new Error('ad'), { code: 'AD' }));
    };
    playTo(env, 240);
    await flush();
    assert.equal(env.session.getState().track.title, nextTitle);
    assert.ok(env.performer.log.some((l) => l[0] === 'play' && l[1] === 'B'));
  });
});

describe('session: review fixes (races, failed transitions, idle-deck setup errors, saved memory)', () => {
  test('runTransition rejects UNPLAYABLE (incoming deck failed) → the healthy outgoing track keeps playing, the broken one is dropped', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const first = env.session.getState().track.title;
    const bad = env.session.getState().upcoming[0].title;
    const badId = env.performer.decks.B.track.id;
    env.performer.runTransition = (plan, decks) => {
      env.performer.transitions.push({ plan, ...decks });
      return Promise.reject(unplayable('incoming audio failed to start'));
    };
    const before = env.performer.log.length;
    playTo(env, 240);
    await flush();
    const st = env.session.getState();
    assert.equal(st.track.title, first, 'still on the healthy track');
    assert.equal(env.performer.decks.A.playing, true);
    const after = env.performer.log.slice(before);
    assert.ok(!after.some((l) => l[0] === 'stop' && l[1] === 'A'), 'deck A not stopped');
    assert.ok(!after.some((l) => l[0] === 'play' && l[1] === 'B'), 'no hard switch into the broken deck');
    assert.equal(st.session.tracksPlayed, 1);
    assert.ok(env.logs.some((l) => /Skipping/.test(l.message) && l.message.includes(bad)), 'broken track marked unplayable');
    assert.ok(st.upcoming.length >= 1 && st.upcoming[0].title !== bad, 'another track is planned');
    assert.notEqual(env.performer.decks.B.track.id, badId);
    assert.ok(st.transition.inSeconds <= 30, `quick re-planned mix (${st.transition.inSeconds} s)`);
  });

  test('runTransition rejects with a setup error → keeps the current track, does not blacklist the next one', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const first = env.session.getState().track.title;
    env.performer.runTransition = () => Promise.reject(Object.assign(new Error('Deck B tab is gone'), { code: 'DECK_LOST' }));
    playTo(env, 240);
    await flush();
    assert.equal(env.session.getState().track.title, first);
    assert.equal(env.performer.decks.A.playing, true);
    assert.ok(!env.logs.some((l) => /Skipping/.test(l.message)));
    assert.match(env.session.getState().status, /tab is gone/);
  });

  test('a stale #planNext from before stop/start does not clear the new generation\'s planning', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const held = [];
    const realPrepare = env.catalog.prepare.bind(env.catalog);
    env.catalog.prepare = (track) => new Promise((resolve, reject) => {
      held.push(() => realPrepare(track).then(resolve, reject));
    });
    env.session.setIntensity(0.9); // P1: prepare held
    await flush();
    assert.equal(held.length, 1);
    env.session.stop();
    const starting = env.session.start({ moodId: 'techno' });
    await flush();
    assert.equal(held.length, 2, 'first track of the new session');
    held[1]();
    assert.equal(await starting, true);
    await flush();
    assert.equal(held.length, 3, 'P2: next track of the new session');
    held[0](); // the stale P1 settles
    await flush();
    env.session.tick();
    await flush();
    assert.equal(held.length, 3, 'no second concurrent planning');
    held[2]();
    await flush();
    assert.ok(env.session.getState().upcoming.length >= 1);
  });

  test('overlapping setMood calls: an older, slower planner reply never overrides the newer mood', async () => {
    const replies = [];
    const planner = {
      manual: false,
      planJourney({ moodId }) {
        const spec = { label: `${moodId} plan`, segments: [{ share: 1, genres: ['techno'], energyStart: 0.6, energyEnd: 0.7 }] };
        if (!this.manual) return Promise.resolve(spec);
        return new Promise((resolve) => replies.push({ moodId, resolve: () => resolve(spec) }));
      },
    };
    const env = setup({ planner });
    await env.session.start({ moodId: 'club' });
    await flush();
    planner.manual = true;
    const a = env.session.setMood({ moodId: 'techno' });
    const b = env.session.setMood({ moodId: 'chill' });
    assert.deepEqual(replies.map((r) => r.moodId), ['techno', 'chill']);
    replies[1].resolve();
    await b;
    await flush();
    replies[0].resolve();
    await a;
    await flush();
    const st = env.session.getState();
    assert.equal(st.mood.id, 'chill');
    assert.equal(st.journey.label, 'chill plan', 'the newest mood\'s journey wins');
    assert.ok(st.upcoming.length >= 1, 'discovery not left on hold');
  });

  test('a setup error on the idle deck (DECK_LOST) does not blacklist the cued track; re-planned after the hold', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const cued = env.performer.decks.B.track.id;
    env.performer.errorFn('B', Object.assign(new Error('Deck B stopped responding'), { code: 'DECK_LOST' }));
    await flush();
    assert.ok(!env.logs.some((l) => /Skipping/.test(l.message)), 'not marked unplayable');
    assert.equal(env.session.getState().upcoming.length, 0, 'the cue is dropped');
    assert.match(env.session.getState().status, /stopped responding/);
    env.session.tick();
    await flush();
    assert.equal(env.session.getState().upcoming.length, 0, 'held for SETUP_RETRY_MS');
    env.clock.advance(SETUP_RETRY_MS + 1);
    env.session.tick();
    await flush();
    assert.ok(env.session.getState().upcoming.length >= 1);
    assert.equal(env.performer.decks.B.track.id, cued, 'the same track is still eligible');
    // A cancelled job on the idle deck is ignored entirely.
    env.performer.errorFn('B', Object.assign(new Error('superseded'), { code: 'SUPERSEDED' }));
    await flush();
    assert.ok(env.session.getState().upcoming.length >= 1);
  });

  test('memory: a corrupt saved journey is ignored instead of breaking start() and getState()', async () => {
    const storage = new FakeStorage();
    const env = setup({ storage });
    storage.set(STORAGE_KEY, JSON.stringify({ savedAt: env.clock.t - 1000, moodId: 'club', journey: { segments: [{ from: 0, to: 1 }] } }));
    assert.equal(await env.session.start({ moodId: 'club' }), true);
    const st = env.session.getState();
    assert.ok(st.journey.segments.every((s) => Array.isArray(s.energy) && Array.isArray(s.bpm)));
    assert.ok(st.journey.elapsedMin < 0.01, 'fresh timeline');
    assert.ok(env.logs.some((l) => /saved journey/.test(l.message)));
    env.session.stop();
    const saved = JSON.parse(storage.get(STORAGE_KEY));
    assert.ok(Array.isArray(saved.journey.segments[0].energy), 'the bad journey is not written back');
  });

  test('memory: a valid saved journey is restored with the requested durationMin', async () => {
    const storage = new FakeStorage();
    const first = setup({ storage });
    await first.session.start({ moodId: 'techno' });
    first.clock.advance(10 * 60_000);
    first.session.stop();
    const second = setup({ storage });
    second.clock.t = first.clock.t + 60_000;
    await second.session.start({ moodId: 'techno', durationMin: 90 });
    const st = second.session.getState();
    assert.equal(st.journey.durationMin, 90);
    assert.ok(Math.abs(st.journey.elapsedMin - 10) < 1e-6, 'timeline continues');
  });
});
