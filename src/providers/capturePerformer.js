// Performer for YouTube capture mode (CONTRACTS §6): two YouTube Music tabs (deck A/B, controlled through the SONARA
// Capture extension) are captured live and mixed by the audio engine like local decks.
//
// - Audio: each deck tab's capture stream (captureBridge.getDeckStream) is attached to the engine deck
//   (`deck.attachStream(stream)`), so EQ, filters, echo and the master chain work as with local files.
// - Transport, seek and tempo go through the bridge. Tempo matching sets the tab's playbackRate with
//   preservesPitch = true; beat sync nudges that rate from the deck reports (there is no local element to nudge).
// - Positions come from the deck reports (~10/s), extrapolated with the local clock by the bridge.
// - Ads: a deck showing an ad is never transitioned into (the mix waits for the ad to end); when the live deck hits
//   an ad it is ducked and, if the next track is cued on the other deck, onEnded(liveDeck) asks the session to start
//   it now. Ducked decks come back when the ad ends.
// - A capture that ends (tab closed, left YouTube Music, capture stopped) pauses that tab (it would otherwise play
//   straight to the speakers), reports the deck through onError when it was playing, and starts the re-capture flow:
//   the status asks the user to click the SONARA icon on that deck tab.

import { scheduleEvents } from '../audio/automation.js';
import { createBeatLayer } from './beatLayer.js';
import { createSoundDelay } from './soundDelay.js';
import { createRewinder } from './rewind.js';
import { beatPhaseError, phaseCorrectionRate } from '../audio/dsp-curves.js';
import { unplayable, createListeners, isAnalysed, alignedStart, rebaseEvents } from './common.js';

const DECKS = ['A', 'B'];
const DECK_NEUTRAL = { gain: 1, eqLow: 0, eqMid: 0, eqHigh: 0, hpf: 20, lpf: 20000, echo: 0, reverb: 0, loop: 0 };
const MASTER_NEUTRAL = { bassPunch: 0 };
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const LEAD_S = 0.05;
const LISTEN_S = 6;            // how long to listen to the live deck to find its beats (soundDelay.js) …
const LISTEN_EVERY_MS = 12_000; // … and how often
const RESET_GLIDE_S = 0.5;
const DUCK_S = 0.3; // fade a deck that hit an ad out over this
const UNDUCK_S = 1; // and back in after the ad
const SYNC_TOLERANCE = 0.02;
const RATE_EPSILON = 0.0005; // don't send rate changes smaller than this through the extension
const MIN_RATE = 0.5;
const MAX_RATE = 2;

/** Extension error codes that mean "this video can't be played" (rather than "the decks are not usable"). */
const TRACK_ERRORS = new Set(['UNAVAILABLE', 'LOAD_TIMEOUT', 'PLAYBACK_ERROR', 'UNEXPECTED_VIDEO', 'BAD_REQUEST', 'ENDED']);
/** deckError event codes (lower case, from the deck agent / service worker) that break playback of the deck. */
const FATAL_EVENTS = new Set(['unavailable', 'playback_error', 'load_timeout', 'unexpected_video', 'paused_externally', 'deck_lost']);

export const other = (d) => (d === 'A' ? 'B' : 'A');

/** Plain-language instruction for connecting (capturing) a deck tab. */
export function captureMessage(deck) {
  return `Click the SONARA icon on Deck ${deck} (the tab "SONARA Deck ${deck}"), or press Alt+Shift+S there, to connect it.`;
}

/** Plain-language status for an extension error code (null when the code needs no user action). */
export function describeCaptureError(code, deck) {
  switch (code) {
    case 'EXTENSION_NOT_FOUND':
      return 'SONARA Capture extension not detected: install it and reload SONARA.';
    case 'EXTENSION_UNAVAILABLE':
      return 'SONARA Capture was reloaded or removed: reload SONARA.';
    case 'NOT_PAIRED':
      return 'Another SONARA page controls the decks: click the SONARA icon while this page is in front.';
    case 'DECK_NOT_OPEN':
    case 'DECK_CLOSED':
      return 'The deck tabs are closed: click "Open decks".';
    case 'DECK_NOT_READY':
    case 'DECK_DISCONNECTED':
      return deck ? `Deck ${deck} is not responding yet (tab still loading?).` : 'A deck tab is not responding yet (still loading?).';
    case 'NEEDS_GESTURE':
    case 'CAPTURE_TIMEOUT':
    case 'TIMEOUT':
      return deck ? captureMessage(deck) : null;
    case 'AUTOPLAY_BLOCKED':
    case 'autoplay_blocked':
      return `Chrome blocked playback on Deck ${deck}: click play once in the tab "SONARA Deck ${deck}".`;
    default:
      return null;
  }
}

/**
 * @param {{
 *   bridge,                       // createCaptureBridge() result
 *   engine,                       // AudioEngine: decks A/B with attachStream/detachStream/param, context (clock)
 *   timers?: { setTimeout, clearTimeout, setInterval, clearInterval },
 *   loadTimeoutMs?: number,       // per-load budget handed to the extension (it adds time for ads itself)
 *   adWaitMs?: number,            // how long a transition waits for an ad on the incoming deck to end
 *   syncIntervalMs?: number,      // beat-sync update period
 *   glideStepMs?: number,         // tempo glide update period
 *   log?: (level, message) => void,
 * }} deps
 */
