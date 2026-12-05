import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createApp, eventArgs, memoryStorage, TASTE_KEY } from '../extension-ytm/src/app/controller.js';
import { SETTINGS_KEY } from '../extension-ytm/src/app/settings.js';
import { getLang, setLang, localizeStatus } from '../extension-ytm/src/i18n/index.js';
import { createTasteStore } from '../extension-ytm/src/taste/taste.js';
import { STORAGE_KEY as SESSION_KEY } from '../src/engine/session.js';
import { AI_SETUP_POLL_MS } from '../extension-ytm/src/ai/freeAi.js';

// ---------------------------------------------------------------------------------------------------------
// Fakes for every injected factory (B1/B2 interfaces from DESIGN.md §5–§7)

const flush = async (rounds = 40) => { for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r)); };

class FakeTimers {
  t = 1_000_000;
  seq = 0;
  jobs = new Map();
  now = () => this.t;
  setTimeout = (fn, ms) => { const id = ++this.seq; this.jobs.set(id, { fn, at: this.t + ms, every: 0 }); return id; };
  clearTimeout = (id) => { this.jobs.delete(id); };
  setInterval = (fn, ms) => { const id = ++this.seq; this.jobs.set(id, { fn, at: this.t + ms, every: ms }); return id; };
  clearInterval = (id) => { this.jobs.delete(id); };
  advance(ms) {
    const end = this.t + ms;
    for (;;) {
      let next = null;
      for (const [id, j] of this.jobs) if (j.at <= end && (!next || j.at < next[1].at)) next = [id, j];
      if (!next) break;
      const [id, j] = next;
      this.t = j.at;
      if (j.every) j.at += j.every; else this.jobs.delete(id);
      j.fn();
    }
    this.t = end;
  }
}

class FakeStorage {
  map = new Map();
  removed = [];
  constructor({ fail = false, extBase = 'chrome-extension://abcdef/' } = {}) { this.fail = fail; this.extBase = extBase; }
  async ready() { if (this.fail) throw new Error('no bridge'); return { extBase: this.extBase, version: '0.1.0' }; }
  get(k) { return this.map.has(k) ? this.map.get(k) : null; }
  set(k, v) { this.map.set(k, v); }
  async getAsync(k) { return this.get(k); }
  async setAsync(k, v) { this.set(k, v); }
  async remove(keys) { for (const k of keys) { this.map.delete(k); this.removed.push(k); } }
}

function makeTrack(id, o = {}) {
  return {
    id, videoId: id, provider: 'youtube', title: `Song ${id}`, artist: `Artist ${id}`, artists: [{ name: `Artist ${id}` }],
    duration: 300, artwork: `https://i.ytimg.com/${id}.jpg`, genres: ['house'], bpm: 124, key: '8A', energy: 0.6,
    danceability: 0.7, popularity: 0.5, estimated: false,
    structure: { beatOffset: 0, introEnd: 16, outroStart: 240, drops: [], breakdowns: [], phraseBeats: 32 },
    ...o,
  };
}

class FakeCatalog {
  id = 'youtube-music';
  capabilities = { tempo: true, eq: true, fx: true };
  discoverCalls = 0;
  prepareCalls = [];
  refreshCalls = 0;
  failRefresh = null;
  constructor(opts) {
    this.opts = opts;
    this.pools = { mood: Array.from({ length: 12 }, (_, i) => makeTrack(`m${i}`)), playlist: Array.from({ length: 12 }, (_, i) => makeTrack(`p${i}`)) };
  }
  pool() { const k = this.opts.getSource().kind; return this.pools[k] || this.pools.mood; }
  async discover(target, { exclude, limit = 40 }) {
    this.discoverCalls++;
    return this.pool().filter((t) => !exclude.has(t.id)).slice(0, limit).map((t) => ({ ...t }));
  }
  async prepare(track) {
    this.prepareCalls.push(track.id);
    // A real catalog pre-listens through the prelistener; exercise that path.
    await this.opts.prelistener.analyze(track, {});
    return { ...track };
  }
  async refreshSource() { this.refreshCalls++; if (this.failRefresh) throw this.failRefresh; }
  sourceInfo() { const s = this.opts.getSource(); return { kind: s.kind, title: s.playlistTitle || null, count: this.pool().length, loading: false, error: null }; }
}

class FakeDecks {
  listeners = new Map();
  initCalls = 0;
  resumeCalls = 0;
  failInit = null;
  resumeResult = { A: 'running', B: 'running' };
  disposed = false;
  constructor(opts) { this.opts = opts; }
  async init() { this.initCalls++; if (this.failInit) throw this.failInit; }
  async resumeAudio() { this.resumeCalls++; return this.resumeResult; }
  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
    return () => this.listeners.get(event).delete(fn);
  }
  emit(event, ...args) { for (const fn of this.listeners.get(event) || []) fn(...args); }
  state() { return {}; }
  dispose() { this.disposed = true; }
}

class FakePerformer {
  capabilities = { tempo: true, eq: true, fx: true };
  decks = { A: { track: null, pos: 0, playing: false, rate: 1 }, B: { track: null, pos: 0, playing: false, rate: 1 } };
  log = [];
  transitions = [];
  sounds = [];
  volumes = [];
  holdTransitions = false;
  pending = [];
  constructor(opts) { this.opts = opts; }
  async load(deck, track, { cue = 0, rate = 1 } = {}) { this.log.push(['load', deck, track.id]); this.decks[deck] = { track, pos: cue, playing: false, rate }; }
  play(deck) { this.log.push(['play', deck]); this.decks[deck].playing = true; }
  pause() { this.log.push(['pause']); }
  resume() { this.log.push(['resume']); }
  stop(deck) { this.log.push(['stop', deck]); this.decks[deck].playing = false; }
  position(deck) { return this.decks[deck].pos; }
  duration(deck) { return this.decks[deck].track?.duration ?? 0; }
  isPlaying(deck) { return this.decks[deck].playing; }
  runTransition(plan, { from, to }) {
    this.transitions.push({ plan, from, to });
    const finish = () => { this.decks[to].playing = true; this.decks[to].pos = plan.inCue; this.decks[from].playing = false; };
    if (!this.holdTransitions) { finish(); return Promise.resolve(); }
    return new Promise((resolve) => this.pending.push(() => { finish(); resolve(); }));
  }
  release() { for (const f of this.pending.splice(0)) f(); }
  automate() {}
  onError(fn) { this.errorFn = fn; }
  onEnded(fn) { this.endedFn = fn; }
  setSound(s) { this.sounds.push(s); }
  setVolume(v) { this.volumes.push(v); }
  deckInfo(deck) { const d = this.decks[deck]; return { videoId: d.track?.videoId ?? null, rate: d.rate, playing: d.playing, ad: false, nofx: false }; }
}

class FakeTaste {
  events = [];
  seeds = [];
  flushes = 0;
  decays = 0;
  constructor(opts) { this.opts = opts; }
  get() { return {}; }
  feedback(e) { this.events.push({ type: e.type, id: e.track?.id ?? e.track?.videoId, playedSec: e.playedSec }); }
  setSeeds(s) { this.seeds.push(s); }
  learnGenres() {}
  decay() { this.decays++; }
  async flush() { this.flushes++; }
}

