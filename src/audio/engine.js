// SONARA Web Audio engine (browser only). Two decks → mix bus → mastering chain → output.
// No browser globals are touched at import time; everything is built in createAudioEngine.
import {
  clamp, dbToGain, softClipCurve, saturationCurve, impulseResponse, msWidthGains,
  smoothDb, loudnessGainStep, loudnessRange, compressorParams, filterFromAmount,
  delayParams, reverbWet, widthFromAmount, bassEnhancerGains, beatPhaseError, phaseCorrectionRate,
  towardZero, ceilingStageGains,
} from './dsp-curves.js';
import { GRAPHIC_BANDS, FX_NAMES, defaultSound, clampSettings, headroomDb } from './profiles.js';
import { peakDb, rmsDb, clippedRatio, createSafetyMonitor } from './safety.js';
import {
  RECORDER_PROCESSOR, MASTER_RECORDER_PROCESSOR, DEFAULT_CHUNK_FRAMES, createRecorderCore, createChunkAssembler,
  recordFrameCount, recordTimeoutMs,
} from './recorder.js';
import { createOutputRouter } from './devices.js';
import { LOOPER_PROCESSOR } from './looper.js';

const SMOOTH = 0.03;          // seconds, time constant for click-free parameter changes
const CLIP_RANGE = 4;         // soft clipper handles inputs up to +12 dBFS
const METER_INTERVAL_MS = 100;
const SYNC_INTERVAL_MS = 50;
const LOAD_TIMEOUT_MS = 20000;
const LIMITER_RATIO = 20;
// A send whose level has been set to 0 is cut off from its source after this long (≫ SMOOTH, so the level has
// decayed far below audibility first): the effect behind it then only receives silence and the browser can stop
// processing it (reverb convolution, oversampled saturation) instead of running it on a muted signal.
const SEND_IDLE_MS = 500;
// Web Audio reads Q in dB for lowpass/highpass (alpha = sin(w0) / (2·10^(Q/20))): -3.01 dB = linear 0.7071, i.e. a flat
// Butterworth response. (0.707 *dB* would be linear 1.085, a +1.75 dB resonant bump at the cutoff.)
const BUTTERWORTH_Q_DB = 20 * Math.log10(Math.SQRT1_2);
const DECK_PARAM_DEFAULTS = { gain: 1, eqLow: 0, eqMid: 0, eqHigh: 0, hpf: 20, lpf: 20000, echo: 0, reverb: 0, loop: 0 };

// ---------------------------------------------------------------------------
// Small node helpers
// ---------------------------------------------------------------------------

/**
 * BiquadFilterNode helper. `Q` is in the node's own units: dB for lowpass/highpass (default: flat Butterworth),
 * linear for peaking/bandpass/notch/allpass (pass it explicitly); shelves ignore Q.
 */
function biquad(ctx, type, frequency, { Q = (type === 'lowpass' || type === 'highpass') ? BUTTERWORTH_Q_DB : 0.707, gain = 0 } = {}) {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = frequency;
  f.Q.value = Q;
  f.gain.value = gain;
  return f;
}

function gainNode(ctx, value = 1) {
  const g = ctx.createGain();
  g.gain.value = value;
  return g;
}

function chain(...nodes) {
  for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]);
  return nodes;
}

function smoothSet(ctx, param, value) {
  param.setTargetAtTime(value, ctx.currentTime, SMOOTH);
}

/**
 * smoothSet for values recomputed on a timer (meter loop): only schedules when the target changed. Re-scheduling
 * the same target continues the same exponential approach, so skipping it sounds identical and keeps the param's
 * automation timeline from growing by one event per tick.
 */
function smoothSetter(ctx, param) {
  let last;
  return (value) => {
    if (Object.is(value, last)) return;
    last = value;
    smoothSet(ctx, param, value);
  };
}

/**
 * Connection `from → to` that is only made while the send's level is above 0. `update(level)` with the level just
 * scheduled on the send: > 0 connects at once (the level ramps up from ~0, so no click); 0 disconnects once
 * SEND_IDLE_MS of *audio* time has passed (the ramp only advances while the context runs: a suspended context
 * keeps the connection until the level has really decayed). Starts disconnected when `level` is 0.
 */
function sendGate(ctx, from, to, level) {
  const idle = SEND_IDLE_MS / 1000;
  let connected = false;
  let timer = null;
  let offAt = 0;
  function check() {
    timer = null;
    if (!connected || ctx.state === 'closed') return;
    const left = offAt + idle - ctx.currentTime;
    if (left > 0) { timer = setTimeout(check, Math.max(50, left * 1000)); return; }
    safeDisconnect(from, to);
    connected = false;
  }
  function update(next) {
    if (next > 0) {
      clearTimeout(timer);
      timer = null;
      if (!connected) { from.connect(to); connected = true; }
    } else if (connected && timer === null) {
      offAt = ctx.currentTime;
      timer = setTimeout(check, SEND_IDLE_MS);
    }
  }
  update(level);
  return {
    update,
    connected: () => connected,
    dispose() { clearTimeout(timer); timer = null; },
  };
}

function unplayable(message) {
  const err = new Error(message);
  err.code = 'UNPLAYABLE';
  return err;
}

// ---------------------------------------------------------------------------
// Deck
// ---------------------------------------------------------------------------

function safeDisconnect(node, dest) {
  try {
    if (node && typeof node.disconnect === 'function') {
      if (dest === undefined) node.disconnect();
      else node.disconnect(dest);
    }
  } catch {
    /* was not connected */
  }
}

function codedError(code, message, name) {
  const err = new Error(message);
  err.code = code;
  if (name) err.name = name;
  return err;
}

const TRANSPORT_METHODS = ['play', 'pause', 'stop', 'position', 'duration', 'rate', 'setRate', 'isPlaying'];

/**
 * Deck graph: (<audio> MediaElementSource | MediaStreamAudioSourceNode) → input (recorder tap point) → mute gate
 * → trim → EQ → HPF → LPF → fader → mix bus (+ fader → echo send). The mute gate is independent of the automated
 * params (reset() never unmutes), so a deck can be silent in the mix while it is being recorded.
 */
