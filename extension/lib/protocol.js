// SONARA Capture: message protocol shared by the service worker, the content scripts and the Node tests.
// lib/protocol-isolated.js is a byte-for-byte copy for the deck relay: Chrome injects a file listed in two
// content_scripts entries only once per frame, so the MAIN-world agent and the isolated relay can't share one file
// (the relay would start without it and never connect). test/capture-manifest-copy.test.js keeps them identical.
// Pure: no chrome.*, no DOM. Loaded as a classic script in the extension (attaches to globalThis.SonaraCapture)
// and as CommonJS in Node (see lib/package.json).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && typeof module.exports === 'object') module.exports = api;
  else root.SonaraCapture = Object.assign(root.SonaraCapture || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VERSION = '1.1.1';

  /** `source` tags on window.postMessage traffic. Every receiver checks `event.source === window` and the tag. */
  const SOURCE = Object.freeze({
    PAGE: 'sonara-page', // SONARA page → page bridge
    EXT: 'sonara-ext', // page bridge → SONARA page
    AGENT: 'sonara-agent', // deck agent (MAIN world) → deck relay
    RELAY: 'sonara-relay', // deck relay (isolated world) → deck agent
  });

  /** chrome.runtime port names. */
  const PORT = Object.freeze({ PAGE: 'sonara-page', DECK: 'sonara-deck' });

  const DECKS = Object.freeze(['A', 'B']);
  const YTM_ORIGIN = 'https://music.youtube.com';
  const YTM_URL = 'https://music.youtube.com/';

  /**
   * Requests the SONARA page may send (CONTRACTS §6 plus status/focus/close helpers). `reloadExtension` asks the
   * extension to reload itself after a SONARA update replaced its files (unpacked extensions do not notice).
   */
  const PAGE_REQUESTS = Object.freeze(['openDecks', 'captureDeck', 'deck', 'status', 'focusDeck', 'closeDecks', 'reloadExtension', 'repairDecks']);
  /** Fire-and-forget page messages handled by the page bridge itself. */
  const PAGE_CONTROL = Object.freeze(['hello', 'keepalive']);
  const DECK_COMMANDS = Object.freeze(['load', 'play', 'pause', 'seek', 'rate', 'mute', 'state']);
  /** Events pushed to the page. */
  const EVENTS = Object.freeze(['deckState', 'deckError', 'decksClosed', 'captureNeeded', 'deckInvoked', 'deckReady']);

  const LIMITS = Object.freeze({
    rateMin: 0.25,
    rateMax: 4,
    maxSeconds: 24 * 3600,
    loadTimeoutMs: 20000,
    loadTimeoutMaxMs: 120000,
  });

  /** Error codes used in `{ type: 'response', ok: false, error: { code, message } }`. */
  const ERR = Object.freeze({
    BAD_REQUEST: 'BAD_REQUEST',
    UNKNOWN_DECK: 'UNKNOWN_DECK',
    DECK_NOT_OPEN: 'DECK_NOT_OPEN',
    DECK_NOT_READY: 'DECK_NOT_READY',
    DECK_CLOSED: 'DECK_CLOSED',
    DECK_DISCONNECTED: 'DECK_DISCONNECTED',
    NEEDS_GESTURE: 'NEEDS_GESTURE',
    ALREADY_CAPTURED: 'ALREADY_CAPTURED',
    CAPTURE_FAILED: 'CAPTURE_FAILED',
    CAPTURE_TIMEOUT: 'CAPTURE_TIMEOUT',
    SUPERSEDED: 'SUPERSEDED',
    TIMEOUT: 'TIMEOUT',
    EXTENSION_RESTARTED: 'EXTENSION_RESTARTED',
    EXTENSION_UNAVAILABLE: 'EXTENSION_UNAVAILABLE',
    NOT_PAIRED: 'NOT_PAIRED', // the request came from a local page other than the one the decks belong to
    INTERNAL: 'INTERNAL',
  });

  const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
  const ID = /^[A-Za-z0-9_.:-]{1,64}$/;

  function isDeck(d) {
    return d === 'A' || d === 'B';
  }

  function isYtmUrl(url) {
    return typeof url === 'string' && (url === YTM_ORIGIN || url.startsWith(YTM_ORIGIN + '/'));
  }

  function isLocalPageUrl(url) {
    return typeof url === 'string' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(url);
  }

  /** Origin (scheme://host:port) of a local SONARA page URL, or null. */
  function localPageOrigin(url) {
    if (!isLocalPageUrl(url)) return null;
    const m = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.exec(url);
    return m ? m[0] : null;
  }

  function finite(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  function fail(message) {
    return { ok: false, error: { code: ERR.BAD_REQUEST, message } };
  }

  /**
   * Validate and normalise the `args` of a deck command.
   * @returns {{ ok: true, args: object } | { ok: false, error: { code, message } }}
   */
  function validateDeckArgs(cmd, args) {
    const a = args && typeof args === 'object' ? args : {};
    switch (cmd) {
      case 'load': {
        if (typeof a.videoId !== 'string' || !VIDEO_ID.test(a.videoId)) return fail('load needs an 11-character videoId');
        const startSeconds = a.startSeconds == null ? 0 : a.startSeconds;
        if (!finite(startSeconds) || startSeconds < 0 || startSeconds > LIMITS.maxSeconds) return fail('bad startSeconds');
        const timeoutMs = a.timeoutMs == null ? LIMITS.loadTimeoutMs : a.timeoutMs;
        if (!finite(timeoutMs) || timeoutMs < 1000 || timeoutMs > LIMITS.loadTimeoutMaxMs) return fail('bad timeoutMs');
        return { ok: true, args: { videoId: a.videoId, startSeconds, autoplay: a.autoplay !== false, timeoutMs } };
      }
      case 'seek': {
        const seconds = a.seconds;
        if (!finite(seconds) || seconds < 0 || seconds > LIMITS.maxSeconds) return fail('seek needs seconds >= 0');
        return { ok: true, args: { seconds } };
      }
      case 'rate': {
        const rate = a.rate;
        if (!finite(rate) || rate < LIMITS.rateMin || rate > LIMITS.rateMax) {
          return fail(`rate must be between ${LIMITS.rateMin} and ${LIMITS.rateMax}`);
        }
        return { ok: true, args: { rate, preservesPitch: a.preservesPitch !== false } };
      }
      case 'mute':
        return { ok: true, args: { muted: a.muted !== false } };
      case 'play':
      case 'pause':
      case 'state':
        return { ok: true, args: {} };
      default:
        return fail(`unknown deck command "${cmd}"`);
    }
  }

  /**
   * Validate a request from the SONARA page (already stripped of transport). Returns a normalised request.
   * @returns {{ ok: true, req: object } | { ok: false, id: string|null, error: { code, message } }}
   */
  function parsePageRequest(msg) {
    if (!msg || typeof msg !== 'object') return { ok: false, id: null, error: fail('not an object').error };
    const id = typeof msg.id === 'string' && ID.test(msg.id) ? msg.id : null;
    const bad = (code, message) => ({ ok: false, id, error: { code, message } });
    if (!id) return bad(ERR.BAD_REQUEST, 'missing or invalid request id');
    if (!PAGE_REQUESTS.includes(msg.type)) return bad(ERR.BAD_REQUEST, `unknown request type "${msg.type}"`);
    const needsDeck = msg.type === 'captureDeck' || msg.type === 'deck' || msg.type === 'focusDeck';
    if (needsDeck && !isDeck(msg.deck)) return bad(ERR.UNKNOWN_DECK, 'deck must be "A" or "B"');
    switch (msg.type) {
      case 'captureDeck':
        return { ok: true, req: { id, type: msg.type, deck: msg.deck, focus: msg.focus !== false } };
      case 'deck': {
        const v = validateDeckArgs(msg.cmd, msg.args);
        if (!v.ok) return bad(v.error.code, v.error.message);
        return { ok: true, req: { id, type: 'deck', deck: msg.deck, cmd: msg.cmd, args: v.args } };
      }
      case 'focusDeck':
        return { ok: true, req: { id, type: msg.type, deck: msg.deck } };
      case 'repairDecks':
        return { ok: true, req: { id, type: msg.type, hard: msg.hard === true } };
      default:
        return { ok: true, req: { id, type: msg.type } };
    }
  }

  /** How long the service worker keeps a request open before answering TIMEOUT. */
  function timeoutFor(req) {
    if (req.type === 'captureDeck') return 180000;
    if (req.type === 'openDecks' || req.type === 'repairDecks') return 20000;
    if (req.type === 'deck' && req.cmd === 'load') return (req.args.timeoutMs || LIMITS.loadTimeoutMs) + 125000;
    return 8000;
  }

  function response(id, result) {
    return { type: 'response', id, ok: true, result: result === undefined ? null : result };
  }

  function errorResponse(id, code, message) {
    return { type: 'response', id, ok: false, error: { code: code || ERR.INTERNAL, message: String(message || code) } };
  }

  /** Map a chrome.tabCapture.getMediaStreamId error to a protocol error code. */
  function classifyCaptureError(err) {
    const msg = String((err && err.message) || err || '');
    if (/not been invoked|activeTab|invoke|user gesture|permission/i.test(msg)) return ERR.NEEDS_GESTURE;
    if (/active stream|already.*captur/i.test(msg)) return ERR.ALREADY_CAPTURED;
    return ERR.CAPTURE_FAILED;
  }

  return {
    VERSION,
    SOURCE,
    PORT,
    DECKS,
    YTM_ORIGIN,
    YTM_URL,
    PAGE_REQUESTS,
    PAGE_CONTROL,
    DECK_COMMANDS,
    EVENTS,
    LIMITS,
    ERR,
    VIDEO_ID,
    isDeck,
    isYtmUrl,
    isLocalPageUrl,
    localPageOrigin,
    validateDeckArgs,
    parsePageRequest,
    timeoutFor,
    response,
    errorResponse,
    classifyCaptureError,
  };
});