function makeEnv({ signedIn = true, storage = new FakeStorage(), parseSourceUrl, library = [{ id: 'PLrun', title: 'Running Mix', count: 12 }], libraryError = null, tasteFactory = null, apiExtra = {} } = {}) {
  const timers = new FakeTimers();
  const made = { decks: [], performers: [], catalogs: [], tastes: [], analyzers: [], prelisteners: [], uis: [], guards: [] };
  const winListeners = new Map();
  const win = {
    addEventListener: (t, fn) => { if (!winListeners.has(t)) winListeners.set(t, new Set()); winListeners.get(t).add(fn); },
    removeEventListener: (t, fn) => winListeners.get(t)?.delete(fn),
    post(data, source) { for (const fn of winListeners.get('message') || []) fn({ data, source: source ?? win, origin: 'https://music.youtube.com' }); },
  };
  const doc = {};
  const env = { timers, made, win, doc, storage, signedIn };
  const deps = {
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    now: timers.now,
    console: { debug() {}, warn() {} },
    createStorageClient: () => storage,
    makeSecret: () => '0123456789abcdef0123456789abcdef',
    mountUi: (opts) => {
      const ui = {
        opts, states: [], open: false, dock: false, mount: { kind: 'deck-mount' }, hidden: { kind: 'hidden-mount' }, destroyed: false,
        update(s) { this.states.push(s); },
        setOpen(v) { this.open = v; },
        showDock(v) { this.dock = v; },
        deckMount() { return this.mount; },
        hiddenMount() { return this.hidden; },
        destroy() { this.destroyed = true; },
      };
      made.uis.push(ui);
      return ui;
    },
    createInnertube: (o) => ({ o }),
    createYtmApi: () => ({
      signedIn: () => env.signedIn,
      libraryPlaylists: async () => { if (libraryError) throw libraryError; return library; },
      ...apiExtra,
    }),
    createTasteStore: (o) => { const t = tasteFactory ? tasteFactory(o) : new FakeTaste(o); made.tastes.push(t); return t; },
    createAnalysisCache: (o) => ({ o }),
    createYtmCatalog: (o) => { const c = new FakeCatalog(o); made.catalogs.push(c); return c; },
    createPrelistener: (o) => {
      const p = { o, calls: [], async analyze(track) { this.calls.push({ track: track.id, deck: o.getIdleDeck(), left: o.getLiveTimeLeft() }); return null; } };
      made.prelisteners.push(p);
      return p;
    },
    createDeckController: (o) => { const d = new FakeDecks(o); made.decks.push(d); return d; },
    createYtmPerformer: (o) => { const p = new FakePerformer(o); made.performers.push(p); return p; },
    createHostGuard: (o) => { const g = { o, engaged: 0, released: 0, engage() { this.engaged++; }, release() { this.released++; } }; made.guards.push(g); return g; },
    createAnalyzerClient: (o) => { const a = { o }; made.analyzers.push(a); return a; },
    parseSourceUrl: parseSourceUrl || ((t) => { const m = /list=([A-Za-z0-9_-]+)/.exec(t); return m ? { kind: 'playlist', id: m[1] } : null; }),
  };
  env.deps = deps;
  env.app = createApp({ win, doc, deps });
  env.ui = () => made.uis.at(-1);
  env.state = () => env.app.getState();
  env.perf = () => made.performers.at(-1);
  env.decks = () => made.decks.at(-1);
  env.taste = () => made.tastes.at(-1);
  env.catalog = () => made.catalogs.at(-1);
  return env;
}

async function started(opts = {}, startArgs = { mood: 'house' }) {
  const env = makeEnv(opts);
  await env.app.init();
  await env.app.dispatch('openPanel');
  await flush();
  const r = await env.app.dispatch('start', startArgs);
  await flush();
  env.startResult = r;
  return env;
}

const liveDeck = (env) => ['A', 'B'].find((d) => env.perf().decks[d].playing);

// ---------------------------------------------------------------------------------------------------------

describe('ytm controller: helpers', () => {
  test('eventArgs accepts (payload, deck), (deck, payload) and ({ deck, payload })', () => {
    assert.deepEqual(eventArgs({ fraction: 0.5 }, 'B'), { deck: 'B', payload: { fraction: 0.5 } });
    assert.deepEqual(eventArgs('A', { fraction: 0.2 }), { deck: 'A', payload: { fraction: 0.2 } });
    assert.equal(eventArgs({ deck: 'A', payload: { fraction: 0.3 } }).payload.fraction, 0.3);
    assert.equal(eventArgs({ deck: 'A', fraction: 0.4 }).payload.fraction, 0.4);
    assert.deepEqual(eventArgs(undefined), { deck: undefined, payload: {} });
  });

  test('memoryStorage behaves like the storage client', async () => {
    const m = memoryStorage();
    m.set('a', '1');
    assert.equal(m.get('a'), '1');
    await m.remove(['a']);
    assert.equal(m.get('a'), null);
    assert.deepEqual(await m.ready(), { extBase: null, version: null });
  });
});

describe('ytm controller: init and panel', () => {
  test('init fails clearly when a dependency is missing', async () => {
    const env = makeEnv();
    delete env.deps.createYtmPerformer;
    const app = createApp({ win: env.win, doc: env.doc, deps: env.deps });
    await assert.rejects(app.init(), /missing dependencies: createYtmPerformer/);
  });

  test('init mounts the UI closed and renders the idle state; decks wait for the first open', async () => {
    const env = makeEnv();
    await env.app.init();
    const ui = env.ui();
    assert.ok(ui, 'UI mounted');
    assert.equal(typeof ui.opts.dispatch, 'function');
    assert.equal(typeof ui.opts.parseSourceUrl, 'function');
    assert.equal(env.made.decks.length, 0, 'no decks before the panel opens');
    const s = ui.states.at(-1);
    assert.equal(s.running, false);
    assert.equal(s.panelOpen, false);
    assert.equal(s.engine, 'idle');
    assert.equal(s.mood.id, 'club');
    assert.equal(s.settings.source.kind, 'mood');
    assert.equal(s.status, 'Ready');
    assert.equal(s.signedIn, true);
    assert.deepEqual(Object.keys(s.decks), ['A', 'B']);
    assert.equal(env.made.guards[0].o.doc, env.doc);
    await env.app.init(); // idempotent
    assert.equal(env.made.uis.length, 1);
  });

  test('settings saved earlier are loaded', async () => {
    const storage = new FakeStorage();
    storage.set(SETTINGS_KEY, JSON.stringify({ mood: 'techno', intensity: 0.8, ui: { tab: 'sound' } }));
    const env = makeEnv({ storage });
    await env.app.init();
    const s = env.state();
    assert.equal(s.mood.id, 'techno');
    assert.equal(s.intensity, 0.8);
    assert.equal(s.tab, 'sound');
  });

  test('a missing storage bridge falls back to memory and play on estimates', async () => {
    const env = makeEnv({ storage: new FakeStorage({ fail: true }) });
    await env.app.init();
    await env.app.dispatch('openPanel');
    await flush();
    assert.equal(env.made.analyzers.length, 0, 'no analyzer frame without an extension base URL');
    assert.equal(env.made.prelisteners.length, 0);
    assert.equal(env.state().engine, 'ready');
  });

  test('first open builds the engine once: deck controller in the dock, analyzer frame, performer, catalog', async () => {
    const env = makeEnv();
    await env.app.init();
    await env.app.dispatch('togglePanel');
    await flush();
    const ui = env.ui();
    assert.equal(ui.open, true);
    assert.equal(ui.dock, true);
    const decks = env.decks();
    assert.equal(decks.opts.mount, ui.mount);
    assert.equal(decks.opts.secret, '0123456789abcdef0123456789abcdef');
    assert.equal(decks.initCalls, 1);
    assert.equal(env.made.analyzers[0].o.frameUrl, 'chrome-extension://abcdef/analyzer/analyzer.html');
    assert.equal(env.made.analyzers[0].o.secret, '0123456789abcdef0123456789abcdef');
    assert.equal(env.made.analyzers[0].o.mount, ui.hidden);
    assert.equal(env.made.prelisteners[0].o.decks, decks);
    assert.equal(env.made.prelisteners[0].o.analyzer, env.made.analyzers[0]);
    assert.equal(env.catalog().opts.getSource().kind, 'mood');
    assert.equal(env.state().engine, 'ready');
    assert.equal(env.perf().sounds.length, 1, 'sound applied once the decks are ready');
    assert.equal(env.perf().volumes[0], env.state().sound.volume);
    await env.app.dispatch('togglePanel');
    await env.app.dispatch('togglePanel');
    assert.equal(env.made.decks.length, 1, 'built only once');
    assert.equal(env.ui().open, true);
    await env.app.dispatch('closePanel');
    assert.equal(env.ui().open, false);
    assert.equal(env.state().panelOpen, false);
  });

  test('the toolbar toggle arrives as a bridge evt and toggles the panel; other messages are ignored', async () => {
    const env = makeEnv();
    await env.app.init();
    env.win.post({ sonara: 1, kind: 'evt', type: 'toggle-panel' });
    await flush();
    assert.equal(env.ui().open, true);
    env.win.post({ sonara: 1, kind: 'evt', type: 'toggle-panel' }, { other: true });
    env.win.post({ sonara: 2, kind: 'evt', type: 'toggle-panel' });
    env.win.post('toggle-panel');
    await flush();
    assert.equal(env.ui().open, true, 'foreign source / bad envelope ignored');
  });

  test('with a storage client that has on(), toggle-panel comes from its validated event only', async () => {
    const storage = new FakeStorage();
    const subs = new Map();
    storage.on = (type, fn) => { subs.set(type, fn); return () => subs.delete(type); };
    const env = makeEnv({ storage });
    await env.app.init();
    assert.ok(subs.has('toggle-panel'));
    subs.get('toggle-panel')({});
    await flush();
    assert.equal(env.ui().open, true);
    env.win.post({ sonara: 1, kind: 'evt', type: 'toggle-panel' }); // unvalidated raw message: ignored
    await flush();
    assert.equal(env.ui().open, true);
    env.app.dispose();
    assert.equal(subs.has('toggle-panel'), false, 'unsubscribed on dispose');
  });

  test('the catalog may pre-listen only when an idle deck exists; deck controller gets doc and log', async () => {
    const env = makeEnv();
    await env.app.init();
    await env.app.dispatch('openPanel');
    await flush();
    const can = env.catalog().opts.canPrelisten;
    assert.equal(can(), false, 'nothing live yet');
    assert.equal(env.decks().opts.doc, env.doc);
    assert.equal(typeof env.decks().opts.log, 'function');
    await env.app.dispatch('start', { mood: 'house' });
    await flush();
    assert.equal(can(), true, 'deck B idle while A plays');
  });

  test('prelistener onState moves the analysing caption to the real deck and phase', async () => {
    const env = makeEnv();
    await env.app.init();
    await env.app.dispatch('openPanel');
    await flush();
    let release;
    const gate = new Promise((r) => { release = r; });
    const pre = env.made.prelisteners[0];
    pre.analyze = async function () { if (this.o.getIdleDeck()) { this.o.onState({ deck: 'B', videoId: 'x', phase: 'analysing', mode: 'full' }); await gate; } return null; };
    await env.app.dispatch('start', { mood: 'house' });
    await flush();
    const s = env.state();
    assert.equal(s.decks.B.analysing, true);
    assert.match(s.status, /Working out the beat and key/);
    release();
    await flush();
  });

  test('deck init failure is reported and Start rebuilds the decks', async () => {
    const env = makeEnv();
    const orig = env.deps.createDeckController;
    let first = true;
    env.deps.createDeckController = (o) => { const d = orig(o); if (first) { d.failInit = new Error('timeout waiting for ready'); first = false; } return d; };
    env.app = createApp({ win: env.win, doc: env.doc, deps: env.deps });
    await env.app.init();
    await env.app.dispatch('openPanel');
    await flush();
    assert.equal(env.state().engine, 'error');
    assert.equal(env.state().statusLevel, 'error');
    assert.match(env.state().status, /did not load/);
    const r = await env.app.dispatch('start', { mood: 'house' });
    await flush();
    assert.equal(r.ok, true);
    assert.equal(env.made.decks.length, 2);
    assert.equal(env.made.decks[0].disposed, true);
    assert.equal(env.state().running, true);
  });

  test('unknown commands and calls before init are refused', async () => {
    const env = makeEnv();
    assert.equal((await env.app.dispatch('start')).ok, false);
    await env.app.init();
    const r = await env.app.dispatch('format-disk');
    assert.equal(r.ok, false);
    assert.match(r.error, /Unknown command/);
    assert.equal((await env.app.dispatch('toString')).ok, false);
  });
});

