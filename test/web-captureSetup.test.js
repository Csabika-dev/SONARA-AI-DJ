import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCaptureSetup, setupStep, blockingReason, deckStatus, setupErrorMessage, initialSetupState,
} from '../web/captureSetup.js';

class CaptureError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

const closedDecks = () => ({
  A: { open: false, tabId: null, ready: false, invoked: false, captured: false, waitingForGesture: false },
  B: { open: false, tabId: null, ready: false, invoked: false, captured: false, waitingForGesture: false },
});
const deckInfo = (patch = {}) => ({ open: true, tabId: 1, ready: true, invoked: false, captured: false, waitingForGesture: false, ...patch });

/** Bridge double with the createCaptureBridge() surface the setup uses; tests drive events and answers. */
function fakeBridge({ present = true } = {}) {
  const listeners = new Map();
  const calls = [];
  const bridge = {
    calls,
    available: false,
    statusResult: { version: '1.0.0', paired: false, decks: closedDecks() },
    openResult: { decks: { A: deckInfo(), B: deckInfo() } },
    statusError: null,
    openError: null,
    focusError: null,
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      return () => listeners.get(ev).delete(fn);
    },
    emit(ev, payload) { for (const fn of listeners.get(ev) || []) fn(payload); },
    async detect() {
      calls.push('detect');
      if (!present) return null;
      bridge.available = true;
      return { version: '1.0.0' };
    },
    async status() {
      calls.push('status');
      if (bridge.statusError) throw bridge.statusError;
      return structuredClone(bridge.statusResult);
    },
    async openDecks() {
      calls.push('openDecks');
      if (bridge.openError) throw bridge.openError;
      bridge.statusResult = { version: '1.0.0', paired: true, decks: structuredClone(bridge.openResult.decks) };
      return structuredClone(bridge.openResult);
    },
    async focusDeck(deck) {
      calls.push(`focus:${deck}`);
      if (bridge.focusError) throw bridge.focusError;
      return { focused: true };
    },
    listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
  };
  return bridge;
}

/** connectDeck double: each call waits until the test resolves or rejects it (like waiting for the icon click). */
function pendingConnects() {
  const pending = [];
  const fn = (deck) => new Promise((resolve, reject) => pending.push({ deck, resolve, reject }));
  return { fn, pending };
}

function manualTimers() {
  const intervals = new Map();
  let seq = 0;
  return {
    setInterval: (fn, ms) => { intervals.set(++seq, { fn, ms }); return seq; },
    clearInterval: (id) => intervals.delete(id),
    fire() { for (const { fn } of intervals.values()) fn(); },
    count: () => intervals.size,
  };
}

const flush = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function make({ present = true, autoReconnect = true } = {}) {
  const bridge = fakeBridge({ present });
  const connects = pendingConnects();
  const timers = manualTimers();
  const setup = createCaptureSetup({ bridge, connectDeck: connects.fn, timers, autoReconnect });
  const seen = [];
  setup.subscribe((s) => seen.push(s));
  return { bridge, connects, timers, setup, seen };
}

