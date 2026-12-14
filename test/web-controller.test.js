import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createController, MOOD_IDS, FX_NAMES, STORAGE_KEYS, YOUTUBE_SOUND_MESSAGE } from '../web/controller.js';
import { FakeSession, fakeEngine, fakeProfiles, memoryStorage, fakeSocket, manualTime, BUILTIN_IDS } from './web-fakes.js';

function setup({ provider = 'local', storage = memoryStorage(), engine = fakeEngine(), profiles = fakeProfiles(), throttleMs = 200 } = {}) {
  const session = new FakeSession({ provider });
  const socket = fakeSocket();
  const time = manualTime(10_000);
  const controller = createController({ session, engine, storage, socket, profiles, clock: time.clock, timers: time.timers, throttleMs });
  return { controller, session, engine, storage, socket, time, profiles };
}

const callsNamed = (session, name) => session.calls.filter((c) => c[0] === name);

// ARCHITECTURE §4 DJState, key for key.
const DJSTATE_KEYS = ['running', 'paused', 'provider', 'capabilities', 'mood', 'intensity', 'energy', 'track', 'upcoming',
  'transition', 'session', 'volume', 'eq', 'bassBoost', 'profile', 'profiles', 'fx', 'meters', 'output', 'status',
  // FREE-AI §3.3 additions (phones ignore them).
  'journey', 'queue',
  // Listening ahead (ARCHITECTURE §4 DJState.next; phones may ignore it).
  'next',
  // Taste learning (ARCHITECTURE §4 DJState.current: { trackId, liked } | null).
  'current', 'remix',
  // YouTube Music radio mode: the seed song { id, title, artist } | null.
  'radio', 'mix', 'restyle'];
const sorted = (o) => Object.keys(o).sort();

describe('DJState assembly', () => {
  test('has exactly the ARCHITECTURE §4 keys and nested shapes', async () => {
    const { controller, session } = setup();
    await controller.dispatch('start', { mood: 'techno' });
    session.change({
      energy: 0.72,
      track: { id: 'x', title: 'Strobe', artist: 'deadmau5', artwork: '/a.jpg', bpm: 128, key: '8A', energy: 0.7, position: 42, duration: 600, genres: ['house'] },
      upcoming: [{ id: 'y', title: 'Opus', artist: 'Eric Prydz', artwork: null, bpm: 126, key: '9A', energy: 0.8 }],
      transition: { inSeconds: 42, style: 'blend', label: 'Smooth blend into Opus', extra: 1 },
      session: { startedAt: 1000, elapsed: 125, tracksPlayed: 3 },
    });
    const s = controller.getState();
    assert.deepEqual(sorted(s), [...DJSTATE_KEYS].sort());
    assert.deepEqual(sorted(s.capabilities), ['eq', 'fx', 'tempo']);
    assert.deepEqual(sorted(s.mood), ['id', 'label']);
    assert.deepEqual(sorted(s.track), ['artist', 'artwork', 'bpm', 'duration', 'energy', 'key', 'position', 'title']);
    assert.deepEqual(sorted(s.upcoming[0]), ['artist', 'artwork', 'bpm', 'key', 'title']);
    assert.deepEqual(sorted(s.transition), ['inSeconds', 'label', 'style']);
    assert.deepEqual(sorted(s.session), ['elapsed', 'startedAt', 'tracksPlayed']);
    assert.deepEqual(sorted(s.eq), ['bass', 'mid', 'treble']);
    assert.deepEqual(sorted(s.bassBoost), ['amount', 'enabled']);
    assert.deepEqual(sorted(s.fx), [...FX_NAMES].sort());
    for (const name of FX_NAMES) assert.deepEqual(sorted(s.fx[name]), ['amount', 'enabled']);
    assert.deepEqual(sorted(s.meters), ['clipping', 'limiterReductionDb', 'peakDb']);
    assert.deepEqual(sorted(s.output), ['deviceId', 'label']);
    assert.deepEqual(s.output, { deviceId: '', label: 'System default' });
    for (const p of s.profiles) assert.deepEqual(sorted(p), ['custom', 'id', 'name']);
    assert.deepEqual(s.profiles.map((p) => p.id), BUILTIN_IDS);
    assert.equal(s.track.title, 'Strobe');
    assert.equal(s.transition.label, 'Smooth blend into Opus');
    assert.equal(s.meters.peakDb, -6.5);
    assert.equal(s.meters.limiterReductionDb, -0.4);
    assert.equal(s.volume, 0.8);
    assert.equal(s.profile, 'balanced');
    // The whole state must survive JSON (it travels over the WebSocket).
    assert.deepEqual(JSON.parse(JSON.stringify(s)), s);
  });

  test('keeps the custom mood text and an idle state is well-formed', async () => {
    const { controller } = setup();
    const idle = controller.getState();
    assert.deepEqual(sorted(idle), [...DJSTATE_KEYS].sort());
    assert.equal(idle.track, null);
    assert.equal(idle.transition, null);
    assert.deepEqual(idle.upcoming, []);
    await controller.dispatch('start', { mood: 'custom', text: 'late-night drive' });
    assert.deepEqual(controller.getState().mood, { id: 'custom', label: 'custom', text: 'late-night drive' });
  });

  test('meters floor silence (no -Infinity in JSON) and host status shows only while idle', async () => {
    const { controller, engine } = setup();
    engine.meterValues = { peakDb: -Infinity, rmsDb: -Infinity, clipping: false, limiterReductionDb: 0 };
    assert.equal(controller.getState().meters.peakDb, -96);
    controller.setHostStatus('Analysing your library… 3 of 10');
    assert.equal(controller.getState().status, 'Analysing your library… 3 of 10');
    await controller.dispatch('start', { mood: 'club' });
    assert.equal(controller.getState().status, 'Picking the first track…');
  });
});