export function createCapturePerformer({
  bridge,
  engine,
  timers = globalThis,
  loadTimeoutMs = 20000,
  adWaitMs = 90000,
  syncIntervalMs = 250,
  glideStepMs = 250,
  log = () => {},
}) {
  if (!bridge || typeof bridge.on !== 'function') throw new Error('createCapturePerformer: bridge is required');
  if (!engine?.decks?.A || !engine?.decks?.B) throw new Error('createCapturePerformer: engine with decks A/B required');
  if (!engine.context) throw new Error('createCapturePerformer: engine.context (AudioContext) required');

  const errorListeners = createListeners();
  const endedListeners = createListeners();
  const statusListeners = createListeners();
  const pauseListeners = createListeners();
  const state = Object.fromEntries(DECKS.map((d) => [d, newDeckState()]));
  const statuses = { A: null, B: null, all: null };
  let live = null; // the deck the audience hears (last started, not stopped)
  let active = null; // running transition
  let pendingTransition = null; // transition still in its prelude (ad wait, seek): { from, to, track, cancelled, onCancel }
  let pausedDecks = null;
  let suspended = false; // between pause() and the end of the resume (the audio clock is stopped)
  let disposed = false;

  const now = () => engine.context.currentTime;
  const deckOf = (d) => engine.decks[d];

  // ---- what is heard, not what the tab reports -----------------------------------------------------

  const sound = createSoundDelay({
    position: (d) => bridge.position(d),
    rate: (d) => state[d].rate,
    track: (d) => {
      const st = state[d];
      const measurable = st.playing && !st.ad && !st.ended && !st.prelisten && !pausedDecks && isAnalysed(st.track) && st.track.bpm > 0 && !bridge.isStale(d);
      return measurable ? st.track : null;
    },
    record: (d, seconds) => deckOf(d).record({ seconds }),
    now,
    log,
  });
  // ---- techno style: a drum machine on the beat of the live song (beatLayer.js) ---------------------

  let beats = null;
  /** Finding the beat needs recordings with exact times, so an AudioWorklet, like the loopers (not in the phone app). */
  const canRestyle = () => typeof engine.songBus === 'function' && typeof deckOf('A').record === 'function' && engine.canLoop?.() === true;
  const layer = () => (beats ??= createBeatLayer({
    engine, sound, timers, log,
    rate: (d) => state[d].rate,
    isPlaying: (d) => { const st = state[d]; return st.playing && !st.ad && !st.ended && !pausedDecks && !bridge.isStale(d) && bridge.getState(d)?.playing === true; },
    isMixing: () => active !== null,
    /** Two songs at different speeds (an echo out, a cut): drums would fit only one of them. */
    isClashing: () => active !== null && state[active.to].playing && !active.matched,
  }));

  /** Listen to the live deck now and then; during a mix the beat lock listens to the incoming one. */
  const listenTimer = typeof deckOf('A').record === 'function'
    ? timers.setInterval(() => { if (live && !active && !pendingTransition) sound.listen(live, LISTEN_S); }, LISTEN_EVERY_MS)
    : null;

  function newDeckState() {
    return {
      track: null, playing: false, loading: false, loadSeq: 0, rate: 1, stream: null, capturing: null,
      ad: false, ended: false, ducked: false, adHold: false, handedOff: false, glide: null, automation: null,
      prelisten: null,
    };
  }

  function assertDeck(deck) {
    if (!DECKS.includes(deck)) throw new Error(`Unknown deck "${deck}" (expected A or B)`);
  }

  // ---- status ------------------------------------------------------------------------------------

  function setStatus(key, status) {
    const prev = statuses[key];
    if (!status && !prev) return;
    if (status && prev && prev.code === status.code && prev.message === status.message) return;
    statuses[key] = status ? { ...status, ...(key !== 'all' ? { deck: key } : {}) } : null;
    statusListeners.emit(getStatus());
  }

  function getStatus() {
    const list = [statuses.all, statuses.A, statuses.B].filter(Boolean);
    return {
      A: statuses.A, B: statuses.B, extension: statuses.all,
      connected: { A: !!state.A.stream, B: !!state.B.stream },
      message: list.length ? list[0].message : null,
    };
  }

  // ---- parameters --------------------------------------------------------------------------------

  function deckParam(deck, name) {
    if (!(name in DECK_NEUTRAL)) return null;
    try {
      return deckOf(deck).param(name) || null;
    } catch {
      return null;
    }
  }

  function masterParam(name) {
    if (!(name in MASTER_NEUTRAL)) return null;
    try {
      return engine.master?.param?.(name) || null;
    } catch {
      return null;
    }
  }

  function resetDeckNow(deck) {
    const t = now();
    for (const [name, value] of Object.entries(DECK_NEUTRAL)) {
      const p = deckParam(deck, name);
      if (!p) continue;
      p.cancelScheduledValues(t);
      p.setValueAtTime(value, t);
    }
  }

  function rampParam(param, target, seconds) {
    if (!param) return;
    const t = now();
    const v = Number.isFinite(param.value) ? param.value : target;
    param.cancelScheduledValues(t);
    param.setValueAtTime(v, t);
    if (Math.abs(v - target) > 1e-4) param.linearRampToValueAtTime(target, t + seconds);
  }

  function glideHome(params, seconds = RESET_GLIDE_S) {
    for (const { param, neutral, jump } of params) {
      if (!jump) rampParam(param, neutral, seconds);
      else if (param) {
        param.cancelScheduledValues(now());
        param.setValueAtTime(neutral, now());
      }
    }
  }

  const deckParamList = (deck) => Object.entries(DECK_NEUTRAL).map(([n, neutral]) => ({ param: deckParam(deck, n), neutral, jump: n === 'loop' })); // a loop length can't glide
  const masterParamList = () => Object.entries(MASTER_NEUTRAL).map(([n, neutral]) => ({ param: masterParam(n), neutral }));

  function duck(deck) {
    state[deck].ducked = true;
    rampParam(deckParam(deck, 'gain'), 0, DUCK_S);
  }

  function unduck(deck) {
    if (!state[deck].ducked) return;
    state[deck].ducked = false;
    rampParam(deckParam(deck, 'gain'), DECK_NEUTRAL.gain, UNDUCK_S);
  }

  // ---- context-clock scheduling ------------------------------------------------------------------

  function scheduleAt(bag, at, fn) {
    const entry = { timer: null };
    const check = () => {
      const remaining = at - now();
      if (remaining <= 0.002) {
        bag.delete(entry);
        fn();
        return;
      }
      entry.timer = timers.setTimeout(check, Math.min(250, Math.max(1, remaining * 1000)));
    };
    bag.add(entry);
    check();
  }

  function clearBag(bag) {
    for (const e of bag) timers.clearTimeout(e.timer);
    bag.clear();
  }

  // ---- capture streams ---------------------------------------------------------------------------

  /** Make sure the deck tab is captured and attached to the engine deck (waits for the user's click if needed). */
  function ensureStream(deck) {
    assertDeck(deck);
    const st = state[deck];
    if (st.stream) return Promise.resolve(st.stream);
    if (st.capturing) return st.capturing;
    const p = Promise.resolve()
      .then(() => bridge.getDeckStream(deck))
      .then((stream) => {
        if (disposed) throw Object.assign(new Error('performer disposed'), { code: 'DISPOSED' });
        // The transport lets engine-level readers (deck.position(), isPlaying(), rate()) see the tab's real state.
        // Play/pause stay with the performer (they must go through its ad/stream checks), so they are not exposed.
        deckOf(deck).attachStream(stream, {
          transport: {
            position: () => bridge.position(deck),
            duration: () => bridge.getState(deck)?.duration || 0,
            isPlaying: () => !!state[deck].playing,
            rate: () => state[deck].rate || 1,
            setRate: (r) => {
              sendRate(deck, r);
            },
          },
        });
        st.stream = stream;
        setStatus(deck, null);
        log('info', `Deck ${deck} connected`);
        return stream;
      })
      .catch((err) => {
        const message = describeCaptureError(err?.code, deck);
        if (message) setStatus(isExtensionCode(err?.code) ? 'all' : deck, { code: err.code, message });
        throw err;
      })
      .finally(() => {
        if (st.capturing === p) st.capturing = null;
      });
    st.capturing = p;
    return p;
  }

  function detach(deck) {
    const st = state[deck];
    st.stream = null;
    try {
      deckOf(deck).detachStream?.();
    } catch (err) {
      log('warn', `detachStream failed on deck ${deck}: ${err.message}`);
    }
  }

  /** Capture of `deck` ended: silence the tab, tell the session if it was audible, ask the user to reconnect. */
  function onStreamLost(deck, reason) {
    const st = state[deck];
    if (!st.stream && !st.capturing && !st.track) return;
    detach(deck);
    const wasPlaying = st.playing;
    if (st.track || st.prelisten || wasPlaying) bridge.pause(deck).catch(() => {});
    setStatus(deck, { code: 'capture_needed', message: captureMessage(deck), reason: reason || 'ended' });
    log('warn', `Deck ${deck} capture ended${reason ? ` (${reason})` : ''}`);
    if (wasPlaying || (active && (active.from === deck || active.to === deck))) {
      st.playing = false;
      fail(deck, Object.assign(new Error(`Deck ${deck} audio capture ended${reason ? ` (${reason})` : ''}`), { code: 'STREAM_ENDED' }));
    }
    if (!disposed) ensureStream(deck).catch((err) => log('warn', `Re-capture of deck ${deck} failed: ${err.message}`));
  }

  // ---- bridge events -----------------------------------------------------------------------------

  const unsubscribers = [
    bridge.on('deckState', onDeckState),
    bridge.on('deckError', onDeckError),
    bridge.on('streamEnded', ({ deck, reason } = {}) => DECKS.includes(deck) && onStreamLost(deck, reason)),
    bridge.on('decksClosed', onDecksClosed),
    bridge.on('captureNeeded', ({ deck } = {}) => {
      if (DECKS.includes(deck)) setStatus(deck, { code: 'capture_needed', message: captureMessage(deck) });
    }),
    bridge.on('deckReady', ({ deck } = {}) => {
      if (DECKS.includes(deck) && statuses[deck]?.code === 'deck_disconnected') setStatus(deck, null);
    }),
    bridge.on('disconnected', onExtensionGone),
    bridge.on('ready', () => setStatus('all', null)),
  ];

  function onDeckState(s) {
    if (!s || !DECKS.includes(s.deck)) return;
    const deck = s.deck;
    const st = state[deck];
    const ad = !!s.ad;
    const ended = !!s.ended;
    const wasAd = st.ad;
    const wasEnded = st.ended;
    st.ad = ad;
    st.ended = ended;
    if (st.prelisten || st.loading) return; // the catalog / load() deal with this deck right now
    if (ad !== wasAd) onAd(deck, ad);
    if (ended && !wasEnded && st.track && st.playing && !ad) onTrackEnded(deck);
  }

  function onTrackEnded(deck) {
    const st = state[deck];
    st.playing = false;
    cancelGlide(deck);
    if (active && active.from === deck) {
      // Ran out mid-transition: just finish, unless the looper keeps it sounding to the end of the plan.
      return holdsLoop(active) ? undefined : completeTransition(active);
    }
    if (active && active.to === deck) return abortTransition(active, Object.assign(new Error('incoming track ended'), { code: 'ENDED' }));
    endedListeners.emit(deck);
  }

  function onAd(deck, ad) {
    const st = state[deck];
    if (ad) {
      log('info', `Ad on deck ${deck}`);
      if (active && active.to === deck) {
        duck(deck);
        return abortTransition(active, Object.assign(new Error(`An ad started on deck ${deck}`), { code: 'AD' }));
      }
      if (active && active.from === deck) {
        if (holdsLoop(active)) return; // the loop goes on over it: nobody hears the ad
        duck(deck);
        return completeTransition(active);
      }
      if (st.playing) {
        duck(deck);
        st.adHold = live === deck;
        st.handedOff = false;
        maybeHandOff(deck);
      }
      return;
    }
    log('info', `Ad on deck ${deck} finished`);
    st.adHold = false;
    if (st.playing && !st.handedOff) unduck(deck);
  }

  /** The live deck is in an ad: if the next track is cued on the other deck, let the session start it now. */
  function maybeHandOff(deck) {
    const st = state[deck];
    if (!st.adHold || st.handedOff || live !== deck || active) return;
    const o = state[other(deck)];
    if (!o.track || o.loading || o.playing || o.ad || o.prelisten) return;
    st.handedOff = true;
    log('info', `Deck ${deck} is in an ad: starting the track cued on deck ${other(deck)}`);
    endedListeners.emit(deck);
  }

  function onDeckError({ deck, code, message, fatal } = {}) {
    if (!DECKS.includes(deck)) return;
    const st = state[deck];
    const text = message || code;
    if (code === 'rate_reset') return log('warn', `Deck ${deck}: ${text}`);
    if (code === 'ad_started' || code === 'ad_ended') return; // followed by a deckState with the ad flag
    if (code === 'deck_disconnected') {
      setStatus(deck, { code, message: `Deck ${deck} disconnected (tab reloading?). Waiting for it to come back.` });
      return;
    }
    if (code === 'autoplay_blocked') {
      setStatus(deck, { code, message: describeCaptureError(code, deck) });
      return;
    }
    if (code === 'navigated_away') {
      setStatus(deck, { code: 'capture_needed', message: `Deck ${deck} left YouTube Music. ${captureMessage(deck)}` });
    }
    if (st.prelisten || st.loading) return; // reported through the pending request
    if (!st.track) return;
    if (FATAL_EVENTS.has(code) || (fatal && code !== 'navigated_away')) {
      if (code === 'deck_lost') setStatus(deck, { code, message: `Deck ${deck} stopped responding; the extension reloads it.` });
      const err = code === 'unavailable' || code === 'playback_error'
        ? unplayable(`Deck ${deck}: ${text}`, undefined, { event: code })
        : Object.assign(new Error(`Deck ${deck}: ${text}`), { code: String(code).toUpperCase() });
      if (st.playing || (active && (active.from === deck || active.to === deck))) {
        st.playing = false;
        fail(deck, err);
      } else {
        st.track = null; // the cued track is gone; the session sees the failure when it uses the deck
        errorListeners.emit(deck, err);
      }
    }
  }

  function onDecksClosed({ decks = [], reason } = {}) {
    for (const deck of decks) {
      if (!DECKS.includes(deck)) continue;
      const st = state[deck];
      detach(deck);
      setStatus(deck, { code: 'decks_closed', message: 'The deck tabs were closed: click "Open decks" to mix YouTube Music again.' });
      if (st.prelisten) st.prelisten.controller.abort();
      if (st.track && (st.playing || (active && (active.from === deck || active.to === deck)))) {
        st.playing = false;
        fail(deck, Object.assign(new Error(`Deck ${deck} tab was closed (${reason || 'closed'})`), { code: 'DECK_CLOSED' }));
      }
      st.track = null;
    }
  }

  function onExtensionGone() {
    setStatus('all', { code: 'EXTENSION_UNAVAILABLE', message: describeCaptureError('EXTENSION_UNAVAILABLE') });
    for (const deck of DECKS) {
      const st = state[deck];
      if (st.playing) {
        st.playing = false;
        fail(deck, Object.assign(new Error('SONARA Capture extension went away'), { code: 'EXTENSION_UNAVAILABLE' }));
      }
    }
  }

  function fail(deck, err) {
    if (active && active.from === deck) return completeTransition(active);
    if (active && active.to === deck) return abortTransition(active, err);
    errorListeners.emit(deck, err);
  }

  // ---- tempo -------------------------------------------------------------------------------------

  function clampRate(rate) {
    const r = Number.isFinite(rate) && rate > 0 ? rate : 1;
    return Math.min(MAX_RATE, Math.max(MIN_RATE, r));
  }

  /** Tempo through the deck tab's playbackRate, pitch preserved. Small changes are coalesced. */
  function sendRate(deck, rate, { force = false } = {}) {
    const st = state[deck];
    const r = clampRate(rate);
    if (!force && Math.abs(r - st.rate) < RATE_EPSILON) return Promise.resolve();
    st.rate = r;
    return bridge.setRate(deck, r, { preservesPitch: true }).catch((err) => log('warn', `Rate change on deck ${deck} failed: ${err.message}`));
  }

  function cancelGlide(deck) {
    if (state[deck].glide) timers.clearInterval(state[deck].glide);
    state[deck].glide = null;
  }

  function glideRate(deck, target, from, over) {
    cancelGlide(deck);
    const start = state[deck].rate;
    const step = () => {
      const t = now();
      if (t < from) return false;
      const x = over > 0 ? Math.min(1, (t - from) / over) : 1;
      sendRate(deck, start + (target - start) * x, { force: x >= 1 && Math.abs(state[deck].rate - target) > 1e-6 });
      return x >= 1;
    };
    if (step()) return;
    state[deck].glide = timers.setInterval(() => {
      if (step()) cancelGlide(deck);
    }, glideStepMs);
  }

  function canBeatSync(a, b, inRate) {
    if (!isAnalysed(a) || !isAnalysed(b) || !(a.bpm > 0) || !(b.bpm > 0)) return false;
    let ratio = (b.bpm * (inRate || 1)) / a.bpm;
    while (ratio > 1.5) ratio /= 2;
    while (ratio < 0.75) ratio *= 2;
    return Math.abs(ratio - 1) <= SYNC_TOLERANCE;
  }

  /**
   * Phase lock during the overlap: compare the beat phase of both decks (from their extrapolated positions) and
   * nudge the incoming tab's rate (pitch preserved). Capture adds report latency, so the loop runs slower and may
   * nudge further (±2 %) than the engine's element-based loop.
   */
  function startBeatSync(tr) {
    const a = state[tr.from].track;
    const b = state[tr.to].track;
    if (!canBeatSync(a, b, (tr.plan.inRate || 1) / (state[tr.from].rate || 1))) return;
    tr.matched = true;
    const baseRate = clampRate(tr.plan.inRate || 1);
    const outBeat = { bpm: a.bpm, offset: a.structure?.beatOffset ?? 0 };
    const inBeat = { bpm: b.bpm, offset: b.structure?.beatOffset ?? 0 };
    let lastError = null;
    let learned = false;
    const began = now();
    tr.syncError = () => lastError;
    const timer = timers.setInterval(() => {
      if (tr.done || pausedDecks) return;
      if (!state[tr.from].playing || !state[tr.to].playing || state[tr.to].ad || state[tr.from].ad) return;
      if (bridge.isStale(tr.from) || bridge.isStale(tr.to)) return;
      if (now() - began < 0.4) return; // the tab is still starting: its position means nothing yet
      if (!learned && tr.playAt !== undefined && now() - tr.playAt > 0.8) {
        learned = true;
        sound.started(tr.to, { at: tr.playAt, cue: Number(tr.plan.inCue) || 0 });
      }
      if (typeof deckOf(tr.to).record === 'function') sound.listen(tr.to, Math.max(2.5, Math.min(4, 300 / b.bpm)));
      const err = beatPhaseError(sound.heard(tr.from), outBeat, sound.heard(tr.to), inBeat);
      lastError = err;
      sendRate(tr.to, phaseCorrectionRate(baseRate, err, { gain: 0.1, maxNudge: 0.02, deadband: 0.02 }));
    }, syncIntervalMs);
    tr.stopSync = () => {
      timers.clearInterval(timer);
      sendRate(tr.to, baseRate);
    };
  }

  // ---- transitions -------------------------------------------------------------------------------

  function withActions(plan) {
    const events = (plan.events || []).filter((e) => e && Number.isFinite(e.t));
    if (!events.some((e) => e.deck === 'in' && e.param === 'play')) events.unshift({ t: 0, deck: 'in', param: 'play' });
    if (!events.some((e) => e.deck === 'out' && e.param === 'stop')) {
      const end = Math.max(plan.duration || 0, ...events.map((e) => e.t));
      events.push({ t: end, deck: 'out', param: 'stop' });
    }
    return events;
  }

  function makeResolver(from, to, fresh) {
    const cache = new Map();
    return (deck, name) => {
      const key = `${deck}:${name}`;
      if (cache.has(key)) return cache.get(key);
      const physical = deck === 'out' ? from : deck === 'in' ? to : null;
      let p = deck === 'master' ? masterParam(name) : physical ? deckParam(physical, name) : null;
      if (p && fresh.has(key)) p = withValue(p, fresh.get(key));
      cache.set(key, p);
      return p;
    };
  }

  /** Resolves when the deck shows no ad (or rejects after `ms`, or when `token` is cancelled). */
  function waitForAdEnd(deck, ms, token) {
    if (!state[deck].ad) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const off = bridge.on('deckState', (s) => {
        if (s?.deck === deck && !s.ad) done(resolve);
      });
      const timer = timers.setTimeout(() => done(() => reject(Object.assign(new Error(`The ad on deck ${deck} did not end`), { code: 'AD' }))), ms);
      if (token) token.onCancel = () => done(() => reject(abortedError(token.cancelled)));
      function done(fn) {
        off();
        timers.clearTimeout(timer);
        if (token) token.onCancel = null;
        fn();
      }
    });
  }

  const abortedError = (reason) => Object.assign(new Error(reason || 'The transition was cancelled'), { code: 'ABORTED' });

  /**
   * Cancel a transition that is still in its prelude (waiting for an ad, seeking): `active` is not set yet, so the
   * usual release paths can't see it. With `deck`, only when that deck takes part.
   */
  function cancelPendingTransition(reason, deck) {
    const token = pendingTransition;
    if (!token || (deck && token.from !== deck && token.to !== deck)) return;
    pendingTransition = null;
    token.cancelled = reason;
    token.onCancel?.();
  }

  function runTransition(plan, { from, to } = {}) {
    assertDeck(from);
    assertDeck(to);
    if (from === to) return Promise.reject(new Error('runTransition: from and to must be different decks'));
    if (!state[to].track) return Promise.reject(unplayable(`Deck ${to} has no track cued`));
    if (disposed) return Promise.reject(abortedError('performer disposed'));
    if (active) completeTransition(active);
    cancelPendingTransition('Superseded by a newer transition');
    const token = { from, to, track: state[to].track, cancelled: null, onCancel: null };
    pendingTransition = token;
    // stop()/load()/dispose() (or a newer transition) may have run during an await: never start the mix then.
    const check = () => {
      if (token.cancelled || disposed || state[to].track !== token.track) {
        throw abortedError(token.cancelled || (disposed ? 'performer disposed' : `Deck ${to} no longer holds the track to mix in`));
      }
    };
    return (async () => {
      try {
        if (state[to].ad) {
          log('info', `Waiting for the ad on deck ${to} to end before mixing`);
          await waitForAdEnd(to, adWaitMs, token);
        }
        check();
        const inCue = Number.isFinite(plan.inCue) ? plan.inCue : 0;
        if (Math.abs(bridge.position(to) - inCue) > 0.25) {
          await bridge.seek(to, inCue).catch((err) => log('warn', `Seek on deck ${to} failed: ${err.message}`));
          check();
        }
        await sendRate(to, plan.inRate || 1, { force: true });
        check();
      } finally {
        if (pendingTransition === token) pendingTransition = null;
      }
      return startTransition(plan, from, to);
    })();
  }

  /** The plan's events with the incoming fader closed until its play event (it is started a little before that). */
  function silentUntilPlay(events) {
    const play = events.find((e) => e.deck === 'in' && e.param === 'play');
    const first = events.filter((e) => e.deck === 'in' && e.param === 'gain').sort((x, y) => x.t - y.t)[0];
    const open = first && first.t <= play.t + 1e-6 ? [] : [{ t: play.t, deck: 'in', param: 'gain', value: 1, ramp: 'set' }];
    return [{ t: 0, deck: 'in', param: 'gain', value: 0, ramp: 'set' }, ...open, ...events];
  }

  function startTransition(plan, from, to) {
    if (active) completeTransition(active);
    const fresh = new Map();
    for (const deck of [from, to]) {
      const auto = state[deck].automation;
      cancelGlide(deck);
      cancelAutomation(deck);
      if (!auto) continue;
      for (const [n, v] of Object.entries(DECK_NEUTRAL)) fresh.set(`${deck === from ? 'out' : 'in'}:${n}`, v);
      for (const [n, v] of Object.entries(MASTER_NEUTRAL)) fresh.set(`master:${n}`, v);
    }
    state[to].ducked = false;
    state[to].handedOff = false;
    const start = alignedStart(plan, { now: now(), position: sound.heard(from), rate: state[from].rate, lead: LEAD_S });
    if (plan.echoTime > 0) engine.master?.setEchoTime?.(plan.echoTime);
    const early = sound.startDelay(to);
    const events = early > 0 ? silentUntilPlay(withActions(plan)) : withActions(plan);
    if (early > 0) deckParam(to, 'gain')?.setValueAtTime?.(0, now());
    const actions = scheduleEvents(events, makeResolver(from, to, fresh), start);
    return new Promise((resolve, reject) => {
      const tr = { plan, from, to, start, timers: new Set(), stopSync: null, resolve, reject, done: false };
      active = tr;
      for (const a of actions) {
        // A tab needs a moment until its sound is here: tell it to play that much earlier (its fader is closed).
        const at = a.deck === 'in' && a.action === 'play' ? Math.max(now(), a.at - early) : a.at;
        if (at !== a.at || (a.deck === 'in' && a.action === 'play')) tr.playAt = at;
        scheduleAt(tr.timers, at, () => runAction(tr, a));
      }
      if (plan.bailout) scheduleAt(tr.timers, start + plan.bailout.at, () => checkLock(tr));
    });
  }

  /** True while the outgoing track is being looped: its source may end without anybody hearing it. */
  function holdsLoop(tr) {
    const { hold } = tr.plan;
    return Boolean(hold && now() >= tr.start + hold.from && deckParam(tr.from, 'loop'));
  }

  /** Shortly before the handover: beats not locked? Then change the plan (performance.js, bailoutFor). */
  function checkLock(tr) {
    const { bailout } = tr.plan;
    const error = tr.syncError?.();
    if (tr.done || !Number.isFinite(error) || Math.abs(error) <= bailout.maxError) return;
    log('info', `Beats are ${Math.round(Math.abs(error) * 100)} % of a beat apart: leaving through the echo instead`);
    clearBag(tr.timers);
    const at = now() + 0.02;
    const events = rebaseEvents(bailout.events, tr.start, at);
    tr.plan = { ...tr.plan, settle: { ...tr.plan.settle, after: bailout.events.at(-1).t } };
    const actions = scheduleEvents(events, makeResolver(tr.from, tr.to, new Map()), at);
    for (const a of actions) scheduleAt(tr.timers, a.at, () => runAction(tr, a));
  }

  function runAction(tr, { deck, action }) {
    if (tr.done) return;
    const physical = deck === 'out' ? tr.from : deck === 'in' ? tr.to : null;
    if (!physical) return;
    if (action === 'play') {
      startDeck(physical).catch((err) => {
        if (physical === tr.to) abortTransition(tr, unplayable(`Incoming track failed to start: ${err.message}`, err));
        else errorListeners.emit(physical, err);
      });
      if (physical === tr.to) startBeatSync(tr);
    } else if (action === 'stop') {
      if (physical === tr.from) completeTransition(tr);
      else stopDeck(physical);
    }
  }

  function endTransition(tr) {
    tr.done = true;
    if (active === tr) active = null;
    clearBag(tr.timers);
    if (tr.stopSync) {
      try {
        tr.stopSync();
      } catch {
        /* best effort */
      }
    }
    tr.stopSync = null;
  }

  function completeTransition(tr) {
    if (tr.done) return;
    endTransition(tr);
    stopDeck(tr.from);
    live = tr.to;
    glideHome([...deckParamList(tr.to), ...masterParamList()]);
    state[tr.to].ducked = false;
    const settle = tr.plan.settle;
    if (settle && Number.isFinite(settle.rate)) {
      const at = Math.max(now(), tr.start + (Number(settle.after) || 0));
      glideRate(tr.to, settle.rate, at, Math.max(0, Number(settle.over) || 0));
    }
    tr.resolve();
  }

  function abortTransition(tr, err) {
    if (tr.done) return;
    endTransition(tr);
    if (state[tr.to].playing) {
      state[tr.to].playing = false;
      bridge.pause(tr.to).catch(() => {});
    }
    if (!state[tr.to].ad) resetDeckNow(tr.to);
    if (state[tr.from].playing) {
      // startDeck() made the incoming deck "live"; the outgoing one is still what the audience hears (and the deck
      // a pre-listen must avoid).
      if (live === tr.to) live = tr.from;
      glideHome([...deckParamList(tr.from), ...masterParamList()], 0.2);
    }
    tr.reject(err);
  }

  function cancelAutomation(deck) {
    const auto = state[deck].automation;
    if (!auto) return;
    state[deck].automation = null;
    if (auto.endAt > now()) glideHome([...deckParamList(deck), ...masterParamList()], 0.03);
  }

  // ---- deck control ------------------------------------------------------------------------------

  async function startDeck(deck) {
    const st = state[deck];
    if (!st.stream) await ensureStream(deck); // never let a deck tab play unmixed to the speakers
    st.playing = true;
    st.ended = false;
    live = deck;
    if (pausedDecks) await resumeAll();
    if (st.ad) duck(deck); // the ad keeps playing in the tab; it stays inaudible until the content is back
    try {
      await bridge.play(deck);
    } catch (err) {
      st.playing = false;
      throw err;
    }
  }

  function stopDeck(deck) {
    const st = state[deck];
    cancelGlide(deck);
    // Also brings pending master-bus events (drop-build bassPunch) home, so they can't fire over the next track.
    cancelAutomation(deck);
    const wasPlaying = st.playing;
    st.playing = false;
    st.adHold = false;
    st.ducked = false;
    if (wasPlaying) bridge.pause(deck).catch((err) => log('warn', `Pause on deck ${deck} failed: ${err.message}`));
    resetDeckNow(deck);
    if (live === deck) live = null;
  }

  function releaseFromTransition(deck, reason) {
    cancelPendingTransition(reason, deck);
    if (!active) return;
    if (active.from === deck) completeTransition(active);
    else if (active.to === deck) abortTransition(active, Object.assign(new Error(reason), { code: 'ABORTED' }));
  }

  /** Abort a pre-listen running on `deck`; true when there was one (its tab may still be playing at 2×). */
  function abortPrelisten(deck) {
    const pl = state[deck].prelisten;
    if (!pl) return false;
    state[deck].prelisten = null;
    pl.controller.abort();
    return true;
  }

  async function load(deck, track, { cue = 0, rate = 1 } = {}) {
    assertDeck(deck);
    const videoId = track && String(track.videoId || track.id || '');
    if (!videoId || !VIDEO_ID.test(videoId)) throw unplayable(`"${track?.title || videoId}" has no valid YouTube video id`);
    releaseFromTransition(deck, `Deck ${deck} was reloaded during the transition`);
    const st = state[deck];
    const seq = ++st.loadSeq;
    // A pre-listen keeps the deck muted while its tab plays at 2×: pause the tab before the strip opens.
    if (abortPrelisten(deck)) {
      await bridge.pause(deck).catch(() => {});
      unmuteAfterPrelisten(deck);
    }
    if (seq !== st.loadSeq) throw superseded(track);
    stopDeck(deck);
    Object.assign(st, { track: null, loading: true });
    const startSeconds = Math.max(0, Number(cue) || 0);
    try {
      await ensureStream(deck);
      if (seq !== st.loadSeq) throw superseded(track);
      const s = bridge.getState(deck);
      if (s && s.videoId === videoId && !s.ended && !s.ad && !s.loading && s.duration > 0 && !(s.error)) {
        // Already on this video (pre-listened by the catalog): cue it without another load (and another ad).
        if (s.playing) await bridge.pause(deck);
        if (Math.abs(bridge.position(deck) - startSeconds) > 0.05) await bridge.seek(deck, startSeconds);
      } else {
        await bridge.load(deck, videoId, { startSeconds, autoplay: false, timeoutMs: loadTimeoutMs });
      }
      if (seq !== st.loadSeq) throw superseded(track);
      await sendRate(deck, rate, { force: true });
    } catch (err) {
      if (seq === st.loadSeq) st.loading = false;
      if (err.code === 'SUPERSEDED_LOAD' || err.code === 'UNPLAYABLE') throw err;
      if (TRACK_ERRORS.has(err.code)) throw unplayable(`Could not load "${track.title || videoId}": ${err.message}`, err, { captureCode: err.code });
      if (CANCELLED_CODES.has(err.code)) throw err;
      const message = describeCaptureError(err.code, deck);
      if (message) setStatus(isExtensionCode(err.code) ? 'all' : deck, { code: err.code, message });
      // Not the video's fault (extension, pairing, capture, player, autoplay policy): the session holds and retries.
      throw setupError(err, message);
    }
    if (seq !== st.loadSeq) throw superseded(track);
    st.loading = false;
    sound.reset(deck);
    st.track = track;
    st.ended = false;
    const after = bridge.getState(deck);
    st.ad = !!after?.ad;
    maybeHandOff(other(deck)); // the live deck may be waiting in an ad for exactly this track
  }

  function superseded(track) {
    return Object.assign(new Error(`Load of "${track.title || track.id}" superseded`), { code: 'SUPERSEDED_LOAD' });
  }

  function play(deck) {
    assertDeck(deck);
    const st = state[deck];
    if (!st.track) throw new Error(`Deck ${deck} has no track loaded`);
    if (!st.playing && st.stream && !pausedDecks) { // learn from this start how long the tabs take
      const at = now(), cue = bridge.position(deck), seq = st.loadSeq, rate = st.rate;
      timers.setTimeout(() => {
        if (!disposed && st.playing && !st.ad && !pausedDecks && !suspended && st.loadSeq === seq && st.rate === rate) sound.started(deck, { at, cue });
      }, 1500);
    }
    startDeck(deck).catch((err) => fail(deck, TRACK_ERRORS.has(err.code)
      ? unplayable(`Deck ${deck} failed to play: ${err.message}`, err)
      : Object.assign(new Error(`Deck ${deck} failed to play: ${err.message}`), { code: err.code || 'PLAY_FAILED', cause: err })));
  }

  function pause() {
    if (pausedDecks) return;
    pausedDecks = DECKS.filter((d) => state[d].playing);
    for (const d of pausedDecks) bridge.pause(d).catch((err) => log('warn', `Pause on deck ${d} failed: ${err.message}`));
    // A pre-listening tab would race on at 2× while the suspended context records nothing: pause it too. The
    // catalog hears about the pause (onPause) and records that window again after the resume.
    for (const d of DECKS) {
      if (state[d].prelisten && !pausedDecks.includes(d)) bridge.pause(d).catch((err) => log('warn', `Pause on deck ${d} failed: ${err.message}`));
    }
    suspended = true;
    // Freezes AudioParam automation and the context-clock timers together with the tabs.
    Promise.resolve(engine.context.suspend?.()).catch((err) => log('warn', `suspend failed: ${err.message}`));
    pauseListeners.emit(true);
  }

  async function resumeAll() {
    const decks = pausedDecks || [];
    pausedDecks = null;
    try {
      await engine.context.resume?.();
    } finally {
      if (suspended) {
        suspended = false;
        pauseListeners.emit(false);
      }
    }
    for (const d of decks) {
      if (!state[d].playing) continue;
      bridge.play(d).catch((err) => fail(d, Object.assign(new Error(`Deck ${d} failed to resume: ${err.message}`), { code: err.code || 'PLAY_FAILED' })));
    }
  }

  function resume() {
    if (!pausedDecks) return;
    resumeAll().catch((err) => log('error', `Could not resume audio: ${err.message}`));
  }

  function stop(deck) {
    if (deck === undefined) return DECKS.forEach((d) => stop(d));
    assertDeck(deck);
    releaseFromTransition(deck, `Deck ${deck} was stopped during the transition`);
    if (pausedDecks) pausedDecks = pausedDecks.filter((d) => d !== deck);
    // A pre-listen on this deck would otherwise keep its tab playing at 2× after the session stopped: cancel it,
    // pause the tab, and only then reopen the (muted) deck.
    if (abortPrelisten(deck)) bridge.pause(deck).catch(() => {}).then(() => unmuteAfterPrelisten(deck));
    stopDeck(deck);
    state[deck].track = null;
    if (DECKS.every((d) => !state[d].playing)) beats?.stop(0.1);
  }

  /** Reopen a deck the catalog muted for a pre-listen that was aborted (unless a new pre-listen claimed it). */
  function unmuteAfterPrelisten(deck) {
    if (state[deck].prelisten) return;
    try {
      deckOf(deck).setMuted?.(false);
    } catch (err) {
      log('warn', `Unmute of deck ${deck} failed: ${err.message}`);
    }
  }

  function automate(deck, events, atTrackTime) {
    assertDeck(deck);
    const st = state[deck];
    if (!st.track || !Array.isArray(events) || !events.length) return;
    const rate = st.rate || 1;
    const delay = (atTrackTime - sound.heard(deck)) / rate;
    if (!Number.isFinite(delay) || delay < -0.5) {
      log('info', `Skipped automation on deck ${deck}: its start time has passed`);
      return;
    }
    const start = now() + Math.max(LEAD_S, delay);
    const resolve = (d, name) => (d === 'master' ? masterParam(name) : deckParam(deck, name));
    const paramEvents = events
      .filter((e) => e && Number.isFinite(e.t) && e.param !== 'play' && e.param !== 'stop')
      .map((e) => ({ ...e, t: e.t / rate }));
    scheduleEvents(paramEvents, resolve, start);
    st.automation = { endAt: start + Math.max(0, ...paramEvents.map((e) => e.t)) };
  }

  // ---- coordination with the capture catalog (pre-listen analysis) -------------------------------

  /** The deck a pre-listen / the next track should use: the one the audience is not hearing. */
  function idleDeck() {
    return live ? other(live) : 'A';
  }

  /** Real seconds until the live track ends (0 when nothing plays). */
  function timeLeft() {
    if (!live) return 0;
    const st = state[live];
    const d = duration(live);
    if (!(d > 0)) return 0;
    return Math.max(0, (d - bridge.position(live)) / (st.rate || 1));
  }

  /**
   * Reserve `deck` for a pre-listen. Its cued track (if any) is dropped, the performer ignores the deck's ads and
   * errors until `release()`, and a later `load()` on the deck aborts the pre-listen (`signal`).
   */
  function claimPrelisten(deck = idleDeck()) {
    assertDeck(deck);
    const st = state[deck];
    if (st.playing || (active && (active.from === deck || active.to === deck))) {
      throw Object.assign(new Error(`Deck ${deck} is playing: it can't pre-listen`), { code: 'DECK_BUSY' });
    }
    abortPrelisten(deck);
    st.track = null;
    st.loadSeq++;
    st.loading = false;
    const entry = { controller: new AbortController() };
    st.prelisten = entry;
    return {
      deck,
      signal: entry.controller.signal,
      release() {
        if (st.prelisten === entry) st.prelisten = null;
        st.ended = !!bridge.getState(deck)?.ended;
        st.ad = !!bridge.getState(deck)?.ad;
      },
    };
  }

  /** Open the deck tabs and connect (capture) both; each capture waits for the user's click on that tab. */
  async function connect({ decks = DECKS } = {}) {
    try {
      await bridge.openDecks();
      setStatus('all', null);
    } catch (err) {
      const message = describeCaptureError(err.code);
      if (message) setStatus('all', { code: err.code, message });
      throw err;
    }
    for (const d of decks) await ensureStream(d);
    return getStatus();
  }

  function duration(deck) {
    assertDeck(deck);
    const s = bridge.getState(deck);
    const t = state[deck].track;
    if (s && s.duration > 0 && (!t || s.videoId === (t.videoId || t.id))) return s.duration;
    return t?.duration || 0;
  }

  /**
   * Play the song on `deck` in a style from now on (src/engine/restyle.js): `track` with its drum grid, `fit` = how it
   * becomes the style, `over` = seconds to reach the new speed (null: it already has it or is on its way there).
   * Without `fit` the drums stop and the song goes to `rate`.
   */
  function restyle(deck, { track, style = null, fit = null, rate = 1, intensity = 0.5, over = null } = {}) {
    assertDeck(deck);
    if (track && state[deck].track) state[deck].track = track;
    if (over !== null) glideRate(deck, rate, now(), over);
    if (fit?.ok && canRestyle()) layer().start(deck, track, { style, fit, intensity });
    else beats?.stop();
  }

  /**
   * Jump the live song back from track time `at` to `to` (downbeats, `bar` s apart; src/engine/encore.js) without
   * a gap: the next one is not ready yet. Resolves once the song plays on from `to` → { offMs, bars }.
   */
  function rewind(deck, plan) {
    assertDeck(deck);
    const st = state[deck];
    if (active || pendingTransition) return Promise.reject(Object.assign(new Error('A transition is running'), { code: 'ABORTED' }));
    if (!st.playing || st.ad || st.prelisten) return Promise.reject(Object.assign(new Error(`Deck ${deck} is not playing a song`), { code: 'ABORTED' }));
    const track = st.track;
    return rewinder(deck, plan, { cancelled: () => disposed || pausedDecks !== null || active !== null || state[deck].track?.id !== track?.id || !state[deck].playing });
  }

  const rewinder = createRewinder({
    now, timers,
    heard: (d) => sound.heard(d),
    rate: (d) => state[d].rate,
    loopParam: (d) => deckParam(d, 'loop'),
    seek: (d, seconds) => bridge.seek(d, seconds),
    setRate: (d, r) => { if (!state[d].glide) sendRate(d, r, { force: true }); },
    hold: (on) => beats?.hold(on),
  });

  function dispose() {
    if (disposed) return;
    cancelPendingTransition('performer disposed');
    if (active) abortTransition(active, Object.assign(new Error('performer disposed'), { code: 'ABORTED' }));
    disposed = true;
    beats?.stop(0.05);
    if (listenTimer !== null) timers.clearInterval(listenTimer);
    for (const d of DECKS) {
      cancelGlide(d);
      abortPrelisten(d);
    }
    unsubscribers.forEach((off) => off?.());
    errorListeners.clear();
    endedListeners.clear();
    statusListeners.clear();
    pauseListeners.clear();
  }

  return {
    id: 'youtube-capture',
    /** `aligned`: transitions start on the beat grid (hand them over early); `loops`: the beat loopers are ready. */
    capabilities: {
      tempo: true, eq: true, fx: true, reverb: true, aligned: true,
      get restyle() { return canRestyle(); },
      /** Seconds before `outStart` the session should hand a plan over. */
      get lead() { return 0.4 + Math.max(sound.startDelay('A'), sound.startDelay('B')); },
      get loops() { return engine.canLoop?.() === true; },
    },
    load,
    play,
    pause,
    resume,
    stop,
    position: (deck) => (assertDeck(deck), bridge.position(deck)),
    duration,
    isPlaying: (deck) => (assertDeck(deck), state[deck].playing && !pausedDecks),
    runTransition,
    automate,
    rewind,
    onError: (fn) => errorListeners.add(fn),
    onEnded: (fn) => endedListeners.add(fn),
    onStatus: (fn) => statusListeners.add(fn),
    /** `fn(paused)` on pause() (true) and once the audio clock runs again after resume (false). */
    onPause: (fn) => pauseListeners.add(fn),
    /** True from pause() until the audio clock runs again (a recording made meanwhile would have a gap). */
    isPaused: () => suspended,
    status: getStatus,
    connect,
    ensureStream,
    idleDeck,
    liveDeck: () => live,
    timeLeft,
    claimPrelisten,
    track: (deck) => (assertDeck(deck), state[deck].track),
    hasAd: (deck) => (assertDeck(deck), state[deck].ad),
    isTransitioning: () => !!active,
    restyle,
    /** Is the drum machine playing (it waits until it has found the beat)? */
    drumming: () => Boolean(beats?.playing),
    dispose,
  };
}

