// Test doubles for capture mode: a capture bridge that simulates two YouTube Music deck tabs on a manual clock,
// an audio engine whose decks accept streams and record, an analyzer and an api.

import { createFakeEngine, flush } from './providers-fakes.js';

export { createFakeClock, flush } from './providers-fakes.js';

const err = (code, message = code) => Object.assign(new Error(message), { code, name: 'CaptureError' });

/**
 * Fake captureBridge. `videos[id] = { duration, error }`; deck state advances with the clock while playing.
 * Reports (deckState) go out every 100 ms and on every change.
 */
export function createFakeBridge(clock, { videos = {}, defaultDuration = 240, needsClick = false } = {}) {
  const listeners = new Map();
  const calls = [];
  const decks = {};
  const streams = { A: null, B: null };
  const pendingClicks = { A: null, B: null };
  let streamSeq = 0;
  for (const d of ['A', 'B']) {
    decks[d] = { deck: d, videoId: null, position: 0, duration: 0, want: false, ad: false, ended: false, loading: false, rate: 1, preservesPitch: true, at: clock.now() };
  }

  function emit(event, payload) {
    for (const fn of [...(listeners.get(event) || [])]) fn(payload);
  }

  function sync(d) {
    const s = decks[d];
    const t = clock.now();
    if (s.want && !s.ad && !s.ended && s.videoId) {
      s.position += ((t - s.at) / 1000) * s.rate;
      if (s.duration > 0 && s.position >= s.duration - 0.5) {
        s.position = s.duration - 0.5;
        s.ended = true;
        s.want = false;
      }
    }
    s.at = t;
  }

  function snapshot(d) {
    sync(d);
    const s = decks[d];
    return {
      deck: d, videoId: s.videoId, position: s.position, duration: s.duration,
      playing: s.want && !s.ad && !s.ended && !!s.videoId, ad: s.ad, ended: s.ended, loading: s.loading,
      rate: s.rate, preservesPitch: s.preservesPitch, receivedAt: clock.now(),
    };
  }

  function report(d) {
    emit('deckState', snapshot(d));
  }

  clock.setInterval(() => {
    report('A');
    report('B');
  }, 100);

  const later = (fn) => Promise.resolve().then(fn);

  const bridge = {
    calls,
    decks,
    available: true,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    off(event, fn) {
      listeners.get(event)?.delete(fn);
    },
    emit,
    listenerCount: (event) => listeners.get(event)?.size || 0,
    openDecks: () => later(() => calls.push(['openDecks'])),
    getDeckStream(deck) {
      calls.push(['getDeckStream', deck]);
      if (streams[deck]) return Promise.resolve(streams[deck]);
      const make = () => {
        streams[deck] = { id: `stream-${deck}-${++streamSeq}` };
        return streams[deck];
      };
      if (!needsClick) return Promise.resolve(make());
      if (!pendingClicks[deck]) {
        pendingClicks[deck] = {};
        pendingClicks[deck].promise = new Promise((resolve) => {
          pendingClicks[deck].resolve = () => resolve(make());
        });
        later(() => emit('captureNeeded', { deck, message: 'click' }));
      }
      return pendingClicks[deck].promise;
    },
    /** The user clicks the SONARA icon on that deck tab. */
    click(deck) {
      const p = pendingClicks[deck];
      pendingClicks[deck] = null;
      p?.resolve();
    },
    stopStream(deck) {
      streams[deck] = null;
    },
    load(deck, videoId, { startSeconds = 0, autoplay = true } = {}) {
      calls.push(['load', deck, videoId, startSeconds, autoplay]);
      const v = videos[videoId] || {};
      return later(() => {
        if (v.error) throw err(v.error, `video ${videoId}: ${v.error}`);
        sync(deck);
        Object.assign(decks[deck], {
          videoId, position: startSeconds, duration: v.duration ?? defaultDuration, want: autoplay, ad: false, ended: false,
        });
        report(deck);
        return { videoId };
      });
    },
    play(deck) {
      calls.push(['play', deck]);
      return later(() => {
        sync(deck);
        if (bridge.failPlay) throw err(bridge.failPlay);
        decks[deck].want = true;
        decks[deck].ended = false;
        report(deck);
        return snapshot(deck);
      });
    },
    pause(deck) {
      calls.push(['pause', deck]);
      return later(() => {
        sync(deck);
        decks[deck].want = false;
        report(deck);
      });
    },
    seek(deck, seconds) {
      calls.push(['seek', deck, seconds]);
      return later(() => {
        sync(deck);
        decks[deck].position = seconds;
        decks[deck].ended = false;
        report(deck);
      });
    },
    setRate(deck, rate, { preservesPitch = true } = {}) {
      calls.push(['rate', deck, rate, preservesPitch]);
      return later(() => {
        sync(deck);
        decks[deck].rate = rate;
        decks[deck].preservesPitch = preservesPitch;
        report(deck);
      });
    },
    mute: (deck, muted) => later(() => calls.push(['mute', deck, muted])),
    getState: (deck) => (decks[deck].videoId || decks[deck].ad ? snapshot(deck) : null),
    position: (deck) => snapshot(deck).position,
    isStale: () => false,
    // ---- test controls ----
    startAd(deck) {
      sync(deck);
      decks[deck].ad = true;
      report(deck);
    },
    endAd(deck) {
      sync(deck);
      decks[deck].ad = false;
      report(deck);
    },
    deckError(deck, code, { fatal = true, message } = {}) {
      emit('deckError', { deck, code, message: message || code, fatal });
    },
    endStream(deck, reason) {
      streams[deck] = null;
      emit('streamEnded', reason ? { deck, reason } : { deck });
    },
    callsOf: (name) => calls.filter((c) => c[0] === name),
  };
  return bridge;
}