describe('dispatch: session commands', () => {
  test('start passes mood, text and intensity, and unlocks audio', async () => {
    const { controller, session, engine } = setup();
    assert.deepEqual(await controller.dispatch('setIntensity', { value: 0.8 }), { ok: true });
    assert.deepEqual(await controller.dispatch('start', { mood: 'deep-house' }), { ok: true });
    assert.deepEqual(callsNamed(session, 'start')[0][1], { moodId: 'deep-house', text: undefined, intensity: 0.8 });
    assert.ok(engine.last('resume'));
  });

  test('start with text only means a custom mood; without anything uses the last mood', async () => {
    const { controller, session } = setup();
    await controller.dispatch('start', { text: 'sunset on a rooftop' });
    assert.deepEqual(callsNamed(session, 'start')[0][1], { moodId: 'custom', text: 'sunset on a rooftop', intensity: 0.5 });
    await controller.dispatch('stop');
    await controller.dispatch('start');
    assert.deepEqual(callsNamed(session, 'start')[1][1], { moodId: 'custom', text: 'sunset on a rooftop', intensity: 0.5 });
  });

  test('stop, pause, resume and skip reach the session', async () => {
    const { controller, session } = setup();
    await controller.dispatch('start', { mood: 'house' });
    assert.deepEqual(await controller.dispatch('pause'), { ok: true });
    assert.equal(controller.getState().paused, true);
    assert.deepEqual(await controller.dispatch('pause'), { ok: true }); // idempotent: no second session call
    assert.equal(callsNamed(session, 'pause').length, 1);
    assert.deepEqual(await controller.dispatch('resume'), { ok: true });
    assert.equal(controller.getState().paused, false);
    assert.deepEqual(await controller.dispatch('skip'), { ok: true });
    assert.deepEqual(await controller.dispatch('stop'), { ok: true });
    assert.deepEqual(session.calls.filter((c) => c[0] !== 'setIntensity').map((c) => c[0]), ['start', 'pause', 'resume', 'skip', 'stop']);
  });

  test('pause/resume/skip need a running session', async () => {
    const { controller, session } = setup();
    for (const cmd of ['pause', 'resume', 'skip']) {
      const r = await controller.dispatch(cmd);
      assert.equal(r.ok, false, cmd);
      assert.match(r.error, /start a session/);
    }
    assert.equal(session.calls.filter((c) => c[0] !== 'setIntensity').length, 0);
  });

  test('setMood replans a running session and only remembers the choice when idle', async () => {
    const { controller, session } = setup();
    assert.deepEqual(await controller.dispatch('setMood', { mood: 'chill' }), { ok: true });
    assert.equal(callsNamed(session, 'setMood').length, 0);
    assert.equal(controller.prefs.moodId, 'chill');
    await controller.dispatch('start');
    assert.equal(callsNamed(session, 'start')[0][1].moodId, 'chill');
    assert.deepEqual(await controller.dispatch('setMood', { mood: 'custom', text: 'build into techno' }), { ok: true });
    assert.deepEqual(callsNamed(session, 'setMood')[0][1], { moodId: 'custom', text: 'build into techno' });
  });

  test('setIntensity reaches the session', async () => {
    const { controller, session } = setup();
    await controller.dispatch('setIntensity', { value: 0.25 });
    assert.deepEqual(callsNamed(session, 'setIntensity').at(-1), ['setIntensity', 0.25]);
    assert.equal(controller.getState().intensity, 0.25);
  });

  test('a session failure becomes ack ok:false instead of throwing', async () => {
    const { controller, session } = setup();
    session.start = async () => { throw new Error('No tracks found'); };
    const r = await controller.dispatch('start', { mood: 'club' });
    assert.equal(r.ok, false);
    assert.match(r.error, /No tracks found/);
  });
});

