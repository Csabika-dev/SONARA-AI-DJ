// Android Auto mapping (src/carMap.js) and the static wiring of src/car.js into both modes.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PLAYBACK_RESYNC_MS,
  carArtworkUrl,
  carCommandToRemote,
  carMoods,
  carNowPlaying,
  carPlayback,
  shouldPushPlayback,
} from '../src/carMap.js';
import { resolveArtwork } from '../src/client.js';
import { LABEL_KEYS, nextMoodId } from '../modules/sonara-auto/src/core.js';
import en from '../src/i18n/en.js';
import hu from '../src/i18n/hu.js';

const MOBILE = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => readFileSync(join(MOBILE, ...p), 'utf8');

const MOODS = [
  { id: 'club', label: 'Club', hint: 'Peak time' },
  { id: 'chill', label: 'Chill', hint: '' },
  { id: 'custom', label: 'Custom', hint: 'Your words' },
];
const IDS = carMoods(MOODS).map((m) => m.id);

describe('carMoods', () => {
  test('maps labels and hints, leaves out custom (it needs typed words)', () => {
    assert.deepEqual(carMoods(MOODS), [
      { id: 'club', name: 'Club', subtitle: 'Peak time' },
      { id: 'chill', name: 'Chill', subtitle: '' },
    ]);
  });
  test('junk in, empty list out', () => {
    assert.deepEqual(carMoods(null), []);
    assert.deepEqual(carMoods([null, { id: '' }, 5]), []);
  });
});

describe('carNowPlaying', () => {
  const state = {
    running: true,
    paused: false,
    mood: { id: 'club', label: 'Club' },
    track: { id: 'abc', title: 'Song', artist: 'Artist', duration: 200, position: 12.5, artwork: 'https://i.ytimg.com/a.jpg' },
  };
  test('track fields, mood as album, https artwork', () => {
    const np = carNowPlaying(state, { resolveArtwork: (u) => u, moodLabel: (m) => m.label });
    assert.deepEqual(np, {
      id: 'abc',
      title: 'Song',
      artist: 'Artist',
      album: 'Club',
      artworkUrl: 'https://i.ytimg.com/a.jpg',
      durationMs: 200000,
    });
  });
  test('null while nothing plays', () => {
    assert.equal(carNowPlaying({ running: false, track: state.track }), null);
    assert.equal(carNowPlaying({ running: true, track: null }), null);
    assert.equal(carNowPlaying({ running: true, track: { title: '', artist: '' } }), null);
    assert.equal(carNowPlaying(null), null);
  });
  test('a non-http artwork never reaches the car', () => {
    const np = carNowPlaying(state, { resolveArtwork: () => 'file:///x.jpg' });
    assert.equal(np.artworkUrl, '');
  });
  test('the pairing token never reaches the car (any app can read its metadata)', () => {
    for (const artwork of ['/api/artwork/42', 'http://192.168.1.5:4870/api/artwork/42', 'https://i.ytimg.com/a.jpg?token=x']) {
      const np = carNowPlaying(
        { ...state, track: { ...state.track, artwork } },
        { host: '192.168.1.5:4870', token: 'SECRET', resolveArtwork }
      );
      assert.ok(!JSON.stringify(np).includes('token='), artwork);
      assert.ok(!JSON.stringify(np).includes('SECRET'), artwork);
      assert.equal(np.artworkUrl, '');
    }
    assert.equal(carArtworkUrl('https://i.ytimg.com/a.jpg'), 'https://i.ytimg.com/a.jpg');
    assert.equal(carArtworkUrl('http://host:4870/api/artwork/1'), '');
    assert.equal(carArtworkUrl('http://host/x.jpg#token=1'), '');
    assert.equal(carArtworkUrl(null), '');
  });
});

describe('carPlayback', () => {
  test('playing and position in ms; offline reports paused', () => {
    const s = { running: true, paused: false, track: { position: 3.2 } };
    assert.deepEqual(carPlayback(s), { playing: true, positionMs: 3200 });
    assert.deepEqual(carPlayback(s, false), { playing: false, positionMs: 3200 });
    assert.deepEqual(carPlayback({ running: true, paused: true, track: {} }), { playing: false, positionMs: 0 });
    assert.deepEqual(carPlayback(undefined), { playing: false, positionMs: 0 });
  });
});

describe('shouldPushPlayback', () => {
  test('first push, play state change, drift and periodic resync', () => {
    assert.equal(shouldPushPlayback(null, { playing: true, positionMs: 0 }, 0), true);
    const prev = { playing: true, positionMs: 10_000, at: 1000 };
    assert.equal(shouldPushPlayback(prev, { playing: false, positionMs: 10_500 }, 1500), true);
    assert.equal(shouldPushPlayback(prev, { playing: true, positionMs: 11_000 }, 2000), false); // as extrapolated
    assert.equal(shouldPushPlayback(prev, { playing: true, positionMs: 30_000 }, 2000), true); // seek / new track
    assert.equal(shouldPushPlayback(prev, { playing: true, positionMs: 10_000 + PLAYBACK_RESYNC_MS }, 1000 + PLAYBACK_RESYNC_MS), true);
    const paused = { playing: false, positionMs: 5000, at: 0 };
    assert.equal(shouldPushPlayback(paused, { playing: false, positionMs: 5000 }, 1000), false);
  });
});