/** Engine double (providers-fakes) whose decks accept streams and record on the fake clock. */
export function createCaptureEngine(clock, { sampleRate = 100, signal = () => 0.5 } = {}) {
  const engine = createFakeEngine(clock);
  engine.context.sampleRate = sampleRate;
  engine.recordings = [];
  for (const name of ['A', 'B']) {
    const deck = engine.decks[name];
    deck.streams = [];
    deck.muted = false;
    deck.setMuted = (m) => {
      deck.muted = !!m;
      engine.log.push([name, 'setMuted', !!m]);
    };
    deck.isMuted = () => deck.muted;
    deck.attachStream = (stream) => {
      deck.stream = stream;
      deck.streams.push(stream);
      engine.log.push([name, 'attachStream', stream.id]);
    };
    deck.detachStream = () => {
      deck.stream = null;
      engine.log.push([name, 'detachStream']);
    };
    deck.record = ({ seconds, signal: abort } = {}) => {
      const rec = { deck: name, seconds, startedAt: clock.now(), gainAtStart: deck.params.gain.value, mutedAtStart: deck.muted, aborted: false, done: false };
      engine.recordings.push(rec);
      return new Promise((resolve, reject) => {
        const timer = clock.setTimeout(() => {
          rec.done = true;
          const samples = new Float32Array(Math.round(seconds * sampleRate));
          for (let i = 0; i < samples.length; i++) samples[i] = signal(i, name);
          resolve(samples);
        }, seconds * 1000);
        abort?.addEventListener('abort', () => {
          if (rec.done) return;
          rec.aborted = true;
          clock.clearTimeout(timer);
          reject(Object.assign(new Error('recording aborted'), { name: 'AbortError' }));
        });
      });
    };
  }
  return engine;
}

/** analyzeTrack double: fixed musical result whose times are relative to the recording. */
export function createFakeAnalyzer({ bpm = 124, keyConfidence = 0.8, camelot = '8A', bpmConfidence = 0.9, fail = false } = {}) {
  const calls = [];
  const analyze = (samples, sampleRate) => {
    calls.push({ length: samples.length, sampleRate });
    if (typeof fail === 'function' ? fail(calls.length) : fail) throw new Error('analysis exploded');
    const duration = samples.length / sampleRate;
    return {
      duration,
      bpm: typeof bpm === 'function' ? bpm(calls.length) : bpm,
      bpmConfidence: typeof bpmConfidence === 'function' ? bpmConfidence(calls.length) : bpmConfidence,
      beatInterval: 60 / (typeof bpm === 'function' ? bpm(calls.length) : bpm),
      beatOffset: 0.2,
      key: { tonic: 'A', mode: 'minor', camelot: typeof camelot === 'function' ? camelot(calls.length) : camelot, confidence: typeof keyConfidence === 'function' ? keyConfidence(calls.length) : keyConfidence },
      energy: 0.7,
      danceability: 0.8,
      loudness: { rmsDb: -12, peakDb: -1, lufs: -9 },
      structure: {
        introEnd: Math.min(16, duration),
        outroStart: Math.max(0, duration - 20),
        drops: duration > 40 ? [30] : [],
        breakdowns: [],
        phraseBeats: 32,
        sections: [{ start: 0, end: duration, energy: 0.7 }],
      },
      waveform: new Array(200).fill(0.5),
    };
  };
  analyze.calls = calls;
  return analyze;
}

/** api double: YouTube search results + analysis cache. */
export function createFakeApi({ results = [], cache = {} } = {}) {
  const calls = [];
  const store = new Map(Object.entries(cache));
  return {
    calls,
    store,
    withToken: (p) => p,
    async get(path) {
      calls.push(['get', path]);
      if (path.startsWith('/api/yt/search')) return results;
      const m = /^\/api\/analysis\/(.+)$/.exec(path);
      if (m && store.has(m[1])) return store.get(m[1]);
      throw Object.assign(new Error('not found'), { status: 404 });
    },
    async put(path, body) {
      calls.push(['put', path]);
      const m = /^\/api\/analysis\/(.+)$/.exec(path);
      if (m) store.set(m[1], body);
      return { ok: true };
    },
  };
}

/** Advance the clock in small steps, letting promise callbacks run in between. */
export async function run(clock, ms, step = 50) {
  for (let t = 0; t < ms; t += step) {
    clock.advance(Math.min(step, ms - t));
    await flush(3);
  }
}

/** Run the clock until `p` settles (or `maxMs` passes). Returns { value } or { error }. */
export async function settle(clock, p, { maxMs = 600000, step = 100 } = {}) {
  let out = null;
  p.then((value) => (out = { value }), (error) => (out = { error }));
  await flush(5);
  for (let t = 0; !out && t < maxMs; t += step) {
    clock.advance(step);
    await flush(3);
  }
  if (!out) throw new Error('promise did not settle');
  return out;
}
