// Performer adapter for YouTube Music (CONTRACTS §1 Performer interface) over the two embed decks.
//
// Transitions are executed like a DJ would: the incoming deck is tempo-matched (playbackRate, pitch kept),
// started a few seconds early with its fader closed and phase-locked to the outgoing deck (seeks while it is
// silent, ±0.5 % rate nudges while it is audible), then the plan's fader/EQ/filter/echo automation runs on both
// decks' own AudioContexts at shared epoch-millisecond times. Afterwards the incoming deck glides back to its
// own tempo in ≤ 0.1 % steps.

import { CMD } from '../shared/protocol.js';
import { epochNow } from '../shared/clock.js';
import { unplayable, createListeners } from '../../../src/providers/common.js';
import { beatLength, isAnalysed } from '../../../src/engine/transitions.js';
import { splitPlan, lateStart, inAudibleAt, gainAt, gainLane } from './planSplit.js';
import { bpmToBeat, canSync, syncStep } from './beatSync.js';

const DECKS = ['A', 'B'];
const LEAD_MS = 150; // time the frames need to receive a plan before it starts
const CATCHUP_S = 0.5; // a transition this late still starts on its phrase (events already past apply at once)
const CATCHUP_GAIN = 0.2; // −14 dB: joining an in-fade this quietly, in phase, is inaudible in the mix
const PREROLL_MS = 3000;
const SYNC_INTERVAL_MS = 50; // ≤ 20 Hz
const SEEK_COOLDOWN_MS = 700;
const NUDGE_EPS = 2e-4;
const STALL_MS = 8000;
const SILENT_CHECK_DELAY_MS = 1500;
const NEUTRAL_RESET = { reset: true, overSec: 0.4 };
const AD_FADE_MS = 4000; // crossfade that finishes a mix held by an ad on the incoming deck
const MIN_PREROLL_MS = 1500; // silent pre-roll the phase lock needs (seek + verify) before the in deck is heard
const SILENT_SEEK_COOLDOWN_MS = 300;

/**
 * @param {{
 *   decks: DeckController,               // createDeckController(...)
 *   now?: () => epoch ms,                // default performance-based epochNow
 *   timers?, log?: (level, message) => void,
 * }} deps
 */