function createDeck(ctx, { mixBus, echoBus, reverbBus, openTap }) {
  const element = new Audio();
  element.crossOrigin = 'anonymous';
  element.preload = 'auto';
  element.preservesPitch = true;
  element.mozPreservesPitch = true;
  element.webkitPreservesPitch = true;

  const source = ctx.createMediaElementSource(element);
  const input = gainNode(ctx);
  const muteGate = gainNode(ctx);
  const trim = gainNode(ctx);
  const eqLow = biquad(ctx, 'lowshelf', 200);
  const eqMid = biquad(ctx, 'peaking', 1000, { Q: 0.7 });
  const eqHigh = biquad(ctx, 'highshelf', 3500);
  const hpf = biquad(ctx, 'highpass', 20);
  const lpf = biquad(ctx, 'lowpass', 20000);
  const fader = gainNode(ctx);
  const echoSend = gainNode(ctx, 0);
  chain(source, input, muteGate, trim, eqLow, eqMid, eqHigh, hpf, lpf, fader, mixBus);
  chain(fader, echoSend, echoBus);
  const reverbSend = gainNode(ctx, 0);
  chain(fader, reverbSend, reverbBus);

  const params = {
    gain: fader.gain, eqLow: eqLow.gain, eqMid: eqMid.gain, eqHigh: eqHigh.gain,
    hpf: hpf.frequency, lpf: lpf.frequency, echo: echoSend.gain, reverb: reverbSend.gain,
    loop: null, // seconds, once the looper worklet is in the chain (insertLooper)
  };

  /** Put the beat looper (an AudioWorkletNode, see looper.js) between the recorder tap point and the mute gate. */
  function insertLooper(node) {
    const loop = node.parameters?.get('loop');
    if (params.loop || !loop) return;
    input.connect(node);
    node.connect(muteGate);
    safeDisconnect(input, muteGate);
    params.loop = loop;
  }

  // --- stream source (YouTube capture) ---------------------------------------
  let stream = null;
  let streamSource = null;
  let streamTrackCleanup = null;
  let transport = null; // performer-provided { position, duration, rate, setRate, isPlaying, play, pause, stop }
  let streamRate = 1;
  let muted = false;
  const endedListeners = new Set();
  const recordings = new Set(); // { fail(err) }

  function validTransport(t) {
    if (t == null) return null;
    if (typeof t !== 'object') throw new TypeError('transport must be an object');
    return t;
  }

  function callTransport(name, ...args) {
    const fn = transport && transport[name];
    return typeof fn === 'function' ? fn.apply(transport, args) : undefined;
  }

  function attachStream(newStream, { transport: t } = {}) {
    const tracks = newStream && typeof newStream.getAudioTracks === 'function' ? newStream.getAudioTracks() : [];
    if (!tracks.length) throw codedError('NO_AUDIO_TRACK', 'attachStream needs a MediaStream with an audio track');
    if (typeof ctx.createMediaStreamSource !== 'function') {
      throw codedError('UNSUPPORTED', 'This browser cannot mix a live stream (no MediaStreamAudioSourceNode)');
    }
    const nextTransport = validTransport(t);
    cancelPendingLoad('stream attached'); // a pending element load must not seek/resolve on a stream deck
    if (stream) detachStream({ reason: 'replaced', silent: true });
    const node = ctx.createMediaStreamSource(newStream);
    element.pause();
    safeDisconnect(source, input);
    node.connect(input);
    stream = newStream;
    streamSource = node;
    transport = nextTransport;
    streamRate = 1;

    const onEnded = () => {
      if (stream !== newStream) return;
      // Every audio track ended (tab closed, capture stopped): the source is dead, so drop it.
      if (tracks.every((tr) => tr.readyState === 'ended')) detachStream({ reason: 'ended' });
    };
    for (const tr of tracks) tr.addEventListener?.('ended', onEnded);
    streamTrackCleanup = () => { for (const tr of tracks) tr.removeEventListener?.('ended', onEnded); };
  }

  /**
   * Back to the <audio> element source. Does not stop the stream's tracks (the capture bridge owns them).
   * Running recordings reject with code 'STREAM_ENDED' (their samples so far in `err.partial`).
   */
  function detachStream({ reason = 'detached', silent = false } = {}) {
    if (!stream) return false;
    const old = stream;
    streamTrackCleanup?.();
    streamTrackCleanup = null;
    safeDisconnect(streamSource, input);
    safeDisconnect(streamSource);
    source.connect(input);
    stream = null;
    streamSource = null;
    transport = null;
    streamRate = 1;
    for (const r of [...recordings]) {
      r.fail(codedError('STREAM_ENDED', `deck stream ${reason} during recording`));
    }
    if (!silent) {
      for (const fn of [...endedListeners]) {
        try { fn({ stream: old, reason }); } catch (err) { console.error('[sonara] streamEnded listener failed', err); }
      }
    }
    return true;
  }

  function setTransport(t) {
    if (!stream) throw codedError('NO_STREAM', 'setTransport needs an attached stream');
    transport = validTransport(t);
  }

  // --- element transport -------------------------------------------------------
  /**
   * Load `url` and seek to `cue`. A newer load() (or a stream attach) on the same deck supersedes a pending one:
   * its listeners are removed at once and its promise rejects with code 'SUPERSEDED', so a stale 'loadedmetadata'
   * handler can never seek the new track to the old cue.
   */
  let pendingLoad = null; // { cancel(err) }

  function cancelPendingLoad(reason) {
    if (!pendingLoad) return;
    const p = pendingLoad;
    pendingLoad = null;
    p.cancel(codedError('SUPERSEDED', `deck load superseded (${reason})`));
  }

  function load(url, { cue = 0, rate = 1 } = {}) {
    cancelPendingLoad('new load');
    if (stream) detachStream({ reason: 'load' });
    return new Promise((resolve, reject) => {
      let settled = false;
      const entry = {
        cancel: (err) => { if (settle()) reject(err); },
      };
      const settle = () => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        element.removeEventListener('loadedmetadata', onMeta);
        element.removeEventListener('seeked', onReady);
        element.removeEventListener('error', onError);
        if (pendingLoad === entry) pendingLoad = null;
        return true;
      };
      const onReady = () => { if (settle()) resolve(); };
      const onError = () => {
        if (settle()) reject(unplayable(`Cannot play audio (${element.error?.message || element.error?.code || 'load error'})`));
      };
      const onMeta = () => {
        if (settled) return;
        const target = clamp(cue || 0, 0, Number.isFinite(element.duration) ? element.duration : Infinity);
        if (target > 0) {
          element.addEventListener('seeked', onReady, { once: true });
          element.currentTime = target;
        } else {
          onReady();
        }
      };
      const timer = setTimeout(() => { if (settle()) reject(unplayable('Timed out loading audio')); }, LOAD_TIMEOUT_MS);
      pendingLoad = entry;
      element.pause();
      element.addEventListener('loadedmetadata', onMeta, { once: true });
      element.addEventListener('error', onError, { once: true });
      element.src = url;
      setRate(rate);
      element.load();
    });
  }

  function setRate(r) {
    const rate = clamp(Number.isFinite(r) ? r : 1, 0.5, 2);
    if (stream) {
      // Stream decks: the performer applies the rate in the deck tab (bridge.setRate).
      streamRate = rate;
      const res = callTransport('setRate', rate);
      if (res && typeof res.catch === 'function') res.catch(() => {});
      return;
    }
    element.defaultPlaybackRate = rate;
    element.playbackRate = rate;
  }

  function finiteOr(value, fallback) {
    const v = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(v) ? v : fallback;
  }

  function streamLive() {
    const tracks = stream?.getAudioTracks?.() ?? [];
    return tracks.some((t) => t.readyState !== 'ended');
  }

  // --- recorder tap ------------------------------------------------------------
  /**
   * Record this deck's input (pre-mute, pre-EQ, pre-fader) as mono. The tap never feeds the mix: it ends in a
   * silent sink. Resolves a Float32Array of round(seconds × sampleRate) samples with `.sampleRate` set,
   * and `.startTime` (context time of the first sample) where the browser has AudioWorklet.
   * Rejects with `.code` 'ABORTED' (signal), 'STREAM_ENDED' (stream detached/ended), 'RECORD_TIMEOUT',
   * 'RECORDER_UNAVAILABLE'; rejections carry the samples captured so far in `err.partial`.
   */
  function record({ seconds, signal, timeoutMs } = {}) {
    let frames;
    try {
      frames = recordFrameCount(seconds, ctx.sampleRate);
    } catch (err) {
      return Promise.reject(err);
    }
    if (signal?.aborted) return Promise.reject(codedError('ABORTED', 'recording aborted', 'AbortError'));
    const assembler = createChunkAssembler(frames);
    return new Promise((resolve, reject) => {
      let tap = null;
      let startedAt; // context time of the first sample (AudioWorklet only)
      let finished = false;
      let timer = null;
      const entry = { fail: (err) => finish(err) };
      const onAbort = () => finish(codedError('ABORTED', 'recording aborted', 'AbortError'));

      function finish(err) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        recordings.delete(entry);
        if (tap) {
          safeDisconnect(input, tap.node);
          tap.close();
        }
        if (err) {
          err.partial = assembler.partial();
          err.partial.sampleRate = ctx.sampleRate;
          reject(err);
        } else {
          const samples = assembler.result();
          samples.sampleRate = ctx.sampleRate;
          if (startedAt !== undefined) samples.startTime = startedAt;
          resolve(samples);
        }
      }

      recordings.add(entry);
      signal?.addEventListener?.('abort', onAbort, { once: true });
      openTap(frames, (chunk, startTime) => {
        if (finished) return;
        if (startedAt === undefined) startedAt = startTime;
        assembler.push(chunk);
        if (assembler.done) finish(null);
      }).then((t) => {
        if (finished) { t.close(); return; }
        tap = t;
        input.connect(t.node);
        const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : recordTimeoutMs(seconds);
        timer = setTimeout(() => finish(codedError('RECORD_TIMEOUT', `recording did not finish within ${ms} ms`)), ms);
      }, (err) => finish(err?.code ? err : codedError('RECORDER_UNAVAILABLE', `recorder unavailable: ${err?.message || err}`)));
    });
  }

  function setMuted(m) {
    muted = !!m;
    smoothSet(ctx, muteGate.gain, muted ? 0 : 1);
  }

  /** Cancel automation and return every deck param to neutral. */
  function reset() {
    for (const [name, value] of Object.entries(DECK_PARAM_DEFAULTS)) {
      if (!params[name]) continue;
      params[name].cancelScheduledValues(ctx.currentTime);
      params[name].setValueAtTime(value, ctx.currentTime);
    }
  }

  // With a stream attached, transport calls go to the performer's transport (when it provides that method);
  // without one they are harmless: play/pause/stop no-ops, position/duration 0, rate = last setRate value.
  return {
    element,
    load,
    play() {
      if (stream) return Promise.resolve(callTransport('play'));
      return element.play();
    },
    pause() {
      if (stream) { callTransport('pause'); return; }
      element.pause();
    },
    stop() {
      if (stream) { callTransport('stop'); return; }
      element.pause();
      if (element.readyState > 0) element.currentTime = 0;
    },
    position() {
      if (stream) return Math.max(0, finiteOr(callTransport('position'), 0));
      return element.currentTime || 0;
    },
    duration() {
      if (stream) return Math.max(0, finiteOr(callTransport('duration'), 0));
      return Number.isFinite(element.duration) ? element.duration : 0;
    },
    setRate,
    rate() {
      if (stream) return finiteOr(callTransport('rate'), streamRate);
      return element.playbackRate;
    },
    isPlaying() {
      if (stream) {
        const v = callTransport('isPlaying');
        return typeof v === 'boolean' ? v && streamLive() : false;
      }
      return !element.paused && !element.ended;
    },
    param: (name) => params[name] ?? null,
    insertLooper,
    reset,
    attachStream,
    detachStream: () => detachStream(),
    setTransport,
    /** 'element' | 'stream' */
    sourceType: () => (stream ? 'stream' : 'element'),
    get stream() { return stream; },
    onStreamEnded(fn) {
      if (typeof fn !== 'function') throw new TypeError('listener must be a function');
      endedListeners.add(fn);
      return () => endedListeners.delete(fn);
    },
    record,
    setMuted,
    isMuted: () => muted,
    /** Internal: reject running recordings (engine dispose). */
    _failRecordings(err) { for (const r of [...recordings]) r.fail(err); },
  };
}

