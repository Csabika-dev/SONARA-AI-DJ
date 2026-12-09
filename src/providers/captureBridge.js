// Page-side client for the SONARA Capture extension (CONTRACTS §6). Talks to the extension's page bridge
// content script with window.postMessage:
//   page → extension: { source: 'sonara-page', id, type: 'openDecks'|'captureDeck'|'deck'|'status'|'focusDeck'|'closeDecks'
//                       |'reloadExtension', ... }
//   extension → page: { source: 'sonara-ext', type: 'ready'|'gone'|'response'|'deckState'|'deckError'|'decksClosed'
//                       |'captureNeeded'|'deckInvoked'|'deckReady', ... }
//
// Capture needs one click from the user per deck tab (Chrome's tabCapture "invocation" rule): `captureDeck`
// stays pending until then, and the `captureNeeded` event tells the UI what to ask for.
//
// Self-contained on purpose (no imports) so the extension contract can evolve independently.

export const PAGE_SOURCE = 'sonara-page';
export const EXT_SOURCE = 'sonara-ext';
export const DECKS = Object.freeze(['A', 'B']);
export const EVENTS = Object.freeze([
  'ready', // extension detected / reconnected: { version, reconnected }
  'disconnected', // extension reloaded or removed: { reason }
  'deckState', // ~10/s per deck
  'deckError', // { deck, code, message, fatal }
  'decksClosed', // { decks: ['A'], reason }
  'captureNeeded', // { deck, tabId, message }: ask the user to click the SONARA icon on that tab
  'deckInvoked', // { deck }: the user clicked the icon on a deck tab
  'deckReady', // { deck }: the deck tab's agent is connected
  'streamEnded', // { deck, reason? }: the capture ended (tab closed, capture stopped, deck tab left YouTube Music)
  'paired', // { origin }: the user clicked the SONARA icon on this page, which now owns the decks
]);

export const DEFAULT_TIMEOUTS = Object.freeze({
  handshake: 1500,
  request: 10000,
  openDecks: 25000,
  repairDecks: 25000,
  captureDeck: 185000, // the extension waits up to 180 s for the user's click
  load: 150000, // a load may wait through an ad (minimum; see loadPageTimeout)
  reloadExtension: 5000,
});

// Extension-side load budget (extension/lib/protocol.js): default load timeout, and how far past a load's own
// timeoutMs the service worker keeps waiting (125 s) plus a margin so the page always answers last.
const LOAD_TIMEOUT_DEFAULT_MS = 20000;
const LOAD_EXTENSION_SLACK_MS = 130000;

/** getUserMedia constraints for a tab-capture stream id (audio only). */
export function tabAudioConstraints(streamId) {
  return { audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } } };
}

export class CaptureError extends Error {
  constructor(code, message, cause) {
    super(message || code, cause ? { cause } : undefined);
    this.name = 'CaptureError';
    this.code = code;
  }
}

function isDeck(d) {
  return d === 'A' || d === 'B';
}

/**
 * @param {object} [o]
 * @param {Window} [o.window]       window to talk through (injected in tests)
 * @param {Navigator} [o.navigator] for getUserMedia (injected in tests)
 * @param {object} [o.timers]       { setTimeout, clearTimeout, setInterval, clearInterval }
 * @param {() => number} [o.now]    ms clock used for position extrapolation
 */
