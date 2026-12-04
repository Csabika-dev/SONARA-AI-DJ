// Deck controller (YT Music MAIN world): owns the two deck iframes (www.youtube.com/embed with the deck agent
// inside), request/response messaging with them, their latest state and position extrapolation.

import { CMD, EVT, EMBED_ORIGINS, envelope, validate, codedError, originOf } from '../shared/protocol.js';
import { epochNow } from '../shared/clock.js';

export const DECK_IDS = Object.freeze(['A', 'B']);
export const NOCOOKIE_HOST = 'https://www.youtube-nocookie.com';
// Embeddable on-demand video the idle iframes start on (never played). A live stream here shows "Video unavailable".
export const PLACEHOLDER_ID = 'dQw4w9WgXcQ';
const DEFAULT_TIMEOUTS = { [CMD.LOAD]: 15000, [CMD.PRELISTEN]: 180000 };
const AD_EXTENSION_MS = 60000;
const MAX_AD_EXTENSIONS = 3;
const EVENTS = ['ready', ...Object.values(EVT)];
const MAX_EXTRAPOLATE_S = 5;

/** Embed URL for a deck (hash carries the session secret, read by the agent at document_start). */
export function embedUrl({ host = 'https://www.youtube.com', videoId = PLACEHOLDER_ID, secret, deck, nofx = false, origin = 'https://music.youtube.com' }) {
  const q = new URLSearchParams({
    enablejsapi: '1', playsinline: '1', controls: '0', disablekb: '1', rel: '0', iv_load_policy: '3', fs: '0', autoplay: '0', origin,
  });
  return `${host}/embed/${encodeURIComponent(videoId)}?${q}#sonara=${secret}&deck=${deck}${nofx ? '&nofx=1' : ''}`;
}

/**
 * @param {{
 *   mount: Element | { A: Element, B: Element },   // the panel's deck dock (both iframes), or one slot per deck
 *   secret: string, win?, doc?, timers?, now?,
 *   embedHost?: string, placeholderId?: string, size?: number, readyTimeoutMs?: number,
 *   log?: (level, message) => void,
 * }} deps
 */