// ---------------------------------------------------------------------------
// Recorder taps (AudioWorklet preferred, ScriptProcessor fallback)
// ---------------------------------------------------------------------------

const DEFAULT_WORKLET_URL = new URL('./recorder-worklet.js', import.meta.url).href;

function createTapFactory(ctx, { sink, workletUrl, WorkletNode }) {
  let modulePromise = null;
  let lastPath = null;

  function loadWorklet() {
    if (!modulePromise) {
      modulePromise = (ctx.audioWorklet && typeof ctx.audioWorklet.addModule === 'function' && typeof WorkletNode === 'function')
        ? Promise.resolve(ctx.audioWorklet.addModule(workletUrl)).then(() => true, (err) => {
          console.warn('[sonara] recorder worklet failed to load, using ScriptProcessor', err);
          return false;
        })
        : Promise.resolve(false);
    }
    return modulePromise;
  }

  /** A beat looper node (see looper.js), or null when this browser has no AudioWorklet. */
  async function createLooper() {
    if (!(await loadWorklet())) return null;
    return new WorkletNode(ctx, LOOPER_PROCESSOR, {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
      channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers',
    });
  }

  function workletTap(frames, onChunk) {
    const node = new WorkletNode(ctx, RECORDER_PROCESSOR, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      processorOptions: { frames, chunkFrames: DEFAULT_CHUNK_FRAMES },
    });
    node.port.onmessage = (event) => {
      const msg = event.data;
      if (msg && msg.type === 'chunk' && msg.chunk) onChunk(msg.chunk, Number.isFinite(msg.frame) ? msg.frame / ctx.sampleRate : undefined);
    };
    node.connect(sink);
    return {
      node,
      path: 'worklet',
      close() {
        try { node.port.postMessage({ type: 'stop' }); } catch { /* closed */ }
        node.port.onmessage = null;
        safeDisconnect(node);
      },
    };
  }

  function scriptTap(frames, onChunk) {
    const node = ctx.createScriptProcessor(DEFAULT_CHUNK_FRAMES, 2, 1);
    const core = createRecorderCore({ frames, chunkFrames: DEFAULT_CHUNK_FRAMES, emit: (chunk) => onChunk(chunk) });
    node.onaudioprocess = (event) => {
      const ib = event.inputBuffer;
      const channels = [];
      for (let c = 0; c < ib.numberOfChannels; c++) channels.push(ib.getChannelData(c));
      core.process(channels, ib.length);
      const ob = event.outputBuffer;
      if (ob) for (let c = 0; c < ob.numberOfChannels; c++) ob.getChannelData(c).fill(0);
    };
    node.connect(sink); // a ScriptProcessor only runs while connected to the destination (through the silent sink)
    return {
      node,
      path: 'script',
      close() {
        node.onaudioprocess = null;
        safeDisconnect(node);
      },
    };
  }

  /** Open-ended stereo tap for the master recorder: onChunk(left, right) per chunk; close() → Promise (tail flushed). */
  function stereoWorkletTap(onChunk) {
    const node = new WorkletNode(ctx, MASTER_RECORDER_PROCESSOR, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      processorOptions: { chunkFrames: DEFAULT_CHUNK_FRAMES },
    });
    let ended = null;
    const endedPromise = new Promise((resolve) => { ended = resolve; });
    node.port.onmessage = (event) => {
      const msg = event.data;
      if (msg && msg.type === 'stereo' && msg.left) onChunk(msg.left, msg.right || msg.left);
      else if (msg && msg.type === 'end') ended();
    };
    node.connect(sink);
    let closing = null;
    return {
      node,
      path: 'worklet',
      close({ waitMs = 1000 } = {}) {
        if (closing) return closing;
        try { node.port.postMessage({ type: 'stop' }); } catch { ended(); }
        // The tail arrives asynchronously; never wait forever on a suspended/closed context.
        closing = Promise.race([endedPromise, new Promise((r) => setTimeout(r, waitMs))]).then(() => {
          node.port.onmessage = null;
          safeDisconnect(node);
        });
        return closing;
      },
    };
  }

  function stereoScriptTap(onChunk) {
    const node = ctx.createScriptProcessor(DEFAULT_CHUNK_FRAMES, 2, 1);
    node.channelCount = 2;
    node.channelCountMode = 'explicit';
    node.onaudioprocess = (event) => {
      const ib = event.inputBuffer;
      const left = Float32Array.from(ib.getChannelData(0));
      const right = ib.numberOfChannels > 1 ? Float32Array.from(ib.getChannelData(1)) : Float32Array.from(left);
      onChunk(left, right);
      const ob = event.outputBuffer;
      if (ob) for (let c = 0; c < ob.numberOfChannels; c++) ob.getChannelData(c).fill(0);
    };
    node.connect(sink);
    return {
      node,
      path: 'script',
      close() {
        node.onaudioprocess = null;
        safeDisconnect(node);
        return Promise.resolve();
      },
    };
  }

  async function openStereo(onChunk) {
    if (await loadWorklet()) {
      try {
        return stereoWorkletTap(onChunk);
      } catch (err) {
        console.warn('[sonara] master recorder worklet node failed, using ScriptProcessor', err);
      }
    }
    if (typeof ctx.createScriptProcessor === 'function') return stereoScriptTap(onChunk);
    throw codedError('RECORDER_UNAVAILABLE', 'No AudioWorklet or ScriptProcessor available for recording');
  }

  async function open(frames, onChunk) {
    if (await loadWorklet()) {
      try {
        const tap = workletTap(frames, onChunk);
        lastPath = tap.path;
        return tap;
      } catch (err) {
        console.warn('[sonara] recorder worklet node failed, using ScriptProcessor', err);
      }
    }
    if (typeof ctx.createScriptProcessor === 'function') {
      const tap = scriptTap(frames, onChunk);
      lastPath = tap.path;
      return tap;
    }
    throw codedError('RECORDER_UNAVAILABLE', 'No AudioWorklet or ScriptProcessor available for recording');
  }

  return { open, openStereo, createLooper, path: () => lastPath };
}