describe('capture setup: pure helpers', () => {
  test('steps follow extension → decks → connect → ready', () => {
    const s = initialSetupState();
    assert.equal(setupStep(s), 'extension');
    s.extension = 'found';
    assert.equal(setupStep(s), 'decks');
    s.decks.A.open = s.decks.B.open = true;
    assert.equal(setupStep(s), 'connect');
    assert.match(blockingReason(s), /Connect Deck A and Deck B.*SONARA Deck A.*Alt\+Shift\+S/);
    s.decks.A.connected = true;
    assert.match(blockingReason(s), /Connect Deck B.*SONARA Deck B/);
    s.decks.B.connected = true;
    assert.equal(setupStep(s), 'ready');
    assert.equal(blockingReason(s), null);
    s.paired = false;
    assert.equal(setupStep(s), 'pair');
    assert.match(blockingReason(s), /click the SONARA icon/);
  });

  test('extension problems explain themselves', () => {
    const s = initialSetupState();
    s.extension = 'missing';
    assert.match(blockingReason(s), /needs the SONARA Capture extension/);
    s.extension = 'gone';
    assert.match(blockingReason(s), /reload this page/);
  });

  test('deck status in plain words', () => {
    const d = initialSetupState().decks.A;
    assert.deepEqual(deckStatus(d), { tone: 'todo', text: 'Tab not open' });
    assert.equal(deckStatus({ ...d, open: true }).text, 'Loading YouTube Music…');
    assert.equal(deckStatus({ ...d, open: true, ready: true }).text, 'Not connected yet');
    assert.equal(deckStatus({ ...d, open: true, ready: true, connecting: true, waiting: true }).text, 'Waiting for your click on the SONARA icon');
    assert.deepEqual(deckStatus({ ...d, open: true, connected: true }), { tone: 'ok', text: 'Connected' });
    assert.match(deckStatus({ ...d, open: true, connected: true, ad: true }).text, /ad is playing/);
    assert.equal(deckStatus({ ...d, lost: true }).tone, 'error');
  });

  test('error messages for the codes the user can act on', () => {
    assert.match(setupErrorMessage('NOT_PAIRED'), /click the SONARA icon.*this page is in front/i);
    assert.match(setupErrorMessage('deck_lost', 'B'), /Deck B stopped responding.*SONARA Deck B/);
    assert.match(setupErrorMessage('navigated_away', 'A'), /left YouTube Music/);
    assert.match(setupErrorMessage('CAPTURE_TIMEOUT', 'A'), /Deck A was not connected in time/);
    assert.match(setupErrorMessage('CAPTURE_TIMEOUT'), /did not answer in time/);
    assert.equal(setupErrorMessage('WHATEVER', null, 'raw message'), 'raw message');
  });
});

