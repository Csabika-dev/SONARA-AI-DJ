// DJSession taste hooks: like / dislike / ban, implicit signals, never-again rules and DJState.current.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DJSession } from '../src/engine/session.js';
import { createTasteModel } from '../src/engine/taste.js';

const flush = async (rounds = 30) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
};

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
  discovered = [];
  constructor(tracks) { this.tracks = tracks; }
  async discover(target, { exclude }) {
    this.discovered.push([...exclude]);
    return this.tracks.filter((t) => !exclude.has(t.id));
  }
  async prepare(track) { return { ...this.tracks.find((t) => t.id === track.id) }; }
  async lookup(refs) { return refs.map((r) => this.tracks.find((t) => t.id === r.id)).filter(Boolean); }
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

function setup({ tracks = Array.from({ length: 8 }, (_, i) => makeTrack(`t${i + 1}`)), taste = createTasteModel() } = {}) {
  const catalog = new FakeCatalog(tracks);
  const performer = new FakePerformer();
  let now = 1_000_000;
  const clock = { now: () => now, advance: (ms) => { now += ms; } };
  const session = new DJSession({ catalog, performer, clock, rng: () => 0.5, taste });
  return { session, catalog, performer, clock, taste };
}

const playing = (env) => ['A', 'B'].find((d) => env.performer.decks[d].playing);
const currentId = (env) => env.session.getState().current?.trackId;

/** Plays the current track up to `seconds` and ticks (drives the planned transition). */
async function playTo(env, seconds) {
  env.performer.decks[playing(env)].pos = seconds;
  env.session.tick();
  await flush();
}

describe('session: explicit taste', () => {
  test('like rates the playing track; DJState.current follows; undo clears it', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const id = currentId(env);
    assert.deepEqual(env.session.getState().current, { trackId: id, liked: null });
    const out = await env.session.like();
    assert.deepEqual(out, { trackId: id, title: `Song ${id}`, artist: `Artist ${id}`, liked: true, skipped: false });
    assert.equal(env.session.getState().current.liked, true);
    assert.equal(env.taste.liked(id), true);
    const undo = await env.session.like({ undo: true });
    assert.equal(undo.liked, null);
    assert.equal(env.session.getState().current.liked, null);
  });

  test('dislike rates and skips the playing track; it is not picked again', async () => {
    const env = setup({ tracks: [makeTrack('a'), makeTrack('b'), makeTrack('c')] });
    await env.session.start({ moodId: 'techno' });
    await flush();
    const first = currentId(env);
    const out = await env.session.dislike();
    assert.equal(out.liked, false);
    assert.equal(out.skipped, true);
    await playTo(env, 300); // let the quick skip transition fire
    assert.notEqual(currentId(env), first);
    assert.equal(env.taste.liked(first), false);
    // Play through the rest: the disliked track never comes back while others are left.
    for (let i = 0; i < 6; i++) {
      await playTo(env, 260);
      assert.notEqual(currentId(env), first, `round ${i}`);
    }
    assert.equal(env.taste.entry(first).skips, 0, 'no implicit skip signal on top of the dislike');
  });

  test('disliked tracks come back only when the library would otherwise run dry', async () => {
    const env = setup({ tracks: [makeTrack('a'), makeTrack('b')] });
    env.taste.dislike(makeTrack('a'));
    env.taste.dislike(makeTrack('b'));
    await env.session.start({ moodId: 'techno' });
    await flush();
    assert.ok(['a', 'b'].includes(currentId(env)), 'still plays rather than falling silent');
  });

  test('ban skips at once, removes the track from queue and pool, and it never returns (even if dry)', async () => {
    const env = setup({ tracks: [makeTrack('a'), makeTrack('b')] });
    await env.session.start({ moodId: 'techno' });
    await flush();
    const first = currentId(env);
    const other = first === 'a' ? 'b' : 'a';
    const out = await env.session.ban();
    assert.equal(out.banned, true);
    assert.equal(out.skipped, true);
    assert.equal(env.taste.isBanned(first), true);
    await playTo(env, 300);
    assert.equal(currentId(env), other);
    for (let i = 0; i < 4; i++) {
      await playTo(env, 260);
      assert.equal(currentId(env), other, 'only the other track replays');
    }
    const q = await env.session.enqueue([{ id: first }]);
    assert.deepEqual(q.skipped, [{ id: first, reason: 'banned' }]);
    assert.ok(env.catalog.discovered.at(-1).includes(first), 'discovery is told to leave it out');
  });

  test('disliking the prepared next track (by id) replaces it without skipping', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const playingNow = currentId(env);
    const upcoming = env.session.getState().upcoming[0].title;
    const nextId = upcoming.replace('Song ', '');
    const out = await env.session.dislike({ trackId: nextId });
    assert.equal(out.skipped, false);
    await flush();
    assert.equal(currentId(env), playingNow);
    assert.notEqual(env.session.getState().upcoming[0].title, upcoming);
  });

  test('banning the next track while it is mixing in skips it as soon as it arrives', async () => {
    const env = setup();
    let release = null;
    env.performer.runTransition = (plan, { from, to }) => new Promise((resolve) => {
      release = () => {
        env.performer.decks[to].playing = true;
        env.performer.decks[to].pos = plan.inCue;
        env.performer.decks[from].playing = false;
        resolve();
      };
    });
    await env.session.start({ moodId: 'techno' });
    await flush();
    const first = currentId(env);
    const nextId = env.session.getState().upcoming[0].title.replace('Song ', '');
    await playTo(env, 260); // the transition starts and is held open
    assert.ok(release, 'transition running');
    const out = await env.session.ban({ trackId: nextId });
    assert.equal(out.banned, true);
    assert.equal(out.skipped, true, 'reported as skipped: it will not play through');
    const r1 = release;
    release = null;
    r1();
    await flush();
    assert.equal(currentId(env), nextId, 'it became current (the mix could not be undone)');
    assert.equal(env.taste.entry(nextId).plays, 0);
    assert.ok(release, 'a quick skip away from the banned track started at once');
    release();
    await flush();
    assert.notEqual(currentId(env), nextId);
    assert.notEqual(currentId(env), first);
    assert.equal(env.taste.entry(nextId).skips, 0, 'no implicit skip signal on top of the ban');
  });

  test('banning a queued track removes it from DJState.upcoming at once', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const cur = currentId(env);
    const ids = ['t1', 't2', 't3', 't4', 't5'].filter((id) => id !== cur).slice(0, 3);
    await env.session.enqueue(ids.map((id) => ({ id })), { replace: true });
    await flush();
    const titles = () => env.session.getState().upcoming.map((t) => t.title);
    assert.ok(titles().includes(`Song ${ids[1]}`), `queued track shown: ${titles()}`);
    await env.session.ban({ trackId: ids[1] });
    assert.ok(!titles().includes(`Song ${ids[1]}`), `banned track gone: ${titles()}`);
  });

  test('errors: nothing playing, unknown track, no taste model', async () => {
    const env = setup();
    await assert.rejects(env.session.like(), /Nothing is playing/);
    await env.session.start({ moodId: 'techno' });
    await flush();
    await assert.rejects(env.session.like({ trackId: 'nope' }), /not part of this set/);
    env.session.setTaste(null);
    await assert.rejects(env.session.like(), /not available/);
    assert.equal(env.session.getState().current.liked, null);
  });
});