// ---------------------------------------------------------------------------
// Master chain sections
// ---------------------------------------------------------------------------

/** Feedback delay shared by the decks' echo sends (DJ "echo out"). */
function createEchoBus(ctx, output) {
  const input = gainNode(ctx);
  const delay = ctx.createDelay(4);
  delay.delayTime.value = 0.375;
  const feedback = gainNode(ctx, 0.5);
  const tone = biquad(ctx, 'bandpass', 1800, { Q: 0.5 }); // thinner repeats, no bass build-up
  chain(input, delay, tone, feedback, delay);
  tone.connect(output);
  return { input, delay };
}

/** Reverb shared by the decks' reverb sends (reverb exits): the tail rings on after the fader has closed. */
function createReverbBus(ctx, output) {
  const input = gainNode(ctx);
  const convolver = ctx.createConvolver();
  const [left, right] = impulseResponse(ctx.sampleRate);
  const ir = ctx.createBuffer(2, left.length, ctx.sampleRate);
  ir.copyToChannel(left, 0);
  ir.copyToChannel(right, 1);
  convolver.buffer = ir;
  chain(input, biquad(ctx, 'highpass', 250), convolver, output); // no reverb on kick and bass
  return { input };
}

/** Parallel bass enhancer: dry path through a 50 Hz sub shelf + saturated low band harmonics. */
function createBassEnhancer(ctx) {
  const input = gainNode(ctx);
  const output = gainNode(ctx);
  const sub = biquad(ctx, 'lowshelf', 50);
  chain(input, sub, output);

  const lp1 = biquad(ctx, 'lowpass', 120);
  const lp2 = biquad(ctx, 'lowpass', 120); // 24 dB/oct so only the low band is saturated
  const drive = gainNode(ctx, 2);
  const shaper = ctx.createWaveShaper();
  shaper.curve = saturationCurve(2048, 2.5);
  shaper.oversample = '4x';
  const harmonicsHp = biquad(ctx, 'highpass', 90); // keep the added harmonics, not more fundamental
  const harmonics = gainNode(ctx, 0);
  chain(lp1, lp2, drive, shaper, harmonicsHp, harmonics, output);
  // The harmonic path (two filters and a 4x oversampled shaper) only gets the signal while it is audible.
  const gate = sendGate(ctx, input, lp1, 0);
  return { input, output, sub, harmonics, gate };
}

