// "Listening ahead": web/analysisTracker.js, DJState.next in the controller and the Up-next label (format.js).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { createAnalysisTracker, nextAnalysisState, ANALYSIS_STATUSES } from '../web/analysisTracker.js';
import { createController } from '../web/controller.js';
import { analysisLabel } from '../web/ui/format.js';
import { FakeSession, fakeEngine, fakeProfiles, memoryStorage, fakeSocket, manualTime } from './web-fakes.js';

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const tick = () => new Promise((r) => setImmediate(r));

/** Catalog double whose prepare() waits for the test; `progress: true` adds onProgress like the capture catalog. */
function fakeCatalog({ progress = false } = {}) {
  const pending = [];
  let emit = null;
  const catalog = {
    id: 'fake',
    capabilities: { tempo: true, eq: true, fx: true },
    discover: async () => [],
    extra: () => 'kept',
    prepare(track) {
      const d = deferred();
      pending.push({ track, ...d });
      return d.promise;
    },
  };
  if (progress) catalog.onProgress = (fn) => { emit = fn; return () => { emit = null; }; };
  return { catalog, pending, emit: (e) => emit?.(e) };
}

const T = (id, extra = {}) => ({ id, title: `Title ${id}`, artist: 'Artist', estimated: true, ...extra });