describe('carCommandToRemote', () => {
  const idle = { running: false };
  const playing = { running: true, paused: false };
  const paused = { running: true, paused: true };
  test('play starts the last mood, resumes a paused set, nothing while playing', () => {
    assert.deepEqual(carCommandToRemote({ type: 'play' }, idle, IDS), { cmd: 'start', args: {} });
    assert.deepEqual(carCommandToRemote({ type: 'play' }, paused, IDS), { cmd: 'resume', args: undefined });
    assert.equal(carCommandToRemote({ type: 'play' }, playing, IDS), null);
  });
  test('pause and next only make sense in a running set', () => {
    assert.deepEqual(carCommandToRemote({ type: 'pause' }, playing, IDS), { cmd: 'pause', args: undefined });
    assert.equal(carCommandToRemote({ type: 'pause' }, paused, IDS), null);
    assert.deepEqual(carCommandToRemote({ type: 'next' }, paused, IDS), { cmd: 'skip', args: undefined });
    assert.equal(carCommandToRemote({ type: 'next' }, idle, IDS), null);
  });
  test('previous does nothing: a set only goes forward', () => {
    assert.equal(carCommandToRemote({ type: 'previous' }, playing, IDS), null);
  });
  test('mood starts a set or changes the running one; unknown and custom moods are refused', () => {
    assert.deepEqual(carCommandToRemote({ type: 'mood', moodId: 'chill' }, idle, IDS), { cmd: 'start', args: { mood: 'chill' } });
    assert.deepEqual(carCommandToRemote({ type: 'mood', moodId: 'club' }, playing, IDS), { cmd: 'setMood', args: { mood: 'club' } });
    assert.equal(carCommandToRemote({ type: 'mood', moodId: 'custom' }, idle, IDS), null);
    assert.equal(carCommandToRemote({ type: 'mood', moodId: 'nope' }, idle, IDS), null);
    assert.equal(carCommandToRemote({ type: 'mood' }, idle, IDS), null);
    assert.equal(carCommandToRemote(null, idle, IDS), null);
  });
  test('mood commands use the argument name of the real controller (web/controller.js)', async () => {
    const { createController } = await import('../../web/controller.js');
    const { FakeSession, fakeEngine, fakeProfiles, memoryStorage } = await import('../../test/web-fakes.js');
    const session = new FakeSession();
    const controller = createController({ session, engine: fakeEngine(), storage: memoryStorage(), profiles: fakeProfiles(), throttleMs: 0 });
    try {
      const start = carCommandToRemote({ type: 'mood', moodId: 'chill' }, idle, IDS);
      const started = await controller.dispatch(start.cmd, start.args);
      assert.equal(started.ok, true, started.error);
      assert.equal(session.calls.find((c) => c[0] === 'start')[1].moodId, 'chill');
      const change = carCommandToRemote({ type: 'mood', moodId: 'club' }, session.getState(), IDS);
      assert.equal(change.cmd, 'setMood');
      const changed = await controller.dispatch(change.cmd, change.args);
      assert.equal(changed.ok, true, changed.error);
      assert.equal(session.calls.find((c) => c[0] === 'setMood')[1].moodId, 'club');
    } finally {
      controller.dispose();
    }
  });
});

describe('wiring', () => {
  test('CarBridge renders in the shared Main (both modes) next to MediaBridge', () => {
    const app = read('App.js');
    assert.match(app, /import \{ CarBridge \} from '\.\/src\/car'/);
    assert.match(app, /<MediaBridge \/>\s*<CarBridge \/>/);
  });
  test('car.js uses the module API and never throws on a missing native side', () => {
    const src = read('src', 'car.js');
    for (const name of ['setMoods', 'setNowPlaying', 'setPlaybackState', 'setLabels', 'setCurrentMood']) {
      assert.match(src, new RegExp(`call\\('${name}'`));
    }
    // Every car label the module accepts is sent in the app's language.
    for (const k of LABEL_KEYS) assert.match(src, new RegExp(`${k}: t\\('car\\.${k}'\\)`), k);
    assert.match(src, /addListener\('command'/);
    assert.match(src, /from '\.\.\/modules\/sonara-auto'/);
  });
  test('the media session runs in phone mode too (keeps the engine alive with the screen off)', () => {
    assert.match(read('src', 'media.js'), /pairing\.host \|\| pairing\.local/);
  });
  test('Change mood after a mood picked on the phone moves on from it (not to the first preset again)', () => {
    const ids = carMoods(MOODS).map((m) => m.id);
    // The phone or the Drive screen started the first preset; nothing was picked in the car.
    const next = nextMoodId(ids, ids[0], null);
    assert.equal(next, ids[1]);
    assert.deepEqual(carCommandToRemote({ type: 'mood', moodId: next }, { running: true, mood: { id: ids[0] } }, ids), {
      cmd: 'setMood',
      args: { mood: ids[1] },
    });
  });
  test('car labels exist in English and Hungarian', () => {
    for (const k of LABEL_KEYS.map((x) => `car.${x}`)) {
      assert.equal(typeof en[k], 'string', k);
      assert.equal(typeof hu[k], 'string', k);
      assert.notEqual(en[k], hu[k], k);
    }
  });
});
