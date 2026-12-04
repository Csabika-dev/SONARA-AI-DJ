// Setup checklist for "YouTube Music (full mixing)" (provider 'youtube-capture', CONTRACTS §6): extension detected →
// deck tabs open → each deck connected (one click on the SONARA icon per deck tab, Chrome's rule) → ready.
// Pure state machine over the capture bridge (src/providers/captureBridge.js); no DOM, so it is tested in Node.
// blockingReason / setupErrorMessage stay English (a phone's START gets the same reason in its ack); the host page
// shows them in its language through localizeMessage (web/i18n). deckStatus is UI-only and follows the language.

import { t } from './i18n/index.js';

export const CAPTURE_DECKS = Object.freeze(['A', 'B']);
export const SETUP_STEPS = Object.freeze(['extension', 'pair', 'decks', 'connect', 'ready']);
const QUIET_CODES = new Set(['SUPERSEDED', 'DISPOSED']);

const deckInit = () => ({ open: false, ready: false, invoked: false, connected: false, connecting: false, waiting: false, ad: false, lost: false });

export function initialSetupState() {
  return { extension: 'checking', version: null, paired: null, opening: false, decks: { A: deckInit(), B: deckInit() }, error: null };
}

/** Which checklist step the user is on. */
export function setupStep(state) {
  if (state.extension !== 'found') return 'extension';
  if (state.paired === false) return 'pair';
  if (!CAPTURE_DECKS.every((d) => state.decks[d].open)) return 'decks';
  if (!CAPTURE_DECKS.every((d) => state.decks[d].connected)) return 'connect';
  return 'ready';
}

export const isSetupReady = (state) => setupStep(state) === 'ready';

/** One plain sentence explaining why a set can't start yet, or null when ready. */
export function blockingReason(state) {
  switch (setupStep(state)) {
    case 'extension':
      return state.extension === 'gone'
        ? 'SONARA Capture was reloaded or removed: reload this page.'
        : state.extension === 'checking' ? 'Still looking for the SONARA Capture extension…'
          : 'YouTube Music (full mixing) needs the SONARA Capture extension in Chrome.';
    case 'pair':
      return 'Another SONARA page controls the decks: click the SONARA icon in Chrome’s toolbar while this page is in front.';
    case 'decks':
      return 'Open the two YouTube Music decks first (Open decks).';
    case 'connect': {
      const missing = CAPTURE_DECKS.filter((d) => !state.decks[d].connected);
      return `Connect ${missing.map((d) => `Deck ${d}`).join(' and ')}: switch to the tab “SONARA Deck ${missing[0]}” and click the SONARA icon (or press Alt+Shift+S).`;
    }
    default:
      return null;
  }
}

/** Live status of one deck in plain words: { tone: 'ok'|'wait'|'todo'|'error', text }. */
export function deckStatus(deck) {
  if (deck.lost) return { tone: 'error', text: t('cap.deck.lost') };
  if (!deck.open) return { tone: 'todo', text: t('cap.deck.notOpen') };
  if (deck.connected && deck.ad) return { tone: 'wait', text: t('cap.deck.ad') };
  if (deck.connected) return { tone: 'ok', text: t('cap.deck.connected') };
  if (deck.connecting && deck.waiting) return { tone: 'wait', text: t('cap.deck.waiting') };
  if (deck.connecting) return { tone: 'wait', text: t('cap.deck.connecting') };
  if (!deck.ready) return { tone: 'wait', text: t('cap.deck.loading') };
  return { tone: 'todo', text: t('cap.deck.notConnected') };
}