describe('long-running start / setMood are acked in time', () => {
  const flushMicrotasks = () => new Promise((r) => setImmediate(r));

  test('a start that never finishes is still acked ok before the phone gives up (5 s)', async () => {
    const { controller, session, socket, time } = setup();
    session.start = (opts) => { session.record('start', opts); session.change({ running: true }); return new Promise(() => {}); };
    const handled = controller.handleMessage({ type: 'command', id: 's1', cmd: 'start', args: { mood: 'techno' } });
    await flushMicrotasks();
    assert.equal(socket.sent.filter((m) => m.type === 'ack').length, 0, 'not acked before the window');
    time.advance(2500);
    await handled;
    assert.deepEqual(socket.sent.filter((m) => m.type === 'ack'), [{ type: 'ack', id: 's1', ok: true }]);
    assert.equal(callsNamed(session, 'start').length, 1);
    assert.equal(controller.getState().running, true);
  });

  test('a quick failure is still ack ok:false; a failure after the ack goes to onError', async () => {
    const errors = [];
    const session = new FakeSession();
    const socket = fakeSocket();
    const time = manualTime(10_000);
    const controller = createController({
      session, engine: fakeEngine(), storage: memoryStorage(), socket, profiles: fakeProfiles(), clock: time.clock, timers: time.timers,
      onError: (m) => errors.push(m),
    });
    let rejectLater;
    session.start = () => new Promise((_, reject) => { rejectLater = reject; });
    const pending = controller.dispatch('start', { mood: 'club' });
    await flushMicrotasks();
    time.advance(2500);
    assert.deepEqual(await pending, { ok: true });
    rejectLater(new Error('No tracks found'));
    await flushMicrotasks();
    assert.deepEqual(errors, ["Couldn't start: No tracks found"]);
  });

  test('setMood waits for the re-plan only up to the ack window', async () => {
    const { controller, session, socket, time } = setup();
    await controller.dispatch('start', { mood: 'house' });
    session.setMood = (opts) => { session.record('setMood', opts); return new Promise(() => {}); };
    const handled = controller.handleMessage({ type: 'command', id: 'm1', cmd: 'setMood', args: { mood: 'techno' } });
    await flushMicrotasks();
    time.advance(2500);
    await handled;
    assert.deepEqual(socket.sent.filter((m) => m.type === 'ack'), [{ type: 'ack', id: 'm1', ok: true }]);
    assert.equal(controller.prefs.moodId, 'techno');
  });
});

describe('DJState carries no credentials', () => {
  test('the host token is stripped from /api/ artwork URLs in track and upcoming', async () => {
    const { controller, session, socket } = setup();
    await controller.dispatch('start', { mood: 'techno' });
    session.change({
      track: { title: 'A', artist: 'X', artwork: '/api/artwork/abc?token=HOSTSECRET', position: 1, duration: 200 },
      upcoming: [
        { title: 'B', artist: 'Y', artwork: '/api/artwork/def?s=1&token=HOSTSECRET' },
        { title: 'C', artist: 'Z', artwork: 'http://192.168.1.4:4870/api/artwork/ghi?Token=HOSTSECRET' },
        { title: 'D', artist: 'W', artwork: 'https://i.ytimg.com/vi/x/hq.jpg' },
      ],
    });
    controller.broadcastNow();
    const s = controller.getState();
    assert.equal(s.track.artwork, '/api/artwork/abc');
    assert.deepEqual(s.upcoming.map((u) => u.artwork), [
      '/api/artwork/def?s=1', 'http://192.168.1.4:4870/api/artwork/ghi', 'https://i.ytimg.com/vi/x/hq.jpg',
    ]);
    for (const m of socket.sent) assert.doesNotMatch(JSON.stringify(m), /token=|HOSTSECRET/i);
  });
});