describe('session: implicit taste', () => {
  test('a track played through is a mild positive', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const first = currentId(env);
    env.clock.advance(200_000);
    await playTo(env, 260);
    assert.notEqual(currentId(env), first);
    assert.equal(env.taste.entry(first).plays, 1);
    assert.ok(env.taste.entry(first).implicit > 0);
  });

  test('a skip within 30 s is a mild negative; a later skip is neutral', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const early = currentId(env);
    env.clock.advance(10_000);
    await env.session.skip();
    await playTo(env, 300);
    assert.equal(env.taste.entry(early).skips, 1);
    assert.ok(env.taste.entry(early).implicit < 0);

    const late = currentId(env);
    env.clock.advance(90_000);
    await env.session.skip();
    await playTo(env, 300);
    assert.notEqual(currentId(env), late);
    assert.equal(env.taste.entry(late), null, 'no signal at all');
  });

  test('pauses do not count as listening time', async () => {
    const env = setup();
    await env.session.start({ moodId: 'techno' });
    await flush();
    const id = currentId(env);
    env.clock.advance(5_000);
    env.session.pause();
    env.clock.advance(120_000);
    env.session.resume();
    await env.session.skip();
    await playTo(env, 300);
    assert.equal(env.taste.entry(id).skips, 1, 'heard 5 s, not 125 s');
  });
});

describe('session: rating the mix', () => {
  const pair = () => [makeTrack('t1'), makeTrack('t2'), makeTrack('t3')];

  test('rateMix marks the moves of the last mix, can be changed and undone, and is pinned to that mix', async () => {
    const env = setup({ tracks: pair() });
    await env.session.start({ moodId: 'techno' });
    await flush();
    assert.equal(env.session.getState().mix, null);
    await assert.rejects(env.session.rateMix({ good: true }), /no mix to rate/);
    await playTo(env, 299);
    const { mix } = env.session.getState();
    assert.equal(mix.good, null);
    assert.ok(mix.label);
    const marks = () => env.taste.toJSON().moves;

    assert.deepEqual(await env.session.rateMix({ good: true, mix: mix.id }), { mix: mix.id, label: mix.label, good: true });
    const keys = Object.keys(marks());
    assert.ok(keys.length >= 4 && keys.every((k) => marks()[k][0] === 1 && marks()[k][1] === 0), JSON.stringify(marks()));
    await env.session.rateMix({ good: true });
    assert.equal(marks()[keys[0]][0], 1, 'pressed twice counts once');
    await env.session.rateMix({ good: false });
    assert.deepEqual(marks()[keys[0]], [0, 1]);
    assert.equal(env.session.getState().mix.good, false);
    await env.session.rateMix({ undo: true });
    assert.equal(marks(), undefined, 'nothing left');
    await assert.rejects(env.session.rateMix({ good: true, mix: mix.id + 1 }), /next one has already begun/);
    await assert.rejects(env.session.rateMix({}), /true or false/);
    await env.session.stop();
    assert.equal(env.session.getState().mix, null);
  });

  test('a mix that did not happen can not be rated', async () => {
    const env = setup({ tracks: pair() });
    await env.session.start({ moodId: 'techno' });
    await flush();
    env.performer.runTransition = () => Promise.reject(new Error('deck broke'));
    await playTo(env, 299);
    assert.equal(env.session.getState().mix, null);
  });
});
