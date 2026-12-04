// Deck agent: runs in the MAIN world of each www.youtube.com/embed iframe (bundled to content/deck-agent.js,
// all_frames, document_start). It only acts when the frame is framed AND its hash carries the SONARA session
// secret (#sonara=<secret>&deck=A); in any other embed on the web it does nothing.
//
// It controls the frame's <video> (tempo without pitch change, cue/play/pause/seek, ad and end detection),
// owns the deck's AudioContext graph (EQ, filters, echo, fader, sound, limiter), executes automation at
// epoch-millisecond times, records the 2x pre-listen and reports state/heartbeats to the controller.

import {
  CMD, CMD_TYPES, EVT, YTM_ORIGIN, UNPLAYABLE_YT_CODES, EMBED_CONFIG_CODES, envelope, response, validate,
  readHashParams, codedError, SEEK_MAX_GAIN,
} from '../shared/protocol.js';
import { epochNow, ctxTimeForEpoch } from '../shared/clock.js';
import { scheduleEvents } from '../../../src/audio/automation.js';
import { findVideo, watchVideo, player as findPlayer, createRateKeeper, isAdShowing, ensureAudible, clampRate, PLAYER_STATE } from './video.js';
import { createDeckGraph, createVolumeGraph, silentGraphCheck, PARAM_NAMES } from './graph.js';
import { prelisten as runPrelisten } from './recorder.js';
import { showConnectOverlay } from './overlay.js';

const STATE_MS = 100; // 10 Hz state while playing
const HEARTBEAT_MS = 200;
const PUMP_MS = 50;
const LOAD_TIMEOUT_MS = 70000; // ads included; the controller extends its 15 s timeout on 'ad' events
const LOAD_NO_PROGRESS_MS = 20000;
const END_GUARD = 0.25; // pause this far before the end so the embed never shows its end screen/autoplay
const ENDED_AT = 0.3;
const NUDGE_MAX = 0.045; // a little over the ±4 % the performer asks for while the deck is still quiet
// SEEK_MAX_GAIN (shared/protocol.js, also used by beatSync): seeks only while the fader is at most this open.
const LATE_JUMP_MS = 20; // a timed PLAY more than this late is moved forward to its intended position
const GLIDE_STEP_MAX = 0.001; // ≤ 0.1 % per step
const AGENT_KEY = Symbol.for('sonara.ytm.deckAgent');
const GLIDE_STEP_MS = 100;