export function createCaptureBridge({
  window: win = globalThis.window,
  navigator: nav,
  timers = globalThis,
  now = () => Date.now(),
  timeouts = {},
} = {}) {
  if (!win || typeof win.postMessage !== 'function') throw new TypeError('createCaptureBridge needs a window');
  const navi = nav || win.navigator || globalThis.navigator;
  const T = { ...DEFAULT_TIMEOUTS, ...timeouts };
  const origin = (win.location && win.location.origin) || '*';
  const target = origin === 'null' ? '*' : origin;

  let available = false;
  let version = null;
  let gone = false;
  let seq = 0;
  let disposed = false;
  const prefix = `p${Math.floor(Math.random() * 1e9).toString(36)}`;
  const inflight = new Map(); // id → { resolve, reject, timer, type }
  const listeners = new Map(); // event → Set<fn>
  const states = { A: null, B: null };
  const streams = { A: null, B: null };
  const capturing = { A: null, B: null }; // in-flight getDeckStream per deck
  const readyWaiters = new Set();

  function emit(event, payload) {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(payload);
      } catch (err) {
        console.error('[sonara] capture listener failed', err);
      }
    }
  }

  function post(msg) {
    win.postMessage({ source: PAGE_SOURCE, ...msg }, target);
  }

  function settle(id, fn, value) {
    const entry = inflight.get(id);
    if (!entry) return;
    inflight.delete(id);
    timers.clearTimeout(entry.timer);
    entry[fn](value);
  }

  function failAll(code, message) {
    for (const id of [...inflight.keys()]) settle(id, 'reject', new CaptureError(code, message));
  }

  function onMessage(event) {
    if (event.source !== win) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.source !== EXT_SOURCE || typeof msg.type !== 'string') return;
    switch (msg.type) {
      case 'ready': {
        available = true;
        gone = false;
        version = typeof msg.version === 'string' ? msg.version : null;
        for (const w of [...readyWaiters]) w();
        emit('ready', { version, reconnected: !!msg.reconnected });
        return;
      }
      case 'gone':
        available = false;
        gone = true;
        failAll('EXTENSION_UNAVAILABLE', 'SONARA Capture was reloaded or removed: reload SONARA');
        emit('disconnected', { reason: 'gone' });
        return;
      case 'response': {
        if (typeof msg.id !== 'string') return;
        if (msg.ok) settle(msg.id, 'resolve', msg.result ?? null);
        else {
          const e = msg.error || {};
          settle(msg.id, 'reject', new CaptureError(e.code || 'INTERNAL', e.message || 'extension error'));
        }
        return;
      }
      case 'deckState': {
        if (!isDeck(msg.deck)) return;
        const { source: _s, type: _t, ...state } = msg;
        states[msg.deck] = { ...state, receivedAt: now() };
        emit('deckState', states[msg.deck]);
        return;
      }
      case 'paired':
        emit('paired', { origin: typeof msg.origin === 'string' ? msg.origin : null });
        return;
      case 'decksClosed': {
        const decks = Array.isArray(msg.decks) ? msg.decks.filter(isDeck) : [];
        for (const d of decks) {
          states[d] = null;
          stopStream(d);
        }
        emit('decksClosed', { decks, reason: msg.reason || 'closed' });
        return;
      }
      case 'deckError':
        // A deck tab that left YouTube Music keeps being captured (a tab capture follows the tab): stop it so a
        // foreign site's audio never reaches the mix. The page must call getDeckStream again once it is back.
        if (isDeck(msg.deck) && msg.code === 'navigated_away' && streams[msg.deck]) {
          stopStream(msg.deck);
          emit('streamEnded', { deck: msg.deck, reason: 'navigated_away' });
        }
      // falls through
      case 'captureNeeded':
      case 'deckInvoked':
      case 'deckReady': {
        if (!isDeck(msg.deck)) return;
        const { source: _s, type, ...payload } = msg;
        emit(type, payload);
        return;
      }
      default:
        return;
    }
  }

  win.addEventListener('message', onMessage);

  /**
   * Detect the extension: says hello (repeated every 250 ms, in case the content script loads late) and waits for
   * `ready`. Resolves `{ version }`, or `null` when nothing answers within `timeoutMs`.
   */
  function detect({ timeoutMs = T.handshake } = {}) {
    if (available) return Promise.resolve({ version });
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        readyWaiters.delete(onReady);
        timers.clearTimeout(timer);
        timers.clearInterval(again);
        resolve(value);
      };
      const onReady = () => finish({ version });
      readyWaiters.add(onReady);
      const timer = timers.setTimeout(() => finish(null), timeoutMs);
      const again = timers.setInterval(() => post({ type: 'hello' }), 250);
      post({ type: 'hello' });
    });
  }

  async function request(type, payload = {}, { timeoutMs } = {}) {
    if (disposed) throw new CaptureError('DISPOSED', 'capture bridge disposed');
    if (!available) {
      const found = gone ? null : await detect();
      // Disposed while the handshake ran: say so (not "not found"), and never post into a dead bridge.
      if (disposed) throw new CaptureError('DISPOSED', 'capture bridge disposed');
      if (!found) {
        throw new CaptureError(
          'EXTENSION_NOT_FOUND',
          gone ? 'SONARA Capture was reloaded or removed: reload SONARA' : 'SONARA Capture extension not detected',
        );
      }
    }
    const id = `${prefix}-${++seq}`;
    const ms = timeoutMs ?? T[type] ?? T.request;
    return new Promise((resolve, reject) => {
      const timer = timers.setTimeout(() => {
        if (!inflight.has(id)) return;
        inflight.delete(id);
        reject(new CaptureError('TIMEOUT', `${type} timed out after ${ms} ms`));
      }, ms);
      inflight.set(id, { resolve, reject, timer, type });
      post({ ...payload, id, type });
    });
  }

  function deckCommand(deck, cmd, args = {}, opts = {}) {
    if (!isDeck(deck)) return Promise.reject(new CaptureError('UNKNOWN_DECK', 'deck must be "A" or "B"'));
    const timeoutMs = opts.timeoutMs ?? (cmd === 'load' ? loadPageTimeout(args) : T.request);
    const p = request('deck', { deck, cmd, args }, { timeoutMs });
    if (cmd !== 'load') return p;
    // If the page gives up on a load the deck may still finish it later and start playing (autoplay): ask the
    // deck to stay paused. The pause goes out before the caller sees the rejection, so it precedes any new load.
    return p.catch((err) => {
      if (err && err.code === 'TIMEOUT') request('deck', { deck, cmd: 'pause', args: {} }).catch(() => {});
      throw err;
    });
  }

  /**
   * The page must outlive the extension's own load deadline: the service worker waits `timeoutMs + 125 s`
   * (protocol.timeoutFor) and the agent may extend a load by up to 120 s of ads. Never shorter than `T.load`.
   */
  function loadPageTimeout(args) {
    const loadMs = Number(args && args.timeoutMs) > 0 ? Number(args.timeoutMs) : LOAD_TIMEOUT_DEFAULT_MS;
    return Math.max(T.load, loadMs + LOAD_EXTENSION_SLACK_MS);
  }

  function stopStream(deck) {
    const s = streams[deck];
    streams[deck] = null;
    stopTracks(s);
  }

  function stopTracks(s) {
    if (!s) return;
    for (const t of s.getTracks ? s.getTracks() : []) {
      try {
        t.stop();
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Capture a deck tab's audio as a MediaStream. Resolves once the user has connected the deck (see
   * `captureNeeded`). Any earlier stream for the deck is stopped first (a tab can only be captured once at a time).
   * Retries once with a fresh stream id when getUserMedia rejects (ids are single-use and expire in seconds).
   * Concurrent calls for the same deck share one capture instead of racing for the tab.
   */
  function getDeckStream(deck, opts = {}) {
    if (!isDeck(deck)) return Promise.reject(new CaptureError('UNKNOWN_DECK', 'deck must be "A" or "B"'));
    if (capturing[deck]) return capturing[deck];
    const p = captureDeckStream(deck, opts).finally(() => {
      if (capturing[deck] === p) capturing[deck] = null;
    });
    capturing[deck] = p;
    return p;
  }

  async function captureDeckStream(deck, { focus = true, timeoutMs, retries = 1 } = {}) {
    const md = navi && navi.mediaDevices;
    if (!md || typeof md.getUserMedia !== 'function') throw new CaptureError('NO_MEDIA_DEVICES', 'getUserMedia is not available');
    stopStream(deck);
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const res = await request('captureDeck', { deck, focus }, { timeoutMs });
      const streamId = res && res.streamId;
      if (typeof streamId !== 'string' || !streamId) throw new CaptureError('CAPTURE_FAILED', 'no stream id');
      let stream;
      try {
        stream = await md.getUserMedia(tabAudioConstraints(streamId));
      } catch (err) {
        lastErr = err;
        continue;
      }
      if (disposed) {
        stopTracks(stream);
        throw new CaptureError('DISPOSED', 'capture bridge disposed');
      }
      if (streams[deck] && streams[deck] !== stream) stopStream(deck); // never leak an earlier capture
      streams[deck] = stream;
      const tracks = stream.getAudioTracks ? stream.getAudioTracks() : [];
      for (const t of tracks) {
        t.addEventListener?.('ended', () => {
          if (streams[deck] !== stream) return;
          streams[deck] = null;
          emit('streamEnded', { deck });
        });
      }
      return stream;
    }
    throw new CaptureError('GET_USER_MEDIA_FAILED', `could not open the deck ${deck} stream: ${lastErr && lastErr.message}`, lastErr);
  }

  /**
   * Ask the extension to reload itself (chrome.runtime.reload) so an unpacked install picks up the files a SONARA
   * update replaced. Only the paired page may do this. Resolves `{ ok: true }` when the extension accepted; `{ ok:
   * false }` when it is missing, not paired, timed out or failed. Never throws.
   * After `{ ok: true }` this page's bridge goes away (a 'disconnected' event follows): the page must reload once
   * to get the new extension's content script.
   */
  async function reloadExtension() {
    try {
      await request('reloadExtension');
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  /** Last reported state of a deck (plus `receivedAt`), or null. */
  function getState(deck) {
    return states[deck] ? { ...states[deck] } : null;
  }

  /** Deck position in seconds, extrapolated from the last report with the local clock. */
  function position(deck, at = now()) {
    const s = states[deck];
    if (!s) return 0;
    if (!s.playing || s.ad || s.ended) return s.position || 0;
    const p = (s.position || 0) + (Math.max(0, at - s.receivedAt) / 1000) * (s.rate || 1);
    return s.duration > 0 ? Math.min(p, s.duration) : p;
  }

  /** True when no report arrived for `maxAgeMs` (deck tab throttled, frozen or disconnected). */
  function isStale(deck, maxAgeMs = 1500, at = now()) {
    const s = states[deck];
    return !s || at - s.receivedAt > maxAgeMs;
  }

  return {
    get available() {
      return available;
    },
    get version() {
      return version;
    },
    detect,
    request,
    on(event, fn) {
      if (typeof fn !== 'function') throw new TypeError('listener must be a function');
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    off(event, fn) {
      listeners.get(event)?.delete(fn);
    },
    openDecks: () => request('openDecks'),
    closeDecks: () => request('closeDecks'),
    /**
     * Self-repair: closes other SONARA pages and stray deck tabs, then reloads the decks that stopped answering
     * (`hard`: closes both deck tabs and opens fresh ones; they need a new click on the SONARA icon).
     */
    repairDecks: ({ hard = false } = {}) => request('repairDecks', { hard: hard === true }),
    status: () => request('status'),
    focusDeck: (deck) => request('focusDeck', { deck }),
    reloadExtension,
    /** Resolves `{ streamId, deck, via }`; pending until the user connects the deck tab. */
    captureDeck: (deck, { focus = true, timeoutMs } = {}) => request('captureDeck', { deck, focus }, { timeoutMs }),
    deck: deckCommand,
    load: (deck, videoId, { startSeconds = 0, autoplay = true, timeoutMs } = {}) =>
      deckCommand(deck, 'load', { videoId, startSeconds, autoplay, ...(timeoutMs ? { timeoutMs } : {}) }),
    play: (deck) => deckCommand(deck, 'play'),
    pause: (deck) => deckCommand(deck, 'pause'),
    seek: (deck, seconds) => deckCommand(deck, 'seek', { seconds }),
    setRate: (deck, rate, { preservesPitch = true } = {}) => deckCommand(deck, 'rate', { rate, preservesPitch }),
    mute: (deck, muted = true) => deckCommand(deck, 'mute', { muted }),
    getDeckStream,
    stopStream,
    getState,
    position,
    isStale,
    dispose() {
      if (disposed) return;
      disposed = true;
      win.removeEventListener('message', onMessage);
      failAll('DISPOSED', 'capture bridge disposed');
      for (const d of DECKS) stopStream(d);
      listeners.clear();
    },
  };
}