describe('ytm controller: start, stop, transport', () => {
  test('start: unlocks audio, pauses the host player, decays taste and plays the first track on deck A', async () => {
    const env = await started();
    assert.deepEqual(env.startResult, { ok: true, playing: true });
    assert.equal(env.decks().resumeCalls, 1);
    assert.equal(env.made.guards[0].engaged, 1);
    assert.equal(env.taste().decays, 1);
    const s = env.state();
    assert.equal(s.running, true);
    assert.equal(s.mood.id, 'house');
    assert.equal(s.provider, 'youtube-music');
    assert.ok(s.track.title.startsWith('Song m'));
    assert.equal(s.liveDeck, 'A');
    assert.equal(s.decks.A.live, true);
    assert.equal(s.decks.A.title, s.track.title);
    assert.equal(s.decks.A.tempoPct, '0.0 %');
    assert.ok(env.taste().events.some((e) => e.type === 'play'), 'play recorded for novelty');
    assert.equal(JSON.parse(env.storage.get(SETTINGS_KEY)).mood, 'house', 'mood remembered');
    assert.ok(env.storage.get(SESSION_KEY), 'DJSession memory goes to the storage client');
  });

  test('the next track is prepared on the idle deck: prelistener sees deck B and the live time left', async () => {
    const env = await started();
    const pre = env.made.prelisteners[0];
    const later = pre.calls.filter((c) => c.deck === 'B');
    assert.ok(later.length >= 1, 'pre-listen on the idle deck');
    assert.equal(later[0].left, 300, 'time left on the live deck');
    assert.equal(pre.calls[0].deck, null, 'first track: no idle deck (play on estimates)');
    const s = env.state();
    assert.equal(s.decks.B.next, true);
    assert.ok(s.transition, 'transition planned');
  });

  test('analysing progress shows on the deck and in the status line', async () => {
    const env = makeEnv();
    await env.app.init();
    await env.app.dispatch('openPanel');
    await flush();
    let release;
    const gate = new Promise((r) => { release = r; });
    env.made.prelisteners[0].analyze = async function (track) { if (this.o.getIdleDeck()) await gate; return null; };
    await env.app.dispatch('start', { mood: 'house' });
    await flush();
    env.decks().emit('prelisten-progress', { fraction: 0.62 }, 'B');
    const s = env.state();
    assert.equal(s.decks.B.analysing, true);
    assert.equal(s.decks.B.progress, 0.62);
    assert.match(s.status, /^Analysing "Song m\d+" \(62 %\)$/);
    release();
    await flush();
    assert.equal(env.state().decks.B.analysing, false);
  });

  test('custom mood without text is refused; with text it starts a custom journey', async () => {
    const env = makeEnv();
    await env.app.init();
    const bad = await env.app.dispatch('start', { mood: 'custom' });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /Describe the vibe/);
    assert.equal(env.state().statusLevel, 'error');
    const ok = await env.app.dispatch('start', { mood: 'custom', text: 'warm deep house into techno' });
    await flush();
    assert.equal(ok.ok, true);
    assert.equal(env.state().mood.id, 'custom');
    assert.equal(env.state().mood.text, 'warm deep house into techno');
    assert.equal(env.state().settings.text, 'warm deep house into techno');
  });

  test('audio blocked on start → plain-words notice and blocked deck flag; audio-ok clears it', async () => {
    const env = makeEnv();
    await env.app.init();
    await env.app.dispatch('openPanel');
    await flush();
    env.decks().resumeResult = { A: 'suspended', B: 'running' };
    await env.app.dispatch('start', { mood: 'house' });
    await flush();
    assert.equal(env.state().decks.A.blocked, true);
    assert.match(env.state().status, /Tap to connect/);
    env.decks().emit('audio-ok', {}, 'A');
    assert.equal(env.state().decks.A.blocked, false);
    assert.doesNotMatch(env.state().status, /Tap to connect/);
    env.decks().emit('audio-blocked', 'B', {});
    assert.equal(env.state().decks.B.blocked, true);
    assert.match(env.state().status, /deck B/);
  });

  test('stop releases the host player, flushes taste and stops both decks', async () => {
    const env = await started();
    const r = await env.app.dispatch('stop');
    assert.equal(r.ok, true);
    assert.equal(env.made.guards[0].released, 1);
    assert.ok(env.taste().flushes >= 1);
    assert.equal(env.state().running, false);
    assert.equal(env.state().liveDeck, null);
    assert.ok(env.perf().log.some((l) => l[0] === 'stop' && l[1] === 'A'));
    assert.ok(env.perf().log.some((l) => l[0] === 'stop' && l[1] === 'B'));
  });

  test('pause/resume and the shortcut commands startStop / pauseResume', async () => {
    const env = await started();
    await env.app.dispatch('pauseResume');
    assert.equal(env.state().paused, true);
    await env.app.dispatch('pauseResume');
    assert.equal(env.state().paused, false);
    await env.app.dispatch('pause');
    assert.equal(env.state().paused, true);
    await env.app.dispatch('resume');
    assert.equal(env.state().paused, false);
    await env.app.dispatch('startStop');
    assert.equal(env.state().running, false);
    assert.equal((await env.app.dispatch('pauseResume')).ok, false);
    await env.app.dispatch('startStop');
    await flush();
    assert.equal(env.state().running, true);
  });

  test('the 250 ms timer ticks the session; transitions fire at outStart and swap the live deck', async () => {
    const env = await started();
    const perf = env.perf();
    const plan = env.state().transition;
    assert.ok(plan);
    perf.decks.A.pos = 260;
    env.timers.advance(250);
    await flush();
    assert.equal(perf.transitions.length, 1);
    assert.equal(perf.transitions[0].from, 'A');
    assert.equal(perf.transitions[0].to, 'B');
    const s = env.state();
    assert.equal(s.liveDeck, 'B');
    assert.equal(s.decks.B.live, true);
    assert.equal(s.decks.A.live, false);
    assert.ok(env.taste().events.some((e) => e.type === 'complete'), 'played ≥ 80 % → complete');
  });

  test('deck heartbeats tick the session when the timer is throttled (hidden tab)', async () => {
    const env = await started();
    const perf = env.perf();
    perf.decks.A.pos = 260;
    env.timers.t += 1000; // the clock moves but no timer fires (throttled)
    env.decks().emit('heartbeat', { epochMs: env.timers.t }, 'A');
    await flush();
    assert.equal(perf.transitions.length, 1);
    const n = perf.transitions.length;
    env.decks().emit('heartbeat', { epochMs: env.timers.t }, 'B'); // within 200 ms of the last tick: no extra tick
    await flush();
    assert.equal(perf.transitions.length, n);
  });

  test('state broadcasts are throttled to 10 per second', async () => {
    const env = await started();
    const ui = env.ui();
    env.timers.advance(1000);
    const before = ui.states.length;
    for (let i = 0; i < 50; i++) env.decks().emit('state', { pos: i }, 'A');
    const burst = ui.states.length - before;
    assert.ok(burst <= 1, `burst emitted ${burst}`);
    env.timers.advance(100);
    assert.ok(ui.states.length - before <= 2);
  });
});