describe('analysis tracker', () => {
  test('the wrapped catalog keeps its interface and the same result', async () => {
    const tracker = createAnalysisTracker();
    const { catalog, pending } = fakeCatalog();
    const wrapped = tracker.wrapCatalog(catalog);
    assert.equal(tracker.wrapCatalog(catalog), wrapped, 'wrapped once per catalog');
    assert.equal(wrapped.id, 'fake');
    assert.deepEqual(wrapped.capabilities, catalog.capabilities);
    assert.equal(wrapped.extra(), 'kept');
    assert.equal(tracker.wrapCatalog(null), null);

    const p = wrapped.prepare(T('a'));
    assert.equal(tracker.current().status, 'running');
    assert.equal(tracker.current().progress, null, 'no progress events: progress unknown');
    const result = { id: 'a', bpm: 126, key: '8A', estimated: false };
    pending[0].resolve(result);
    assert.equal(await p, result, 'the catalog result is passed through untouched');
    assert.deepEqual(tracker.current(), {
      id: 'a', videoId: null, title: 'Title a', artist: 'Artist', status: 'ready', progress: 1, phase: null, bpm: 126, key: '8A', partial: false,
    });
  });

  test('genre estimates become "estimated"; a partial capture analysis is marked partial', async () => {
    const tracker = createAnalysisTracker();
    const { catalog, pending } = fakeCatalog();
    const wrapped = tracker.wrapCatalog(catalog);
    const p1 = wrapped.prepare(T('yt'));
    pending[0].resolve({ id: 'yt', bpm: 124, estimated: true });
    await p1;
    assert.equal(tracker.current().status, 'estimated');
    assert.equal(tracker.current().progress, null);

    const p2 = wrapped.prepare(T('cap'));
    pending[1].resolve({ id: 'cap', bpm: 122, key: '4A', estimated: false, analysisPartial: true });
    await p2;
    assert.equal(tracker.current().status, 'ready');
    assert.equal(tracker.current().partial, true);
  });

  test('progress events move a capture pre-listen from pending to running; only for the tracked video', async () => {
    const tracker = createAnalysisTracker();
    const { catalog, pending, emit } = fakeCatalog({ progress: true });
    const wrapped = tracker.wrapCatalog(catalog);
    let changes = 0;
    tracker.subscribe(() => changes++);
    const p = wrapped.prepare(T('vid', { videoId: 'VVVVVVVVVVV' }));
    assert.equal(tracker.current().status, 'pending');
    assert.equal(tracker.current().progress, 0);

    emit({ videoId: 'OTHEROTHER1', phase: 'recording', fraction: 0.5 });
    assert.equal(tracker.current().status, 'pending', 'events for another video are ignored');
    emit({ videoId: 'VVVVVVVVVVV', phase: 'loading', fraction: 0.02 });
    assert.equal(tracker.current().status, 'running');
    assert.equal(tracker.current().phase, 'loading');
    emit({ videoId: 'VVVVVVVVVVV', phase: 'recording', fraction: 0.4512 });
    assert.equal(tracker.current().progress, 0.45);
    assert.equal(tracker.current().phase, 'listening');
    const before = changes;
    emit({ videoId: 'VVVVVVVVVVV', phase: 'recording', fraction: 0.4512 });
    assert.equal(changes, before, 'no change, no notification');
    emit({ videoId: 'VVVVVVVVVVV', phase: 'analysing', fraction: 0.9 });
    assert.equal(tracker.current().phase, 'analysing');
    emit({ videoId: 'VVVVVVVVVVV', phase: 'done', fraction: 1 });
    assert.equal(tracker.current().status, 'running', '"done" waits for prepare()');
    pending[0].resolve({ bpm: 126, key: '8A', estimated: false });
    await p;
    assert.equal(tracker.current().status, 'ready');
    emit({ videoId: 'VVVVVVVVVVV', phase: 'recording', fraction: 0.1 });
    assert.equal(tracker.current().status, 'ready', 'late events never reopen a finished analysis');
  });

  test('failures: unplayable → failed, cancelled → cleared, setup problem → pending; errors still reach the session', async () => {
    const tracker = createAnalysisTracker();
    const { catalog, pending } = fakeCatalog();
    const wrapped = tracker.wrapCatalog(catalog);

    const p1 = wrapped.prepare(T('bad'));
    pending[0].reject(Object.assign(new Error('gone'), { code: 'UNPLAYABLE' }));
    await assert.rejects(p1, /gone/);
    assert.equal(tracker.current().status, 'failed');

    const p2 = wrapped.prepare(T('cancel'));
    pending[1].reject(Object.assign(new Error('cancelled'), { code: 'ABORTED' }));
    await assert.rejects(p2);
    assert.equal(tracker.current(), null);

    const p3 = wrapped.prepare(T('busy'));
    pending[2].reject(Object.assign(new Error('Both decks are busy'), { code: 'DECK_BUSY', setup: true }));
    await assert.rejects(p3);
    assert.equal(tracker.current().status, 'pending');
  });

  test('a newer prepare() wins over a stale one; reset() forgets', async () => {
    const tracker = createAnalysisTracker();
    const { catalog, pending } = fakeCatalog();
    const wrapped = tracker.wrapCatalog(catalog);
    const old = wrapped.prepare(T('old'));
    const fresh = wrapped.prepare(T('new'));
    pending[0].resolve({ bpm: 100, estimated: false });
    await old;
    assert.equal(tracker.current().id, 'new');
    assert.equal(tracker.current().status, 'running');
    pending[1].resolve({ bpm: 128, estimated: false });
    await fresh;
    assert.equal(tracker.current().bpm, 128);
    tracker.reset();
    assert.equal(tracker.current(), null);
  });

  test('nextAnalysisState: DJState.next shape, hidden once the track plays', () => {
    assert.equal(nextAnalysisState(null), null);
    assert.equal(nextAnalysisState({ status: 'weird' }), null);
    const entry = { id: 'a', title: 'Opus', artist: 'Eric Prydz', status: 'running', progress: 0.456, phase: 'listening', bpm: null, key: null };
    const next = nextAnalysisState(entry);
    assert.deepEqual(next, {
      title: 'Opus', artist: 'Eric Prydz',
      analysis: { status: 'running', progress: 0.46, phase: 'listening', bpm: null, key: null, partial: false },
    });
    assert.equal(nextAnalysisState(entry, { track: { title: 'Opus', artist: 'Eric Prydz' } }), null, 'playing now: not next any more');
    assert.ok(nextAnalysisState(entry, { track: { title: 'Strobe', artist: 'deadmau5' } }));
    assert.deepEqual(ANALYSIS_STATUSES, ['pending', 'running', 'ready', 'estimated', 'failed']);
    assert.equal(nextAnalysisState({ ...entry, status: 'ready', bpm: 125.96 }).analysis.bpm, 126);
  });

  test('nextAnalysisState: empty title/artist compare equal to the normalised playing track', () => {
    const entry = { id: 'x', title: 'Untagged', artist: '', status: 'ready', bpm: 120 };
    // controller normTrack keeps '' as '' (str(t.artist, 'Unknown artist')); missing becomes 'Unknown artist'.
    assert.equal(nextAnalysisState(entry, { track: { title: 'Untagged', artist: '' } }), null);
    assert.equal(nextAnalysisState(entry, { track: { title: 'Untagged', artist: 'Unknown artist' } }), null);
    assert.equal(nextAnalysisState({ ...entry, title: '' }, { track: { title: '', artist: '' } }), null);
    assert.ok(nextAnalysisState(entry, { track: { title: 'Untagged', artist: 'Someone' } }));
    assert.equal(nextAnalysisState(entry).artist, 'Unknown artist');
  });

  test('nextAnalysisState: a finished entry only while it is still upcoming[0]; nothing upcoming → only in flight', () => {
    const base = { id: 'a', title: 'Opus', artist: 'Eric Prydz', bpm: 126, key: '8A' };
    const opus = { title: 'Opus', artist: 'Eric Prydz' };
    for (const status of ['ready', 'estimated', 'failed']) {
      const entry = { ...base, status };
      assert.ok(nextAnalysisState(entry, { upcoming: [opus] }), `${status}: still the next track`);
      assert.equal(nextAnalysisState(entry, { upcoming: [] }), null, `${status}: dropped by the session`);
      assert.equal(nextAnalysisState(entry, { upcoming: [{ title: 'Strobe', artist: 'deadmau5' }] }), null, `${status}: another next track`);
    }
    for (const status of ['pending', 'running']) {
      const entry = { ...base, status };
      assert.ok(nextAnalysisState(entry, { upcoming: [] }), `${status}: a prepare in flight`);
      assert.ok(nextAnalysisState(entry, { upcoming: [opus] }));
      assert.equal(nextAnalysisState(entry, { upcoming: [{ title: 'Strobe', artist: 'deadmau5' }] }), null);
    }
    assert.ok(nextAnalysisState({ ...base, artist: '', status: 'ready' }, { upcoming: [{ title: 'Opus', artist: '' }] }));
  });
});