describe('dispatch: sound commands', () => {
  test('setVolume / setEq / setBassBoost / setFx update the engine and the state', async () => {
    const { controller, engine } = setup();
    assert.deepEqual(await controller.dispatch('setVolume', { value: 0.4 }), { ok: true });
    assert.deepEqual(engine.last('setVolume'), ['setVolume', 0.4]);
    assert.deepEqual(await controller.dispatch('setEq', { bass: 4, mid: -2, treble: 1.5 }), { ok: true });
    assert.deepEqual(engine.last('setEq'), ['setEq', { bass: 4, mid: -2, treble: 1.5 }]);
    assert.deepEqual(await controller.dispatch('setEq', { treble: -6 }), { ok: true }); // partial update keeps the others
    assert.deepEqual(engine.last('setEq'), ['setEq', { bass: 4, mid: -2, treble: -6 }]);
    assert.deepEqual(await controller.dispatch('setBassBoost', { enabled: true, amount: 0.7 }), { ok: true });
    assert.deepEqual(engine.last('setBassBoost'), ['setBassBoost', { enabled: true, amount: 0.7 }]);
    assert.deepEqual(await controller.dispatch('setFx', { name: 'reverb', enabled: true, amount: 0.6 }), { ok: true });
    assert.deepEqual(engine.last('setFx'), ['setFx', 'reverb', { enabled: true, amount: 0.6 }]);
    const s = controller.getState();
    assert.equal(s.volume, 0.4);
    assert.deepEqual(s.eq, { bass: 4, mid: -2, treble: -6 });
    assert.deepEqual(s.bassBoost, { enabled: true, amount: 0.7 });
    assert.deepEqual(s.fx.reverb, { enabled: true, amount: 0.6 });
  });

  test('graphic and parametric EQ (host Sound drawer) reach the engine', async () => {
    const { controller, engine } = setup();
    const gains = [3, 2, 1, 0, 0, 0, 0, 1, 2, 3];
    assert.deepEqual(await controller.dispatch('setGraphic', { gains }), { ok: true });
    assert.deepEqual(engine.last('setGraphic'), ['setGraphic', gains]);
    const bands = [{ freq: 80, gain: 3, q: 1.2 }, { freq: 3000, gain: -2, q: 2 }];
    assert.deepEqual(await controller.dispatch('setParametric', { bands }), { ok: true });
    assert.deepEqual(engine.last('setParametric'), ['setParametric', bands]);
    assert.deepEqual(controller.sound.graphic, gains);
  });

  test('setProfile applies the profile to the engine but keeps the volume', async () => {
    const { controller, engine } = setup();
    await controller.dispatch('setVolume', { value: 0.33 });
    assert.deepEqual(await controller.dispatch('setProfile', { id: 'night' }), { ok: true });
    const applied = engine.last('applySettings')[1];
    assert.equal(applied.profile, 'night');
    assert.equal(applied.volume, 0.33);
    assert.equal(controller.getState().profile, 'night');
    assert.deepEqual(applied.fx.loudness, { enabled: true, amount: 0.5 });
  });

  test('sound commands are refused in YouTube mode; volume still works', async () => {
    const { controller, engine } = setup({ provider: 'youtube' });
    for (const [cmd, args] of [['setEq', { bass: 3 }], ['setBassBoost', { enabled: true }], ['setProfile', { id: 'club' }],
      ['setFx', { name: 'delay', enabled: true }], ['saveProfile', { name: 'x' }], ['setGraphic', { gains: Array(10).fill(0) }]]) {
      assert.deepEqual(await controller.dispatch(cmd, args), { ok: false, error: YOUTUBE_SOUND_MESSAGE }, cmd);
    }
    assert.equal(engine.calls.filter((c) => c[0] !== 'applySettings').length, 0);
    assert.deepEqual(await controller.dispatch('setVolume', { value: 0.5 }), { ok: true });
  });
});

