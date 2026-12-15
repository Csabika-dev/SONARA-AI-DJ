// Performer for local files: drives the two Web Audio decks of the audio engine.
// Transition plans (src/engine/transitions.js) talk about `out`/`in` decks; here they are mapped onto physical
// decks A/B, parameter events are scheduled sample-accurately on AudioParams, and play/stop actions are executed
// on the AudioContext clock (so pausing = suspending the context keeps everything in step).

import { scheduleEvents } from '../audio/automation.js';
import { createBeatLayer } from './beatLayer.js';
import { createSoundDelay } from './soundDelay.js';
import { createRewinder } from './rewind.js';
import { unplayable, withTimeout, createListeners, isAnalysed, alignedStart, rebaseEvents } from './common.js';

const DECKS = ['A', 'B'];
// Neutral deck strip: unity fader, flat EQ, filters wide open, no echo send.
const DECK_NEUTRAL = { gain: 1, eqLow: 0, eqMid: 0, eqHigh: 0, hpf: 20, lpf: 20000, echo: 0, reverb: 0, loop: 0 };
const MASTER_NEUTRAL = { bassPunch: 0 };
const LEAD_S = 0.05; // schedule slightly ahead so the first event isn't already in the past
const RESET_GLIDE_S = 0.5; // in-deck params glide home over this after a transition
const SYNC_TOLERANCE = 0.02; // beat-sync only when matched tempos are within 2 %
const GLIDE_STEP_MS = 50; // 20 Hz tempo glide updates

/**
 * @param {{
 *   engine,                         // AudioEngine (src/audio/engine.js); uses engine.context for the clock
 *   api,                            // createApi() result (for the ?token= track URL)
 *   timers?: { setTimeout, clearTimeout, setInterval, clearInterval },
 *   loadTimeoutMs?: number, stallTimeoutMs?: number,
 *   log?: (level, message) => void,
 * }} deps
 */