describe('DJState.next in the controller', () => {
  function setup() {
    const tracker = createAnalysisTracker();
    const session = new FakeSession({ provider: 'youtube-capture' });
    const socket = fakeSocket();
    const time = manualTime(10_000);
    const controller = createController({
      session, engine: fakeEngine(), storage: memoryStorage(), socket, profiles: fakeProfiles(),
      clock: time.clock, timers: time.timers, analysis: tracker,
    });
    return { tracker, session, socket, time, controller };
  }

  test('null while stopped; follows the tracker while running; broadcast on progress; cleared on stop', async () => {
    const { tracker, session, socket, time, controller } = setup();
    const { catalog, pending, emit } = fakeCatalog({ progress: true });
    const wrapped = tracker.wrapCatalog(catalog);
    assert.equal(controller.getState().next, null);

    await controller.dispatch('start', { mood: 'techno' });
    await tick();
    assert.equal(controller.getState().running, true);
    assert.equal(controller.getState().next, null, 'nothing prepared yet');

    const p = wrapped.prepare(T('n', { videoId: 'NNNNNNNNNNN', title: 'Opus', artist: 'Eric Prydz' }));
    emit({ videoId: 'NNNNNNNNNNN', phase: 'recording', fraction: 0.45 });
    time.advance(1000);
    const sent = socket.sent.filter((m) => m.type === 'state').at(-1).state;
    assert.deepEqual(sent.next, {
      title: 'Opus', artist: 'Eric Prydz',
      analysis: { status: 'running', progress: 0.45, phase: 'listening', bpm: null, key: null, partial: false },
    });
    assert.deepEqual(JSON.parse(JSON.stringify(sent)), sent);

    pending[0].resolve({ bpm: 126, key: '8A', estimated: false });
    await p;
    assert.equal(controller.getState().next, null, 'finished but not (yet) the session\'s next track');
    session.change({ upcoming: [{ title: 'Opus', artist: 'Eric Prydz' }] });
    assert.equal(controller.getState().next.analysis.status, 'ready');

    session.change({ track: { title: 'Opus', artist: 'Eric Prydz', position: 1, duration: 300 }, upcoming: [] });
    assert.equal(controller.getState().next, null, 'the analysed track is playing now');

    await controller.dispatch('stop');
    assert.equal(controller.getState().next, null);
    assert.equal(tracker.current(), null, 'stop forgets the next track');
  });

  test('a finished next track the session dropped (upcoming emptied) is not shown', async () => {
    const { tracker, session, controller } = setup();
    const { catalog, pending } = fakeCatalog();
    const wrapped = tracker.wrapCatalog(catalog);
    await controller.dispatch('start', { mood: 'techno' });
    await tick();
    const p = wrapped.prepare(T('n', { title: 'Opus', artist: 'Eric Prydz' }));
    pending[0].resolve({ bpm: 126, key: '8A', estimated: false });
    await p;
    session.change({ upcoming: [{ title: 'Opus', artist: 'Eric Prydz' }] });
    assert.equal(controller.getState().next.analysis.status, 'ready');
    session.change({ upcoming: [] }); // e.g. a setup error on the idle deck: next invalidated, re-plan held
    assert.equal(controller.getState().next, null);
    // A new prepare in flight is shown again even with nothing upcoming yet.
    wrapped.prepare(T('m', { title: 'Strobe', artist: 'deadmau5' }));
    assert.equal(controller.getState().next.title, 'Strobe');
    assert.equal(controller.getState().next.analysis.status, 'running');
  });

  test('real DJSession: setMood with a slow discovery does not leave the old next track in DJState.next', async () => {
    const { DJSession } = await import('../src/engine/session.js');
    const mk = (id) => ({
      id, provider: 'local', title: `Song ${id}`, artist: `Artist ${id}`, album: '', duration: 300, artwork: null,
      genres: ['techno', 'house'], bpm: 128, key: '8A', energy: 0.65, danceability: 0.75, popularity: 0.3, estimated: false,
      structure: { beatOffset: 0, introEnd: 30, outroStart: 240, drops: [], breakdowns: [], phraseBeats: 32 },
    });
    const tracks = Array.from({ length: 20 }, (_, i) => mk(`t${i + 1}`));
    let gate = null;
    const catalog = {
      id: 'local',
      capabilities: { tempo: true, eq: true, fx: true },
      async discover(target, { exclude, limit = 40 }) {
        if (gate) await gate.promise;
        return tracks.filter((t) => !exclude.has(t.id)).slice(0, limit).map((t) => ({ ...t, structure: null, estimated: true }));
      },
      async prepare(track) { return { ...tracks.find((t) => t.id === track.id) }; },
    };
    const decks = { A: { pos: 0, playing: false, track: null }, B: { pos: 0, playing: false, track: null } };
    const performer = {
      capabilities: { tempo: true, eq: true, fx: true },
      async load(deck, track, { cue = 0 } = {}) { decks[deck] = { track, pos: cue, playing: false }; },
      play(deck) { decks[deck].playing = true; },
      pause() {}, resume() {},
      stop(deck) { decks[deck].playing = false; },
      position: (deck) => decks[deck].pos,
      duration: (deck) => decks[deck].track?.duration ?? 0,
      isPlaying: (deck) => decks[deck].playing,
      runTransition: () => Promise.resolve(),
      automate() {}, onError() {}, onEnded() {},
    };
    const tracker = createAnalysisTracker();
    let now = 1_000_000;
    const session = new DJSession({ catalog: tracker.wrapCatalog(catalog), performer, clock: { now: () => now }, rng: () => 0.5, log: () => {} });
    const time = manualTime(10_000);
    const controller = createController({
      session, engine: fakeEngine(), storage: memoryStorage(), profiles: fakeProfiles(), clock: time.clock, timers: time.timers, analysis: tracker,
    });
    await session.start({ moodId: 'techno' });
    for (let i = 0; i < 30; i++) await tick();
    const before = controller.getState();
    assert.ok(before.upcoming.length > 0, 'next track planned');
    assert.equal(before.next?.title, before.upcoming[0].title);
    assert.equal(before.next.analysis.status, 'ready');

    gate = deferred();
    const mood = session.setMood({ moodId: 'house' });
    for (let i = 0; i < 30; i++) await tick();
    const during = controller.getState();
    assert.equal(during.upcoming.length, 0, 'the session dropped its next track while discovering');
    assert.equal(during.next, null, 'no stale "ready" next track from the old mood');
    gate.resolve();
    await mood;
    now += 1;
    await session.stop?.();
  });

  test('without a tracker DJState.next stays null', async () => {
    const session = new FakeSession({ provider: 'local' });
    const time = manualTime(10_000);
    const controller = createController({ session, engine: fakeEngine(), storage: memoryStorage(), profiles: fakeProfiles(), clock: time.clock, timers: time.timers });
    await controller.dispatch('start', { mood: 'techno' });
    await tick();
    assert.equal(controller.getState().next, null);
  });
});