describe('dispatch: invalid arguments are rejected with ok:false', () => {
  const cases = [
    ['nope', {}],
    ['start', { mood: 'polka' }],
    ['start', { mood: 'custom' }],
    ['start', { mood: 'club', text: 42 }],
    ['setMood', {}],
    ['setMood', { mood: 'custom', text: '   ' }],
    ['setVolume', { value: 1.5 }],
    ['setVolume', { value: '0.5' }],
    ['setVolume', {}],
    ['setIntensity', { value: -0.1 }],
    ['setIntensity', { value: NaN }],
    ['setEq', {}],
    ['setEq', { bass: 13 }],
    ['setEq', { mid: 'loud' }],
    ['setBassBoost', { enabled: 'yes' }],
    ['setBassBoost', { amount: 2 }],
    ['setProfile', { id: 'ghost' }],
    ['setProfile', {}],
    ['setFx', { name: 'chorus', enabled: true }],
    ['setFx', { name: 'reverb' }],
    ['setFx', { name: 'reverb', amount: 1.01 }],
    ['saveProfile', { name: '' }],
    ['saveProfile', { name: 'x'.repeat(41) }],
    ['setGraphic', { gains: [1, 2, 3] }],
    ['setParametric', { bands: [{ freq: 10, gain: 0, q: 1 }, { freq: 100, gain: 0, q: 1 }] }],
    ['deleteProfile', { id: 'club' }],
    ['setOutput', {}],
    ['setOutput', { deviceId: 42 }],
    ['setOutput', { deviceId: 'x'.repeat(300) }],
    ['setOutput', { deviceId: 'bad\nid' }],
  ];
  for (const [cmd, args] of cases) {
    test(`${cmd} ${JSON.stringify(args)}`, async () => {
      const { controller, engine } = setup();
      const before = controller.sound;
      const r = await controller.dispatch(cmd, args);
      assert.equal(r.ok, false);
      assert.equal(typeof r.error, 'string');
      assert.ok(r.error.length > 0);
      assert.deepEqual(controller.sound, before, 'settings unchanged');
      assert.equal(engine.calls.filter((c) => c[0] !== 'applySettings').length, 0, 'engine untouched');
    });
  }

  test('non-object args are rejected', async () => {
    const { controller } = setup();
    assert.equal((await controller.dispatch('setVolume', [0.5])).ok, false);
    assert.equal((await controller.dispatch('setVolume', 'loud')).ok, false);
  });

  test('every protocol command name is handled', async () => {
    const { controller } = setup();
    const protocol = ['start', 'stop', 'pause', 'resume', 'skip', 'setMood', 'setVolume', 'setIntensity', 'setEq',
      'setBassBoost', 'setProfile', 'setFx', 'saveProfile', 'setOutput'];
    for (const cmd of protocol) {
      const r = await controller.dispatch(cmd, {});
      if (!r.ok) assert.doesNotMatch(r.error, /Unknown command/, cmd);
    }
    assert.equal(MOOD_IDS.length, 16);
  });
});

describe('persistence', () => {
  test('sound settings are persisted and restored by a new controller', async () => {
    const storage = memoryStorage();
    const a = setup({ storage });
    await a.controller.dispatch('setVolume', { value: 0.6 });
    await a.controller.dispatch('setEq', { bass: 5 });
    await a.controller.dispatch('setFx', { name: 'delay', enabled: true, amount: 0.4 });
    await a.controller.dispatch('setProfile', { id: 'techno' });
    assert.equal(storage.get(STORAGE_KEYS.sound).volume, 0.6);

    const engine = fakeEngine();
    const b = setup({ storage, engine });
    const s = b.controller.getState();
    assert.equal(s.volume, 0.6);
    assert.equal(s.eq.bass, 5);
    assert.deepEqual(s.fx.delay, { enabled: true, amount: 0.4 });
    assert.equal(s.profile, 'techno');
    // Restored settings are pushed into the engine on startup.
    assert.equal(engine.last('applySettings')[1].volume, 0.6);
  });

  test('corrupt or out-of-range saved settings fall back safely', () => {
    const storage = memoryStorage({
      [STORAGE_KEYS.sound]: { volume: 7, eq: { bass: 40 }, profile: 'deleted-profile', graphic: 'nope' },
      [STORAGE_KEYS.profiles]: [{ id: 'evil' }, null, { id: 'custom-ok', name: 'OK', graphic: Array(10).fill(0) }],
    });
    const { controller } = setup({ storage });
    const s = controller.getState();
    assert.equal(s.volume, 1);
    assert.equal(s.eq.bass, 12);
    assert.equal(s.profile, 'balanced');
    assert.deepEqual(controller.sound.graphic, Array(10).fill(0));
    assert.deepEqual(s.profiles.filter((p) => p.custom).map((p) => p.id), ['custom-ok']);
  });

  test('storage that throws does not break commands', async () => {
    const storage = { get() { throw new Error('denied'); }, set() { throw new Error('quota'); } };
    const { controller } = setup({ storage });
    assert.deepEqual(await controller.dispatch('setVolume', { value: 0.2 }), { ok: true });
  });
});