/** Start the agent in this frame. Returns the agent API (for tests) or null when the frame is not a SONARA deck. */
export function startAgent({
  win = globalThis.window,
  doc = globalThis.document,
  timers = win,
  perf = win?.performance,
  AudioContextImpl = win?.AudioContext || win?.webkitAudioContext,
  MutationObserverImpl = win?.MutationObserver,
} = {}) {
  if (!win || !doc) return null;
  let framed = false;
  try {
    framed = win.top !== win;
  } catch {
    framed = true; // cross-origin top access throws only when framed
  }
  const params = readHashParams(win.location?.hash || '');
  if (!framed || !params || !params.deck) return null;
  if (win[AGENT_KEY]) return null; // already running in this frame
  const exposeForTests = Boolean(globalThis.__SONARA_TEST__);

  const { secret, deck } = params;
  const nofx = params.nofx;
  const now = () => epochNow(perf);

  let video = null;
  let p = null;
  let keeper = null;
  let graph = null;
  let ctx = null;
  let videoOff = [];
  let baseRate = 1;
  let nudge = null;
  let glide = null; // { from, to, startMs, durMs }
  let override = null; // { rate, preserve } during pre-listen
  let videoId = null;
  let mode = 'idle'; // 'idle' | 'loading' | 'prelisten'
  let endedSent = false;
  let adShowing = false;
  let lastState = 0;
  let lastHeartbeat = 0;
  let lastGraphTick = 0;
  let actions = []; // { at, fn, tag }
  let prelistenAbort = null;
  let overlay = null;
  let lastError = null; // { code, at }
  let silentChecked = false;
  let wantGraph = false;
  let lastSound = null;
  let lastVolume = null;
  let lastEchoBeat = null;
  let disposed = false;
  const playerListeners = [];

  // ---- messaging -------------------------------------------------------------------------------------------

  function post(kind, type, payload, { id, transfer } = {}) {
    if (disposed) return;
    const env = envelope(secret, kind, type, payload, { id, deck });
    try {
      if (transfer?.length) win.parent.postMessage(env, YTM_ORIGIN, transfer);
      else win.parent.postMessage(env, YTM_ORIGIN);
    } catch (err) {
      console.warn('[sonara deck] postMessage failed', err);
    }
  }
  const emit = (type, payload = {}) => post('evt', type, payload);

  function reply(req, result, transfer) {
    if (req.id === undefined) return;
    const env = response(secret, req, { ok: true, result });
    try {
      if (transfer?.length) win.parent.postMessage(env, YTM_ORIGIN, transfer);
      else win.parent.postMessage(env, YTM_ORIGIN);
    } catch (err) {
      console.warn('[sonara deck] reply failed', err);
    }
  }
  function fail(req, err) {
    if (req.id === undefined) return;
    try {
      win.parent.postMessage(response(secret, req, { ok: false, error: err?.message || String(err), code: err?.code || 'ERROR' }), YTM_ORIGIN);
    } catch {
      /* parent gone */
    }
  }

  function onMessage(e) {
    if (e.source !== win.parent || e.origin !== YTM_ORIGIN) return;
    const msg = validate(e.data, { secret, kinds: ['cmd'], types: CMD_TYPES });
    if (!msg) return;
    Promise.resolve()
      .then(() => handle(msg))
      .then(
        (res) => {
          if (res && res.__transfer) reply(msg, res.result, res.__transfer);
          else reply(msg, res ?? null);
        },
        (err) => fail(msg, err),
      );
  }

  // ---- video + player ---------------------------------------------------------------------------------------

  function currentRate() {
    if (override) return override.rate;
    if (nudge !== null) return nudge;
    if (glide) return glideValue(now());
    return baseRate;
  }
  function glideValue(t) {
    if (!glide) return baseRate;
    if (t <= glide.startMs) return glide.from;
    const x = Math.min(1, (t - glide.startMs) / glide.durMs);
    return glide.from + (glide.to - glide.from) * x;
  }

  function bindVideo(el) {
    for (const off of videoOff) off();
    videoOff = [];
    keeper?.dispose();
    video = el;
    keeper = createRateKeeper(el, { getRate: currentRate, getPreserve: () => (override ? override.preserve : true), timers });
    const on = (type, fn) => {
      el.addEventListener(type, fn);
      videoOff.push(() => el.removeEventListener(type, fn));
    };
    for (const type of ['playing', 'pause', 'seeked', 'ratechange', 'loadedmetadata', 'waiting']) on(type, () => sendState(true));
    on('timeupdate', () => checkEnd());
    on('ended', () => checkEnd(true));
    if (graph) {
      // YouTube replaced the element: the old graph can't follow it. Build a new one on the same context.
      const old = graph;
      graph = null;
      old.dispose();
      ensureGraph();
    } else if (wantGraph) {
      ensureGraph();
    }
    bindPlayer();
    sendReady();
  }

  function bindPlayer() {
    const next = findPlayer(doc);
    if (!next || next === p) return;
    p = next;
    const pl = next;
    const add = (name, fn) => {
      try {
        pl.addEventListener(name, fn);
        playerListeners.push(() => pl.removeEventListener?.(name, fn));
      } catch {
        /* older player API */
      }
    };
    add('onError', (code) => onPlayerError(typeof code === 'object' && code ? code.data : code));
    add('onStateChange', () => sendState(true));
    sendReady();
  }

  function onPlayerError(code) {
    const n = Number(code);
    lastError = { code: Number.isFinite(n) ? n : code, at: now() };
    if (mode === 'loading' || mode === 'prelisten') return; // the pending load reports it
    if (videoId) emit(EVT.ERROR, { code: lastError.code, message: errorMessage(lastError.code) });
  }

  function playerState() {
    try {
      return p?.getPlayerState?.();
    } catch {
      return undefined;
    }
  }

  function playingVideoId() {
    try {
      return p?.getVideoData?.()?.video_id || null;
    } catch {
      return null;
    }
  }

  function setAudible() {
    if (!video) return;
    if (graph?.nofx) {
      graph.tick();
      return;
    }
    ensureAudible(video, p);
  }

  // ---- audio graph ------------------------------------------------------------------------------------------

  function ensureGraph() {
    if (graph) return graph;
    if (!video) {
      wantGraph = true; // build it as soon as the <video> exists
      return null;
    }
    wantGraph = false;
    if (nofx) {
      graph = createVolumeGraph(video, { perf });
      graph.resetMix();
      restoreSound();
      return graph;
    }
    if (!ctx) {
      ctx = new AudioContextImpl({ latencyHint: 'playback' });
      ctx.onstatechange = () => {
        if (ctx.state === 'suspended' && !disposed) blocked();
      };
    }
    graph = createDeckGraph(video, { context: ctx });
    graph.onAudioProcess(onAudioTick);
    restoreSound();
    return graph;
  }

  function restoreSound() {
    if (lastSound) graph.applySound(lastSound);
    if (lastVolume !== null) graph.setVolume(lastVolume);
    if (lastEchoBeat !== null) graph.setEchoBeat(lastEchoBeat);
  }

  function onAudioTick() {
    const t = now();
    if (t - lastHeartbeat >= HEARTBEAT_MS) {
      lastHeartbeat = t;
      emit(EVT.HEARTBEAT, { epochMs: t });
    }
    pump();
  }

  function blocked() {
    emit(EVT.AUDIO_BLOCKED, {});
    if (overlay) return;
    overlay = showConnectOverlay({
      doc,
      deck,
      onTap: async () => {
        const state = graph ? await graph.resume() : 'suspended';
        if (video && video.paused && mode !== 'idle') {
          try {
            await video.play();
          } catch {
            /* the player resumes it */
          }
        }
        if (state === 'running') {
          overlay = null;
          emit(EVT.AUDIO_OK, {});
          return true;
        }
        return false;
      },
    });
  }

  // ---- timed actions ----------------------------------------------------------------------------------------

  function at(epochMs, fn, tag = 'auto') {
    const a = { at: epochMs, fn, tag };
    actions.push(a);
    actions.sort((x, y) => x.at - y.at);
    const wait = epochMs - now();
    if (wait > 6) timers.setTimeout(() => preciseRun(), Math.max(0, wait - 4));
    else pump();
    return a;
  }
  function preciseRun() {
    // Short spin for the last few ms (bounded), then run what is due.
    const next = actions[0];
    if (next) {
      const limit = now() + 6;
      while (now() < next.at && now() < limit) {
        /* spin */
      }
    }
    pump();
  }
  function cancelActions(tag) {
    actions = tag ? actions.filter((a) => a.tag !== tag) : [];
  }

  function pump() {
    const t = now();
    while (actions.length && actions[0].at <= t + 1) {
      const a = actions.shift();
      try {
        a.fn(t - a.at);
      } catch (err) {
        console.error('[sonara deck] action failed', err);
      }
    }
    if (glide && t >= glide.startMs + glide.durMs) {
      baseRate = glide.to;
      glide = null;
    }
    keeper?.apply();
    if (graph && t - lastGraphTick >= 100) {
      graph.tick((t - lastGraphTick) / 1000 || 0.1);
      lastGraphTick = t;
    }
    checkAd();
    checkEnd();
    if (video && !video.paused && t - lastState >= STATE_MS) sendState();
  }

  // ---- reports ----------------------------------------------------------------------------------------------

  function snapshot() {
    const t = now();
    const dur = video && Number.isFinite(video.duration) ? video.duration : 0;
    return {
      videoId: videoId || playingVideoId(),
      pos: video ? video.currentTime : 0,
      dur: adShowing ? 0 : dur,
      playing: Boolean(video && !video.paused && !video.ended),
      rate: video ? video.playbackRate : 1,
      baseRate,
      ad: adShowing,
      epochMs: t,
      buffering: Boolean(video && !video.paused && (video.readyState ?? 4) < 3),
      gain: faderGain(),
      nofx,
      mode,
      audio: audioState(),
    };
  }
  function sendState(force = false) {
    const t = now();
    if (!force && t - lastState < STATE_MS) return;
    lastState = t;
    emit(EVT.STATE, snapshot());
  }
  function audioState() {
    if (nofx) return 'running';
    if (!ctx) return 'none';
    return ctx.state === 'running' ? 'running' : 'suspended';
  }
  function faderGain() {
    try {
      const g = graph?.param('gain');
      return g ? Number(g.value) : 0;
    } catch {
      return 0;
    }
  }
  function sendReady() {
    emit(EVT.READY, {
      videoId: videoId || playingVideoId(),
      hasVideo: Boolean(video),
      audio: audioState(),
      rate: video ? video.playbackRate : 1,
      preservesPitch: video ? video.preservesPitch !== false : true,
      nofx,
    });
  }

  function checkAd() {
    const ad = isAdShowing(doc);
    if (ad !== adShowing) {
      adShowing = ad;
      emit(EVT.AD, { showing: ad });
      sendState(true);
    }
  }

  function checkEnd(endedEvent = false) {
    if (!video || mode !== 'idle' || adShowing || !videoId) return;
    const dur = video.duration;
    if (!Number.isFinite(dur) || dur <= 0) return;
    const t = video.currentTime;
    if (!video.paused && t >= dur - END_GUARD) {
      try {
        p?.pauseVideo?.();
      } catch {
        /* fall through */
      }
      video.pause?.();
    }
    if (!endedSent && (endedEvent || t >= dur - ENDED_AT)) {
      endedSent = true;
      emit(EVT.ENDED, { videoId, pos: t, dur });
      sendState(true);
    }
  }

  // ---- loading ----------------------------------------------------------------------------------------------

  /**
   * loadVideoById, then wait until the content (not an ad) is really playing the right video. With `pause`,
   * pause and seek to `start` exactly, so a later PLAY starts instantly from buffered media.
   */
  function loadMedia(id, start, { pause = true, keepMode = false, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(codedError('Load aborted', 'ABORTED'));
      if (!p) bindPlayer();
      if (!p) return reject(codedError('The embed player is not ready', 'NOT_READY'));
      const prevMode = mode;
      mode = keepMode ? mode : 'loading';
      lastError = null;
      const t0 = now();
      let progressAt = t0;
      let lastPos = -1;
      let finished = false;
      let triedPlay = false;
      const onAbort = () => finish(() => reject(codedError('Load aborted', 'ABORTED')));
      const finish = (fn) => {
        if (finished) return;
        finished = true;
        timers.clearInterval(timer);
        signal?.removeEventListener?.('abort', onAbort);
        if (!keepMode) mode = prevMode === 'loading' ? 'idle' : prevMode;
        fn();
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      const check = () => {
        if (finished) return;
        if (signal?.aborted) return onAbort();
        if (lastError && lastError.at >= t0) {
          const code = lastError.code;
          return finish(() => reject(errorForCode(code)));
        }
        const t = now();
        if (t - t0 > LOAD_TIMEOUT_MS) return finish(() => reject(codedError('Loading took too long', 'TIMEOUT')));
        const ad = isAdShowing(doc);
        if (ad !== adShowing) checkAd();
        if (!video) return; // the player creates its <video> on the first load
        const pos = video.currentTime;
        if (pos !== lastPos) {
          lastPos = pos;
          progressAt = t;
        }
        if (!ad && t - progressAt > LOAD_NO_PROGRESS_MS) return finish(() => reject(codedError('The video did not start', 'TIMEOUT')));
        const right = !playingVideoId() || playingVideoId() === id;
        const playing = !video.paused && (video.readyState ?? 4) >= 3 && playerState() !== PLAYER_STATE.BUFFERING;
        if (!ad && right && playing && Number.isFinite(video.duration) && video.duration > 0) {
          if (!pause) return finish(() => resolve({ duration: video.duration }));
          finished = true; // settle the pause + seek below
          timers.clearInterval(timer);
          settleCued(start).then(
            () => {
              if (!keepMode) mode = 'idle';
              resolve({ duration: video.duration });
            },
            (err) => {
              if (!keepMode) mode = 'idle';
              reject(err);
            },
          );
          return;
        }
        // Autoplay can be refused inside the frame: try a direct play() once, and report a block.
        if (!ad && right && video.paused && t - t0 > 3000 && !triedPlay) {
          triedPlay = true;
          Promise.resolve(video.play?.()).catch((err) => {
            if (err?.name === 'NotAllowedError') {
              blocked();
              finish(() => reject(codedError('The browser blocked playback in the deck', 'AUTOPLAY_BLOCKED')));
            }
          });
        }
      };
      const timer = timers.setInterval(check, 100);
      try {
        endedSent = false;
        p.loadVideoById({ videoId: id, startSeconds: Math.max(0, start || 0) });
      } catch (err) {
        return finish(() => reject(codedError(`The player refused the video: ${err.message}`, 'UNPLAYABLE')));
      }
      setAudible();
      check();
    });
  }

  async function settleCued(start) {
    try {
      p?.pauseVideo?.();
    } catch {
      /* use the element */
    }
    video.pause?.();
    await seekTo(start);
  }

  function seekTo(pos, { timeoutMs = 4000 } = {}) {
    return new Promise((resolve) => {
      if (!video) return resolve();
      const target = Math.max(0, Number(pos) || 0);
      if (Math.abs(video.currentTime - target) < 0.005) return resolve();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        video.removeEventListener('seeked', finish);
        timers.clearTimeout(timer);
        resolve();
      };
      video.addEventListener('seeked', finish);
      const timer = timers.setTimeout(finish, timeoutMs);
      video.currentTime = target;
    });
  }

  function startPlayback() {
    setAudible();
    try {
      p?.playVideo?.();
    } catch {
      /* fall back to the element */
    }
    if (video?.paused) {
      Promise.resolve(video.play?.()).catch((err) => {
        if (err?.name === 'NotAllowedError') blocked();
      });
    }
  }

  // ---- commands ---------------------------------------------------------------------------------------------

  async function handle(msg) {
    const a = msg.payload || {};
    switch (msg.type) {
      case CMD.HELLO:
        sendReady();
        return { videoId: videoId || playingVideoId(), hasVideo: Boolean(video), audio: audioState(), nofx };

      case CMD.RESUME_AUDIO: {
        ensureGraph();
        const state = graph ? await graph.resume() : 'none';
        if (state === 'suspended') blocked();
        else if (overlay) {
          overlay.remove();
          overlay = null;
          emit(EVT.AUDIO_OK, {});
        }
        return { audio: state, nofx };
      }

      case CMD.LOAD: {
        if (!a.videoId || typeof a.videoId !== 'string') throw codedError('LOAD needs a videoId', 'BAD_REQUEST');
        abortPrelisten();
        ensureGraph();
        cancelActions();
        glide = null;
        nudge = null;
        baseRate = clampRate(a.rate ?? 1);
        graph?.resetMix();
        videoId = a.videoId;
        endedSent = false;
        silentChecked = false;
        const { duration } = await loadMedia(a.videoId, Number(a.cue) || 0, { pause: true });
        keeper?.apply();
        sendState(true);
        return { duration, pos: video.currentTime };
      }

      case CMD.CUE:
      case CMD.SEEK: {
        if (!video) throw codedError('No video', 'NOT_READY');
        if (msg.type === CMD.CUE) video.pause?.();
        await seekTo(a.pos);
        endedSent = false;
        sendState(true);
        return { pos: video.currentTime };
      }

      case CMD.PLAY: {
        if (!video) throw codedError('No video', 'NOT_READY');
        ensureGraph();
        if (Number.isFinite(a.pos)) await seekTo(a.pos);
        cancelActions('play');
        const go = (lateMs = 0) => {
          if (Number.isFinite(a.pos) && lateMs > LATE_JUMP_MS) {
            // A late start (hidden tab: timed actions run on the ~85 ms audio callback): jump to where the deck
            // should be by now. The video is still paused here, so this is a cheap seek inside the buffer.
            video.currentTime = a.pos + (lateMs / 1000) * currentRate();
          }
          startPlayback();
          sendState(true);
        };
        if (Number.isFinite(a.atEpochMs) && a.atEpochMs > now() + 2) at(a.atEpochMs, go, 'play');
        else go(Number.isFinite(a.atEpochMs) ? now() - a.atEpochMs : 0);
        return { scheduled: Number.isFinite(a.atEpochMs) ? a.atEpochMs : now() };
      }

      case CMD.PAUSE:
        cancelActions('play');
        try {
          p?.pauseVideo?.();
        } catch {
          /* element below */
        }
        video?.pause?.();
        sendState(true);
        return {};

      case CMD.STOP:
        abortPrelisten();
        cancelActions();
        try {
          p?.pauseVideo?.();
        } catch {
          /* element below */
        }
        video?.pause?.();
        graph?.resetMix();
        nudge = null;
        glide = null;
        sendState(true);
        return {};

      case CMD.RATE: {
        nudge = null;
        const from = clampRate(a.rate ?? currentRate());
        if (a.glide && Number.isFinite(a.glide.to)) {
          const to = clampRate(a.glide.to);
          const steps = Math.abs(to - from) / Math.max(1e-6, from) / GLIDE_STEP_MAX;
          const durMs = Math.max((Number(a.glide.overSec) || 0) * 1000, steps * GLIDE_STEP_MS);
          const startMs = Number.isFinite(a.glide.atEpochMs) ? a.glide.atEpochMs : now();
          baseRate = from;
          glide = durMs > 0 ? { from, to, startMs, durMs } : null;
          if (!glide) baseRate = to;
          startGlideTimer();
        } else {
          baseRate = from;
          glide = null;
        }
        keeper?.apply();
        return { rate: currentRate() };
      }

      case CMD.BEATSYNC_NUDGE: {
        if (Number.isFinite(a.seekBy) && a.seekBy !== 0) {
          if (faderGain() >= SEEK_MAX_GAIN) throw codedError('Deck is audible: no seek', 'AUDIBLE');
          if (video) video.currentTime = Math.max(0, video.currentTime + a.seekBy);
        }
        if (a.rate === null || a.reset) nudge = null;
        else if (Number.isFinite(a.rate)) {
          const base = glide ? glideValue(now()) : baseRate;
          nudge = Math.min(base * (1 + NUDGE_MAX), Math.max(base * (1 - NUDGE_MAX), a.rate));
        }
        keeper?.apply();
        sendState(true);
        return { rate: currentRate() };
      }

      case CMD.AUTOMATE: {
        ensureGraph();
        if (!graph) throw codedError('No audio graph', 'NOT_READY');
        const events = Array.isArray(a.events) ? a.events.filter((e) => e && Number.isFinite(e.atEpochMs)) : [];
        if (events.length) {
          const start = Number.isFinite(a.startEpochMs) ? a.startEpochMs : Math.min(...events.map((e) => e.atEpochMs));
          const startCtx = ctxTimeForEpoch(graph.context, start, { perf, clamp: false });
          const rel = events.map((e) => ({ t: Math.max(0, (e.atEpochMs - start) / 1000), deck: 'x', param: e.param, value: e.value, ramp: e.ramp }));
          scheduleEvents(rel, (_d, name) => (PARAM_NAMES.includes(name) ? graph.param(name) : null), startCtx);
        }
        for (const act of Array.isArray(a.actions) ? a.actions : []) {
          if (!act || !Number.isFinite(act.atEpochMs)) continue;
          if (act.action === 'stop') {
            at(act.atEpochMs, () => {
              try {
                p?.pauseVideo?.();
              } catch {
                /* element below */
              }
              video?.pause?.();
              nudge = null;
              sendState(true);
            });
          } else if (act.action === 'play') {
            at(act.atEpochMs, () => {
              startPlayback();
              sendState(true);
            }, 'play');
          }
        }
        if (Number.isFinite(a.echoBeat)) {
          lastEchoBeat = a.echoBeat;
          graph.setEchoBeat(a.echoBeat);
        }
        return { scheduled: events.length };
      }

      case CMD.CANCEL_AUTOMATION: {
        cancelActions('auto');
        if (graph) {
          const t = graph.context.currentTime;
          for (const name of PARAM_NAMES) {
            const prm = graph.param(name);
            if (!prm) continue;
            const v = prm.value;
            prm.cancelScheduledValues(t);
            prm.setValueAtTime(v, t);
          }
          if (a.reset) {
            const neutral = { eqLow: 0, eqMid: 0, eqHigh: 0, hpf: 20, lpf: 20000, echo: 0, bassPunch: 0, trim: 1 };
            for (const [name, v] of Object.entries(neutral)) {
              const prm = graph.param(name);
              if (prm) prm.linearRampToValueAtTime(v, t + (Number(a.overSec) || 0.3));
            }
          }
        }
        return {};
      }

      case CMD.SET_PARAM: {
        ensureGraph();
        const prm = graph?.param(a.param);
        if (!prm || !Number.isFinite(a.value)) throw codedError(`Unknown param ${a.param}`, 'BAD_REQUEST');
        const t = graph.context.currentTime;
        const v = prm.value;
        prm.cancelScheduledValues(t);
        prm.setValueAtTime(v, t);
        if (Number(a.overSec) > 0) prm.linearRampToValueAtTime(a.value, t + Number(a.overSec));
        else prm.setValueAtTime(a.value, t);
        graph.nofx && graph.tick();
        return {};
      }

      case CMD.SET_SOUND:
        lastSound = a.settings || {};
        if (Number.isFinite(lastSound.volume)) lastVolume = lastSound.volume;
        ensureGraph();
        graph?.applySound(lastSound);
        if (lastVolume !== null) graph?.setVolume(lastVolume);
        return {};

      case CMD.SET_VOLUME:
        if (Number.isFinite(Number(a.v))) lastVolume = Number(a.v);
        ensureGraph();
        if (lastVolume !== null) graph?.setVolume(lastVolume);
        return {};

      case CMD.PRELISTEN:
        return prelistenCmd(a);

      case CMD.PRELISTEN_ABORT:
        abortPrelisten();
        return {};

      case CMD.SILENT_CHECK: {
        if (silentChecked && !a.force) return { silent: false, skipped: true };
        silentChecked = true;
        if (!graph || graph.nofx || !video) return { silent: false, skipped: true };
        const silent = await silentGraphCheck(graph, video, { windowMs: Number(a.windowMs) || 2500, timers });
        if (silent) emit(EVT.GRAPH_SILENT, { videoId });
        return { silent };
      }

      default:
        throw codedError(`Unknown command ${msg.type}`, 'BAD_REQUEST');
    }
  }

  let glideTimer = null;
  function startGlideTimer() {
    if (glideTimer) timers.clearInterval(glideTimer);
    glideTimer = timers.setInterval(() => {
      if (!glide) {
        timers.clearInterval(glideTimer);
        glideTimer = null;
        return;
      }
      pump();
    }, GLIDE_STEP_MS);
  }

  /**
   * Abort the running pre-listen (if any) and undo its deck state NOW, synchronously: the command that
   * aborted it (LOAD, PRELISTEN, STOP) sets up its own state right after, and the aborted run's own cleanup
   * (which runs later, on microtasks) is skipped because it is no longer the current run.
   */
  function abortPrelisten() {
    const c = prelistenAbort;
    prelistenAbort = null;
    if (!c) return;
    c.abort();
    prelistenCleanup();
  }

  function prelistenCleanup() {
    override = null;
    if (mode === 'prelisten') mode = 'idle';
    endedSent = true; // the pre-listened video sits near its end; never report that as the live track ending
    try {
      p?.pauseVideo?.();
    } catch {
      /* element below */
    }
    video?.pause?.();
    graph?.resetMix();
    keeper?.apply();
  }

  async function prelistenCmd(a) {
    if (!a.videoId || typeof a.videoId !== 'string') throw codedError('PRELISTEN needs a videoId', 'BAD_REQUEST');
    if (nofx) throw codedError('No pre-listen in no-FX mode', 'NO_TAP');
    abortPrelisten();
    ensureGraph();
    if (!graph) throw codedError('No audio graph', 'NOT_READY');
    if (ctx && ctx.state !== 'running') await graph.resume();
    if (ctx && ctx.state !== 'running') throw codedError('Audio is blocked in this deck', 'AUDIO_BLOCKED');
    const controller = makeAbort();
    prelistenAbort = controller;
    const isCurrent = () => prelistenAbort === controller && !controller.signal.aborted;
    cancelActions();
    glide = null;
    nudge = null;
    videoId = a.videoId;
    mode = 'prelisten';
    let lastProgress = 0;
    try {
      const res = await runPrelisten({
        video,
        graph,
        videoId: a.videoId,
        mode: a.mode === 'partial' || a.mode === 'tail' ? a.mode : 'full',
        head: Number(a.head) || 45,
        tail: Number(a.tail) || 75,
        signal: controller.signal,
        isCurrent,
        timers,
        onProgress: (fraction) => {
          const t = now();
          if (t - lastProgress > 500 || fraction >= 1) {
            lastProgress = t;
            emit(EVT.PRELISTEN_PROGRESS, { videoId: a.videoId, fraction: Math.round(fraction * 1000) / 1000 });
          }
        },
        ops: {
          load: (id) => loadMedia(id, 0, { pause: false, keepMode: true, signal: controller.signal }),
          seek: async (sec) => {
            await seekTo(sec, { timeoutMs: 8000 });
            if (isCurrent() && video.paused) startPlayback();
          },
          setPlayback: (rate, preserve) => {
            if (!isCurrent()) return; // a superseded run must not touch the deck its successor now owns
            override = rate === 1 && preserve ? null : { rate, preserve };
            keeper?.apply();
          },
          pause: () => {
            if (!isCurrent()) return;
            try {
              p?.pauseVideo?.();
            } catch {
              /* element below */
            }
            video?.pause?.();
          },
          isAd: () => isAdShowing(doc),
        },
      });
      const segments = res.segments.map((s) => ({ start: s.start, sampleRate: s.sampleRate, samples: s.samples.buffer }));
      return { __transfer: segments.map((s) => s.samples), result: { segments, duration: res.duration, videoId: a.videoId } };
    } finally {
      // Only the current run cleans up; an aborted one was cleaned up synchronously by abortPrelisten(), and
      // the deck may already belong to the LOAD/PRELISTEN that replaced it.
      if (isCurrent()) {
        prelistenAbort = null;
        override = null;
        mode = 'idle';
        endedSent = true; // the pre-listened video sits near its end; never report that as the live track ending
        keeper?.apply();
        sendState(true);
      }
    }
  }

  function makeAbort() {
    if (typeof win.AbortController === 'function') return new win.AbortController();
    if (typeof globalThis.AbortController === 'function') return new globalThis.AbortController();
    const listeners = new Set();
    const signal = { aborted: false, addEventListener: (_t, fn) => listeners.add(fn), removeEventListener: (_t, fn) => listeners.delete(fn) };
    return { signal, abort: () => { signal.aborted = true; for (const fn of listeners) fn(); } };
  }

  // ---- start ------------------------------------------------------------------------------------------------

  win.addEventListener('message', onMessage);
  const unwatch = watchVideo((el) => bindVideo(el), doc, { MutationObserverImpl });
  const pumpTimer = timers.setInterval(() => {
    if (!p) bindPlayer();
    pump();
  }, PUMP_MS);
  if (!video) {
    const v = findVideo(doc);
    if (v) bindVideo(v);
  }

  const api = {
    deck,
    secret,
    nofx,
    handle,
    snapshot,
    pump,
    get graph() {
      return graph;
    },
    get rate() {
      return currentRate();
    },
    dispose() {
      disposed = true;
      win.removeEventListener('message', onMessage);
      unwatch();
      timers.clearInterval(pumpTimer);
      if (glideTimer) timers.clearInterval(glideTimer);
      keeper?.dispose();
      for (const off of videoOff) off();
      for (const off of playerListeners) off();
      graph?.dispose();
      delete win[AGENT_KEY];
      if (exposeForTests) delete win.__sonaraDeckAgent;
    },
  };
  // Double-start guard: a non-enumerable Symbol FLAG only. The API itself (whose `handle` skips the
  // origin/secret checks of onMessage, and which holds the secret) is never put on window, except for tests.
  Object.defineProperty(win, AGENT_KEY, { value: true, configurable: true, enumerable: false, writable: false });
  if (exposeForTests) win.__sonaraDeckAgent = api;
  return api;
}

function errorMessage(code) {
  const map = {
    2: 'invalid video id',
    5: 'the HTML5 player failed',
    100: 'video not found or private',
    101: 'the owner does not allow embedding',
    150: 'the owner does not allow embedding',
    152: 'embed configuration error',
    153: 'embed configuration error (missing referrer)',
  };
  return map[code] || `player error ${code}`;
}

function errorForCode(code) {
  const n = Number(code);
  if (UNPLAYABLE_YT_CODES.includes(n)) return codedError(`YouTube can't play this here: ${errorMessage(n)}`, 'UNPLAYABLE', { ytError: n });
  if (EMBED_CONFIG_CODES.includes(n)) return codedError(errorMessage(n), 'EMBED_CONFIG', { ytError: n });
  return codedError(errorMessage(code), 'MEDIA', { ytError: code });
}

// Auto-start when bundled as the content script (not when imported by tests).
if (typeof window !== 'undefined' && typeof document !== 'undefined' && !globalThis.__SONARA_TEST__) {
  try {
    startAgent();
  } catch (err) {
    console.error('[sonara deck] failed to start', err);
  }
}