export function createDeckController({
  mount,
  secret,
  win = globalThis.window,
  doc = win?.document,
  timers = win || globalThis,
  now = epochNow,
  embedHost = 'https://www.youtube.com',
  placeholderId = PLACEHOLDER_ID,
  size = 208,
  readyTimeoutMs = 20000,
  log = () => {},
} = {}) {
  if (!mount || !secret) throw new Error('createDeckController: mount and secret are required');
  let host = embedHost;
  let seq = 0;
  let embedErrors = 0;
  let disposed = false;
  const listeners = new Map(EVENTS.map((e) => [e, new Set()]));
  const anyListeners = new Set();
  const decks = Object.fromEntries(DECK_IDS.map((d) => [d, blank()]));

  function blank() {
    return { iframe: null, origin: null, ready: false, readyInfo: null, waiters: [], state: null, nofx: false, pending: new Map() };
  }

  // ---- iframes ----------------------------------------------------------------------------------------------

  function slot(deck) {
    return typeof mount.appendChild === 'function' ? mount : mount[deck];
  }

  function createFrame(deck, { nofx = false } = {}) {
    const d = decks[deck];
    const iframe = doc.createElement('iframe');
    const src = embedUrl({ host, videoId: placeholderId, secret, deck, nofx });
    iframe.setAttribute('allow', 'autoplay; encrypted-media');
    iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    iframe.setAttribute('title', `SONARA Deck ${deck}`);
    iframe.setAttribute('data-sonara-deck', deck);
    iframe.setAttribute('width', String(size));
    iframe.setAttribute('height', String(size));
    Object.assign(iframe.style, { width: `${size}px`, height: `${size}px`, minWidth: '200px', minHeight: '200px', border: '0', display: 'block', background: '#000' });
    iframe.src = src;
    d.iframe = iframe;
    d.origin = originOf(src);
    d.nofx = nofx;
    d.ready = false;
    d.state = null;
    slot(deck).appendChild(iframe);
    return iframe;
  }

  function waitReady(deck) {
    const d = decks[deck];
    if (d.ready) return Promise.resolve(d.readyInfo);
    return new Promise((resolve, reject) => {
      // Ask again every second in case the agent's READY went out before the frame finished loading.
      const poke = timers.setInterval(() => sendRaw(deck, CMD.HELLO, {}), 1000);
      const done = () => {
        timers.clearTimeout(timer);
        timers.clearInterval(poke);
      };
      const timer = timers.setTimeout(() => {
        timers.clearInterval(poke);
        d.waiters = d.waiters.filter((w) => w !== waiter);
        reject(codedError(`Deck ${deck} did not start. SONARA needs access to www.youtube.com and www.youtube-nocookie.com too: click the SONARA toolbar icon and press "Grant access"`, 'TIMEOUT'));
      }, readyTimeoutMs);
      const waiter = { resolve: (info) => (done(), resolve(info)), reject: (e) => (done(), reject(e)) };
      d.waiters.push(waiter);
    });
  }

  // ---- messaging --------------------------------------------------------------------------------------------

  function deckOfSource(source) {
    for (const deck of DECK_IDS) if (decks[deck].iframe && decks[deck].iframe.contentWindow === source) return deck;
    return null;
  }

  function onMessage(e) {
    const deck = deckOfSource(e.source);
    if (!deck) return;
    const d = decks[deck];
    if (!EMBED_ORIGINS.includes(e.origin) || e.origin !== d.origin) return;
    const msg = validate(e.data, { secret, kinds: ['res', 'evt'] });
    if (!msg) return;
    if (msg.kind === 'res') return settle(deck, msg);
    const payload = msg.payload || {};
    switch (msg.type) {
      case EVT.READY:
        d.ready = true;
        d.readyInfo = payload;
        for (const w of d.waiters.splice(0)) w.resolve(payload);
        break;
      case EVT.STATE:
        d.state = sanitizeState(payload);
        break;
      case EVT.AD:
        if (payload.showing) {
          for (const req of d.pending.values()) if (req.extendable && !req.extended) extend(req, AD_EXTENSION_MS);
        }
        break;
      default:
        break;
    }
    emit(msg.type === EVT.READY ? 'ready' : msg.type, deck, payload);
  }

  function sanitizeState(s) {
    const n = (v, f = 0) => (Number.isFinite(v) ? v : f);
    return {
      videoId: typeof s.videoId === 'string' ? s.videoId : null,
      pos: n(s.pos),
      dur: n(s.dur),
      playing: Boolean(s.playing),
      rate: n(s.rate, 1) || 1,
      baseRate: n(s.baseRate, 1) || 1,
      ad: Boolean(s.ad),
      epochMs: n(s.epochMs, now()),
      buffering: Boolean(s.buffering),
      gain: n(s.gain),
      mode: typeof s.mode === 'string' ? s.mode : 'idle',
      audio: typeof s.audio === 'string' ? s.audio : 'none',
    };
  }

  /**
   * Add `ms` to the request's deadline (never shorten it: a PRELISTEN's own timeout can be minutes). Once per
   * ad event (pre-roll ads often come in pairs), at most MAX_AD_EXTENSIONS times.
   */
  function extend(req, ms) {
    req.extensions = (req.extensions || 0) + 1;
    if (req.extensions >= MAX_AD_EXTENSIONS) req.extended = true;
    req.deadline += ms;
    timers.clearTimeout(req.timer);
    req.timer = timers.setTimeout(req.onTimeout, Math.max(0, req.deadline - now()));
  }

  function settle(deck, msg) {
    const req = decks[deck].pending.get(msg.id);
    if (!req) return;
    decks[deck].pending.delete(msg.id);
    timers.clearTimeout(req.timer);
    const p = msg.payload;
    if (p.ok) req.resolve(p.result);
    else req.reject(codedError(p.error || `${msg.type} failed`, p.code || 'ERROR'));
  }

  function sendRaw(deck, type, payload, id, transfer) {
    const d = decks[deck];
    const target = d.iframe?.contentWindow;
    if (!target || !d.origin) return false;
    try {
      if (transfer?.length) target.postMessage(envelope(secret, 'cmd', type, payload, { id, deck }), d.origin, transfer);
      else target.postMessage(envelope(secret, 'cmd', type, payload, { id, deck }), d.origin);
      return true;
    } catch (err) {
      log('warn', `Deck ${deck}: postMessage failed (${err.message})`);
      return false;
    }
  }

  function send(deck, type, payload = {}, { timeoutMs, transfer } = {}) {
    if (!DECK_IDS.includes(deck)) return Promise.reject(new Error(`Unknown deck ${deck}`));
    if (disposed) return Promise.reject(codedError('Decks are closed', 'ABORTED'));
    const d = decks[deck];
    const id = `${deck}${++seq}`;
    const ms = timeoutMs ?? DEFAULT_TIMEOUTS[type] ?? 5000;
    return new Promise((resolve, reject) => {
      const req = {
        resolve,
        reject,
        timer: null,
        extendable: type === CMD.LOAD || type === CMD.PRELISTEN,
        extended: false,
        onTimeout: () => {
          d.pending.delete(id);
          reject(codedError(`Deck ${deck} did not answer "${type}" in time`, 'TIMEOUT'));
        },
      };
      req.deadline = now() + ms;
      req.timer = timers.setTimeout(req.onTimeout, ms);
      d.pending.set(id, req);
      if (!sendRaw(deck, type, payload, id, transfer)) {
        d.pending.delete(id);
        timers.clearTimeout(req.timer);
        reject(codedError(`Deck ${deck} is not available`, 'NOT_READY'));
      }
    });
  }

  function emit(event, deck, payload) {
    for (const fn of [...(listeners.get(event) || [])]) {
      try {
        fn(deck, payload);
      } catch (err) {
        console.error('[sonara] deck listener failed', err);
      }
    }
    for (const fn of [...anyListeners]) {
      try {
        fn(event, deck, payload);
      } catch (err) {
        console.error('[sonara] deck listener failed', err);
      }
    }
  }

  function rejectPending(deck, code, message) {
    const d = decks[deck];
    for (const req of d.pending.values()) {
      timers.clearTimeout(req.timer);
      req.reject(codedError(message, code));
    }
    d.pending.clear();
  }

  // ---- API --------------------------------------------------------------------------------------------------

  win.addEventListener('message', onMessage);

  const api = {
    async init() {
      for (const deck of DECK_IDS) if (!decks[deck].iframe) createFrame(deck);
      await Promise.all(DECK_IDS.map((deck) => waitReady(deck)));
    },
    send,
    on(event, fn) {
      if (event === '*') {
        anyListeners.add(fn);
        return () => anyListeners.delete(fn);
      }
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event).delete(fn);
    },
    state(deck) {
      const d = decks[deck];
      const s = d?.state;
      return { videoId: null, pos: 0, dur: 0, playing: false, rate: 1, baseRate: 1, ad: false, epochMs: 0, buffering: false, gain: 0, mode: 'idle', audio: 'none', ...(s || {}), nofx: Boolean(d?.nofx), ready: Boolean(d?.ready) };
    },
    /** Media position now: the last reported position extrapolated by elapsed time × rate while playing. */
    position(deck) {
      const s = decks[deck]?.state;
      if (!s) return 0;
      if (!s.playing || s.ad || s.buffering) return s.pos;
      const dt = Math.min(MAX_EXTRAPOLATE_S, Math.max(0, (now() - s.epochMs) / 1000));
      const pos = s.pos + dt * s.rate;
      return s.dur > 0 ? Math.min(s.dur, pos) : pos;
    },
    async reload(deck, { nofx = decks[deck]?.nofx } = {}) {
      const d = decks[deck];
      rejectPending(deck, 'RELOADED', `Deck ${deck} was reloaded`);
      for (const w of d.waiters.splice(0)) w.reject(codedError(`Deck ${deck} was reloaded`, 'RELOADED'));
      d.iframe?.remove();
      Object.assign(d, blank());
      createFrame(deck, { nofx });
      return waitReady(deck);
    },
    async resumeAudio() {
      const res = await Promise.allSettled(DECK_IDS.map((deck) => send(deck, CMD.RESUME_AUDIO, {})));
      return Object.fromEntries(DECK_IDS.map((deck, i) => [deck, res[i].status === 'fulfilled' ? res[i].value?.audio || 'none' : 'error']));
    },
    /** Count consecutive embed configuration errors (152/153); after two, later frames use youtube-nocookie. */
    noteEmbedError() {
      embedErrors++;
      if (embedErrors >= 2 && host !== NOCOOKIE_HOST) {
        host = NOCOOKIE_HOST;
        log('warn', 'YouTube refused the embed configuration twice: switching decks to youtube-nocookie.com');
        return true;
      }
      return false;
    },
    noteLoadOk() {
      embedErrors = 0;
    },
    embedHost: () => host,
    setEmbedHost(next) {
      if (EMBED_ORIGINS.includes(next)) host = next;
    },
    iframe: (deck) => decks[deck]?.iframe || null,
    isReady: (deck) => Boolean(decks[deck]?.ready),
    dispose() {
      disposed = true;
      win.removeEventListener('message', onMessage);
      for (const deck of DECK_IDS) {
        rejectPending(deck, 'ABORTED', 'Decks closed');
        decks[deck].iframe?.remove();
        Object.assign(decks[deck], blank());
      }
      for (const set of listeners.values()) set.clear();
      anyListeners.clear();
    },
  };
  return api;
}