describe('capture setup: flow against the bridge', () => {
  test('detects the extension, opens the decks and connects A then B', async () => {
    const { bridge, connects, setup } = make();
    setup.activate();
    await flush();
    assert.equal(setup.state.extension, 'found');
    assert.equal(setup.state.version, '1.0.0');
    assert.equal(setup.step, 'decks');
    assert.equal(setup.state.paired, null, 'status from an unpaired page is not a pairing error yet');

    assert.equal(await setup.openDecks(), true);
    assert.equal(setup.state.paired, true);
    assert.equal(setup.step, 'connect');
    assert.ok(bridge.calls.includes('openDecks'));

    const all = setup.connectAll();
    await flush();
    assert.deepEqual(connects.pending.map((p) => p.deck), ['A'], 'one deck at a time');
    assert.equal(setup.state.decks.A.connecting, true);
    bridge.emit('captureNeeded', { deck: 'A', tabId: 1, message: 'click' });
    assert.equal(deckStatus(setup.state.decks.A).text, 'Waiting for your click on the SONARA icon');
    bridge.emit('deckInvoked', { deck: 'A' });
    connects.pending[0].resolve();
    await flush();
    assert.equal(setup.state.decks.A.connected, true);
    assert.deepEqual(connects.pending.map((p) => p.deck), ['A', 'B']);
    connects.pending[1].resolve();
    assert.equal(await all, true);
    assert.equal(setup.ready, true);
    assert.equal(setup.blockingReason(), null);
  });

  test('a missing extension stays on step 1 and "Check again" retries', async () => {
    const { setup, bridge } = make({ present: false });
    await setup.detect();
    assert.equal(setup.state.extension, 'missing');
    assert.match(setup.blockingReason(), /needs the SONARA Capture extension/);
    assert.equal(await setup.openDecks(), false);
    assert.equal(setup.state.error.code, 'EXTENSION_NOT_FOUND');
    assert.ok(bridge.calls.filter((c) => c === 'detect').length >= 2);
    // The content script loads late and announces itself.
    bridge.emit('ready', { version: '1.0.1', reconnected: false });
    await flush();
    assert.equal(setup.state.extension, 'found');
    assert.equal(setup.state.version, '1.0.1');
    assert.equal(setup.state.error, null);
  });

  test('no bridge at all (non-Chrome) means the extension is missing', async () => {
    const setup = createCaptureSetup({ bridge: null, connectDeck: async () => {} });
    assert.equal(setup.state.extension, 'missing');
    assert.equal(await setup.detect(), false);
    assert.equal(await setup.openDecks(), false);
    assert.equal(setup.canFocus(), false);
  });

  test('NOT_PAIRED tells the user to click the SONARA icon on this page; the paired event clears it', async () => {
    const { setup, bridge } = make();
    await setup.detect();
    bridge.openError = new CaptureError('NOT_PAIRED', 'SONARA Capture belongs to http://localhost:3000');
    assert.equal(await setup.openDecks(), false);
    assert.equal(setup.state.paired, false);
    assert.equal(setup.step, 'pair');
    assert.equal(setup.state.error.code, 'NOT_PAIRED');
    assert.match(setup.state.error.message, /Click the SONARA icon in Chrome.s toolbar while this page is in front/);
    bridge.statusResult = { version: '1.0.0', paired: true, decks: { A: deckInfo(), B: deckInfo() } };
    bridge.emit('paired', { origin: 'http://localhost:4870' });
    await flush();
    assert.equal(setup.state.paired, true);
    assert.equal(setup.state.error, null);
    assert.equal(setup.step, 'connect');
  });

  test('losing the pairing to another page while we owned the decks is reported by the status poll', async () => {
    const { setup, bridge, timers } = make();
    setup.activate();
    await flush();
    await setup.openDecks();
    bridge.statusResult = { version: '1.0.0', paired: false, decks: closedDecks() };
    timers.fire();
    await flush();
    assert.equal(setup.state.paired, false);
    assert.equal(setup.state.error.code, 'NOT_PAIRED');
  });

  test('deck_lost marks the deck, explains it, and deckReady recovers', async () => {
    const { setup, bridge, connects } = make();
    await setup.detect();
    await setup.openDecks();
    const p = setup.connect('A');
    connects.pending[0].resolve();
    await p;
    bridge.emit('deckError', { deck: 'A', code: 'deck_lost', message: 'The tab stopped responding', fatal: true });
    let s = setup.state;
    assert.equal(s.decks.A.connected, false);
    assert.equal(s.decks.A.lost, true);
    assert.equal(s.error.code, 'deck_lost');
    assert.match(s.error.message, /Deck A stopped responding/);
    assert.equal(deckStatus(s.decks.A).tone, 'error');
    bridge.emit('deckReady', { deck: 'A' });
    s = setup.state;
    assert.equal(s.decks.A.lost, false);
    assert.equal(s.error, null);
    assert.equal(setup.step, 'connect', 'needs connecting again');
  });

  test('streamEnded, navigated_away and decksClosed drop the connection', async () => {
    const { setup, bridge, connects } = make();
    await setup.detect();
    await setup.openDecks();
    const all = setup.connectAll();
    await flush();
    connects.pending[0].resolve();
    await flush();
    connects.pending[1].resolve();
    await all;
    assert.equal(setup.ready, true);
    bridge.emit('streamEnded', { deck: 'B' });
    assert.equal(setup.state.decks.B.connected, false);
    bridge.emit('deckError', { deck: 'A', code: 'navigated_away', message: 'left' });
    assert.equal(setup.state.decks.A.connected, false);
    assert.match(setup.state.error.message, /left YouTube Music/);
    bridge.emit('decksClosed', { decks: ['A', 'B'], reason: 'closed' });
    assert.equal(setup.step, 'decks');
  });

  test('ads are flagged per deck from deck reports and ad events', async () => {
    const { setup, bridge } = make();
    await setup.detect();
    await setup.openDecks();
    bridge.emit('deckState', { deck: 'B', videoId: 'x', position: 3, duration: 30, playing: true, ad: true, rate: 1 });
    assert.equal(setup.state.decks.B.ad, true);
    bridge.emit('deckError', { deck: 'B', code: 'ad_ended', message: 'done' });
    assert.equal(setup.state.decks.B.ad, false);
    bridge.emit('deckError', { deck: 'A', code: 'ad_started', message: 'ad' });
    assert.equal(setup.state.decks.A.ad, true);
  });

  test('a capture timeout and other failures surface as errors; SUPERSEDED stays quiet', async () => {
    const { setup, connects } = make();
    await setup.detect();
    await setup.openDecks();
    let p = setup.connect('A');
    connects.pending[0].reject(new CaptureError('CAPTURE_TIMEOUT', 'deck A was not connected in time'));
    assert.equal(await p, false);
    assert.equal(setup.state.error.code, 'CAPTURE_TIMEOUT');
    assert.equal(setup.state.decks.A.connecting, false);
    setup.dismissError();
    assert.equal(setup.state.error, null);
    p = setup.connect('A');
    connects.pending[1].reject(new CaptureError('SUPERSEDED', 'replaced'));
    assert.equal(await p, false);
    assert.equal(setup.state.error, null);
    p = setup.connect('B');
    connects.pending[2].reject(new CaptureError('DECK_NOT_OPEN', 'not open'));
    await p;
    assert.equal(setup.state.decks.B.open, false);
    assert.match(setup.state.error.message, /Open decks/);
  });

  test('connect ignores double clicks while a deck is waiting', async () => {
    const { setup, connects } = make();
    await setup.detect();
    await setup.openDecks();
    setup.connect('A');
    assert.equal(await setup.connect('A'), false);
    assert.equal(connects.pending.length, 1);
  });

  test('after a page reload, decks already invoked in this browser session reconnect without asking', async () => {
    const { setup, bridge, connects } = make();
    bridge.statusResult = { version: '1.0.0', paired: true, decks: { A: deckInfo({ invoked: true }), B: deckInfo({ invoked: false }) } };
    setup.activate();
    await flush();
    assert.deepEqual(connects.pending.map((p) => p.deck), ['A'], 'only the invoked deck, quietly');
    connects.pending[0].resolve();
    await flush();
    assert.equal(setup.state.decks.A.connected, true);
    assert.equal(setup.state.decks.B.connected, false);
    // A failed quiet attempt is not retried by every poll.
    bridge.emit('streamEnded', { deck: 'A' });
    await setup.refresh();
    assert.equal(connects.pending.length, 1);
  });

  test('focusDeck asks the extension to bring the tab forward', async () => {
    const { setup, bridge } = make();
    await setup.detect();
    await setup.openDecks();
    assert.equal(setup.canFocus(), true);
    assert.equal(await setup.focusDeck('B'), true);
    assert.ok(bridge.calls.includes('focus:B'));
    bridge.focusError = new CaptureError('DECK_NOT_OPEN', 'deck B is not open');
    assert.equal(await setup.focusDeck('B'), false);
    assert.equal(setup.state.decks.B.open, false);
  });

  test('extension reload (gone) resets the decks; polling stops on deactivate; dispose unsubscribes', async () => {
    const { setup, bridge, timers } = make();
    setup.activate();
    await flush();
    await setup.openDecks();
    bridge.emit('disconnected', { reason: 'gone' });
    assert.equal(setup.state.extension, 'gone');
    assert.equal(setup.step, 'extension');
    assert.match(setup.state.error.message, /reload this page/);
    assert.equal(timers.count(), 1);
    setup.deactivate();
    assert.equal(timers.count(), 0);
    setup.dispose();
    assert.equal(bridge.listenerCount(), 0);
  });

  test('subscribers only hear real changes', async () => {
    const { setup, bridge, seen } = make();
    await setup.detect();
    await setup.openDecks();
    const n = seen.length;
    for (let i = 0; i < 5; i++) bridge.emit('deckState', { deck: 'A', position: i, playing: true, ad: false });
    assert.equal(seen.length, n, 'identical deck reports at 10/s do not re-render');
  });
});

describe('capture setup: performer status', () => {
  test('syncConnected follows the performer re-capturing a deck by itself', async () => {
    const { setup } = make();
    await setup.detect();
    await setup.openDecks();
    setup.syncConnected({ A: true, B: false });
    assert.equal(setup.state.decks.A.connected, true);
    assert.equal(setup.state.decks.B.connected, false);
    setup.syncConnected({ A: false, B: true });
    assert.equal(setup.state.decks.A.connected, false);
    assert.equal(setup.state.decks.B.connected, true);
    setup.syncConnected(null);
    setup.syncConnected({ A: 'yes' });
    assert.equal(setup.state.decks.B.connected, true);
  });
});