describe('ytm controller: feedback', () => {
  test('skip records skip feedback with the played seconds and mixes on (no complete for that track)', async () => {
    const env = await started();
    const perf = env.perf();
    perf.decks.A.pos = 20;
    const id = perf.decks.A.track.id;
    const r = await env.app.dispatch('skip');
    await flush();
    assert.equal(r.ok, true);
    const ev = env.taste().events.find((e) => e.type === 'skip');
    assert.deepEqual(ev, { type: 'skip', id, playedSec: 20 });
    perf.decks.A.pos = 290; // the quick transition fires later
    env.timers.advance(250);
    await flush();
    assert.ok(perf.transitions.length >= 1);
    assert.ok(!env.taste().events.some((e) => e.type === 'complete' && e.id === id), 'no complete after a skip');
  });

  test('like is recorded once per track and shows as liked; dislike records and skips', async () => {
    const env = await started();
    const id = env.perf().decks.A.track.id;
    await env.app.dispatch('like');
    const again = await env.app.dispatch('like');
    assert.equal(again.already, true);
    assert.equal(env.taste().events.filter((e) => e.type === 'like').length, 1);
    assert.equal(env.state().liked, true);
    const d = await env.app.dispatch('dislike');
    await flush();
    assert.equal(d.ok, true);
    assert.deepEqual(env.taste().events.filter((e) => e.type === 'dislike').map((e) => e.id), [id]);
    assert.equal(env.state().liked, false);
  });

  test('skip/like with nothing playing is refused in plain words', async () => {
    const env = makeEnv();
    await env.app.init();
    for (const cmd of ['skip', 'like', 'dislike']) {
      const r = await env.app.dispatch(cmd);
      assert.equal(r.ok, false);
      assert.match(r.error, /Nothing is playing/);
    }
  });

  test('resetTaste flushes, removes the stored taste and starts a fresh store the catalog keeps using', async () => {
    const env = await started();
    const catalogTaste = env.catalog().opts.taste;
    const firstStore = env.taste();
    await env.app.dispatch('resetTaste');
    assert.ok(firstStore.flushes >= 1);
    assert.ok(env.storage.removed.includes(TASTE_KEY));
    assert.equal(env.made.tastes.length, 2);
    assert.match(env.state().status, /forgot/);
    await env.app.dispatch('like');
    assert.equal(env.made.tastes[1].events.filter((e) => e.type === 'like').length, 1, 'new store gets feedback');
    catalogTaste.feedback({ type: 'like', track: { id: 'x' } });
    assert.equal(env.made.tastes[1].events.at(-1).id, 'x', 'the catalog reference follows the swap');
  });
});