/** Stereo width as an L/R matrix (equivalent to M/S with side gain = width). */
function createWidth(ctx) {
  const input = gainNode(ctx);
  // Force stereo so mono files are duplicated to both sides before the matrix.
  input.channelCount = 2;
  input.channelCountMode = 'explicit';
  input.channelInterpretation = 'speakers';
  const split = ctx.createChannelSplitter(2);
  const merge = ctx.createChannelMerger(2);
  const ll = gainNode(ctx), rl = gainNode(ctx, 0), lr = gainNode(ctx, 0), rr = gainNode(ctx);
  input.connect(split);
  split.connect(ll, 0); ll.connect(merge, 0, 0);
  split.connect(rl, 1); rl.connect(merge, 0, 0);
  split.connect(lr, 0); lr.connect(merge, 0, 1);
  split.connect(rr, 1); rr.connect(merge, 0, 1);
  function set(width) {
    const { direct, cross } = msWidthGains(width);
    for (const g of [ll, rr]) smoothSet(ctx, g.gain, direct);
    for (const g of [rl, lr]) smoothSet(ctx, g.gain, cross);
  }
  return { input, output: merge, set };
}

/** Compressor output + reverb/delay sends summed into one bus. */
function createFxSends(ctx, input) {
  const output = gainNode(ctx);
  input.connect(output);

  const reverbSend = gainNode(ctx, 0);
  const convolver = ctx.createConvolver();
  const [left, right] = impulseResponse(ctx.sampleRate);
  const ir = ctx.createBuffer(2, left.length, ctx.sampleRate);
  ir.copyToChannel(left, 0);
  ir.copyToChannel(right, 1);
  convolver.buffer = ir;
  const reverbLowCut = biquad(ctx, 'highpass', 200); // no muddy reverb on kick/bass
  chain(reverbSend, reverbLowCut, convolver, output);
  // The sends start at 0: they are connected to the bus only while their level is above 0 (sendGate), so a
  // switched-off reverb does not keep convolving silence-times-zero. The tail already in the reverb/delay still
  // plays out, because only the input side is cut.
  const reverbGate = sendGate(ctx, input, reverbSend, 0);

  const delaySend = gainNode(ctx, 0);
  const delay = ctx.createDelay(2);
  delay.delayTime.value = 0.375;
  const feedback = gainNode(ctx, 0);
  const damp = biquad(ctx, 'lowpass', 5000);
  chain(delaySend, delay, damp, feedback, delay);
  damp.connect(output);
  const delayGate = sendGate(ctx, input, delaySend, 0);
  return { output, reverbSend, delaySend, delay, feedback, reverbGate, delayGate };
}