describe('custom profiles', () => {
  test('saveProfile stores the current sound, selects it, survives a reload and can be applied', async () => {
    const storage = memoryStorage();
    const a = setup({ storage });
    await a.controller.dispatch('setGraphic', { gains: [6, 5, 4, 0, 0, 0, 0, 0, 0, 0] });
    await a.controller.dispatch('setBassBoost', { enabled: true, amount: 0.9 });
    assert.deepEqual(await a.controller.dispatch('saveProfile', { name: 'Living Room' }), { ok: true });
    let s = a.controller.getState();
    assert.equal(s.profile, 'custom-living-room');
    assert.deepEqual(s.profiles.at(-1), { id: 'custom-living-room', name: 'Living Room', custom: true });
    assert.equal(storage.get(STORAGE_KEYS.profiles).length, 1);

    // Saving again with the same name replaces it instead of duplicating.
    await a.controller.dispatch('saveProfile', { name: 'Living Room' });
    assert.equal(a.controller.getState().profiles.filter((p) => p.custom).length, 1);

    const engine = fakeEngine();
    const b = setup({ storage, engine });
    await b.controller.dispatch('setProfile', { id: 'club' });
    assert.deepEqual(await b.controller.dispatch('setProfile', { id: 'custom-living-room' }), { ok: true });
    const applied = engine.last('applySettings')[1];
    assert.deepEqual(applied.graphic, [6, 5, 4, 0, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(applied.bassBoost, { enabled: true, amount: 0.9 });
    s = b.controller.getState();
    assert.equal(s.profile, 'custom-living-room');
  });

  test('deleteProfile removes a custom profile and falls back to the default', async () => {
    const { controller, storage } = setup();
    await controller.dispatch('saveProfile', { name: 'Party' });
    assert.deepEqual(await controller.dispatch('deleteProfile', { id: 'custom-party' }), { ok: true });
    const s = controller.getState();
    assert.equal(s.profiles.some((p) => p.custom), false);
    assert.equal(s.profile, 'balanced');
    assert.deepEqual(storage.get(STORAGE_KEYS.profiles), []);
  });

  const realProfiles = fileURLToPath(new URL('../src/audio/profiles.js', import.meta.url));
  test('works with the real src/audio/profiles.js', { skip: !existsSync(realProfiles) && 'src/audio/profiles.js not written yet' }, async () => {
    const profiles = await import(pathToFileURL(realProfiles).href);
    const storage = memoryStorage();
    const { controller, engine } = setup({ storage, profiles });
    assert.deepEqual(controller.getState().profiles.map((p) => p.id), BUILTIN_IDS);
    assert.deepEqual(await controller.dispatch('setProfile', { id: 'hard-bass' }), { ok: true });
    assert.deepEqual(await controller.dispatch('saveProfile', { name: 'My Room' }), { ok: true });
    assert.equal(controller.getState().profile, 'custom-my-room');
    await controller.dispatch('setProfile', { id: 'studio' });
    assert.deepEqual(await controller.dispatch('setProfile', { id: 'custom-my-room' }), { ok: true });
    assert.equal(engine.last('applySettings')[1].profile, 'custom-my-room');
    assert.deepEqual(sorted(controller.getState()), [...DJSTATE_KEYS].sort());
  });
});

describe('broadcasting', () => {
  test('changes broadcast immediately, then at most once per throttle window with a trailing update', async () => {
    const { controller, socket, time } = setup({ throttleMs: 200 });
    socket.sent.length = 0;
    time.advance(1000);
    await controller.dispatch('setVolume', { value: 0.1 });
    assert.equal(socket.states().length, 1, 'leading edge');
    await controller.dispatch('setVolume', { value: 0.2 });
    await controller.dispatch('setVolume', { value: 0.3 });
    assert.equal(socket.states().length, 1, 'throttled');
    time.advance(199);
    assert.equal(socket.states().length, 1);
    time.advance(1);
    assert.equal(socket.states().length, 2, 'trailing edge');
    assert.equal(socket.states().at(-1).state.volume, 0.3, 'latest value wins');
    time.advance(1000);
    assert.equal(socket.states().length, 2, 'no extra broadcasts when idle');
  });

  test('session state events are broadcast (throttled)', () => {
    const { session, socket, time } = setup();
    time.advance(1000);
    socket.sent.length = 0;
    for (let i = 0; i < 10; i++) session.change({ energy: i / 10 });
    assert.equal(socket.states().length, 1);
    time.advance(200);
    assert.equal(socket.states().length, 2);
    assert.equal(socket.states().at(-1).state.energy, 0.9);
  });

  test('while running, tick broadcasts at least once per second; idle ticks do not', async () => {
    const { controller, socket, time, session } = setup();
    for (let i = 0; i < 8; i++) { time.advance(250); controller.tick(); }
    const idleCount = socket.states().length;
    await controller.dispatch('start', { mood: 'edm' });
    time.advance(300);
    socket.sent.length = 0;
    for (let i = 0; i < 16; i++) { time.advance(250); controller.tick(); } // 4 s
    assert.ok(socket.states().length >= 4, `got ${socket.states().length}`);
    assert.ok(socket.states().length <= 5);
    assert.equal(callsNamed(session, 'tick').length, 24);
    assert.equal(idleCount, 1, 'only the initial attach broadcast while idle');
  });

  test('local subscribers get every tick; commands from the socket are acked', async () => {
    const { controller, socket, time } = setup();
    const seen = [];
    controller.subscribe((s) => seen.push(s));
    controller.tick();
    controller.tick();
    assert.equal(seen.length, 2);
    await controller.handleMessage({ type: 'command', id: 'a1', cmd: 'setVolume', args: { value: 0.5 } });
    await controller.handleMessage({ type: 'command', id: 'a2', cmd: 'setVolume', args: { value: 5 } });
    const acks = socket.sent.filter((m) => m.type === 'ack');
    assert.deepEqual(acks[0], { type: 'ack', id: 'a1', ok: true });
    assert.equal(acks[1].id, 'a2');
    assert.equal(acks[1].ok, false);
    assert.equal(typeof acks[1].error, 'string');
    time.advance(500);
  });

  test('hello (re)connection sends a fresh state at once', async () => {
    const { controller, socket } = setup();
    socket.sent.length = 0;
    await controller.handleMessage({ type: 'hello', role: 'host' });
    assert.equal(socket.states().length, 1);
  });

  test('attachSession switches sources and unsubscribes the old session', () => {
    const { controller, session, socket, time } = setup();
    const yt = new FakeSession({ provider: 'youtube' });
    controller.attachSession(yt);
    assert.equal(controller.getState().provider, 'youtube');
    assert.equal(controller.getState().capabilities.eq, false);
    time.advance(1000);
    socket.sent.length = 0;
    session.change({ energy: 0.4 });
    assert.equal(socket.states().length, 0, 'old session is ignored');
    yt.change({ energy: 0.4 });
    assert.equal(socket.states().length, 1);
  });

  test('played tracks are logged once each for the journey curve', async () => {
    const { controller, session } = setup();
    await controller.dispatch('start', { mood: 'house' });
    const t1 = { title: 'A', artist: 'X', energy: 0.5, position: 10, duration: 300 };
    session.change({ track: t1, session: { startedAt: 1, elapsed: 12, tracksPlayed: 1 } });
    controller.tick();
    controller.tick();
    session.change({ track: { ...t1, title: 'B', energy: 0.6, position: 2 }, session: { startedAt: 1, elapsed: 300, tracksPlayed: 2 } });
    controller.broadcastNow();
    assert.deepEqual(controller.playedLog, [
      { title: 'A', artist: 'X', energy: 0.5, elapsed: 2 },
      { title: 'B', artist: 'X', energy: 0.6, elapsed: 298 },
    ]);
  });

  test('a new journey (mood change mid-set) starts a fresh played log with the current track', async () => {
    const { controller, session } = setup();
    session.journey = { label: 'Old' };
    await controller.dispatch('start', { mood: 'house' });
    session.change({ track: { title: 'A', artist: 'X', energy: 0.5, position: 10, duration: 300 }, session: { startedAt: 1, elapsed: 12, tracksPlayed: 1 } });
    controller.broadcastNow();
    session.change({ track: { title: 'B', artist: 'X', energy: 0.6, position: 0, duration: 300 }, session: { startedAt: 1, elapsed: 300, tracksPlayed: 2 } });
    controller.broadcastNow();
    assert.equal(controller.playedLog.length, 2);
    session.journey = { label: 'New' };
    session.change({ track: { title: 'B', artist: 'X', energy: 0.6, position: 60, duration: 300 }, session: { startedAt: 1, elapsed: 360, tracksPlayed: 2 } });
    controller.broadcastNow();
    assert.deepEqual(controller.playedLog, [{ title: 'B', artist: 'X', energy: 0.6, elapsed: 300 }]);
  });
});

describe('output device (setOutput)', () => {
  function outputSetup({ devices = [{ deviceId: 'spk-1', label: 'Desk speakers' }], fail = null } = {}) {
    const calls = [];
    let subscriber = null;
    let current = { deviceId: '', label: 'System default' };
    const output = {
      get current() { return { ...current }; },
      async set(deviceId) {
        calls.push(['set', deviceId]);
        if (fail) throw new Error(fail);
        const d = deviceId === '' ? { deviceId: '', label: 'System default' } : devices.find((x) => x.deviceId === deviceId);
        if (!d) throw new Error('That output device is not connected');
        current = { ...d };
        return { ...current };
      },
      async restore() { calls.push(['restore']); return { ...current }; },
      subscribe(fn) { subscriber = fn; return () => { subscriber = null; }; },
      fire(next) { current = next; subscriber?.(); },
    };
    const session = new FakeSession();
    const socket = fakeSocket();
    const time = manualTime(10_000);
    const controller = createController({ session, engine: fakeEngine(), storage: memoryStorage(), socket, profiles: fakeProfiles(), output, clock: time.clock, timers: time.timers });
    return { controller, output, calls, socket, time, session };
  }

  test('routes to the device and reports it in DJState.output', async () => {
    const { controller, calls } = outputSetup();
    assert.deepEqual(await controller.dispatch('setOutput', { deviceId: 'spk-1' }), { ok: true });
    assert.deepEqual(calls, [['set', 'spk-1']]);
    assert.deepEqual(controller.getState().output, { deviceId: 'spk-1', label: 'Desk speakers' });
    assert.deepEqual(await controller.dispatch('setOutput', { deviceId: '' }), { ok: true });
    assert.deepEqual(controller.getState().output, { deviceId: '', label: 'System default' });
  });

  test('an unknown device or a failing sink becomes ok:false with a plain message', async () => {
    const { controller } = outputSetup();
    assert.deepEqual(await controller.dispatch('setOutput', { deviceId: 'gone' }), { ok: false, error: 'That output device is not connected' });
    const failing = outputSetup({ fail: 'NotAllowedError' });
    assert.deepEqual(await failing.controller.dispatch('setOutput', { deviceId: 'spk-1' }), { ok: false, error: 'NotAllowedError' });
  });

  test('works in every mode (also when sound shaping is refused) and needs an output service', async () => {
    const { controller, session } = outputSetup();
    session.change({ provider: 'youtube', capabilities: { eq: false, fx: false, tempo: false } });
    assert.deepEqual(await controller.dispatch('setOutput', { deviceId: 'spk-1' }), { ok: true });
    const bare = setup();
    const r = await bare.controller.dispatch('setOutput', { deviceId: 'spk-1' });
    assert.equal(r.ok, false);
    assert.match(r.error, /output/i);
  });

  test('re-applies the remembered output when a set starts and broadcasts output changes', async () => {
    const { controller, calls, output, socket, time } = outputSetup();
    await controller.dispatch('start', { mood: 'club' });
    assert.ok(calls.some((c) => c[0] === 'restore'));
    time.advance(1000);
    socket.sent.length = 0;
    output.fire({ deviceId: '', label: 'System default' });
    assert.equal(socket.states().length, 1, 'fallback is broadcast');
  });

  test('setOutput arrives from a phone and is acked', async () => {
    const { controller, socket } = outputSetup();
    await controller.handleMessage({ type: 'command', id: 'o1', cmd: 'setOutput', args: { deviceId: 'spk-1' } });
    assert.deepEqual(socket.sent.filter((m) => m.type === 'ack'), [{ type: 'ack', id: 'o1', ok: true }]);
  });
});

describe('YouTube capture provider', () => {
  test('provider youtube-capture is reported and keeps sound shaping', async () => {
    const { controller, engine } = setup({ provider: 'youtube-capture' });
    // FakeSession only enables EQ for 'local'; a capture session has full capabilities.
    controller.session.change({ capabilities: { eq: true, fx: true, tempo: true } });
    assert.equal(controller.getState().provider, 'youtube-capture');
    assert.deepEqual(await controller.dispatch('setEq', { bass: 2 }), { ok: true });
    assert.deepEqual(engine.last('setEq'), ['setEq', { bass: 2, mid: 0, treble: 0 }]);
    controller.session.change({ provider: 'spotify' });
    assert.equal(controller.getState().provider, 'local', 'unknown providers fall back');
  });

  test('startGuard refuses START with its reason until the decks are ready', async () => {
    let reason = 'Connect Deck A and Deck B first';
    const session = new FakeSession({ provider: 'youtube-capture' });
    const controller = createController({ session, engine: fakeEngine(), storage: memoryStorage(), socket: fakeSocket(), profiles: fakeProfiles(), startGuard: () => reason });
    assert.deepEqual(await controller.dispatch('start', { mood: 'techno' }), { ok: false, error: 'Connect Deck A and Deck B first' });
    assert.equal(session.calls.filter((c) => c[0] === 'start').length, 0);
    reason = null;
    assert.deepEqual(await controller.dispatch('start', { mood: 'techno' }), { ok: true });
    reason = 'deck lost';
    assert.deepEqual(await controller.dispatch('start', { mood: 'house' }), { ok: true }, 'a running set only changes mood params');
  });
});