/** Codes for work cancelled on purpose (the session ignores them). */
const CANCELLED_CODES = new Set(['ABORTED', 'SUPERSEDED', 'SUPERSEDED_LOAD', 'DISPOSED']);

/**
 * Mark a deck-level failure as a setup problem (DJSession.isSetupError honours `setup: true`): the session shows
 * the message and retries instead of marking the track unplayable. `message` (plain language) replaces the
 * extension's text when given; the original error stays as `cause`.
 */
export function setupError(err, message) {
  const code = err?.code || 'INTERNAL';
  if (!message && err instanceof Error) return Object.assign(err, { code, setup: true });
  return Object.assign(new Error(message || String(err?.message || err), { cause: err }), { code, setup: true });
}

function isExtensionCode(code) {
  return code === 'EXTENSION_NOT_FOUND' || code === 'EXTENSION_UNAVAILABLE' || code === 'NOT_PAIRED' || code === 'DECK_NOT_OPEN' || code === 'DECK_CLOSED';
}

function withValue(param, value) {
  return {
    value,
    setValueAtTime: (...a) => param.setValueAtTime(...a),
    linearRampToValueAtTime: (...a) => param.linearRampToValueAtTime(...a),
    exponentialRampToValueAtTime: (...a) => param.exponentialRampToValueAtTime(...a),
    cancelScheduledValues: (...a) => param.cancelScheduledValues(...a),
  };
}
