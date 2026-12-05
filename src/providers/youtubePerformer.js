// Performer for YouTube mode: two embedded IFrame players (the only playback YouTube's Terms allow).
// The audio is cross-origin, so volume and timing are the only controls: transitions run the plan's `gain`
// events as 20 Hz volume automation plus its `play`/`stop` actions; EQ/filter/FX params are ignored.

import { unplayable, createListeners } from './common.js';

export const YT_API_URL = 'https://www.youtube.com/iframe_api';
const PLAYER_STATE = { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };
const YT_ERRORS = {
  2: 'invalid video id',
  5: 'the HTML5 player failed',
  100: 'video not found or private',
  101: 'the owner does not allow embedding',
  150: 'the owner does not allow embedding',
};
const TICK_MS = 50; // 20 Hz volume automation
const API_RETRY_AFTER_MS = 30_000; // after the API failed to load, fail fast for a while instead of waiting again
const MIN_EXP = 1e-3;
const DECKS = ['A', 'B'];

const apiLoads = new WeakMap(); // window → { promise, failedAt, error }

/**
 * Load the IFrame Player API once per window. Rejects (code 'YT_API_UNAVAILABLE') when the script is blocked,
 * offline, or never calls `onYouTubeIframeAPIReady` within `timeoutMs`.
 */
export function loadIframeApi({ window: win, document: doc, timers = globalThis, timeoutMs = 15000, now = Date.now }) {
  if (win.YT?.Player) return Promise.resolve(win.YT);
  const entry = apiLoads.get(win);
  if (entry?.promise) return entry.promise;
  if (entry?.error && now() - entry.failedAt < API_RETRY_AFTER_MS) return Promise.reject(entry.error);

  const promise = new Promise((resolve, reject) => {
    const previous = win.onYouTubeIframeAPIReady;
    const script = doc.createElement('script');
    let settled = false;
    const settle = (fn) => {
      if (settled) return;
      settled = true;
      timers.clearTimeout(timer);
      fn();
    };
    const fail = (message) =>
      settle(() => {
        win.onYouTubeIframeAPIReady = previous;
        script.remove?.();
        // setup: the player is missing, not the video (DJSession holds and retries instead of skipping tracks).
        const error = Object.assign(new Error(message), { code: 'YT_API_UNAVAILABLE', setup: true });
        apiLoads.set(win, { promise: null, error, failedAt: now() });
        reject(error);
      });
    const timer = timers.setTimeout(
      () => fail(`The YouTube player didn't load within ${Math.round(timeoutMs / 1000)} s. Check the internet connection or content blockers.`),
      timeoutMs,
    );
    win.onYouTubeIframeAPIReady = () => {
      if (typeof previous === 'function') {
        try {
          previous();
        } catch {
          /* someone else's handler */
        }
      }
      if (!win.YT?.Player) return fail('The YouTube player API loaded without a Player.');
      settle(() => resolve(win.YT));
    };
    script.src = YT_API_URL;
    script.async = true;
    script.onerror = () => fail('The YouTube player API could not be downloaded (blocked or offline).');
    (doc.head || doc.body || doc.documentElement).appendChild(script);
  });
  apiLoads.set(win, { promise });
  return promise;
}

/**
 * Gain lane: evaluates a deck's `gain` events like an AudioParam would, except that linear ramps are
 * interpolated in the *power* domain (g² linear). For a fade-out paired with a fade-in, g_out² + g_in² stays
 * constant: an equal-power crossfade with no loudness dip in the middle.
 */