describe('ytm controller: mood, intensity, source', () => {
  test('setMood while stopped only remembers; while running it replans', async () => {
    const env = makeEnv();
    await env.app.init();
    await env.app.dispatch('setMood', { mood: 'techno' });
    assert.equal(env.state().settings.mood, 'techno');
    assert.equal(env.state().mood.id, 'techno');
    assert.equal((await env.app.dispatch('setMood', { mood: 'nope' })).ok, false);
    assert.equal((await env.app.dispatch('setMood', { mood: 'custom', text: ' ' })).ok, false);
    await env.app.dispatch('openPanel');
    await flush();
    await env.app.dispatch('start', {});
    await flush();
    assert.equal(env.state().mood.id, 'techno', 'Start uses the remembered mood');
    await env.app.dispatch('setMood', { mood: 'chill' });
    await flush();
    assert.equal(env.state().mood.id, 'chill');
    assert.equal(env.state().running, true);
  });

  test('setIntensity clamps, reaches the session and is saved (debounced)', async () => {
    const env = await started();
    await env.app.dispatch('setIntensity', { value: 1.7 });
    assert.equal(env.state().intensity, 1);
    assert.equal((await env.app.dispatch('setIntensity', { value: 'x' })).ok, false);
    env.timers.advance(500);
    assert.equal(JSON.parse(env.storage.get(SETTINGS_KEY)).intensity, 1);
  });

  test('setSource: playlist needs sign-in and an id; refreshes the catalog and saves seeds', async () => {
    const env = makeEnv({ signedIn: false });
    await env.app.init();
    let r = await env.app.dispatch('setSource', { source: { kind: 'playlist', playlistId: 'PLrun', playlistTitle: 'Running Mix' } });
    assert.equal(r.ok, false);
    assert.match(r.error, /Sign in/);
    env.signedIn = true;
    r = await env.app.dispatch('setSource', { source: { kind: 'playlist' } });
    assert.equal(r.ok, false);
    assert.match(r.error, /Choose a playlist/);
    r = await env.app.dispatch('setSource', { source: { kind: 'artists', artists: [] } });
    assert.match(r.error, /at least one artist/);
    await env.app.dispatch('openPanel');
    await flush();
    r = await env.app.dispatch('setSource', { source: { kind: 'playlist', playlistId: 'PLrun', playlistTitle: 'Running Mix', mode: 'stick' } });
    assert.deepEqual(r, { ok: true, changed: true });
    assert.equal(env.catalog().refreshCalls, 1);
    assert.deepEqual(env.taste().seeds.at(-1), { artists: [], playlists: ['PLrun'] });
    const saved = JSON.parse(env.storage.get(SETTINGS_KEY));
    assert.equal(saved.source.kind, 'playlist');
    assert.equal(saved.source.mode, 'stick');
    assert.equal(env.state().source.title, 'Running Mix');
    r = await env.app.dispatch('setSource', { source: { kind: 'playlist', playlistId: 'PLrun', playlistTitle: 'Running Mix', mode: 'stick' } });
    assert.equal(r.changed, false);
    assert.equal(env.catalog().refreshCalls, 1, 'no refresh when nothing changed');
  });

  test('setSource link is validated with parseSourceUrl', async () => {
    const env = makeEnv();
    await env.app.init();
    let r = await env.app.dispatch('setSource', { source: { kind: 'link', link: 'not a link' } });
    assert.equal(r.ok, false);
    r = await env.app.dispatch('setSource', { source: { kind: 'link', link: 'https://music.youtube.com/playlist?list=PLxyz' } });
    assert.equal(r.ok, true);
    assert.equal(env.state().settings.source.playlistId, 'PLxyz');
    assert.equal(env.state().settings.source.kind, 'link');
  });

  test('switching source while mixing keeps the song and only plays tracks from the new source', async () => {
    const env = await started();
    const perf = env.perf();
    const liveBefore = perf.decks.A.track.id;
    const r = await env.app.dispatch('setSource', { source: { kind: 'playlist', playlistId: 'PLrun', playlistTitle: 'Running Mix' } });
    await flush();
    assert.equal(r.ok, true);
    assert.equal(perf.decks.A.track.id, liveBefore, 'current song keeps playing');
    assert.equal(perf.decks.A.playing, true);
    for (let i = 0; i < 40 && !perf.decks.B.track?.id?.startsWith('p'); i++) { env.timers.advance(250); await flush(5); }
    assert.ok(perf.decks.B.track.id.startsWith('p'), `next track from the playlist, got ${perf.decks.B.track?.id}`);
    const preparedAfter = env.catalog().prepareCalls.filter((id) => id.startsWith('m')).length;
    perf.decks.A.pos = 290;
    env.timers.advance(250);
    await flush();
    assert.ok(env.catalog().prepareCalls.filter((id) => id.startsWith('m')).length === preparedAfter, 'old-source tracks are never prepared again');
  });

  test('a failing source refresh is reported', async () => {
    const env = makeEnv();
    await env.app.init();
    await env.app.dispatch('openPanel');
    await flush();
    env.catalog().failRefresh = new Error('playlist not found');
    const r = await env.app.dispatch('setSource', { source: { kind: 'link', link: 'https://x?list=PLnope' } });
    assert.equal(r.ok, false);
    assert.match(env.state().status, /playlist not found/);
  });

  test('loadLibrary fills the dropdown; AUTH errors become a sign-in hint; setTab music loads it', async () => {
    const env = makeEnv();
    await env.app.init();
    await env.app.dispatch('setTab', { tab: 'music' });
    await flush();
    assert.deepEqual(env.state().library.items.map((p) => p.id), ['PLrun']);
    assert.equal(env.state().library.loaded, true);
    assert.equal(env.state().tab, 'music');
    assert.equal((await env.app.dispatch('setTab', { tab: 'x' })).ok, false);

    const env2 = makeEnv({ libraryError: Object.assign(new Error('401'), { code: 'AUTH' }) });
    await env2.app.init();
    const r = await env2.app.dispatch('loadLibrary');
    assert.equal(r.ok, false);
    assert.equal(env2.state().library.error, 'Sign in to YouTube Music to use your playlists.');

    const env3 = makeEnv({ signedIn: false });
    await env3.app.init();
    assert.equal((await env3.app.dispatch('loadLibrary')).ok, false);
  });
});

describe('ytm controller: sound', () => {
  test('EQ, bass boost, effects and volume are clamped, applied to the performer and saved', async () => {
    const env = await started();
    const perf = env.perf();
    await env.app.dispatch('setEq', { bass: 30, mid: -3 });
    let s = env.state().sound;
    assert.equal(s.eq.bass, 12);
    assert.equal(s.eq.mid, -3);
    assert.equal(s.eq.treble, 0);
    assert.equal(perf.sounds.at(-1).eq.bass, 12);
    await env.app.dispatch('setBassBoost', { enabled: true, amount: 0.9 });
    assert.equal(env.state().sound.bassBoost.enabled, true);
    assert.equal(env.state().sound.bassBoost.amount, 0.9);
    await env.app.dispatch('setFx', { name: 'reverb', enabled: true, amount: 0.4 });
    assert.deepEqual(env.state().sound.fx.reverb, { enabled: true, amount: 0.4 });
    const bad = await env.app.dispatch('setFx', { name: 'flanger', enabled: true });
    assert.equal(bad.ok, false);
    await env.app.dispatch('setVolume', { value: 0.3 });
    assert.equal(perf.volumes.at(-1), 0.3);
    assert.equal(env.state().sound.volume, 0.3);
    assert.equal((await env.app.dispatch('setVolume', { value: 'loud' })).ok, false);
    env.timers.advance(500);
    s = JSON.parse(env.storage.get(SETTINGS_KEY)).sound;
    assert.equal(s.eq.bass, 12);
    assert.equal(s.volume, 0.3);
    assert.equal(s.fx.reverb.enabled, true);
  });

  test('sound changes before the decks exist are kept and applied when they load', async () => {
    const env = makeEnv();
    await env.app.init();
    await env.app.dispatch('setEq', { treble: 5 });
    await env.app.dispatch('openPanel');
    await flush();
    assert.equal(env.perf().sounds.at(-1).eq.treble, 5);
  });
});