/** User-facing message for a capture error code (CaptureError.code or a deckError code). */
export function setupErrorMessage(code, deck, fallback) {
  const tab = deck ? `“SONARA Deck ${deck}”` : 'the deck tab';
  switch (code) {
    case 'NOT_PAIRED':
      return 'Another SONARA page controls the decks. Click the SONARA icon in Chrome’s toolbar while this page is in front, then try again.';
    case 'EXTENSION_NOT_FOUND':
      return 'The SONARA Capture extension was not detected. Install it (see extension/README.md) and reload this page.';
    case 'EXTENSION_UNAVAILABLE':
      return 'SONARA Capture was reloaded or removed: reload this page.';
    case 'deck_lost':
      return `Deck ${deck} stopped responding. SONARA is reloading ${tab}; connect it again once it is back.`;
    case 'navigated_away':
      return `${tab} left YouTube Music. Go back to music.youtube.com in that tab, then connect it again.`;
    case 'CAPTURE_TIMEOUT':
    case 'TIMEOUT':
      return deck
        ? `Deck ${deck} was not connected in time. Click Connect, then the SONARA icon on ${tab}.`
        : 'SONARA Capture did not answer in time. Try again.';
    case 'DECK_NOT_OPEN':
    case 'DECK_CLOSED':
      return 'A deck tab was closed. Click Open decks to open it again.';
    case 'DECK_NOT_READY':
    case 'deck_disconnected':
      return `${tab} is still loading. Wait a moment and try again.`;
    case 'NO_MEDIA_DEVICES':
      return 'This browser can’t receive tab audio. Use Chrome 116 or later.';
    case 'GET_USER_MEDIA_FAILED':
    case 'CAPTURE_FAILED':
    case 'ALREADY_CAPTURED':
      return `Chrome refused to capture ${tab}${fallback ? ` (${fallback})` : ''}. Click Connect to try again.`;
    default:
      return fallback || 'Something went wrong with the YouTube Music decks.';
  }
}

/**
 * createCaptureSetup({ bridge, connectDeck, timers, pollMs, autoReconnect })
 *  - bridge: createCaptureBridge() instance (or null when it couldn't be created)
 *  - connectDeck(deck) -> Promise: captures the deck tab and attaches it to the mix (the performer's job)
 *  - timers: { setInterval, clearInterval }
 */