export function createLocalPerformer({
  engine,
  api,
  timers = globalThis,
  loadTimeoutMs = 20000,
  stallTimeoutMs = 8000,
  log = () => {},
}) {
  if (!engine?.decks?.A || !engine?.decks?.B) throw new Error('createLocalPerformer: engine with decks A/B required');
  if (!engine.context) throw new Error('createLocalPerformer: engine.context (AudioContext) required');
  if (!api) throw new Error('createLocalPerformer: api is required');

  const errorListeners = createListeners();
  const endedListeners = createListeners();
  const state = Object.fromEntries(DECKS.map((d) => [d, newDeckState()]));
  let active = null; // the running transition
  let pausedDecks = null; // decks to restart on resume()

  const now = () => engine.context.currentTime;
  const deckOf = (d) => engine.decks[d];
  const detachers = DECKS.map((d) => watchElement(d));

  function newDeckState() {
    return { track: null, rate: 1, playing: false, loadSeq: 0, loading: false, stallTimer: null, glide: null, automation: null };
  }

  function assertDeck(deck) {
    if (!DECKS.includes(deck)) throw new Error(`Unknown deck "${deck}" (expected A or B)`);
  }

  /** Where a song's beats really are (its grid and the media element can both be a little off). */
  const sound = createSoundDelay({
    position: (d) => deckOf(d).position(),
    rate: (d) => state[d].rate,
    track: (d) => (state[d].playing && !pausedDecks && isAnalysed(state[d].track) && state[d].track.bpm > 0 ? state[d].track : null),
    record: (d, seconds) => deckOf(d).record({ seconds }),
    now,
    carry: false,
  });

  // ---- techno style: a drum machine on the beat of the live song (beatLayer.js) ---------------------

  let beats = null;
  /** Finding the beat needs recordings with exact times, so an AudioWorklet, like the loopers (not in the phone app). */
  const canRestyle = () => typeof engine.songBus === 'function' && typeof deckOf('A').record === 'function' && engine.canLoop?.() === true;
  const layer = () => (beats ??= createBeatLayer({
    engine, sound, timers, log,
    rate: (d) => state[d].rate,
    isPlaying: (d) => state[d].playing && !pausedDecks && deckOf(d).isPlaying(),
    isMixing: () => active !== null,
    /** Two songs at different speeds (an echo out, a cut): drums would fit only one of them. */
    isClashing: () => active !== null && state[active.to].playing && !active.matched,
  }));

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

  /** Cancel any automation on the deck strip and snap it to neutral (used on silent decks). */
  function resetDeckNow(deck) {
    const t = now();
    for (const [name, value] of Object.entries(DECK_NEUTRAL)) {
      const p = deckParam(deck, name);
      if (!p) continue;
      p.cancelScheduledValues(t);
      p.setValueAtTime(value, t);
    }
  }

  /** Glide audible params back to neutral (no zipper/click) after a transition left them elsewhere. */
  function glideHome(params, seconds = RESET_GLIDE_S) {
    const t = now();
    for (const { param, neutral, jump } of params) {
      if (!param) continue;
      const v = Number.isFinite(param.value) ? param.value : neutral;
      param.cancelScheduledValues(t);
      param.setValueAtTime(jump ? neutral : v, t);
      if (!jump && Math.abs(v - neutral) > 1e-3) param.linearRampToValueAtTime(neutral, t + seconds);
    }
  }

  const deckParamList = (deck) => Object.entries(DECK_NEUTRAL).map(([n, neutral]) => ({ param: deckParam(deck, n), neutral, jump: n === 'loop' })); // a loop length can't glide
  const masterParamList = () => Object.entries(MASTER_NEUTRAL).map(([n, neutral]) => ({ param: masterParam(n), neutral }));

  // ---- clock-based scheduling (follows the AudioContext, so it freezes while suspended) -------------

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

  // ---- element health (errors, stalls, natural end) -----------------------------------------------

  function watchElement(deck) {
    const el = deckOf(deck).element;
    if (!el?.addEventListener) return () => {};
    const st = () => state[deck];
    const onError = () => {
      if (st().loading) return; // load() reports it
      const code = el.error?.code;
      fail(deck, unplayable(`Playback error on deck ${deck}${code ? ` (media error ${code})` : ''}`, undefined, { mediaError: code }));
    };
    const onStall = () => {
      if (!st().playing || st().stallTimer) return;
      st().stallTimer = timers.setTimeout(() => {
        st().stallTimer = null;
        if (st().playing) fail(deck, Object.assign(new Error(`Deck ${deck} stalled for ${stallTimeoutMs / 1000} s`), { code: 'STALLED' }));
      }, stallTimeoutMs);
    };
    const onProgress = () => clearStall(deck);
    const onEnded = () => {
      clearStall(deck);
      st().playing = false;
      if (active && active.from === deck) {
        // Ran out mid-transition: just finish, unless the looper keeps it sounding to the end of the plan.
        return holdsLoop(active) ? undefined : completeTransition(active);
      }
      endedListeners.emit(deck);
    };
    const events = { error: onError, stalled: onStall, waiting: onStall, playing: onProgress, timeupdate: onProgress, ended: onEnded };
    for (const [type, fn] of Object.entries(events)) el.addEventListener(type, fn);
    return () => {
      for (const [type, fn] of Object.entries(events)) el.removeEventListener(type, fn);
    };
  }

  function clearStall(deck) {
    if (state[deck].stallTimer) timers.clearTimeout(state[deck].stallTimer);
    state[deck].stallTimer = null;
  }

  function fail(deck, err) {
    clearStall(deck);
    if (active && active.from === deck) return completeTransition(active); // outgoing track dies mid-mix: finish early
    if (active && active.to === deck) return abortTransition(active, err); // reported via the rejection
    errorListeners.emit(deck, err);
  }

  // ---- tempo -------------------------------------------------------------------------------------

  function setRate(deck, rate) {
    const r = Number.isFinite(rate) && rate > 0 ? rate : 1;
    state[deck].rate = r;
    deckOf(deck).setRate(r);
  }

  function cancelGlide(deck) {
    if (state[deck].glide) timers.clearInterval(state[deck].glide);
    state[deck].glide = null;
  }

  /** Glide playbackRate from its current value to `target` between context times `from` and `from + over`. */
  function glideRate(deck, target, from, over) {
    cancelGlide(deck);
    const start = state[deck].rate;
    const step = () => {
      const t = now();
      if (t < from) return false;
      const x = over > 0 ? Math.min(1, (t - from) / over) : 1;
      setRate(deck, start + (target - start) * x);
      return x >= 1;
    };
    if (step()) return;
    state[deck].glide = timers.setInterval(() => {
      if (step()) cancelGlide(deck);
    }, GLIDE_STEP_MS);
  }

  // ---- drop-build / FX automation ---------------------------------------------------------------

  /** Stop pending automate() events on a deck and return its strip to neutral. */
  function cancelAutomation(deck) {
    const auto = state[deck].automation;
    if (!auto) return;
    state[deck].automation = null;
    if (auto.endAt > now()) glideHome([...deckParamList(deck), ...masterParamList()], 0.03);
  }

  // ---- transitions -------------------------------------------------------------------------------

  /** Plans must start the in deck and stop the out deck; add the missing action defensively. */
  function withActions(plan) {
    const events = (plan.events || []).filter((e) => e && Number.isFinite(e.t));
    if (!events.some((e) => e.deck === 'in' && e.param === 'play')) events.unshift({ t: 0, deck: 'in', param: 'play' });
    if (!events.some((e) => e.deck === 'out' && e.param === 'stop')) {
      const end = Math.max(plan.duration || 0, ...events.map((e) => e.t));
      events.push({ t: end, deck: 'out', param: 'stop' });
    }
    return events;
  }

  /** Resolver for scheduleEvents. `fresh` params were just reset, so their real value is the neutral one. */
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

  function canBeatSync(a, b, inRate) {
    if (typeof engine.beatSync !== 'function') return false;
    if (!isAnalysed(a) || !isAnalysed(b) || !(a.bpm > 0) || !(b.bpm > 0)) return false;
    let ratio = (b.bpm * (inRate || 1)) / a.bpm;
    while (ratio > 1.5) ratio /= 2; // compare folded tempos (half/double time counts as a match)
    while (ratio < 0.75) ratio *= 2;
    return Math.abs(ratio - 1) <= SYNC_TOLERANCE;
  }

  function runTransition(plan, { from, to } = {}) {
    assertDeck(from);
    assertDeck(to);
    if (from === to) return Promise.reject(new Error('runTransition: from and to must be different decks'));
    if (active) completeTransition(active); // a newer transition (e.g. skip) supersedes the running one

    const fresh = new Map();
    for (const deck of [from, to]) {
      const auto = state[deck].automation;
      cancelGlide(deck);
      cancelAutomation(deck);
      if (!auto) continue;
      for (const [n, v] of Object.entries(DECK_NEUTRAL)) fresh.set(`${deck === from ? 'out' : 'in'}:${n}`, v);
      for (const [n, v] of Object.entries(MASTER_NEUTRAL)) fresh.set(`master:${n}`, v);
    }

    const inDeck = deckOf(to);
    const inCue = Number.isFinite(plan.inCue) ? plan.inCue : 0;
    if (Math.abs(inDeck.position() - inCue) > 0.05) seek(to, inCue);
    setRate(to, plan.inRate || 1);

    const out = deckOf(from);
    const start = alignedStart(plan, { now: now(), position: out.position(), rate: typeof out.rate === 'function' ? out.rate() : 1, lead: LEAD_S });
    if (plan.echoTime > 0) engine.master?.setEchoTime?.(plan.echoTime);
    const actions = scheduleEvents(withActions(plan), makeResolver(from, to, fresh), start);

    return new Promise((resolve, reject) => {
      const tr = { plan, from, to, start, timers: new Set(), stopSync: null, resolve, reject, done: false };
      active = tr;
      for (const a of actions) scheduleAt(tr.timers, a.at, () => runAction(tr, a));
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

  function startBeatSync(tr) {
    const a = state[tr.from].track;
    const b = state[tr.to].track;
    if (!canBeatSync(a, b, (tr.plan.inRate || 1) / (state[tr.from].rate || 1))) return;
    tr.matched = true;
    try {
      const sync = engine.beatSync(
        deckOf(tr.from),
        deckOf(tr.to),
        { bpm: a.bpm, offset: a.structure?.beatOffset ?? 0 },
        { bpm: b.bpm, offset: b.structure?.beatOffset ?? 0 },
        { catchUp: { gain: 0.2, maxNudge: 0.02 } }, // locked well before the bass changes hands
      );
      tr.stopSync = typeof sync === 'function' ? sync : sync?.stop?.bind(sync) || null;
      tr.syncError = typeof sync?.error === 'function' ? () => sync.error() : null;
    } catch (err) {
      log('warn', `beatSync failed: ${err.message}`);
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
        /* the phase-lock loop is best effort */
      }
    }
    tr.stopSync = null;
  }

  /** The out deck's `stop`: silence it, reset both strips, glide the in deck back to its own tempo. */
  function completeTransition(tr) {
    if (tr.done) return;
    endTransition(tr);
    stopDeck(tr.from);
    glideHome([...deckParamList(tr.to), ...masterParamList()]);
    const settle = tr.plan.settle;
    if (settle && Number.isFinite(settle.rate)) {
      const at = Math.max(now(), tr.start + (Number(settle.after) || 0));
      glideRate(tr.to, settle.rate, at, Math.max(0, Number(settle.over) || 0));
    }
    tr.resolve();
  }

  /** Incoming deck failed: cancel the mix and leave the outgoing track playing normally. */
  function abortTransition(tr, err) {
    if (tr.done) return;
    endTransition(tr);
    stopDeck(tr.to);
    if (state[tr.from].playing) glideHome([...deckParamList(tr.from), ...masterParamList()], 0.2);
    tr.reject(err);
  }

  // ---- deck control ------------------------------------------------------------------------------

  function seek(deck, seconds) {
    const d = deckOf(deck);
    if (typeof d.seek === 'function') d.seek(seconds);
    else if (d.element) d.element.currentTime = seconds;
  }

  async function startDeck(deck) {
    state[deck].playing = true;
    if (pausedDecks) await resumeAll(); // playing while paused: wake the context (and the other paused deck)
    try {
      await deckOf(deck).play();
    } catch (err) {
      state[deck].playing = false;
      throw err;
    }
  }

  function stopDeck(deck) {
    clearStall(deck);
    cancelGlide(deck);
    // Also brings pending master-bus events (drop-build bassPunch) home, so they can't fire over the next track.
    cancelAutomation(deck);
    state[deck].playing = false;
    deckOf(deck).stop();
    resetDeckNow(deck);
  }

  /** Transition involving `deck` must end before the deck is reused: finish it (out) or abort it (in). */
  function releaseFromTransition(deck, reason) {
    if (!active) return;
    if (active.from === deck) completeTransition(active);
    else if (active.to === deck) abortTransition(active, Object.assign(new Error(reason), { code: 'ABORTED' }));
  }

  async function load(deck, track, { cue = 0, rate = 1 } = {}) {
    assertDeck(deck);
    if (!track || track.id == null) throw unplayable('load: track has no id');
    releaseFromTransition(deck, `Deck ${deck} was reloaded during the transition`);
    const st = state[deck];
    const seq = ++st.loadSeq;
    stopDeck(deck); // whatever was on the deck is gone; strip back to neutral
    Object.assign(st, { track: null, loading: true });

    const url = api.withToken(`/api/track/${encodeURIComponent(track.id)}`);
    try {
      await withTimeout(
        deckOf(deck).load(url, { cue, rate }),
        loadTimeoutMs,
        () => unplayable(`"${track.title || track.id}" did not load within ${loadTimeoutMs / 1000} s`),
        timers,
      );
    } catch (err) {
      if (seq === st.loadSeq) st.loading = false;
      // A newer load (or stop) cancelled this one: pass the cancellation
      // through instead of blaming the track.
      if (seq !== st.loadSeq || err?.code === 'SUPERSEDED') {
        throw Object.assign(new Error(`Load of "${track.title || track.id}" superseded`), { code: 'SUPERSEDED' });
      }
      throw err?.code === 'UNPLAYABLE' ? err : unplayable(`Could not load "${track.title || track.id}": ${err.message}`, err);
    }
    if (seq !== st.loadSeq) throw Object.assign(new Error(`Load of "${track.title}" superseded`), { code: 'SUPERSEDED' });

    st.loading = false;
    sound.reset(deck);
    st.track = track;
    if (deckOf(deck).isPlaying()) deckOf(deck).pause(); // idle deck waits cued and paused
    setRate(deck, rate);
  }

  function play(deck) {
    assertDeck(deck);
    if (!state[deck].track) throw new Error(`Deck ${deck} has no track loaded`);
    startDeck(deck).catch((err) => fail(deck, unplayable(`Deck ${deck} failed to play: ${err.message}`, err)));
  }

  function pause() {
    if (pausedDecks) return;
    pausedDecks = DECKS.filter((d) => state[d].playing);
    for (const d of pausedDecks) {
      clearStall(d);
      deckOf(d).pause();
    }
    // Suspending the context freezes AudioParam automation and our context-clock timers together.
    Promise.resolve(engine.context.suspend?.()).catch((err) => log('warn', `suspend failed: ${err.message}`));
  }

  async function resumeAll() {
    const decks = pausedDecks || [];
    pausedDecks = null;
    await engine.context.resume?.();
    for (const d of decks) {
      if (!state[d].playing) continue; // stopped while paused
      Promise.resolve(deckOf(d).play()).catch((err) => fail(d, unplayable(`Deck ${d} failed to resume: ${err.message}`, err)));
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
    stopDeck(deck);
    state[deck].track = null;
    if (DECKS.every((d) => !state[d].playing)) beats?.stop(0.1);
  }

  /**
   * Schedule fxAutomation events (deck 'current' or 'master', t relative to `atTrackTime` in track seconds).
   * Builds that would start more than half a second late are dropped: a late build sounds like a mistake.
   */
  function automate(deck, events, atTrackTime) {
    assertDeck(deck);
    const st = state[deck];
    if (!st.track || !Array.isArray(events) || !events.length) return;
    const delay = (atTrackTime - deckOf(deck).position()) / (st.rate || 1);
    if (!Number.isFinite(delay) || delay < -0.5) {
      log('info', `Skipped automation on deck ${deck}: its start time has passed`);
      return;
    }
    const start = now() + Math.max(LEAD_S, delay);
    const resolve = (d, name) => (d === 'master' ? masterParam(name) : deckParam(deck, name));
    // Event times are track seconds; at playbackRate r they pass r times faster in real time.
    const paramEvents = events
      .filter((e) => e && Number.isFinite(e.t) && e.param !== 'play' && e.param !== 'stop')
      .map((e) => ({ ...e, t: e.t / (st.rate || 1) }));
    scheduleEvents(paramEvents, resolve, start);
    const span = Math.max(0, ...paramEvents.map((e) => e.t));
    st.automation = { endAt: start + span };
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
   * Jump the playing song back from track time `at` to `to` (downbeats, `bar` s apart; src/engine/encore.js) without
   * a gap: the next one is not ready yet. Resolves once the song plays on from `to` → { offMs, bars }.
   */
  function rewind(deck, plan) {
    assertDeck(deck);
    if (active) return Promise.reject(Object.assign(new Error('A transition is running'), { code: 'ABORTED' }));
    if (!state[deck].playing) return Promise.reject(Object.assign(new Error(`Deck ${deck} is not playing`), { code: 'ABORTED' }));
    const track = state[deck].track;
    return rewinder(deck, plan, { cancelled: () => pausedDecks !== null || active !== null || state[deck].track?.id !== track?.id || !state[deck].playing });
  }

  const rewinder = createRewinder({
    now, timers,
    heard: (d) => sound.heard(d),
    rate: (d) => state[d].rate,
    loopParam: (d) => deckParam(d, 'loop'),
    seek: (d, seconds) => seek(d, seconds),
    setRate: (d, r) => { if (!state[d].glide) setRate(d, r); },
    hold: (on) => beats?.hold(on),
  });

  function dispose() {
    beats?.stop(0.05);
    if (active) abortTransition(active, Object.assign(new Error('performer disposed'), { code: 'ABORTED' }));
    for (const d of DECKS) {
      clearStall(d);
      cancelGlide(d);
    }
    detachers.forEach((off) => off());
    errorListeners.clear();
    endedListeners.clear();
  }

  return {
    /** `aligned`: transitions start on the beat grid (hand them over early); `loops`: the beat loopers are ready. */
    capabilities: {
      tempo: true, eq: true, fx: true, reverb: true, aligned: true,
      get restyle() { return canRestyle(); },
      get loops() { return engine.canLoop?.() === true; },
    },
    load,
    play,
    pause,
    resume,
    stop,
    position: (deck) => (assertDeck(deck), deckOf(deck).position()),
    duration: (deck) => (assertDeck(deck), deckOf(deck).duration() || state[deck].track?.duration || 0),
    isPlaying: (deck) => (assertDeck(deck), state[deck].playing && !pausedDecks),
    runTransition,
    automate,
    rewind,
    onError: (fn) => errorListeners.add(fn),
    onEnded: (fn) => endedListeners.add(fn),
    track: (deck) => (assertDeck(deck), state[deck].track),
    isTransitioning: () => !!active,
    restyle,
    /** Is the drum machine playing (it waits until it has found the beat)? */
    drumming: () => Boolean(beats?.playing),
    dispose,
  };
}

/** AudioParam wrapper whose `value` reads as `value` (the param was reset an instant ago and may not reflect it yet). */
function withValue(param, value) {
  return {
    value,
    setValueAtTime: (...a) => param.setValueAtTime(...a),
    linearRampToValueAtTime: (...a) => param.linearRampToValueAtTime(...a),
    exponentialRampToValueAtTime: (...a) => param.exponentialRampToValueAtTime(...a),
    cancelScheduledValues: (...a) => param.cancelScheduledValues(...a),
  };
}