export function createGainLane(events, initial = 1) {
  const lane = events
    .filter((e) => e && e.param === 'gain' && Number.isFinite(e.t) && Number.isFinite(e.value))
    .map((e) => ({ t: Math.max(0, e.t), value: clamp01(e.value), ramp: e.ramp }))
    .sort((a, b) => a.t - b.t);
  const end = lane.length ? lane[lane.length - 1].t : 0;

  function valueAt(t) {
    let prevT = 0;
    let prevV = clamp01(initial);
    for (const ev of lane) {
      if (t < ev.t) {
        const span = ev.t - prevT;
        const x = span > 0 ? Math.max(0, (t - prevT) / span) : 1;
        if (ev.ramp === 'linear') return Math.sqrt(prevV * prevV + (ev.value * ev.value - prevV * prevV) * x);
        if (ev.ramp === 'exp') {
          const a = Math.max(MIN_EXP, prevV);
          const b = Math.max(MIN_EXP, ev.value);
          const v = a * Math.pow(b / a, x);
          return v <= MIN_EXP ? 0 : v;
        }
        return prevV; // 'set' holds the previous value until its time
      }
      prevT = ev.t;
      prevV = ev.value;
    }
    return prevV;
  }

  return { valueAt, end, empty: lane.length === 0 };
}

/**
 * @param {{
 *   container: HTMLElement,           // where the two player iframes live (the YouTube dock, visible while a set plays)
 *   window?, document?, timers?, now?: () => ms,
 *   apiTimeoutMs?: number, loadTimeoutMs?: number, playerSize?: { width, height },
 *   log?: (level, message) => void,
 * }} deps
 */