describe('setup errors without the engine graph', () => {
  test('web/ never imports session.js statically; the setup-error codes match the session\'s', async () => {
    const { readFile, readdir } = await import('node:fs/promises');
    const dir = new URL('../web/', import.meta.url);
    const files = (await readdir(dir, { recursive: true })).filter((f) => f.endsWith('.js'));
    for (const f of files) {
      const src = await readFile(new URL(f.replaceAll('\\', '/'), dir), 'utf8');
      assert.doesNotMatch(src, /^\s*import\s[^;]*from\s+['"][^'"]*engine\/session\.js['"]/m, `${f} must not import session.js statically`);
    }
    const setup = await import('../src/engine/setupErrors.js');
    const session = await import('../src/engine/session.js');
    assert.deepEqual([...setup.SETUP_ERROR_CODES].sort(), [...session.SETUP_ERROR_CODES].sort());
    for (const e of [null, {}, { code: 'DECK_LOST' }, { setup: true }, { code: 'UNPLAYABLE' }]) {
      assert.equal(setup.isSetupError(e), session.isSetupError(e));
    }
  });
});

describe('Up-next analysis label', () => {
  test('plain words for every status', () => {
    assert.equal(analysisLabel(null), '');
    assert.equal(analysisLabel({ status: 'pending' }), 'Waiting to analyse next track…');
    assert.equal(analysisLabel({ status: 'running', progress: 0.45 }), 'Analysing next track… 45%');
    assert.equal(analysisLabel({ status: 'running', progress: null }), 'Analysing next track…');
    assert.equal(analysisLabel({ status: 'running', progress: 0.3, phase: 'listening' }), 'Listening ahead at 2×… 30%');
    assert.equal(analysisLabel({ status: 'ready', bpm: 126, key: '8A' }), 'Ready: 126 BPM · 8A');
    assert.equal(analysisLabel({ status: 'ready', bpm: 126, key: '8A', partial: true }), 'Ready: 126 BPM · 8A (partial listen)');
    assert.equal(analysisLabel({ status: 'ready' }), 'Ready');
    assert.equal(analysisLabel({ status: 'estimated', bpm: 120 }), 'Estimated from genre');
    assert.equal(analysisLabel({ status: 'failed' }), 'Couldn’t analyse the next track');
    assert.equal(analysisLabel({ status: 'nope' }), '');
  });
});