describe('ytm controller: dispose', () => {
  test('dispose stops timers, the session and the UI', async () => {
    const env = await started();
    env.app.dispose();
    assert.equal(env.ui().destroyed, true);
    assert.equal(env.timers.jobs.size, 0);
    assert.equal(env.decks().disposed, true);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Local AI planner (docs/FREE-AI.md section 4)

const AI_SPEC = {
  label: 'Warehouse at dawn',
  segments: [
    { share: 0.5, genres: ['deep house'], energyStart: 0.4, energyEnd: 0.6, bpmMin: 118, bpmMax: 123 },
    { share: 0.5, genres: ['melodic techno'], energyStart: 0.6, energyEnd: 0.85, bpmMin: 122, bpmMax: 126 },
  ],
  familiarity: 0.5,
  searchQueries: ['Bicep Glue', 'Tale Of Us'],
};

class LlmStorage extends FakeStorage {
  llmCalls = [];
  replies = {
    detect: { ok: true, status: { ollama: { running: true, url: 'http://127.0.0.1:11434', models: [{ id: 'qwen3:8b', label: 'qwen3:8b (8.2B)' }] }, lmstudio: { running: false, url: 'http://127.0.0.1:1234', models: [], error: 'not running' } }, selected: { backend: 'ollama', model: 'qwen3:8b' } },
    plan: { ok: true, raw: AI_SPEC, backend: 'ollama', model: 'qwen3:8b', ms: 4200 },
    'open-setup': { ok: true },
  };
  async llm(msg) { this.llmCalls.push(msg); return this.replies[msg.op]; }
}

describe('ytm controller: local AI planner', () => {
  test('settings.ai defaults to auto and is exposed in state; opening the panel detects local AI', async () => {
    const storage = new LlmStorage();
    const env = makeEnv({ storage });
    await env.app.init();
    assert.deepEqual(env.app._internals().settings.ai, { provider: 'auto', backend: 'auto', model: null });
    assert.equal(env.state().ai.provider, 'auto');
    await env.app.dispatch('openPanel');
    await flush();
    assert.deepEqual(storage.llmCalls[0], { op: 'detect', refresh: false });
    const ai = env.state().ai;
    assert.equal(ai.permission, true);
    assert.equal(ai.status.ollama.running, true);
    assert.deepEqual(ai.selected, { backend: 'ollama', model: 'qwen3:8b' });
  });

  test('a described vibe is planned by the local model; a preset is not', async () => {
    const storage = new LlmStorage();
    const env = await started({ storage }, { mood: 'custom', text: 'warehouse at dawn' });
    const plans = storage.llmCalls.filter((m) => m.op === 'plan');
    assert.equal(plans.length, 1);
    assert.equal(plans[0].text, 'warehouse at dawn');
    assert.equal(env.app._internals().engine.session.journey.label, 'Warehouse at dawn');
    assert.equal(env.state().ai.last.ok, true);
    assert.equal(env.state().ai.planning, false, 'planning status cleared');

    const s2 = new LlmStorage();
    const env2 = await started({ storage: s2 }, { mood: 'techno' });
    assert.equal(s2.llmCalls.filter((m) => m.op === 'plan').length, 0, 'presets stay instant in auto');
    assert.ok(env2.app._internals().engine.session.running);
  });

  test('a failing or invalid local reply falls back to the built-in planner', async () => {
    const storage = new LlmStorage();
    storage.replies.plan = { ok: true, raw: { label: 'broken', segments: 'nope' }, backend: 'ollama', model: 'qwen3:8b' };
    const env = await started({ storage }, { mood: 'custom', text: 'dark techno' });
    const session = env.app._internals().engine.session;
    assert.ok(session.running, 'still plays');
    assert.notEqual(session.journey.label, 'broken');
    assert.equal(env.state().ai.last.ok, false);
    assert.equal(env.state().ai.last.code, 'invalid');
  });

  test('setAi validates and persists; builtin never asks the model; works without a bridge (memory storage)', async () => {
    const storage = new LlmStorage();
    const env = makeEnv({ storage });
    await env.app.init();
    assert.equal((await env.app.dispatch('setAi', { provider: 'builtin' })).ok, true);
    assert.equal(JSON.parse(storage.get(SETTINGS_KEY)).ai.provider, 'builtin');
    const bad = await env.app.dispatch('setAi', { provider: 'claude' });
    assert.equal(bad.ok, false);
    await env.app.dispatch('setAi', { backend: 'ollama', model: 'llama3.1:8b' });
    assert.deepEqual(env.app._internals().settings.ai, { provider: 'builtin', backend: 'ollama', model: 'llama3.1:8b' });
    await env.app.dispatch('openPanel');
    await env.app.dispatch('start', { mood: 'custom', text: 'anything' });
    await flush();
    assert.equal(storage.llmCalls.filter((m) => m.op === 'plan').length, 0);

    const noBridge = makeEnv({ storage: new FakeStorage({ fail: true }) });
    await noBridge.app.init();
    await noBridge.app.dispatch('setAi', { provider: 'local' });
    const t = await noBridge.app.dispatch('testAi', {});
    assert.equal(t.test.ok, false);
    assert.equal(t.test.code, 'no-bridge');
  });

  test('testAi reports the plan; detectAi refreshes; no permission shows Allow; openAiSetup asks the background', async () => {
    const storage = new LlmStorage();
    const env = makeEnv({ storage });
    await env.app.init();
    const r = await env.app.dispatch('testAi', {});
    assert.equal(r.ok, true);
    assert.deepEqual({ ...env.state().ai.test, ms: 0 }, { ok: true, label: 'Warehouse at dawn', segments: 2, backend: 'ollama', model: 'qwen3:8b', ms: 0 });
    assert.equal(env.state().ai.testing, false);

    storage.replies.detect = { ok: false, code: 'no-permission', error: 'x' };
    await env.app.dispatch('detectAi', {});
    assert.deepEqual(storage.llmCalls.at(-1), { op: 'detect', refresh: true });
    assert.equal(env.state().ai.permission, false);
    assert.match(env.state().ai.error, /Use free AI/);

    await env.app.dispatch('openAiSetup', {});
    assert.deepEqual(storage.llmCalls.at(-1), { op: 'open-setup' });
    storage.replies['open-setup'] = { ok: false, code: 'no-background' };
    assert.equal((await env.app.dispatch('openAiSetup', {})).ok, false);
  });
});

// ---------------------------------------------------------------------------------------------------------
// "Use free AI": one button → permission → detect → select + test, or the desktop app's one-click setup + re-checks

describe('ytm controller: Use free AI', () => {
  const NONE = { ollama: { running: false, url: 'http://127.0.0.1:11434', models: [], error: 'not running' }, lmstudio: { running: false, url: 'http://127.0.0.1:1234', models: [], error: 'not running' } };
  const BLOCKED = { ollama: { running: false, url: 'http://127.0.0.1:11434', models: [], error: 'forbidden (403)' }, lmstudio: NONE.lmstudio };
  const detects = (storage) => storage.llmCalls.filter((m) => m.op === 'detect').length;
  const opens = (storage) => storage.llmCalls.filter((m) => m.op === 'open-setup').length;
  const plans = (storage) => storage.llmCalls.filter((m) => m.op === 'plan').length;
  async function ready(storage) {
    const env = makeEnv({ storage });
    await env.app.init();
    await env.app.dispatch('openPanel');
    await flush();
    return env;
  }

  test('allowed + model there: one click selects it (Built-in → Auto, Automatic model) and runs a quick test', async () => {
    const storage = new LlmStorage();
    const env = makeEnv({ storage });
    await env.app.init();
    await env.app.dispatch('setAi', { provider: 'builtin', backend: 'ollama', model: 'gone:7b' });
    await env.app.dispatch('openPanel');
    await flush();
    const r = await env.app.dispatch('useFreeAi', {});
    assert.equal(r.ok, true);
    assert.equal(r.phase, 'ready');
    assert.deepEqual(env.app._internals().settings.ai, { provider: 'auto', backend: 'auto', model: null });
    assert.equal(JSON.parse(storage.get(SETTINGS_KEY)).ai.provider, 'auto', 'saved');
    assert.equal(plans(storage), 1, 'one quick test plan');
    const ai = env.state().ai;
    assert.equal(ai.setup, 'ready');
    assert.equal(ai.test.ok, true);
    assert.deepEqual(ai.selected, { backend: 'ollama', model: 'qwen3:8b' });
    assert.equal(opens(storage), 0, 'no permission page when already allowed');
    const before = detects(storage);
    env.timers.advance(60_000);
    await flush();
    assert.equal(detects(storage), before, 'no polling once ready');
  });

  test('no permission: opens the "Allow free AI" page once, re-checks every few seconds, continues by itself when granted', async () => {
    const storage = new LlmStorage();
    const granted = storage.replies.detect;
    storage.replies.detect = { ok: false, code: 'no-permission', error: 'x' };
    const env = await ready(storage);
    const r = await env.app.dispatch('useFreeAi', {});
    assert.equal(r.phase, 'permission');
    assert.equal(opens(storage), 1);
    assert.equal(env.state().ai.setup, 'permission');
    assert.equal(env.state().ai.openFailed, false);
    const n = detects(storage);
    env.timers.advance(AI_SETUP_POLL_MS);
    await flush();
    assert.equal(detects(storage), n + 1, 're-checked');
    assert.deepEqual(storage.llmCalls.filter((m) => m.op === 'detect').at(-1), { op: 'detect', refresh: true });
    assert.equal(opens(storage), 1, 'the page is not opened again by the re-checks');
    storage.replies.detect = granted; // the user pressed Allow free AI in the other tab
    env.timers.advance(AI_SETUP_POLL_MS);
    await flush();
    assert.equal(env.state().ai.setup, 'ready');
    assert.equal(env.state().ai.permission, true);
    assert.equal(plans(storage), 1);
  });

  test('a failing permission page is reported', async () => {
    const storage = new LlmStorage();
    storage.replies.detect = { ok: false, code: 'no-permission', error: 'x' };
    storage.replies['open-setup'] = { ok: false, code: 'no-background' };
    const env = await ready(storage);
    await env.app.dispatch('useFreeAi', {});
    assert.equal(env.state().ai.setup, 'permission');
    assert.equal(env.state().ai.openFailed, true);
  });

  test('nothing installed: install phase with the app link info; polls only while the panel is open; ready when the model appears', async () => {
    const storage = new LlmStorage();
    const withModel = storage.replies.detect;
    storage.replies.detect = { ok: true, status: NONE, selected: null, sonara: { running: true } };
    const env = await ready(storage);
    const r = await env.app.dispatch('useFreeAi', {});
    assert.equal(r.phase, 'install');
    assert.deepEqual(env.state().ai.sonara, { running: true });
    let n = detects(storage);
    for (let i = 0; i < 3; i++) {
      env.timers.advance(AI_SETUP_POLL_MS);
      await flush();
    }
    assert.equal(detects(storage), n + 3, 'every few seconds');

    await env.app.dispatch('closePanel');
    n = detects(storage);
    env.timers.advance(AI_SETUP_POLL_MS * 5);
    await flush();
    assert.equal(detects(storage), n, 'no checks while the panel is closed');

    storage.replies.detect = withModel; // the desktop app's "Set up free AI" finished
    await env.app.dispatch('openPanel');
    await flush();
    assert.equal(detects(storage), n + 1, 'checked again right away on open');
    assert.equal(env.state().ai.setup, 'ready');
    assert.equal(plans(storage), 1);
  });

  test('Ollama 403 → forbidden phase (and keeps checking); switching to Built-in cancels; dispose stops the timer', async () => {
    const storage = new LlmStorage();
    storage.replies.detect = { ok: true, status: BLOCKED, selected: null, sonara: { running: false } };
    const env = await ready(storage);
    assert.equal((await env.app.dispatch('useFreeAi', {})).phase, 'forbidden');
    const n = detects(storage);
    env.timers.advance(AI_SETUP_POLL_MS);
    await flush();
    assert.equal(detects(storage), n + 1);
    await env.app.dispatch('setAi', { provider: 'builtin' });
    assert.equal(env.state().ai.setup, null);
    env.timers.advance(AI_SETUP_POLL_MS * 3);
    await flush();
    assert.equal(detects(storage), n + 1, 'cancelled');

    const again = await ready(new LlmStorage());
    again.storage.replies.detect = { ok: true, status: NONE, selected: null };
    await again.app.dispatch('useFreeAi', {});
    const m = detects(again.storage);
    again.app.dispose();
    again.timers.advance(AI_SETUP_POLL_MS * 3);
    await flush();
    assert.equal(detects(again.storage), m);
  });

  test('a model whose test fails ends in "failed" with the reason; a second click while busy does not start another round', async () => {
    const storage = new LlmStorage();
    storage.replies.plan = { ok: false, code: 'timeout', backend: 'ollama', model: 'qwen3:8b', error: 'slow' };
    const env = await ready(storage);
    const p1 = env.app.dispatch('useFreeAi', {});
    const p2 = env.app.dispatch('useFreeAi', {});
    await Promise.all([p1, p2]);
    assert.equal(plans(storage), 1);
    assert.equal(env.state().ai.setup, 'failed');
    assert.equal(env.state().ai.test.code, 'timeout');
  });
});

// ---------------------------------------------------------------------------------------------------------
// Taste learning in the extension: Never play, Undo / Play again, the opt-in YouTube Music like, Listening ahead

describe('ytm controller: never play and taste options', () => {
  const realTaste = (env) => (o) => createTasteStore({ ...o, timers: { setTimeout: env.timers.setTimeout, clearTimeout: env.timers.clearTimeout }, now: env.timers.now });

  test('ban records "ban", skips the track and offers Undo; unban lifts it', async () => {
    const env = await started();
    const id = env.perf().decks.A.track.id;
    const r = await env.app.dispatch('ban');
    await flush();
    assert.equal(r.ok, true);
    assert.deepEqual(env.taste().events.filter((e) => e.type === 'ban').map((e) => e.id), [id]);
    assert.deepEqual(env.state().taste.lastBanned, { id, title: `Song ${id}` });
    assert.match(env.state().status, /won't play again/);
    assert.equal(env.state().liked, false);
    const u = await env.app.dispatch('unban');
    assert.equal(u.ok, true);
    assert.deepEqual(env.taste().events.filter((e) => e.type === 'unban').map((e) => e.id), [id]);
    assert.equal(env.state().taste.lastBanned, null);
    const again = await env.app.dispatch('unban');
    assert.equal(again.ok, false);
    assert.match(again.error, /Nothing to undo/);
  });

  test('banned and disliked tracks are never picked again; "Play again" from the list brings a track back', async () => {
    // The store is built in init(), after makeEnv returned, so the factory can read env2's fake timers.
    const env2 = makeEnv({ tasteFactory: (o) => realTaste(env2)(o) });
    await env2.app.init();
    await env2.app.dispatch('openPanel');
    await flush();
    await env2.app.dispatch('start', { mood: 'house' });
    await flush();
    const live = env2.perf().decks.A.track;
    await env2.app.dispatch('ban');
    await flush();
    const st = env2.state();
    assert.deepEqual(st.taste.banned.map((b) => b.id), [live.id]);
    assert.equal(st.taste.banned[0].title, live.title);
    assert.deepEqual(st.taste.counts, { liked: 0, disliked: 0, banned: 1 });
    const catalog = env2.app._internals().engine.catalog;
    const ids = (await catalog.discover({}, { exclude: new Set(), limit: 40 })).map((t) => t.id);
    assert.ok(!ids.includes(live.id), 'the banned track is filtered out of discovery');
    // Play again by id (from the Music tab list).
    await env2.app.dispatch('unban', { id: live.id });
    assert.deepEqual(env2.state().taste.banned, []);
    const back = (await catalog.discover({}, { exclude: new Set(), limit: 40 })).map((t) => t.id);
    assert.ok(back.includes(live.id));
    // Taste persisted in extension storage (explicit signals are saved within 250 ms).
    env2.timers.advance(300);
    assert.ok(env2.storage.get(TASTE_KEY), 'taste written to extension storage');
    // Dislike: also filtered out, and it stays out.
    const now = env2.app._internals().liveTrack;
    await env2.app.dispatch('dislike');
    await flush();
    const after = (await catalog.discover({}, { exclude: new Set(), limit: 40 })).map((t) => t.id);
    assert.ok(!after.includes(now.id), 'the disliked track is filtered out of discovery');
    assert.equal(env2.state().taste.counts.disliked, 1);
  });

  test('pressing Dislike / Never play again on a track that is still live changes the artist only once', async () => {
    const env2 = makeEnv({ tasteFactory: (o) => realTaste(env2)(o) });
    await env2.app.init();
    await env2.app.dispatch('openPanel');
    await flush();
    await env2.app.dispatch('start', { mood: 'house' });
    await flush();
    const session = env2.app._internals().engine.session;
    session.skip = async () => false; // 'Already mixing into the next track': the track stays live
    const live = env2.app._internals().liveTrack;
    const key = live.artists[0].name.toLowerCase();
    for (let i = 0; i < 3; i++) assert.equal((await env2.app.dispatch('dislike')).ok, true);
    const store = env2.made.tastes.at(-1);
    assert.equal(store.get().artists[key].w, -0.6);
    for (let i = 0; i < 5; i++) assert.equal((await env2.app.dispatch('ban')).ok, true);
    assert.equal(store.get().artists[key].w, -0.9, 'one ban on top of one dislike');
    assert.ok(store.get().artists[key].w > -1.5, 'the artist is not excluded');
    assert.equal(env2.app._internals().liveTrack.id, live.id);
  });

  test('a failed YouTube Music like can be retried with Like; turning the option on later also sends it', async () => {
    let fail = true;
    const liked = [];
    const env = makeEnv({ apiExtra: { likeSong: async (id) => { if (fail) throw new Error('HTTP 503'); liked.push(id); return { ok: true }; } } });
    await env.app.init();
    await env.app.dispatch('openPanel');
    await flush();
    env.catalog().pools.mood = Array.from({ length: 12 }, (_, i) => makeTrack(`vid${String(i).padStart(8, '0')}`));
    await env.app.dispatch('setTasteOptions', { likeOnYtm: true });
    await env.app.dispatch('start', { mood: 'house' });
    await flush();
    const vid = env.app._internals().liveTrack.videoId;
    await env.app.dispatch('like');
    assert.match(env.state().status, /did not take the like/);
    fail = false;
    const retry = await env.app.dispatch('like');
    assert.equal(retry.already, true);
    assert.deepEqual(liked, [vid], 'the second press sends the like again');
    assert.match(env.state().status, /on YouTube Music/);
    assert.equal(env.taste().events.filter((e) => e.type === 'like').length, 1, 'SONARA counts the like once');
    await env.app.dispatch('like');
    assert.deepEqual(liked, [vid], 'once it went through, nothing more is sent');

    // Liked with the option off, then the option turned on: Like sends it now.
    await env.app.dispatch('setTasteOptions', { likeOnYtm: false });
    await env.app.dispatch('skip');
    await flush();
    env.timers.advance(250);
    await flush();
    const next = env.app._internals().liveTrack;
    assert.notEqual(next.videoId, vid);
    await env.app.dispatch('like');
    assert.deepEqual(liked, [vid]);
    await env.app.dispatch('setTasteOptions', { likeOnYtm: true });
    await env.app.dispatch('like');
    assert.deepEqual(liked, [vid, next.videoId]);
  });

  test('"Also like it on YouTube Music" is off by default, saved when turned on, and only then calls the like endpoint', async () => {
    const liked = [];
    const env = makeEnv({ apiExtra: { likeSong: async (id) => { liked.push(id); return { ok: true }; } } });
    await env.app.init();
    assert.equal(env.state().taste.likeOnYtm, false);
    await env.app.dispatch('openPanel');
    await flush();
    env.catalog().pools.mood = Array.from({ length: 12 }, (_, i) => makeTrack(`vid${String(i).padStart(8, '0')}`));
    await env.app.dispatch('start', { mood: 'house' });
    await flush();
    const vid = env.perf().decks.A.track.videoId;
    assert.equal(vid.length, 11);
    await env.app.dispatch('like');
    assert.deepEqual(liked, [], 'off: SONARA-only like');
    await env.app.dispatch('setTasteOptions', { likeOnYtm: true });
    assert.equal(JSON.parse(env.storage.get(SETTINGS_KEY)).taste.likeOnYtm, true);
    assert.equal(env.state().taste.likeOnYtm, true);
    await env.app.dispatch('skip');
    await flush();
    env.timers.advance(250);
    await flush();
    const now = env.app._internals().liveTrack;
    assert.notEqual(now.id, vid);
    await env.app.dispatch('like');
    assert.deepEqual(liked, [now.videoId]);
    assert.match(env.state().status, /on YouTube Music/);
    // Never for implicit signals (skips, full plays) and never when signed out.
    env.signedIn = false;
    await env.app.dispatch('skip');
    await flush();
    env.timers.advance(250);
    await flush();
    await env.app.dispatch('like');
    assert.equal(liked.length, 1);
    assert.match(env.state().status, /sign in/i);
    await env.app.dispatch('setTasteOptions', { likeOnYtm: false });
    assert.equal(JSON.parse(env.storage.get(SETTINGS_KEY)).taste.likeOnYtm, false);
  });

  test('a failing YouTube Music like keeps the SONARA like and says so', async () => {
    const env = makeEnv({ apiExtra: { likeSong: async () => { throw new Error('HTTP 403'); } } });
    await env.app.init();
    await env.app.dispatch('openPanel');
    await flush();
    env.catalog().pools.mood = Array.from({ length: 12 }, (_, i) => makeTrack(`vid${String(i).padStart(8, '0')}`));
    await env.app.dispatch('setTasteOptions', { likeOnYtm: true });
    await env.app.dispatch('start', { mood: 'house' });
    await flush();
    const r = await env.app.dispatch('like');
    assert.equal(r.ok, true);
    assert.equal(env.state().liked, true);
    assert.equal(env.taste().events.filter((e) => e.type === 'like').length, 1);
    assert.match(env.state().status, /did not take the like \(HTTP 403\)/);
    assert.equal(env.state().statusLevel, 'error');
  });
});

describe('ytm controller: listening ahead', () => {
  test('idle → ready with the measured BPM and key; estimated; live pre-listen progress and the analysing phase', async () => {
    const idle = makeEnv();
    await idle.app.init();
    assert.deepEqual(idle.state().ahead, { phase: 'idle' });

    const env = await started();
    const a = env.state().ahead;
    assert.equal(a.phase, 'ready', JSON.stringify(a));
    assert.equal(a.bpm, 124);
    assert.equal(a.key, '8A');
    const { deckTracks, live } = env.app._internals();
    const nextDeck = live === 'A' ? 'B' : 'A';
    deckTracks[nextDeck].estimated = true;
    assert.equal(env.state().ahead.phase, 'estimated');
    deckTracks[nextDeck].estimated = false;

    // A pre-listen of another candidate in flight: progress from the decks, then the analysing phase.
    const raw = env.made.prelisteners.at(-1);
    let release;
    raw.analyze = () => new Promise((r) => { release = r; });
    const job = env.app._internals().engine.prelistener.analyze(makeTrack('zz'), {});
    env.decks().emit('prelisten-progress', { fraction: 0.42 }, nextDeck);
    let s = env.state().ahead;
    assert.deepEqual({ phase: s.phase, fraction: s.fraction, title: s.title }, { phase: 'listening', fraction: 0.42, title: 'Song zz' });
    raw.o.onState({ deck: nextDeck, phase: 'analysing' });
    s = env.state().ahead;
    assert.equal(s.phase, 'analysing');
    release(null);
    await job;
    assert.equal(env.state().ahead.phase, 'ready');
  });
});
describe('ytm controller: language (English default, Hungarian, remembered)', () => {
  test('auto follows the page navigator (hu-HU → Hungarian); English otherwise', async () => {
    try {
      const env = makeEnv();
      env.win.navigator = { language: 'hu-HU', languages: ['hu-HU', 'en'] };
      await env.app.init();
      assert.equal(getLang(), 'hu');
      const s = env.state();
      assert.equal(s.lang, 'hu');
      assert.equal(s.langPref, 'auto');
      assert.equal(localizeStatus(s.status), 'Kész', 'engine status lines are translated by the panel');
      const en = makeEnv();
      en.win.navigator = { language: 'en-GB' };
      await en.app.init();
      assert.equal(en.state().lang, 'en');
      assert.equal(localizeStatus(en.state().status), 'Ready');
    } finally { setLang('en'); }
  });

  test('setLang switches, is saved in settings.ui.lang, survives setTab and a reload; bad values are refused', async () => {
    try {
      const storage = new FakeStorage();
      const env = makeEnv({ storage });
      await env.app.init();
      assert.equal(env.state().lang, 'en');
      const r = await env.app.dispatch('setLang', { lang: 'hu' });
      assert.deepEqual(r, { ok: true, lang: 'hu' });
      assert.equal(env.state().lang, 'hu');
      assert.equal(env.state().langPref, 'hu');
      assert.equal(JSON.parse(storage.get(SETTINGS_KEY)).ui.lang, 'hu');
      await env.app.dispatch('setTab', { tab: 'music' });
      env.timers.advance?.(1000);
      await flush();
      assert.equal(JSON.parse(storage.get(SETTINGS_KEY)).ui.lang, 'hu', 'the tab save keeps the language');
      const bad = await env.app.dispatch('setLang', { lang: 'de' });
      assert.equal(bad.ok, false);
      assert.match(bad.error, /Ismeretlen nyelv/);
      assert.equal(env.state().lang, 'hu');

      setLang('en');
      const again = makeEnv({ storage });
      again.win.navigator = { language: 'en-US' };
      await again.app.init();
      assert.equal(again.state().lang, 'hu', 'a picked language beats the browser language');
      await again.app.dispatch('setLang', { lang: 'auto' });
      assert.equal(again.state().lang, 'en', 'auto follows the browser again');
      assert.equal(again.state().langPref, 'auto');
    } finally { setLang('en'); }
  });

  test('notices and errors come out in the current language', async () => {
    try {
      const env = await started();
      await env.app.dispatch('setLang', { lang: 'hu' });
      const r = await env.app.dispatch('setMood', { mood: 'custom', text: '' });
      assert.equal(r.ok, false);
      assert.equal(r.error, 'Előbb írd le a hangulatot');
      await env.app.dispatch('skip');
      await env.app.dispatch('like');
      assert.match(env.state().status, /^Értem: több ilyet, mint „/);
    } finally { setLang('en'); }
  });
});