export function createYouTubePerformer({
  container,
  window: win = globalThis.window,
  document: doc = globalThis.document,
  timers = globalThis,
  now = () => globalThis.performance?.now?.() ?? Date.now(),
  apiTimeoutMs = 15000,
  loadTimeoutMs = 15000,
  playerSize = { width: 384, height: 216 }, // YouTube's minimum is 200x200; the dock (web/ui/ytDock.js) sizes them by CSS
  log = () => {},
} = {}) {
  if (!container) throw new Error('createYouTubePerformer: container element required');
  if (!win || !doc) throw new Error('createYouTubePerformer: window/document required');

  const errorListeners = createListeners();
  const endedListeners = createListeners();
  const decks = Object.fromEntries(DECKS.map((d) => [d, newDeck()]));
  let active = null; // running transition
  let pausedDecks = null;
  let masterVolume = 1;
  let disposed = false;

  function newDeck() {
    return { playerPromise: null, player: null, el: null, track: null, playing: false, gain: 1, pending: null, auto: null, loadSeq: 0 };
  }

  function assertDeck(deck) {
    if (!DECKS.includes(deck)) throw new Error(`Unknown deck "${deck}" (expected A or B)`);
  }

  // ---- players ---------------------------------------------------------------------------------

  function getPlayer(deck) {
    const st = decks[deck];
    if (!st.playerPromise) {
      st.playerPromise = createPlayer(deck).catch((err) => {
        st.playerPromise = null; // allow a later retry
        throw err;
      });
    }
    return st.playerPromise;
  }

  async function createPlayer(deck) {
    const YT = await loadIframeApi({ window: win, document: doc, timers, timeoutMs: apiTimeoutMs });
    const st = decks[deck];
    // The API replaces its target element with an iframe, so keep our own wrapper to remove later.
    const wrapper = doc.createElement('div');
    wrapper.className = 'sonara-yt-deck';
    wrapper.setAttribute?.('data-deck', deck);
    const target = doc.createElement('div');
    wrapper.appendChild(target);
    container.appendChild(wrapper);
    st.el = wrapper;
    return new Promise((resolve, reject) => {
      let player = null;
      const giveUp = (message) => {
        timers.clearTimeout(timer);
        try {
          player?.destroy?.();
        } catch {
          /* half-initialised player */
        }
        wrapper.remove?.();
        if (st.el === wrapper) st.el = null;
        reject(Object.assign(new Error(message), { code: 'YT_API_UNAVAILABLE', setup: true }));
      };
      const timer = timers.setTimeout(() => giveUp('The YouTube player did not start.'), loadTimeoutMs);
      const onReady = (e) => {
        timers.clearTimeout(timer);
        const ready = e?.target || player;
        st.player = ready;
        ready.unMute?.();
        applyVolume(deck);
        resolve(ready);
      };
      try {
        player = new YT.Player(target, {
          width: playerSize.width,
          height: playerSize.height,
          playerVars: { autoplay: 0, controls: 0, disablekb: 1, fs: 0, iv_load_policy: 3, playsinline: 1, rel: 0, origin: win.location?.origin },
          events: {
            onReady,
            onStateChange: (e) => onState(deck, e?.data),
            onError: (e) => onPlayerError(deck, e?.data),
          },
        });
      } catch (err) {
        giveUp(`The YouTube player could not be created: ${err.message}`);
      }
    });
  }

  // ---- volume ------------------------------------------------------------------------------------

  function applyVolume(deck) {
    const st = decks[deck];
    st.player?.setVolume(Math.round(100 * clamp01(st.gain) * masterVolume));
  }

  function setGain(deck, g) {
    decks[deck].gain = clamp01(g);
    applyVolume(deck);
  }

  // ---- player events -------------------------------------------------------------------------------

  function onState(deck, s) {
    const st = decks[deck];
    if (s === PLAYER_STATE.CUED && st.pending) return st.pending.resolve();
    if (s === PLAYER_STATE.ENDED) {
      st.playing = false;
      cancelAuto(deck);
      if (active && active.from === deck) return completeTransition(active); // track ran out mid-fade
      if (st.track) endedListeners.emit(deck);
    }
  }

  function onPlayerError(deck, code) {
    const st = decks[deck];
    const title = st.pending?.track?.title || st.track?.title || 'video';
    const err = unplayable(`YouTube can't play "${title}": ${YT_ERRORS[code] || `error ${code}`}`, undefined, { ytError: code });
    if (st.pending) return st.pending.reject(err);
    if (!st.track) return;
    st.playing = false;
    cancelAuto(deck);
    if (active && active.from === deck) return completeTransition(active);
    if (active && active.to === deck) return abortTransition(active, err); // reported via the rejection
    errorListeners.emit(deck, err);
  }

  // ---- deck control --------------------------------------------------------------------------------

  async function load(deck, track, { cue = 0 } = {}) {
    assertDeck(deck);
    const videoId = track?.videoId || track?.id;
    if (!videoId) throw unplayable('load: track has no video id');
    releaseFromTransition(deck, `Deck ${deck} was reloaded during the transition`);
    const st = decks[deck];
    const seq = (st.loadSeq = (st.loadSeq || 0) + 1);
    const superseded = () => Object.assign(new Error(`An older load on deck ${deck} was superseded`), { code: 'SUPERSEDED' });
    st.pending?.reject(superseded());
    if (st.playing) stopDeck(deck);
    cancelAuto(deck);
    st.track = null;

    let player;
    try {
      player = await getPlayer(deck);
    } catch (err) {
      // The player itself failed (API blocked, offline, never ready): a setup problem, never the track's fault.
      if (err && typeof err === 'object' && err.code !== 'UNPLAYABLE') err.setup = true;
      throw err;
    }
    if (disposed) throw Object.assign(new Error('performer disposed'), { code: 'DISPOSED' });
    if (seq !== st.loadSeq) throw superseded();
    setGain(deck, 1);
    await new Promise((resolve, reject) => {
      const pending = { track, resolve: null, reject: null, timer: null };
      const done = (fn) => (value) => {
        timers.clearTimeout(pending.timer);
        if (st.pending === pending) st.pending = null;
        fn(value);
      };
      pending.resolve = done(resolve);
      pending.reject = done(reject);
      pending.timer = timers.setTimeout(
        () => pending.reject(unplayable(`"${track.title || videoId}" did not load within ${Math.round(loadTimeoutMs / 1000)} s`)),
        loadTimeoutMs,
      );
      st.pending = pending;
      try {
        player.cueVideoById({ videoId, startSeconds: Math.max(0, cue) });
      } catch (err) {
        pending.reject(unplayable(`YouTube rejected "${track.title || videoId}": ${err.message}`, err));
      }
    });
    st.track = track;
  }

  function play(deck) {
    assertDeck(deck);
    const st = decks[deck];
    if (!st.player || !st.track) throw new Error(`Deck ${deck} has no video loaded`);
    if (pausedDecks) resume(); // playing while paused: everything else resumes too
    st.playing = true;
    applyVolume(deck);
    st.player.playVideo();
  }

  function pause() {
    if (pausedDecks) return;
    pausedDecks = DECKS.filter((d) => decks[d].playing);
    for (const d of pausedDecks) decks[d].player.pauseVideo();
    if (active) active.pausedAt = now();
  }

  function resume() {
    if (!pausedDecks) return;
    const list = pausedDecks;
    pausedDecks = null;
    if (active?.pausedAt != null) {
      active.pausedMs += now() - active.pausedAt; // the fade continues where it left off
      active.pausedAt = null;
    }
    for (const d of list) if (decks[d].playing) decks[d].player.playVideo();
  }

  function stopDeck(deck) {
    const st = decks[deck];
    cancelAuto(deck);
    st.playing = false;
    try {
      st.player?.stopVideo();
    } catch (err) {
      log('warn', `stopVideo failed on deck ${deck}: ${err.message}`);
    }
  }

  function stop(deck) {
    if (deck === undefined) return DECKS.forEach((d) => stop(d));
    assertDeck(deck);
    releaseFromTransition(deck, `Deck ${deck} was stopped during the transition`);
    if (pausedDecks) pausedDecks = pausedDecks.filter((d) => d !== deck);
    stopDeck(deck);
    decks[deck].track = null;
  }

  function releaseFromTransition(deck, reason) {
    if (!active) return;
    if (active.from === deck) completeTransition(active);
    else if (active.to === deck) abortTransition(active, Object.assign(new Error(reason), { code: 'ABORTED' }));
  }

  // ---- transitions ---------------------------------------------------------------------------------

  function runTransition(plan, { from, to } = {}) {
    assertDeck(from);
    assertDeck(to);
    if (from === to) return Promise.reject(new Error('runTransition: from and to must be different decks'));
    if (!decks[to].track) return Promise.reject(unplayable(`Deck ${to} has nothing loaded`));
    if (active) completeTransition(active);
    cancelAuto(from);
    cancelAuto(to);

    const events = (plan.events || []).filter((e) => e && Number.isFinite(e.t));
    const actions = events
      .filter((e) => (e.param === 'play' || e.param === 'stop') && (e.deck === 'in' || e.deck === 'out'))
      .sort((a, b) => a.t - b.t);
    if (!actions.some((a) => a.deck === 'in' && a.param === 'play')) actions.unshift({ t: 0, deck: 'in', param: 'play' });
    if (!actions.some((a) => a.deck === 'out' && a.param === 'stop')) {
      actions.push({ t: Math.max(plan.duration || 0, ...events.map((e) => e.t)), deck: 'out', param: 'stop' });
    }

    return new Promise((resolve, reject) => {
      const tr = {
        from,
        to,
        resolve,
        reject,
        actions,
        startedAt: now(),
        pausedMs: 0,
        pausedAt: pausedDecks ? now() : null,
        lanes: {
          out: createGainLane(events.filter((e) => e.deck === 'out'), decks[from].gain),
          in: createGainLane(events.filter((e) => e.deck === 'in'), decks[to].gain),
        },
        interval: null,
        done: false,
      };
      active = tr;
      tr.interval = timers.setInterval(() => tick(tr), TICK_MS);
      tick(tr);
    });
  }

  function elapsed(tr) {
    const pausedNow = tr.pausedAt != null ? now() - tr.pausedAt : 0;
    return (now() - tr.startedAt - tr.pausedMs - pausedNow) / 1000;
  }

  function tick(tr) {
    if (tr.done || tr.pausedAt != null) return;
    const t = elapsed(tr);
    // Actions first, so a stop at time t wins over the volume write for t.
    while (tr.actions.length && tr.actions[0].t <= t) {
      const a = tr.actions.shift();
      const deck = a.deck === 'in' ? tr.to : tr.from;
      if (a.param === 'play') {
        if (!decks[deck].playing) {
          setGain(deck, tr.lanes[a.deck].valueAt(t));
          try {
            play(deck);
          } catch (err) {
            if (deck === tr.to) return abortTransition(tr, unplayable(`Incoming video failed to start: ${err.message}`, err));
          }
        }
      } else if (deck === tr.from) {
        return completeTransition(tr);
      } else {
        stopDeck(deck);
      }
    }
    setGain(tr.from, tr.lanes.out.valueAt(t));
    setGain(tr.to, tr.lanes.in.valueAt(t));
  }

  function endTransition(tr) {
    tr.done = true;
    timers.clearInterval(tr.interval);
    if (active === tr) active = null;
  }

  function completeTransition(tr) {
    if (tr.done) return;
    endTransition(tr);
    setGain(tr.from, tr.lanes.out.valueAt(Infinity));
    setGain(tr.to, tr.lanes.in.valueAt(Infinity)); // the incoming deck ends exactly at the plan's final gain
    stopDeck(tr.from);
    tr.resolve();
  }

  function abortTransition(tr, err) {
    if (tr.done) return;
    endTransition(tr);
    stopDeck(tr.to);
    setGain(tr.from, 1); // keep the outgoing track playing at full volume
    tr.reject(err);
  }

  // ---- automate (volume only) ------------------------------------------------------------------------

  /**
   * fxAutomation events on a YouTube deck: only `gain` can be honoured (no EQ/filters on a cross-origin
   * player); times are relative to `atTrackTime` and follow the video's own clock.
   */
  function automate(deck, events, atTrackTime) {
    assertDeck(deck);
    const st = decks[deck];
    const lane = createGainLane(events || [], st.gain);
    if (lane.empty || !st.track) return;
    cancelAuto(deck);
    st.auto = timers.setInterval(() => {
      if (!st.playing || pausedDecks) return;
      const t = (st.player?.getCurrentTime?.() ?? 0) - atTrackTime;
      if (t < 0) return;
      setGain(deck, lane.valueAt(t));
      if (t > lane.end) cancelAuto(deck);
    }, TICK_MS);
  }

  function cancelAuto(deck) {
    if (decks[deck].auto) timers.clearInterval(decks[deck].auto);
    decks[deck].auto = null;
  }

  // ---- misc ---------------------------------------------------------------------------------------------

  /** Master volume 0..1 (the audio engine can't reach YouTube's players, so the performer applies it). */
  function setVolume(v) {
    masterVolume = clamp01(v);
    DECKS.forEach(applyVolume);
  }

  function dispose() {
    disposed = true;
    if (active) abortTransition(active, Object.assign(new Error('performer disposed'), { code: 'ABORTED' }));
    for (const d of DECKS) {
      const st = decks[d];
      cancelAuto(d);
      st.pending?.reject(Object.assign(new Error('performer disposed'), { code: 'ABORTED' }));
      try {
        st.player?.destroy?.();
      } catch {
        /* already gone */
      }
      st.el?.remove?.();
      Object.assign(st, newDeck());
    }
    errorListeners.clear();
    endedListeners.clear();
  }

  return {
    capabilities: { tempo: false, eq: false, fx: false },
    load,
    play,
    pause,
    resume,
    stop,
    position: (deck) => (assertDeck(deck), decks[deck].player?.getCurrentTime?.() || 0),
    duration: (deck) => (assertDeck(deck), decks[deck].player?.getDuration?.() || decks[deck].track?.duration || 0),
    isPlaying: (deck) => (assertDeck(deck), decks[deck].playing && !pausedDecks),
    runTransition,
    automate,
    onError: (fn) => errorListeners.add(fn),
    onEnded: (fn) => endedListeners.add(fn),
    setVolume,
    track: (deck) => (assertDeck(deck), decks[deck].track),
    isTransitioning: () => !!active,
    dispose,
  };
}

function clamp01(v) {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}