export function createYtmPerformer({ decks, now = epochNow, timers = globalThis, log = () => {} } = {}) {
  if (!decks?.send || !decks?.on) throw new Error('createYtmPerformer: decks (DeckController) required');

  const errorListeners = createListeners();
  const endedListeners = createListeners();
  const st = Object.fromEntries(DECKS.map((d) => [d, blank()]));
  let active = null;
  let pausedDecks = null;
  let sound = null;
  let volume = null;
  const nofx = { A: false, B: false };
  const offs = [];

  function blank() {
    return { track: null, playing: false, rate: 1, duration: 0, loadSeq: 0, stallSince: 0, stallReported: false, automationUntil: 0, silentChecked: false, adShut: false };
  }

  function assertDeck(deck) {
    if (!DECKS.includes(deck)) throw new Error(`Unknown deck "${deck}" (expected A or B)`);
  }

  const other = (d) => (d === 'A' ? 'B' : 'A');
  const quiet = (p) => {
    p?.catch?.((err) => log('warn', `Deck command failed: ${err?.message || err}`));
  };

  // ---- deck events ------------------------------------------------------------------------------------------

  offs.push(
    decks.on('error', (deck, payload) => {
      const s = st[deck];
      if (!s?.track) return;
      const code = Number(payload?.code);
      const msg = `YouTube playback error on deck ${deck}: ${payload?.message || payload?.code}`;
      const err = [2, 5, 100, 101, 150].includes(code) ? unplayable(msg, undefined, { ytError: code }) : Object.assign(new Error(msg), { code: 'MEDIA', ytError: payload?.code });
      fail(deck, err);
    }),
    decks.on('ended', (deck) => {
      const s = st[deck];
      if (!s?.track) return;
      s.playing = false;
      if (active && active.from === deck) return completeTransition(active);
      if (active && active.to === deck) return abortTransition(active, Object.assign(new Error('Incoming track ended during the transition'), { code: 'ENDED' }));
      endedListeners.emit(deck);
    }),
    decks.on('ad', (deck, payload) => {
      if (!payload?.showing) return adEnded(deck);
      // Never reject the transition for an ad on the incoming deck: DJSession answers any rejection by
      // play()-ing the incoming deck at full fader, i.e. the ad at full volume. Hold the mix instead.
      if (active && active.to === deck) return holdForAd(active);
      // An ad on the outgoing deck: cut to the incoming track now (the out deck is stopped, the ad silenced).
      if (active && active.from === deck) return completeTransition(active);
      if (st[deck].playing) {
        fail(deck, Object.assign(new Error('An ad interrupted the live deck'), { code: 'AD' }));
      }
    }),
    decks.on('state', (deck, s) => {
      watchStall(deck, s);
      tickTransition();
    }),
    decks.on('heartbeat', () => tickTransition()),
    decks.on('graph-silent', (deck) => {
      handleSilent(deck).catch((err) => log('error', `Could not switch deck ${deck} to simple mode: ${err.message}`));
    }),
  );

  /**
   * An ad started on the incoming deck mid-transition: keep its fader shut, give the outgoing track back its
   * full level (its stop is cancelled with the rest of its automation) and wait for the ad to end.
   */
  function holdForAd(tr) {
    if (tr.done || tr.adHold) return;
    tr.adHold = true;
    tr.sync = null; // the in deck's position after the ad is not where the plan expects it
    tr.stopAt = Infinity;
    timers.clearTimeout(tr.timer);
    log('info', `An ad started on deck ${tr.to} during the mix: holding the mix until it ends`);
    quiet(decks.send(tr.to, CMD.CANCEL_AUTOMATION, {}).then(() => decks.send(tr.to, CMD.SET_PARAM, { param: 'gain', value: 0, overSec: 0.02 })));
    if (st[tr.from].playing) {
      quiet(decks.send(tr.from, CMD.CANCEL_AUTOMATION, NEUTRAL_RESET).then(() => decks.send(tr.from, CMD.SET_PARAM, { param: 'gain', value: 1, overSec: 0.3 })));
      if (now() >= tr.splitStopAt) quiet(decks.send(tr.from, CMD.PLAY, {}));
    }
    if (tr.lastNudge !== tr.inRate) {
      tr.lastNudge = tr.inRate;
      quiet(decks.send(tr.to, CMD.BEATSYNC_NUDGE, { rate: null }));
    }
  }

  /** The ad on `deck` is over. A held mix finishes with a short crossfade; a deck left shut opens again. */
  function adEnded(deck) {
    const tr = active;
    if (tr && tr.to === deck && tr.adHold && !tr.done) {
      tr.adHold = false;
      const t = now() + LEAD_MS;
      const end = t + AD_FADE_MS;
      tr.inEvents = [{ atEpochMs: t, param: 'gain', value: 0, ramp: 'set' }, { atEpochMs: end, param: 'gain', value: 1, ramp: 'linear' }];
      quiet(decks.send(tr.to, CMD.AUTOMATE, { startEpochMs: t, events: tr.inEvents }));
      quiet(decks.send(tr.from, CMD.AUTOMATE, { startEpochMs: t, events: [{ atEpochMs: t, param: 'gain', value: 1, ramp: 'set' }, { atEpochMs: end, param: 'gain', value: 0, ramp: 'linear' }] }));
      tr.stopAt = end;
      tr.timer = timers.setTimeout(() => tickTransition(), Math.max(0, end + 50 - now()));
      return;
    }
    if (st[deck].adShut) {
      st[deck].adShut = false;
      if (st[deck].playing) quiet(decks.send(deck, CMD.SET_PARAM, { param: 'gain', value: 1, overSec: 0.5 }));
    }
  }

  function fail(deck, err) {
    if (active && active.from === deck) return completeTransition(active);
    if (active && active.to === deck) return abortTransition(active, err);
    if (st[deck].track) errorListeners.emit(deck, err);
  }

  function watchStall(deck, s) {
    const d = st[deck];
    if (!d.playing || pausedDecks || !s) {
      d.stallSince = 0;
      return;
    }
    if (s.buffering) {
      if (!d.stallSince) d.stallSince = now();
      else if (!d.stallReported && now() - d.stallSince > STALL_MS) {
        d.stallReported = true;
        fail(deck, Object.assign(new Error(`Deck ${deck} stalled for ${STALL_MS / 1000} s`), { code: 'STALLED' }));
      }
    } else {
      d.stallSince = 0;
      d.stallReported = false;
    }
  }

  async function handleSilent(deck) {
    if (nofx[deck]) return;
    nofx[deck] = true;
    log('warn', `Deck ${deck} produced no sound through the audio graph: switching it to simple mode (volume only)`);
    const wasLive = st[deck].playing;
    if (active && (active.to === deck || active.from === deck)) {
      if (active.to === deck) abortTransition(active, Object.assign(new Error('Deck audio graph was silent'), { code: 'GRAPH_SILENT' }));
      else completeTransition(active);
    }
    await decks.reload(deck, { nofx: true });
    st[deck].silentChecked = true;
    applySoundTo(deck);
    if (wasLive && st[deck].track) {
      st[deck].playing = true; // the session's recovery reloads the track at its last position
      errorListeners.emit(deck, Object.assign(new Error('Deck audio was silent; switched to simple mode'), { code: 'GRAPH_SILENT' }));
    }
  }

  function scheduleSilentCheck(deck) {
    const d = st[deck];
    if (d.silentChecked || nofx[deck]) return;
    d.silentChecked = true;
    timers.setTimeout(() => {
      decks.send(deck, CMD.SILENT_CHECK, {}, { timeoutMs: 10000 }).catch(() => {
        d.silentChecked = false; // try again on the next play
      });
    }, SILENT_CHECK_DELAY_MS);
  }

  function applySoundTo(deck) {
    if (sound) quiet(decks.send(deck, CMD.SET_SOUND, { settings: sound }));
    if (volume !== null) quiet(decks.send(deck, CMD.SET_VOLUME, { v: volume }));
  }

  // ---- deck control -----------------------------------------------------------------------------------------

  function releaseFromTransition(deck, reason) {
    if (!active) return;
    if (active.from === deck) completeTransition(active);
    else if (active.to === deck) abortTransition(active, Object.assign(new Error(reason), { code: 'ABORTED' }));
  }

  async function load(deck, track, { cue = 0, rate = 1 } = {}) {
    assertDeck(deck);
    const videoId = track?.videoId || track?.id;
    if (!videoId) throw unplayable('load: track has no video id');
    releaseFromTransition(deck, `Deck ${deck} was reloaded during the transition`);
    const d = st[deck];
    const seq = ++d.loadSeq;
    d.track = null;
    d.playing = false;
    d.automationUntil = 0;
    d.adShut = false;
    if (pausedDecks) pausedDecks = pausedDecks.filter((x) => x !== deck);
    const payload = { videoId, cue: Math.max(0, Number(cue) || 0), rate: Number.isFinite(rate) && rate > 0 ? rate : 1 };
    let res;
    try {
      res = await decks.send(deck, CMD.LOAD, payload);
    } catch (err) {
      if (err?.code === 'EMBED_CONFIG' && seq === d.loadSeq) {
        if (decks.noteEmbedError?.()) {
          await decks.reload(deck, { nofx: nofx[deck] });
          applySoundTo(deck);
        }
        try {
          res = await decks.send(deck, CMD.LOAD, payload);
        } catch (err2) {
          throw toUnplayable(track, err2);
        }
      } else {
        throw toUnplayable(track, err);
      }
    }
    if (seq !== d.loadSeq) throw Object.assign(new Error(`Load of "${track.title || videoId}" superseded`), { code: 'SUPERSEDED' });
    decks.noteLoadOk?.();
    d.track = track;
    d.rate = payload.rate;
    d.duration = Number(res?.duration) || track.duration || 0;
    d.stallSince = 0;
    d.stallReported = false;
    quiet(decks.send(deck, CMD.AUTOMATE, { events: [], echoBeat: beatLength(track) }));
  }

  function toUnplayable(track, err) {
    if (err?.code === 'SUPERSEDED') return err;
    const name = track.title || track.videoId || track.id;
    const why = err?.code === 'TIMEOUT' ? 'did not load in time' : err?.message || 'could not be loaded';
    return unplayable(`"${name}" ${why}`, err, { reason: err?.code || 'ERROR' });
  }

  function play(deck) {
    assertDeck(deck);
    const d = st[deck];
    if (!d.track) throw new Error(`Deck ${deck} has no track loaded`);
    if (pausedDecks) resume();
    d.playing = true;
    // Outside a transition a deck plays at full fader (decks idle with the fader closed), unless an ad is
    // showing on it: then it stays shut until the ad ends (adEnded).
    if (!(active && (active.to === deck || active.from === deck))) {
      if (d.adShut || decks.state(deck)?.ad) d.adShut = true;
      else quiet(decks.send(deck, CMD.SET_PARAM, { param: 'gain', value: 1, overSec: 0.03 }));
    }
    decks.send(deck, CMD.PLAY, {}).catch((err) => fail(deck, unplayable(`Deck ${deck} failed to play: ${err.message}`, err)));
    scheduleSilentCheck(deck);
  }

  function pause() {
    if (pausedDecks) return;
    if (active) completeTransition(active); // a paused half-mix would resume out of step
    pausedDecks = DECKS.filter((d) => st[d].playing);
    for (const d of pausedDecks) quiet(decks.send(d, CMD.PAUSE, {}));
  }

  function resume() {
    if (!pausedDecks) return;
    const list = pausedDecks;
    pausedDecks = null;
    for (const d of list) {
      if (!st[d].playing) continue;
      decks.send(d, CMD.PLAY, {}).catch((err) => fail(d, unplayable(`Deck ${d} failed to resume: ${err.message}`, err)));
    }
  }

  function stop(deck) {
    if (deck === undefined) return DECKS.forEach((d) => stop(d));
    assertDeck(deck);
    releaseFromTransition(deck, `Deck ${deck} was stopped during the transition`);
    if (pausedDecks) pausedDecks = pausedDecks.filter((d) => d !== deck);
    const d = st[deck];
    d.playing = false;
    d.track = null;
    d.adShut = false;
    d.loadSeq++;
    quiet(decks.send(deck, CMD.STOP, {}));
  }

  function position(deck) {
    assertDeck(deck);
    return decks.position(deck);
  }

  function duration(deck) {
    assertDeck(deck);
    const s = decks.state(deck);
    if (s.dur > 0 && !s.ad && (!st[deck].track || s.videoId === (st[deck].track.videoId || st[deck].track.id))) return s.dur;
    return st[deck].duration || st[deck].track?.duration || 0;
  }

  // ---- transitions ------------------------------------------------------------------------------------------

  /** Epoch ms at which the plan's t = 0 happens, given how late (or early) the session called. */
  function startEpoch(plan, from, outTrack) {
    const t = now();
    const pos = decks.position(from);
    const outRate = decks.state(from).rate || 1;
    const outStart = Number.isFinite(plan.outStart) ? plan.outStart : pos;
    const lateBy = pos - outStart;
    const minStart = t + LEAD_MS;
    if (!isAnalysed(outTrack) || plan.style === 'crossfade') return { t0: minStart, lateBy, postponed: 0 };
    const onPhrase = t - (lateBy / outRate) * 1000; // epoch at which the out deck is (or was) at outStart
    // Keep the phrase when the incoming deck isn't audible before the frames can have the plan; events that
    // are already (slightly) past simply apply at once.
    if (lateBy <= CATCHUP_S && (onPhrase - t) / 1000 + inAudibleAt(plan, CATCHUP_GAIN) >= LEAD_MS / 1000) {
      return { t0: onPhrase, lateBy, postponed: 0 };
    }
    if (lateBy <= 0) return { t0: Math.max(minStart, onPhrase), lateBy, postponed: 0 };
    const postpone = lateStart(plan, outTrack, lateBy, { minLeadSec: LEAD_MS / 1000 });
    if (postpone > 0) return { t0: t + (postpone / outRate) * 1000, lateBy, postponed: postpone };
    return { t0: minStart, lateBy, postponed: 0 };
  }

  function runTransition(plan, { from, to } = {}) {
    try {
      assertDeck(from);
      assertDeck(to);
    } catch (err) {
      return Promise.reject(err);
    }
    if (from === to) return Promise.reject(new Error('runTransition: from and to must be different decks'));
    if (!st[to].track) return Promise.reject(unplayable(`Deck ${to} has nothing loaded`));
    if (active) completeTransition(active);
    if (pausedDecks) resume();

    const outTrack = st[from].track;
    const inTrack = st[to].track;
    const { t0, lateBy, postponed } = startEpoch(plan, from, outTrack);
    if (postponed > 0) log('info', `Transition ${(lateBy).toFixed(2)} s late: starting on the next bar line (+${postponed.toFixed(2)} s)`);
    const split = splitPlan(plan, { from, to, startEpochMs: t0 });
    const inRate = Number.isFinite(plan.inRate) && plan.inRate > 0 ? plan.inRate : 1;
    const outRate = decks.state(from).rate || 1;
    // The out deck's reference grid: its outro grid when a partial analysis measured one.
    const outBeat = bpmToBeat(outTrack, { outro: true });
    const inBeat = bpmToBeat(inTrack);
    const lockable = Boolean(outBeat && inBeat && canSync(outBeat, inBeat, { inRate, outRate }));
    let inCue = Math.max(0, Number(plan.inCue) || 0);
    const playAt = split.playEpochMs;
    const tNow = now();
    // inCue is the in track's first downbeat (< 4 beats), usually far less than the pre-roll the phase lock
    // needs to seek and verify while the deck is still silent. Cue it whole bars later (bar-aligned, so the
    // downbeat still lands on the out deck's downbeat) to get at least MIN_PREROLL_MS of silent pre-roll.
    if (lockable && (inCue / inRate) * 1000 < MIN_PREROLL_MS && playAt - tNow - LEAD_MS >= MIN_PREROLL_MS) {
      const bar = 4 * inBeat.beatInterval;
      const bars = Math.ceil(((MIN_PREROLL_MS / 1000) * inRate - inCue) / bar);
      const inDur = st[to].duration || inTrack.duration || 0;
      if (bars > 0 && bars <= 4 && (!(inDur > 0) || inCue + bars * bar < inDur - 60)) inCue += bars * bar;
    }
    const preStart = Math.max(tNow + LEAD_MS, playAt - Math.min(PREROLL_MS, (inCue / inRate) * 1000));
    const startPos = Math.max(0, inCue + ((preStart - playAt) / 1000) * inRate);
    const inEvents = [{ atEpochMs: preStart, param: 'gain', value: 0, ramp: 'set' }, ...split[to].filter((e) => !(e.param === 'gain' && e.atEpochMs < preStart))];
    const outStop = split.actions.filter((a) => a.deck === from);

    return new Promise((resolve, reject) => {
      const tr = {
        plan, from, to, split, inEvents, inRate, preStart, playAt, stopAt: split.stopEpochMs, splitStopAt: split.stopEpochMs, resolve, reject, done: false, adHold: false,
        timer: null, sync: null, syncState: {}, lastSync: 0, prevSync: 0, lastSyncDt: SYNC_INTERVAL_MS / 1000, lastSeek: 0, lastNudge: inRate,
      };
      active = tr;
      st[to].playing = true;
      st[to].rate = inRate;

      const fromCancel = st[from].automationUntil > tNow ? decks.send(from, CMD.CANCEL_AUTOMATION, NEUTRAL_RESET) : Promise.resolve();
      const setup = Promise.all([
        // echoBeat: ¾ beat of each deck's track in REAL time (the track may have been analysed after load(), and
        // the deck plays at its own rate), so an echo out repeats on the grid.
        fromCancel.then(() => decks.send(from, CMD.AUTOMATE, { startEpochMs: Math.min(t0, ...split[from].map((e) => e.atEpochMs)), events: split[from], actions: outStop.map((a) => ({ atEpochMs: a.atEpochMs, action: a.action })), echoBeat: beatLength(outTrack) / outRate })),
        decks.send(to, CMD.RATE, { rate: inRate }),
        decks.send(to, CMD.AUTOMATE, { startEpochMs: Math.min(preStart, t0), events: inEvents, echoBeat: beatLength(inTrack) / inRate }),
        decks.send(to, CMD.PLAY, { atEpochMs: preStart, pos: startPos }),
      ]);
      setup.catch((err) => abortTransition(tr, unplayable(`The incoming deck did not accept the mix: ${err.message}`, err)));
      scheduleSilentCheck(to);

      if (lockable) tr.sync = { outBeat, inBeat };
      tr.timer = timers.setTimeout(() => tickTransition(), Math.max(0, tr.stopAt + 50 - now()));
      tr.poll = timers.setInterval(() => tickTransition(), 250);
    });
  }

  /** Runs on every deck heartbeat/state (not throttled in hidden tabs) and on timers. */
  function tickTransition() {
    const tr = active;
    if (!tr || tr.done) return;
    const t = now();
    if (t >= tr.stopAt + 50) return completeTransition(tr);
    if (tr.sync && t >= tr.preStart + 250 && t < tr.stopAt && t - tr.lastSync >= SYNC_INTERVAL_MS) {
      tr.lastSync = t;
      syncOnce(tr, t);
    }
  }

  function syncOnce(tr, t) {
    tr.lastSyncDt = tr.prevSync ? Math.min(1, (t - tr.prevSync) / 1000) : SYNC_INTERVAL_MS / 1000;
    tr.prevSync = t;
    const so = decks.state(tr.from);
    const si = decks.state(tr.to);
    if (!so.playing || !si.playing || so.buffering || si.buffering || so.ad || si.ad) return;
    const inGain = gainAt(gainLane(tr.inEvents), t, 0);
    // Silent: fix even small errors with a seek. Barely audible (< −18 dB): seek only for a clear flam.
    const silent = inGain < 0.05;
    const step = syncStep({
      outPos: decks.position(tr.from), inPos: decks.position(tr.to), outBeat: tr.sync.outBeat, inBeat: tr.sync.inBeat,
      inRate: tr.inRate, outRate: so.rate || 1, inGain, opts: { threshold: silent ? 0.04 : 0.2 },
      state: tr.syncState, dt: tr.lastSyncDt,
    });
    tr.lastErr = step.err;
    if (step.action === 'seek') {
      // While silent a second (verifying) seek may follow quickly; once audible, seeks are rare and spaced.
      if (t - tr.lastSeek < (silent ? SILENT_SEEK_COOLDOWN_MS : SEEK_COOLDOWN_MS)) return;
      tr.lastSeek = t;
      quiet(decks.send(tr.to, CMD.BEATSYNC_NUDGE, { seekBy: step.seekBy }));
    } else if (step.action === 'rate' && Math.abs(step.rate - tr.lastNudge) > NUDGE_EPS) {
      tr.lastNudge = step.rate;
      quiet(decks.send(tr.to, CMD.BEATSYNC_NUDGE, { rate: step.rate }));
    }
  }

  function endTransition(tr) {
    tr.done = true;
    if (active === tr) active = null;
    timers.clearTimeout(tr.timer);
    timers.clearInterval(tr.poll);
    if (tr.sync && tr.lastNudge !== tr.inRate) quiet(decks.send(tr.to, CMD.BEATSYNC_NUDGE, { rate: null }));
  }

  /** The out deck's stop: silence it, glide the in deck back to its own tempo, resolve. */
  function completeTransition(tr) {
    if (tr.done) return;
    endTransition(tr);
    st[tr.from].playing = false;
    quiet(decks.send(tr.from, CMD.STOP, {}));
    if (tr.adHold) {
      // The out deck ended (or failed) while an ad still plays on the in deck: keep that deck shut until the
      // ad is over (adEnded opens it).
      st[tr.to].adShut = true;
      quiet(decks.send(tr.to, CMD.CANCEL_AUTOMATION, NEUTRAL_RESET).then(() => decks.send(tr.to, CMD.SET_PARAM, { param: 'gain', value: 0, overSec: 0.02 })));
      tr.resolve();
      return;
    }
    // Whatever the plan left on the in deck's strip glides home (the fader is left where the plan put it).
    quiet(decks.send(tr.to, CMD.CANCEL_AUTOMATION, NEUTRAL_RESET).then(() => {
      const gain = gainAt(gainLane(tr.inEvents), Infinity, 1);
      if (gain < 0.999) return decks.send(tr.to, CMD.SET_PARAM, { param: 'gain', value: 1, overSec: 0.3 });
      return null;
    }));
    const settle = tr.split.settle;
    if (settle && Math.abs(settle.rate - tr.inRate) > 1e-4) {
      quiet(decks.send(tr.to, CMD.RATE, { rate: tr.inRate, glide: { to: settle.rate, overSec: settle.overSec, atEpochMs: Math.max(now(), settle.atEpochMs) } }));
      st[tr.to].rate = settle.rate;
    }
    tr.resolve();
  }

  /** Incoming deck failed: cancel the mix and keep the outgoing track playing normally. */
  function abortTransition(tr, err) {
    if (tr.done) return;
    endTransition(tr);
    st[tr.to].playing = false;
    quiet(decks.send(tr.to, CMD.STOP, {}));
    if (st[tr.from].playing) {
      quiet(decks.send(tr.from, CMD.CANCEL_AUTOMATION, NEUTRAL_RESET).then(() => decks.send(tr.from, CMD.SET_PARAM, { param: 'gain', value: 1, overSec: 0.2 })));
      // The out deck may already have been paused by its stop action.
      if (now() >= tr.stopAt) quiet(decks.send(tr.from, CMD.PLAY, {}));
    }
    tr.reject(err);
  }

  // ---- in-track automation (drop builds) --------------------------------------------------------------------

  function automate(deck, events, atTrackTime) {
    assertDeck(deck);
    const d = st[deck];
    if (!d.track || !Array.isArray(events) || !events.length) return;
    const rate = decks.state(deck).rate || d.rate || 1;
    const delay = (atTrackTime - decks.position(deck)) / rate;
    if (!Number.isFinite(delay) || delay < -0.5) {
      log('info', `Skipped automation on deck ${deck}: its start time has passed`);
      return;
    }
    const start = now() + Math.max(0.05, delay) * 1000;
    const out = events
      .filter((e) => e && Number.isFinite(e.t) && e.param !== 'play' && e.param !== 'stop' && Number.isFinite(e.value))
      .map((e) => ({ atEpochMs: start + (e.t / rate) * 1000, param: e.param, value: e.value, ramp: e.ramp === 'linear' || e.ramp === 'exp' ? e.ramp : 'set' }));
    if (!out.length) return;
    d.automationUntil = Math.max(...out.map((e) => e.atEpochMs));
    quiet(decks.send(deck, CMD.AUTOMATE, { startEpochMs: start, events: out }));
  }

  // ---- extras for the app -----------------------------------------------------------------------------------

  function setSound(settings) {
    sound = settings ? JSON.parse(JSON.stringify(settings)) : null;
    if (sound && Number.isFinite(sound.volume)) volume = sound.volume;
    for (const d of DECKS) applySoundTo(d);
  }

  function setVolume(v) {
    volume = Math.min(1, Math.max(0, Number(v) || 0));
    for (const d of DECKS) quiet(decks.send(d, CMD.SET_VOLUME, { v: volume }));
  }

  /** The deck free for a pre-listen: exactly one deck is live, no transition runs, and this one is idle. */
  function idleDeck() {
    if (active) return null;
    const live = DECKS.filter((d) => st[d].playing);
    if (live.length !== 1) return null;
    return other(live[0]);
  }

  /** Seconds left on the live deck in real time (0 when nothing plays or a transition is running). */
  function liveTimeLeft() {
    if (active) return 0;
    const live = DECKS.filter((d) => st[d].playing);
    if (live.length !== 1) return 0;
    const d = live[0];
    const rate = decks.state(d).rate || 1;
    return Math.max(0, (duration(d) - position(d)) / rate);
  }

  function dispose() {
    if (active) abortTransition(active, Object.assign(new Error('performer disposed'), { code: 'ABORTED' }));
    for (const off of offs) off?.();
    errorListeners.clear();
    endedListeners.clear();
  }

  return {
    get capabilities() {
      const any = nofx.A || nofx.B || decks.state('A').nofx || decks.state('B').nofx;
      return { tempo: true, eq: !any, fx: !any };
    },
    load,
    play,
    pause,
    resume,
    stop,
    position,
    duration,
    isPlaying: (deck) => (assertDeck(deck), st[deck].playing && !pausedDecks),
    runTransition,
    automate,
    onError: (fn) => errorListeners.add(fn),
    onEnded: (fn) => endedListeners.add(fn),
    setSound,
    setVolume,
    deckInfo(deck) {
      assertDeck(deck);
      const s = decks.state(deck);
      return {
        videoId: s.videoId, rate: s.rate, baseRate: s.baseRate, playing: s.playing, ad: s.ad, nofx: nofx[deck] || s.nofx,
        track: st[deck].track, live: st[deck].playing && !(active && active.to === deck), mixing: Boolean(active && (active.to === deck || active.from === deck)),
      };
    },
    track: (deck) => (assertDeck(deck), st[deck].track),
    isTransitioning: () => Boolean(active),
    transitionInfo: () => (active ? { from: active.from, to: active.to, startsAt: active.preStart, playAt: active.playAt, endsAt: active.stopAt, phaseError: active.lastErr ?? null, synced: Boolean(active.sync) } : null),
    idleDeck,
    liveTimeLeft,
    dispose,
  };
}
