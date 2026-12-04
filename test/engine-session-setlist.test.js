// DJSession.getSetlist(): the played tracklist behind "Save this set" (src/export/setlist.js).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DJSession } from '../src/engine/session.js';
import { normalizeSetlist, toText } from '../src/export/setlist.js';

const flush = async (rounds = 30) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
};

function makeTrack(id, o = {}) {
  return {
    id, provider: 'local', title: `Song ${id}`, artist: `Artist ${id}`, album: 'LP', duration: 300, artwork: null,
    genres: ['techno'], bpm: 128, key: '8A', energy: 0.65, danceability: 0.75, popularity: 0.3, estimated: false,
    structure: { beatOffset: 0, introEnd: 30, outroStart: 240, drops: [], breakdowns: [], phraseBeats: 32 },
    ...o,
  };
}

class FakeCatalog {
  id = 'local';
  capabilities = { tempo: true, eq: true, fx: true };
  constructor(tracks) { this.tracks = tracks; }
  async discover(target, { exclude, limit = 40 }) {
    return this.tracks.filter((t) => !exclude.has(t.id)).slice(0, limit);
  }
  async prepare(track) { return { ...this.tracks.find((t) => t.id === track.id) }; }
}

class FakePerformer {
  capabilities = { tempo: true, eq: true, fx: true };
  decks = { A: { track: null, pos: 0, playing: false }, B: { track: null, pos: 0, playing: false } };
  async load(deck, track, { cue = 0 } = {}) { this.decks[deck] = { track, pos: cue, playing: false }; }
  play(deck) { this.decks[deck].playing = true; }
  pause() {}
  resume() {}
  stop(deck) { this.decks[deck].playing = false; }
  position(deck) { return this.decks[deck].pos; }
  duration(deck) { return this.decks[deck].track?.duration ?? 0; }
  isPlaying(deck) { return this.decks[deck].playing; }
  async runTransition(plan, { from, to }) {
    this.decks[to].playing = true;
    this.decks[to].pos = plan.inCue;
    this.decks[from].playing = false;
  }
  automate() {}
  onError() {}
  onEnded() {}
  liveDeck() { return ['A', 'B'].find((d) => this.decks[d].playing); }
}

function setup(tracks = Array.from({ length: 12 }, (_, i) => makeTrack(`t${i + 1}`))) {
  const clock = { t: 5_000_000, now() { return this.t; } };
  const performer = new FakePerformer();
  const session = new DJSession({ catalog: new FakeCatalog(tracks), performer, clock, rng: () => 0.5 });
  return { session, performer, clock };
}

/** Plays the live track to its outro so the prepared next track is mixed in. */
async function mixNext(env, afterMs) {
  env.clock.t += afterMs;
  await flush();
  const deck = env.performer.liveDeck();
  env.performer.decks[deck].pos = 295;
  env.session.tick();
  await flush();
}

describe('DJSession.getSetlist', () => {
  test('empty before a set starts', () => {
    const { session } = setup();
    const s = session.getSetlist();
    assert.deepEqual(s.tracks, []);
    assert.equal(s.startedAt, null);
    assert.equal(s.elapsed, 0);
  });

  test('logs every track with its start time from the session start and the transition that brought it in', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    await mixNext(env, 200_000);
    await mixNext(env, 180_000);
    const s = env.session.getSetlist();
    assert.equal(s.running, true);
    assert.equal(s.startedAt, 5_000_000);
    assert.equal(s.provider, 'local');
    assert.equal(s.mood.id, 'techno');
    assert.equal(s.tracks.length, 3);
    assert.equal(s.tracks[0].transition, null, 'the first track is not mixed in');
    assert.equal(s.tracks[0].at, 0);
    assert.equal(s.tracks[1].at, 200);
    assert.equal(s.tracks[2].at, 380);
    for (const t of s.tracks.slice(1)) assert.ok(typeof t.transition === 'string' && t.transition.length, 'style recorded');
    assert.deepEqual(Object.keys(s.tracks[0]).sort(), ['album', 'artist', 'at', 'bpm', 'duration', 'energy', 'estimated', 'id', 'key', 'provider', 'title', 'transition']);
    assert.equal(s.tracks[0].bpm, 128);
    assert.equal(s.tracks[0].key, '8A');
    assert.equal(s.elapsed, 380);
    // It is a copy: changing it does not touch the session.
    s.tracks.length = 0;
    assert.equal(env.session.getSetlist().tracks.length, 3);
    // And it formats.
    assert.match(toText(env.session.getSetlist()), /^01\. Artist t\d+ - Song t\d+ \(128 BPM, 8A\) 00:00$/m);
  });

  test('pauses do not count in the timestamps', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    env.clock.t += 60_000;
    env.session.pause();
    env.clock.t += 600_000;
    env.session.resume();
    await mixNext(env, 40_000);
    assert.equal(env.session.getSetlist().tracks[1].at, 100);
  });

  test('stop keeps the tracklist and freezes its length; a new start clears it', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    await mixNext(env, 120_000);
    env.clock.t += 30_000;
    env.session.stop();
    env.clock.t += 999_000;
    const s = env.session.getSetlist();
    assert.equal(s.running, false);
    assert.equal(s.tracks.length, 2);
    assert.equal(s.elapsed, 150);
    assert.equal(normalizeSetlist(s).tracks[1].played, 30);

    await env.session.start({ moodId: 'house' });
    await flush();
    const again = env.session.getSetlist();
    assert.equal(again.tracks.length, 1);
    assert.equal(again.tracks[0].transition, null);
  });

  test('times count from the first track, not from start(): a slow planner does not shift them', async () => {
    const clock = { t: 5_000_000, now() { return this.t; } };
    const performer = new FakePerformer();
    const tracks = Array.from({ length: 12 }, (_, i) => makeTrack(`t${i + 1}`));
    // The AI planner takes 6 s before the first track can even be looked for.
    const planner = { planJourney: async () => { clock.t += 6_000; return null; } };
    const session = new DJSession({ catalog: new FakeCatalog(tracks), performer, planner, clock, rng: () => 0.5 });
    const env = { session, performer, clock };
    await session.start({ moodId: 'techno' });
    await flush();
    await mixNext(env, 200_000);
    const s = session.getSetlist();
    assert.equal(s.tracks[0].at, 0, 'the first track is 00:00');
    assert.equal(s.tracks[1].at, 200, 'later stamps are positions in a recording of the set');
    assert.equal(s.elapsed, 200);
    assert.match(toText(s), /^01\. .* 00:00$/m);
    assert.match(toText(s), /^02\. .* 03:20 \[/m);
    env.clock.t += 50_000;
    session.stop();
    assert.equal(session.getSetlist().elapsed, 250);
  });

  test('YouTube tracks keep their video id', async () => {
    const env = setup([makeTrack('dQw4w9WgXcQ', { provider: 'youtube', videoId: 'dQw4w9WgXcQ' }), makeTrack('9bZkp7q19f0', { provider: 'youtube' })]);
    await env.session.start({ moodId: 'techno' });
    await flush();
    const [first] = env.session.getSetlist().tracks;
    assert.equal(first.provider, 'youtube');
    if (first.id === 'dQw4w9WgXcQ') assert.equal(first.videoId, 'dQw4w9WgXcQ');
  });
});