function createMeterTap(ctx, input) {
  const split = ctx.createChannelSplitter(2);
  const analysers = [0, 1].map((ch) => {
    const a = ctx.createAnalyser();
    a.fftSize = 2048;
    split.connect(a, ch);
    return a;
  });
  input.connect(split);
  const buffer = new Float32Array(2048);
  /** Calls fn(samples) for each channel's latest block. */
  return (fn) => analysers.map((a) => { a.getFloatTimeDomainData(buffer); return fn(buffer); });
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

/**
 * @param {object} [o]
 * @param {AudioContext} [o.context]
 * @param {MediaDevices} [o.mediaDevices]          for output devices (default navigator.mediaDevices)
 * @param {() => HTMLAudioElement} [o.createAudioElement] for the setSinkId fallback path
 * @param {string} [o.recorderWorkletUrl]          default: /src/audio/recorder-worklet.js next to this module
 * @param {typeof AudioWorkletNode} [o.AudioWorkletNode]
 */
export function createAudioEngine({
  context, mediaDevices, createAudioElement, recorderWorkletUrl, AudioWorkletNode: WorkletNode,
} = {}) {
  const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
  const ctx = context ?? new AudioCtx({ latencyHint: 'playback' });
  let settings = clampSettings(defaultSound());

  // --- master chain -------------------------------------------------------
  const mixBus = gainNode(ctx);
  const headroom = gainNode(ctx);
  const graphic = GRAPHIC_BANDS.map((f) => biquad(ctx, 'peaking', f, { Q: 1.41 })); // octave bands
  const parametric = [0, 1].map(() => biquad(ctx, 'peaking', 1000, { Q: 1 }));
  const toneBass = biquad(ctx, 'lowshelf', 120);
  const toneMid = biquad(ctx, 'peaking', 1000, { Q: 0.7 });
  const toneTreble = biquad(ctx, 'highshelf', 6000);
  const enhancer = createBassEnhancer(ctx);
  const punch = biquad(ctx, 'lowshelf', 100); // master 'bassPunch' (dB) for drops
  const songs = gainNode(ctx); // both decks, before the drum machine joins them (songBus)
  songs.connect(mixBus);
  const fxLpf = biquad(ctx, 'lowpass', 20000);
  const fxHpf = biquad(ctx, 'highpass', 20);
  const width = createWidth(ctx);
  const compressor = ctx.createDynamicsCompressor();
  const sends = createFxSends(ctx, compressor);
  const loudness = gainNode(ctx);
  const volume = gainNode(ctx);
  const limiter = ctx.createDynamicsCompressor();
  limiter.knee.value = 0;
  limiter.ratio.value = LIMITER_RATIO;
  limiter.attack.value = 0.001;
  limiter.release.value = 0.1;
  // DynamicsCompressorNode always adds makeup gain (0.57·|ceiling| dB at ratio 20, knee 0); this fixed gain
  // cancels it so the limiter's output really sits at the ceiling. Set from the ceiling in setCeiling().
  const limiterMakeup = gainNode(ctx);
  const safetyTrim = gainNode(ctx);
  // Soft clipper scaled to the ceiling: clipIn maps the ceiling to curve input 1/range and clipOut maps the curve's
  // asymptote (just under 1) back to the ceiling, so the clipper's knee and hard limit follow ceilingDb.
  const clipIn = gainNode(ctx, 1 / CLIP_RANGE);
  const clipper = ctx.createWaveShaper();
  clipper.curve = softClipCurve(4096, { knee: 0.9, range: CLIP_RANGE });
  clipper.oversample = '4x';
  const clipOut = gainNode(ctx);
  const output = gainNode(ctx);
  // What reaches this device's speakers. Taps (recorder, cast, meters, visualiser) read `output`, before it, so the
  // computer can go quiet while the mix plays on a Chromecast (setLocalMute).
  const speakers = gainNode(ctx);
  let localMuted = false;

  chain(mixBus, headroom, ...graphic, ...parametric, toneBass, toneMid, toneTreble, enhancer.input);
  chain(enhancer.output, punch, fxLpf, fxHpf, width.input);
  chain(width.output, compressor);
  chain(sends.output, loudness, volume, limiter, limiterMakeup, safetyTrim, clipIn, clipper, clipOut, output, speakers, ctx.destination);
  const echo = createEchoBus(ctx, mixBus);
  const reverb = createReverbBus(ctx, mixBus);

  const readLevelIn = createMeterTap(ctx, sends.output); // pre-normaliser, feeds loudness
  const readOutput = createMeterTap(ctx, output);

  // Recorder taps end here: a muted gain into the destination keeps them rendering without reaching any output.
  const recordSink = gainNode(ctx, 0);
  recordSink.connect(ctx.destination);
  const taps = createTapFactory(ctx, {
    sink: recordSink,
    workletUrl: recorderWorkletUrl || DEFAULT_WORKLET_URL,
    WorkletNode: WorkletNode || globalThis.AudioWorkletNode,
  });

  const decks = {
    A: createDeck(ctx, { mixBus: songs, echoBus: echo.input, reverbBus: reverb.input, openTap: taps.open }),
    B: createDeck(ctx, { mixBus: songs, echoBus: echo.input, reverbBus: reverb.input, openTap: taps.open }),
  };

  const router = createOutputRouter({
    context: ctx,
    output: speakers,
    mediaDevices: mediaDevices ?? globalThis.navigator?.mediaDevices,
    createAudioElement,
  });

  // The loopers go into the signal path as soon as the worklet module has loaded; until then the decks play without.
  for (const deck of Object.values(decks)) {
    taps.createLooper().then((node) => { if (node) deck.insertLooper(node); })
      .catch((err) => console.warn('[sonara] beat looper unavailable', err));
  }

  // --- techno style (src/audio/drumMachine.js) ------------------------------
  let styleBus = null;
  /**
   * The drum bus and the controls for what the songs do under the drums: { drums, carve: [two low cuts], level, pump }.
   * The filters join the signal path with the first call; all start neutral.
   */
  function songBus() {
    if (!styleBus) {
      const cuts = [biquad(ctx, 'highpass', 20), biquad(ctx, 'highpass', 20)];
      const level = gainNode(ctx), pump = gainNode(ctx), drums = gainNode(ctx);
      chain(songs, ...cuts, level, pump, mixBus);
      safeDisconnect(songs, mixBus);
      drums.connect(mixBus);
      styleBus = { drums, carve: cuts.map((f) => f.frequency), level: level.gain, pump: pump.gain };
    }
    return styleBus;
  }

  // --- settings -------------------------------------------------------------
  function updateHeadroom() {
    smoothSet(ctx, headroom.gain, dbToGain(headroomDb(settings)));
  }

  function setVolume(v) {
    settings = clampSettings({ ...settings, volume: v });
    // Squared taper: closer to perceived loudness than a linear fader.
    smoothSet(ctx, volume.gain, settings.volume * settings.volume);
  }

  function setEq(eq) {
    settings = clampSettings({ ...settings, eq: { ...settings.eq, ...eq } });
    smoothSet(ctx, toneBass.gain, settings.eq.bass);
    smoothSet(ctx, toneMid.gain, settings.eq.mid);
    smoothSet(ctx, toneTreble.gain, settings.eq.treble);
    updateHeadroom();
  }

  function setGraphic(values) {
    settings = clampSettings({ ...settings, graphic: values });
    settings.graphic.forEach((db, i) => smoothSet(ctx, graphic[i].gain, db));
    updateHeadroom();
  }

  function setParametric(bands) {
    settings = clampSettings({ ...settings, parametric: bands });
    settings.parametric.forEach((b, i) => {
      smoothSet(ctx, parametric[i].frequency, b.freq);
      smoothSet(ctx, parametric[i].gain, b.gain);
      smoothSet(ctx, parametric[i].Q, b.q);
    });
    updateHeadroom();
  }

  function setBassBoost(boost) {
    settings = clampSettings({ ...settings, bassBoost: { ...settings.bassBoost, ...boost } });
    const { harmonics, subDb } = bassEnhancerGains(settings.bassBoost);
    smoothSet(ctx, enhancer.harmonics.gain, harmonics);
    enhancer.gate.update(harmonics);
    smoothSet(ctx, enhancer.sub.gain, subDb);
    updateHeadroom();
  }

  function applyCompressor() {
    const { enabled, amount } = settings.fx.compressor;
    const p = compressorParams(settings.dynamics.compressor, enabled ? amount : 0);
    smoothSet(ctx, compressor.threshold, p.threshold);
    smoothSet(ctx, compressor.ratio, p.ratio);
    compressor.attack.value = p.attack;
    compressor.release.value = p.release;
    compressor.knee.value = p.knee;
  }

  const FX_APPLY = {
    reverb: ({ enabled, amount }) => {
      const wet = reverbWet(amount, enabled);
      smoothSet(ctx, sends.reverbSend.gain, wet);
      sends.reverbGate.update(wet);
    },
    delay: ({ enabled, amount }) => {
      const p = delayParams(amount, enabled);
      smoothSet(ctx, sends.delaySend.gain, p.wet);
      smoothSet(ctx, sends.feedback.gain, p.feedback);
      sends.delayGate.update(p.wet);
    },
    width: ({ enabled, amount }) => width.set(widthFromAmount(amount, enabled)),
    compressor: applyCompressor,
    loudness: () => {}, // applied continuously by the meter loop
    filter: ({ enabled, amount }) => {
      const { lpf, hpf } = filterFromAmount(amount, enabled);
      smoothSet(ctx, fxLpf.frequency, lpf);
      smoothSet(ctx, fxHpf.frequency, hpf);
    },
  };

  function setFx(name, value) {
    if (!FX_NAMES.includes(name)) throw new Error(`Unknown effect: ${name}`);
    settings = clampSettings({ ...settings, fx: { ...settings.fx, [name]: { ...settings.fx[name], ...value } } });
    FX_APPLY[name](settings.fx[name]);
  }

  function setCeiling(db) {
    settings = clampSettings({ ...settings, dynamics: { ...settings.dynamics, ceilingDb: db } });
    appliedCeilingDb = settings.dynamics.ceilingDb;
    smoothSet(ctx, limiter.threshold, appliedCeilingDb);
    const stage = ceilingStageGains(appliedCeilingDb, { ratio: LIMITER_RATIO, range: CLIP_RANGE });
    smoothSet(ctx, limiterMakeup.gain, stage.makeup);
    smoothSet(ctx, clipIn.gain, stage.clipIn);
    smoothSet(ctx, clipOut.gain, stage.clipOut);
    // Keep the current safety trim: it only recovers through the monitor's slow path, never via a profile switch.
    monitor.setCeiling(appliedCeilingDb);
  }

  function applySettings(next) {
    const s = clampSettings(next);
    settings = s;
    setVolume(s.volume);
    setEq(s.eq);
    setGraphic(s.graphic);
    setParametric(s.parametric);
    setBassBoost(s.bassBoost);
    if (s.dynamics.ceilingDb !== appliedCeilingDb) setCeiling(s.dynamics.ceilingDb);
    for (const name of FX_NAMES) setFx(name, s.fx[name]);
  }

  // --- meters, safety and loudness loop ------------------------------------
  let appliedCeilingDb = null;
  let monitor = createSafetyMonitor({ ceilingDb: settings.dynamics.ceilingDb });
  let levelInDb = -120;
  let loudnessDb = 0;
  let meterState = { peakDb: -120, rmsDb: -120, clipping: false, limiterReductionDb: 0, trimDb: 0, distortion: false };

  function limiterReduction() {
    const r = limiter.reduction;
    return typeof r === 'number' ? r : (r?.value ?? 0);
  }

  const setSafetyTrim = smoothSetter(ctx, safetyTrim.gain);
  const setLoudnessGain = smoothSetter(ctx, loudness.gain);

  function meterTick() {
    const dt = METER_INTERVAL_MS / 1000;
    if (ctx.state !== 'running') return;
    const out = readOutput((b) => ({ peak: peakDb(b), rms: rmsDb(b), clip: clippedRatio(b) }));
    const peak = Math.max(...out.map((c) => c.peak));
    const rms = Math.max(...out.map((c) => c.rms));
    const clip = Math.max(...out.map((c) => c.clip));
    const safety = monitor.update({ peak, rms, clippedRatio: clip, dt });
    setSafetyTrim(dbToGain(safety.trimDb));

    const levelIn = Math.max(...readLevelIn(rmsDb));
    levelInDb = smoothDb(levelInDb, levelIn, dt, 3);
    const { enabled, amount } = settings.fx.loudness;
    loudnessDb = enabled
      ? loudnessGainStep(loudnessDb, levelInDb, { dt, ...loudnessRange(amount) })
      : towardZero(loudnessDb, dt);
    setLoudnessGain(dbToGain(loudnessDb));

    meterState = {
      peakDb: peak, rmsDb: rms, clipping: safety.clipping,
      limiterReductionDb: limiterReduction(), trimDb: safety.trimDb, distortion: safety.distortion,
    };
  }

  const meterTimer = setInterval(meterTick, METER_INTERVAL_MS);

  // --- beat sync -----------------------------------------------------------
  const resolveDeck = (d) => (typeof d === 'string' ? decks[d] : d);

  /** `catchUp`: how hard to correct while still far off (> 0.04 beats), e.g. after a slow start. */
  function beatSync(outDeck, inDeck, outBeat, inBeat, { catchUp } = {}) {
    const out = resolveDeck(outDeck);
    const inc = resolveDeck(inDeck);
    const valid = (b) => b && Number.isFinite(b.bpm) && b.bpm > 0;
    const noop = () => {};
    noop.stop = noop;
    noop.error = () => null;
    if (!out || !inc || !valid(outBeat) || !valid(inBeat)) return noop;

    const baseRate = inc.rate();
    let lastError = null;
    const timer = setInterval(() => {
      if (!out.isPlaying() || !inc.isPlaying()) return;
      const err = beatPhaseError(out.position(), outBeat, inc.position(), inBeat);
      lastError = err;
      const next = phaseCorrectionRate(baseRate, err, Math.abs(err) > 0.04 ? catchUp : undefined);
      // Locked (inside the dead-band) the rate does not change: skip the call (on a stream deck every setRate is a
      // message to the performer tab, 20 per second otherwise).
      if (inc.rate() !== next) inc.setRate(next);
    }, SYNC_INTERVAL_MS);

    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      inc.setRate(baseRate);
    };
    stop.stop = stop;
    /** Last measured phase error in beats (null before the first measurement): how well the beats are locked. */
    stop.error = () => lastError;
    return stop;
  }

  applySettings(settings);

  // --- master recording taps ("Record this mix") ---------------------------------
  // Both tap `output`: after the limiter and the soft clipper, the exact signal sent to the speakers. The output
  // router only ever (dis)connects `output` from its own destinations, so these extra connections survive a device switch.

  /** MediaStream of the master output for MediaRecorder. → { stream, release() }; throws code 'UNSUPPORTED'. */
  function masterRecordStream() {
    if (typeof ctx.createMediaStreamDestination !== 'function') {
      throw codedError('UNSUPPORTED', 'This browser cannot record the mix (no MediaStreamAudioDestinationNode)');
    }
    const dest = ctx.createMediaStreamDestination();
    try { dest.channelCount = 2; } catch { /* keep the default */ }
    output.connect(dest);
    let released = false;
    return {
      stream: dest.stream,
      release() {
        if (released) return;
        released = true;
        safeDisconnect(output, dest);
      },
    };
  }

  /**
   * Raw stereo PCM of the master output (WAV fallback). onChunk(left: Float32Array, right: Float32Array).
   * → Promise<{ path: 'worklet'|'script', sampleRate, close(): Promise }>; rejects code 'RECORDER_UNAVAILABLE'.
   */
  async function openMasterPcmTap(onChunk) {
    if (typeof onChunk !== 'function') throw new TypeError('openMasterPcmTap needs a chunk callback');
    const tap = await taps.openStereo(onChunk);
    output.connect(tap.node);
    let closed = null;
    return {
      path: tap.path,
      sampleRate: ctx.sampleRate,
      close() {
        if (closed) return closed;
        closed = Promise.resolve(tap.close()).finally(() => safeDisconnect(output, tap.node));
        return closed;
      },
    };
  }

  // --- visualizer tap (read-only) ---------------------------------------------------
  // One shared AnalyserNode on `output` (after the limiter and soft clipper: what the speakers get), created on the
  // first request and disconnected when the last holder releases it. It ends in the silent record sink so it keeps
  // rendering without adding anything to the mix.
  let vizAnalyser = null;
  let vizHolders = 0;

  /** → { analyser, sampleRate, release() } or null when this context has no AnalyserNode. */
  function visualizerTap({ fftSize = 2048, smoothing = 0.55 } = {}) {
    if (typeof ctx.createAnalyser !== 'function') return null;
    if (!vizAnalyser) {
      vizAnalyser = ctx.createAnalyser();
      try {
        vizAnalyser.fftSize = fftSize;
        vizAnalyser.smoothingTimeConstant = smoothing;
        vizAnalyser.minDecibels = -90;
        vizAnalyser.maxDecibels = -12;
      } catch { /* keep the browser defaults */ }
      output.connect(vizAnalyser);
      vizAnalyser.connect(recordSink);
    }
    vizHolders += 1;
    const node = vizAnalyser;
    let released = false;
    return {
      analyser: node,
      sampleRate: ctx.sampleRate,
      release() {
        if (released) return;
        released = true;
        vizHolders -= 1;
        if (vizHolders > 0 || vizAnalyser !== node) return;
        safeDisconnect(output, node);
        safeDisconnect(node);
        vizAnalyser = null;
      },
    };
  }

  const api = {
    context: ctx,
    decks,
    /** Can both decks loop? False until the worklet has loaded, and for good where there is no AudioWorklet. */
    canLoop: () => Boolean(decks.A.param('loop') && decks.B.param('loop')),
    master: {
      setVolume, setEq, setGraphic, setParametric, setBassBoost, setFx, applySettings,
      setCeiling,
      setEchoTime: (seconds) => smoothSet(ctx, echo.delay.delayTime, clamp(seconds, 0.05, 4)),
      param: (name) => (name === 'bassPunch' ? punch.gain : null),
      settings: () => structuredClone(settings),
    },
    meters: () => ({ ...meterState }),
    resume: () => ctx.resume(),
    beatSync,
    songBus,
    /** Route the master output to `deviceId` ('' = system default). Resolves `{ deviceId, label, path }`. */
    setOutputDevice: (deviceId) => router.setOutputDevice(deviceId),
    /** `[{ deviceId, label, groupId, isDefault, labelled }]`, system default first. */
    listOutputDevices: () => router.listOutputDevices(),
    /** Ask for microphone permission once (tracks stopped at once) so device names show; resolves the list. */
    requestDeviceLabels: () => router.requestDeviceLabels(),
    /** `{ deviceId, label, path: 'default'|'context'|'element' }` */
    outputDevice: () => router.current(),
    /** Which output paths this browser supports: `{ contextSink, elementSink, streamDestination }`. */
    outputCapabilities: () => router.capabilities(),
    /** Last recorder path used: 'worklet' | 'script' | null. */
    recorderPath: () => taps.path(),
    masterRecordStream,
    /** Silence this device's speakers (true) or bring them back; taps such as a cast keep the full mix. */
    setLocalMute(on) {
      localMuted = Boolean(on);
      smoothSet(ctx, speakers.gain, localMuted ? 0 : 1);
    },
    localMuted: () => localMuted,
    openMasterPcmTap,
    visualizerTap,
    dispose() {
      if (activeEngine === api) activeEngine = null;
      clearInterval(meterTimer);
      for (const g of [enhancer.gate, sends.reverbGate, sends.delayGate]) g.dispose();
      for (const d of Object.values(decks)) {
        d._failRecordings(codedError('DISPOSED', 'audio engine disposed'));
        d.detachStream();
        d.stop();
      }
      router.dispose();
      return ctx.close();
    },
  };
  activeEngine = api;
  return api;
}

// The page's live engine (the latest one created and not disposed), so UI pieces that only get the controller
// (e.g. web/ui/recordButton.js) can reach the master output. Module state only: importing this file still has no
// side effects.
let activeEngine = null;

/** The most recently created, not yet disposed audio engine, or null. */
export function currentAudioEngine() {
  return activeEngine;
}