export function createCaptureSetup({
  bridge, connectDeck,
  timers = { setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (id) => clearInterval(id) },
  pollMs = 2000, detectTimeoutMs = 1500, autoReconnect = true,
} = {}) {
  let state = initialSetupState();
  if (!bridge) state.extension = 'missing';
  const listeners = new Set();
  const autoTried = { A: false, B: false };
  let weOwnDecks = false; // this page opened (or was paired with) the decks during this visit
  let pollTimer = null;
  let detecting = null;
  let disposed = false;
  const unsubs = [];

  const snapshot = () => structuredClone(state);
  let lastSent = '';
  function emit() {
    const json = JSON.stringify(state);
    if (json === lastSent) return;
    lastSent = json;
    const snap = snapshot();
    for (const fn of [...listeners]) {
      try { fn(snap); } catch { /* a broken view must not break the setup */ }
    }
  }

  function patchDeck(deck, patch) {
    if (!CAPTURE_DECKS.includes(deck)) return;
    state = { ...state, decks: { ...state.decks, [deck]: { ...state.decks[deck], ...patch } } };
  }

  function setError(code, deck, message) {
    state = { ...state, error: { code: code || 'INTERNAL', deck: deck || null, message: setupErrorMessage(code, deck, message) } };
  }

  function clearError(match) {
    if (state.error && (!match || match(state.error))) state = { ...state, error: null };
  }

  /** Common handling of a failed bridge request. */
  function handleFailure(err, deck) {
    const code = err?.code || 'INTERNAL';
    if (QUIET_CODES.has(code)) return;
    if (code === 'NOT_PAIRED') state = { ...state, paired: false };
    if (code === 'EXTENSION_NOT_FOUND') state = { ...state, extension: 'missing' };
    if (code === 'EXTENSION_UNAVAILABLE') state = { ...state, extension: 'gone' };
    if ((code === 'DECK_NOT_OPEN' || code === 'DECK_CLOSED') && deck) patchDeck(deck, deckInit());
    setError(code, deck, err?.message);
  }

  // ---- bridge events

  function on(event, fn) {
    if (!bridge || typeof bridge.on !== 'function') return;
    const off = bridge.on(event, (payload) => {
      if (disposed) return;
      fn(payload || {});
      emit();
    });
    unsubs.push(off);
  }

  on('ready', ({ version }) => {
    state = { ...state, extension: 'found', version: version ?? state.version };
    clearError((e) => e.code === 'EXTENSION_NOT_FOUND' || e.code === 'EXTENSION_UNAVAILABLE');
    refresh();
  });
  on('disconnected', () => {
    state = { ...state, extension: 'gone', decks: { A: deckInit(), B: deckInit() } };
    setError('EXTENSION_UNAVAILABLE');
  });
  on('deckState', ({ deck, ad }) => {
    if (!CAPTURE_DECKS.includes(deck)) return;
    patchDeck(deck, { open: true, ready: true, ad: ad === true, lost: false });
  });
  on('deckError', ({ deck, code, message }) => {
    if (!CAPTURE_DECKS.includes(deck)) return;
    switch (code) {
      case 'deck_lost':
        patchDeck(deck, { ready: false, connected: false, lost: true });
        autoTried[deck] = false;
        setError(code, deck, message);
        break;
      case 'deck_disconnected':
        patchDeck(deck, { ready: false });
        break;
      case 'navigated_away':
        patchDeck(deck, { connected: false });
        autoTried[deck] = true; // needs the user: the tab must go back to YouTube Music first
        setError(code, deck, message);
        break;
      case 'ad_started':
        patchDeck(deck, { ad: true });
        break;
      case 'ad_ended':
        patchDeck(deck, { ad: false });
        break;
      default:
        break; // track-level errors (unavailable video, autoplay) are the performer's business
    }
  });
  on('decksClosed', ({ decks }) => {
    for (const d of Array.isArray(decks) ? decks : []) {
      patchDeck(d, deckInit());
      autoTried[d] = false;
    }
  });
  on('captureNeeded', ({ deck }) => patchDeck(deck, { waiting: true }));
  on('deckInvoked', ({ deck }) => patchDeck(deck, { invoked: true, waiting: false }));
  on('deckReady', ({ deck }) => {
    patchDeck(deck, { open: true, ready: true, lost: false });
    clearError((e) => e.deck === deck && (e.code === 'deck_lost' || e.code === 'DECK_NOT_READY' || e.code === 'deck_disconnected'));
  });
  on('streamEnded', ({ deck }) => patchDeck(deck, { connected: false }));
  on('paired', () => {
    weOwnDecks = true;
    state = { ...state, paired: true };
    clearError((e) => e.code === 'NOT_PAIRED');
    refresh();
  });

  // ---- actions

  /** Says hello to the extension; resolves true when it answered. `quiet` keeps the current status while looking. */
  function detect({ quiet = false } = {}) {
    if (!bridge) { state = { ...state, extension: 'missing' }; emit(); return Promise.resolve(false); }
    if (detecting) return detecting;
    if (state.extension !== 'found' && !quiet) { state = { ...state, extension: 'checking' }; emit(); }
    detecting = Promise.resolve()
      .then(() => bridge.detect({ timeoutMs: detectTimeoutMs }))
      .catch(() => null)
      .then(async (found) => {
        detecting = null;
        if (disposed) return false;
        if (!found) {
          if (state.extension !== 'found') state = { ...state, extension: bridge.available ? 'found' : 'missing' };
          emit();
          return state.extension === 'found';
        }
        state = { ...state, extension: 'found', version: found.version ?? state.version };
        clearError((e) => e.code === 'EXTENSION_NOT_FOUND');
        emit();
        await refresh();
        return true;
      });
    return detecting;
  }

  /** Asks the extension for the decks' state (open / loaded / invoked / waiting) and reconnects quietly if it can. */
  async function refresh() {
    if (!bridge || state.extension !== 'found' || disposed) return;
    let res;
    try {
      res = await bridge.status();
    } catch (err) {
      handleFailure(err);
      emit();
      return;
    }
    if (disposed || !res || typeof res !== 'object') return;
    if (res.paired === false) {
      // Status answers unpaired pages too. Only call it a pairing problem if this page had the decks.
      if (weOwnDecks) {
        state = { ...state, paired: false };
        if (!state.error || state.error.code !== 'NOT_PAIRED') setError('NOT_PAIRED');
      }
      state = { ...state, decks: { A: { ...deckInit(), connecting: state.decks.A.connecting }, B: { ...deckInit(), connecting: state.decks.B.connecting } } };
    } else if (res.paired === true) {
      weOwnDecks = true;
      state = { ...state, paired: true };
      clearError((e) => e.code === 'NOT_PAIRED');
      applyDecks(res.decks);
    }
    emit();
    if (state.paired === true) autoConnect();
  }

  function applyDecks(decks) {
    if (!decks || typeof decks !== 'object') return;
    for (const d of CAPTURE_DECKS) {
      const s = decks[d];
      if (!s || typeof s !== 'object') continue;
      const cur = state.decks[d];
      if (!s.open) { patchDeck(d, { ...deckInit(), connecting: cur.connecting }); continue; }
      patchDeck(d, {
        open: true, ready: s.ready === true, invoked: s.invoked === true,
        waiting: s.waitingForGesture === true || (cur.connecting && cur.waiting),
        lost: s.ready === true ? false : cur.lost,
      });
    }
  }

  /** After a reload of this page: decks that were already connected in this browser session reconnect by themselves. */
  function autoConnect() {
    if (!autoReconnect) return;
    for (const d of CAPTURE_DECKS) {
      const s = state.decks[d];
      if (s.open && s.ready && s.invoked && !s.connected && !s.connecting && !autoTried[d]) {
        autoTried[d] = true;
        connect(d, { auto: true });
      }
    }
  }

  async function openDecks() {
    if (!bridge) return false;
    if (state.extension !== 'found' && !(await detect())) { setError('EXTENSION_NOT_FOUND'); emit(); return false; }
    state = { ...state, opening: true };
    clearError();
    emit();
    try {
      const res = await bridge.openDecks();
      weOwnDecks = true;
      state = { ...state, paired: true };
      applyDecks(res?.decks);
      for (const d of CAPTURE_DECKS) autoTried[d] = false;
      return true;
    } catch (err) {
      handleFailure(err);
      return false;
    } finally {
      state = { ...state, opening: false };
      emit();
    }
  }

  /** Connects one deck: Chrome brings its tab to the front and waits for the click on the SONARA icon. */
  async function connect(deck, { auto = false } = {}) {
    if (!CAPTURE_DECKS.includes(deck) || typeof connectDeck !== 'function') return false;
    if (state.decks[deck].connecting) return false;
    patchDeck(deck, { connecting: true, waiting: false });
    if (!auto) clearError();
    emit();
    try {
      await connectDeck(deck);
      if (disposed) return false;
      patchDeck(deck, { connecting: false, waiting: false, connected: true, invoked: true, lost: false, open: true });
      clearError((e) => e.deck === deck);
      return true;
    } catch (err) {
      patchDeck(deck, { connecting: false, waiting: false });
      // A quiet reconnect attempt that needs a click is not an error worth shouting about.
      if (!(auto && (err?.code === 'CAPTURE_TIMEOUT' || err?.code === 'TIMEOUT'))) handleFailure(err, deck);
      return false;
    } finally {
      emit();
    }
  }

  /** "Connect decks": A first, then B (Chrome brings each tab forward in turn). */
  async function connectAll() {
    for (const d of CAPTURE_DECKS) {
      if (state.decks[d].connected) continue;
      if (!(await connect(d))) return false;
    }
    return true;
  }

  /** Brings a deck tab to the front (the extension's focusDeck request). */
  async function focusDeck(deck) {
    if (!bridge || typeof bridge.focusDeck !== 'function' || !CAPTURE_DECKS.includes(deck)) return false;
    try {
      const res = await bridge.focusDeck(deck);
      return res?.focused !== false;
    } catch (err) {
      handleFailure(err, deck);
      emit();
      return false;
    }
  }

  /** Polls the deck status while the setup panel is visible. */
  function activate() {
    if (disposed) return;
    if (pollTimer === null) {
      pollTimer = timers.setInterval(() => { if (state.extension === 'found') refresh(); else detect({ quiet: true }); }, pollMs);
    }
    if (state.extension === 'found') refresh(); else detect();
  }

  /**
   * The capture performer's own view of which decks have a live stream ({ A: bool, B: bool }); it re-captures a
   * deck by itself after a lost stream, so the checklist follows it.
   */
  function syncConnected(map) {
    if (!map || typeof map !== 'object' || disposed) return;
    for (const d of CAPTURE_DECKS) {
      if (typeof map[d] !== 'boolean') continue;
      const cur = state.decks[d];
      if (cur.connecting || cur.connected === map[d]) continue;
      patchDeck(d, map[d] ? { connected: true, open: true, invoked: true, lost: false, waiting: false } : { connected: false });
      if (map[d]) clearError((e) => e.deck === d);
    }
    emit();
  }

  function deactivate() {
    if (pollTimer !== null) timers.clearInterval(pollTimer);
    pollTimer = null;
  }

  function dispose() {
    disposed = true;
    deactivate();
    for (const off of unsubs) { try { off?.(); } catch { /* ignore */ } }
    listeners.clear();
  }

  return {
    get state() { return snapshot(); },
    get step() { return setupStep(state); },
    get ready() { return isSetupReady(state); },
    blockingReason: () => blockingReason(state),
    detect, refresh, openDecks, connect, connectAll, focusDeck, activate, deactivate, dispose, syncConnected,
    canFocus: () => Boolean(bridge && typeof bridge.focusDeck === 'function'),
    dismissError() { clearError(); emit(); },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}
