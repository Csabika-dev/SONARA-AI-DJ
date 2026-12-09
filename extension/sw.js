// SONARA Capture: service worker (MV3, classic). Deck tab lifecycle, message relay, capture stream ids.
//
// MV3 service workers stop after ~30 s without events, so every piece of state that must survive is in
// chrome.storage.session (the deck registry); ports from the SONARA page (keepalive every 20 s) and the deck tabs
// (state reports ~10/s) keep it running while a session is active. Everything else (ports, pending requests) is
// rebuilt when the content scripts reconnect.
//
// Capture: chrome.tabCapture.getMediaStreamId({ targetTabId, consumerTabId }) only works for a tab on which the
// user invoked the extension (action click, keyboard shortcut or context menu: the activeTab triggers). So:
//   1. page → captureDeck { deck }: try to mint directly (works if the tab was invoked before, e.g. after a page
//      reload); if Chrome says the tab was not invoked, park the request and push `captureNeeded` to the page.
//   2. user clicks the SONARA icon (or Alt+Shift+S / right-click → "Connect as SONARA deck") on the deck tab:
//      mint the id right there and answer the parked request at once (ids are single-use and expire in seconds).
//
// Pairing: the page bridge runs on every http://localhost and http://127.0.0.1 page, but the decks belong to one
// origin (scheme://host:port): the first page that calls openDecks. Requests and events for the decks are limited
// to that origin. Another local page takes over only when the user clicks the SONARA icon while it is in front.
importScripts('lib/protocol.js', 'lib/registry.js');

const P = self.SonaraCapture;
const { ERR, PORT, DECKS, YTM_URL } = P;

const STORAGE_KEY = 'sonara.registry';
const PAIR_KEY = 'sonara.pairedOrigin';
const MENU_ID = 'sonara-connect-deck';
const COMMAND = 'connect-deck';
const BADGE = { connected: '#8b5cf6', waiting: '#6d28d9', idle: '#3f3f52' };
const TIMING = Object.assign(
  {
    pageGoneGraceMs: 1000, // after the last paired SONARA page port closes, pause the decks after this long
    deckLostMs: 10000, // a deck whose relay disconnected and did not come back within this is reloaded
  },
  self.SONARA_SW_TIMING || {}, // tests only
);
const PAGE_GONE_GRACE_MS = TIMING.pageGoneGraceMs;
const DECK_LOST_MS = TIMING.deckLostMs;
const RELOAD_DELAY_MS = 200; // reloadExtension: let the answer reach the page before the extension goes away
const DECK_LOST_MAX_WAITS = 3; // … waiting at most this many times while the tab is still loading

let registry = P.createRegistry();
let pairedOrigin = null;
const ready = Promise.all([
  chrome.storage.session
    .get(STORAGE_KEY)
    .then((r) => {
      registry = P.createRegistry(r && r[STORAGE_KEY]);
    })
    .catch(() => {}),
  chrome.storage.session
    .get(PAIR_KEY)
    .then((r) => {
      const o = r && r[PAIR_KEY];
      pairedOrigin = typeof o === 'string' && P.localPageOrigin(o) === o ? o : null;
    })
    .catch(() => {}),
]);

const pagePorts = new Map(); // port → origin
const deckPorts = new Map(); // deck → port
const loosePorts = new Map(); // tabId → deck-relay port not (yet) assigned to a deck
const commands = P.createPendingTable(); // deck commands waiting for the agent: { pagePort, pageId, deck }
const captures = P.createPendingTable(); // captureDeck waiting for a gesture: { pagePort, pageId, deck, consumerTabId, focus }
const deckLostTimers = new Map(); // deck → timeout id
let sweepTimer = null;
let pageGoneTimer = null;
let autoSeq = 0;
let deckOps = Promise.resolve(); // openDecks / closeDecks run one at a time
// Diagnostics for the status reply (SONARA's page shows them on request): recent deck-relay connections.
const swStartedAt = Date.now();
const relayLog = []; // { tabId, url, event, deck, at }
function noteRelay(entry) {
  relayLog.push({ ...entry, at: Date.now() - swStartedAt });
  if (relayLog.length > 30) relayLog.shift();
}

function save() {
  return chrome.storage.session.set({ [STORAGE_KEY]: registry.toJSON(), [PAIR_KEY]: pairedOrigin }).catch(() => {});
}

/** Run `fn` after every openDecks/closeDecks already in progress (they await between reading and writing). */
function serialized(fn) {
  const p = deckOps.then(fn, fn);
  deckOps = p.catch(() => {});
  return p;
}

function originOf(port) {
  const s = port.sender || {};
  return P.localPageOrigin(s.origin || s.url || (s.tab && s.tab.url));
}

function isPaired(port) {
  return pairedOrigin != null && pagePorts.get(port) === pairedOrigin;
}

function pairedPortCount() {
  let n = 0;
  for (const p of pagePorts.keys()) if (isPaired(p)) n++;
  return n;
}

/** Make `origin` the owner of the decks; fail what other origins were waiting for. */
async function pairWith(origin) {
  if (!origin || origin === pairedOrigin) return;
  pairedOrigin = origin;
  await save();
  const msg = `SONARA Capture is now paired with ${origin}`;
  for (const c of commands.removeWhere((x) => !isPaired(x.pagePort))) answerError(c.pagePort, c.pageId, ERR.NOT_PAIRED, msg);
  for (const c of captures.removeWhere((x) => !isPaired(x.pagePort))) {
    answerError(c.pagePort, c.pageId, ERR.NOT_PAIRED, msg);
    updateBadge(c.deck);
  }
}

/** Fire-and-forget command to a deck agent (its result has no pending entry and is ignored). */
function commandDeck(deck, cmd, args = {}) {
  const port = deckPorts.get(deck);
  return port ? postTo(port, { type: 'cmd', id: `auto-${++autoSeq}`, cmd, args }) : false;
}

function now() {
  return Date.now();
}

// ------------------------------------------------------------------------------------------------ helpers
function postTo(port, msg) {
  try {
    port.postMessage(msg);
    return true;
  } catch {
    return false;
  }
}

/** Push an event to the paired SONARA page(s) only: deck state and titles are nobody else's business. */
function broadcast(msg) {
  for (const p of pagePorts.keys()) if (isPaired(p)) postTo(p, msg);
}

function answer(pagePort, id, result) {
  postTo(pagePort, P.response(id, result));
}

function answerError(pagePort, id, code, message) {
  postTo(pagePort, P.errorResponse(id, code, message));
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

function ensureSweep() {
  if (sweepTimer || (commands.size === 0 && captures.size === 0)) return;
  sweepTimer = setInterval(() => {
    const t = now();
    for (const c of commands.expire(t)) answerError(c.pagePort, c.pageId, ERR.TIMEOUT, `deck ${c.deck} did not answer`);
    for (const c of captures.expire(t)) {
      answerError(c.pagePort, c.pageId, ERR.CAPTURE_TIMEOUT, `deck ${c.deck} was not connected in time`);
      updateBadge(c.deck);
    }
    if (commands.size === 0 && captures.size === 0) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }, 1000);
}

async function mintStreamId(targetTabId, consumerTabId) {
  return chrome.tabCapture.getMediaStreamId({ targetTabId, consumerTabId });
}

async function capturedTabIds() {
  try {
    const list = await chrome.tabCapture.getCapturedTabs();
    return new Set(list.filter((c) => c.status === 'active' || c.status === 'pending').map((c) => c.tabId));
  } catch {
    return new Set();
  }
}

async function describeDecks(visible = true) {
  const captured = visible ? await capturedTabIds() : new Set();
  const out = {};
  for (const d of DECKS) {
    const e = visible ? registry.get(d) : null;
    out[d] = e
      ? {
          open: true,
          tabId: e.tabId,
          ready: deckPorts.has(d),
          invoked: e.invokedAt > 0,
          captured: captured.has(e.tabId),
          waitingForGesture: captures.list().some((c) => c.deck === d),
        }
      : { open: false, tabId: null, ready: false, invoked: false, captured: false, waitingForGesture: false };
  }
  return out;
}

async function updateBadge(deck) {
  const e = registry.get(deck);
  if (!e) return;
  const waiting = captures.list().some((c) => c.deck === deck);
  const color = waiting ? BADGE.waiting : e.invokedAt ? BADGE.connected : BADGE.idle;
  const title = waiting
    ? `SONARA Deck ${deck}: click to connect this tab`
    : e.invokedAt
      ? `SONARA Deck ${deck}: connected`
      : `SONARA Deck ${deck}: click to connect this tab`;
  try {
    await chrome.action.setBadgeText({ tabId: e.tabId, text: waiting ? `${deck}!` : deck });
    await chrome.action.setBadgeBackgroundColor({ tabId: e.tabId, color });
    await chrome.action.setTitle({ tabId: e.tabId, title });
  } catch {
    /* tab gone */
  }
}

async function focusTab(tabId) {
  const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
  if (tab && tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  return !!tab;
}

// ------------------------------------------------------------------------------------------------ deck tabs
function assignPort(deck, port) {
  const prev = deckPorts.get(deck);
  if (prev && prev !== port) {
    try {
      prev.disconnect();
    } catch {
      /* already gone */
    }
  }
  clearDeckLost(deck);
  deckPorts.set(deck, port);
  loosePorts.delete(port.sender.tab.id);
  postTo(port, { type: 'assign', deck });
  broadcast({ type: 'deckReady', deck });
  updateBadge(deck);
}

function clearDeckLost(deck) {
  const t = deckLostTimers.get(deck);
  if (t != null) clearTimeout(t);
  deckLostTimers.delete(deck);
}

/**
 * A deck's relay disconnected. A tab reload or a service-worker restart reconnects within seconds; a crashed,
 * frozen or killed renderer never does, and every command would answer DECK_NOT_READY forever. So: warn the page
 * now, and if the deck is still without a relay after DECK_LOST_MS, report it lost and reload its tab.
 */
function watchDeck(deck, tabId, waits = 0) {
  clearDeckLost(deck);
  const t = setTimeout(async () => {
    deckLostTimers.delete(deck);
    if (deckPorts.has(deck)) return;
    const e = registry.get(deck);
    if (!e || e.tabId !== tabId) return;
    const tab = await getTab(tabId);
    if (!tab || deckPorts.has(deck) || loosePorts.has(tabId)) return; // closed (onRemoved handles it) or back
    // Off YouTube Music (sign-in, consent): the user is busy there, navigated_away was reported; leave it alone.
    if (!P.isYtmUrl(tab.url || tab.pendingUrl)) return;
    if (tab.status === 'loading' && waits < DECK_LOST_MAX_WAITS) return watchDeck(deck, tabId, waits + 1);
    broadcast({
      type: 'deckError',
      deck,
      code: 'deck_lost',
      message: `The tab "SONARA Deck ${deck}" stopped responding; reloading it.`,
      fatal: true,
    });
    await chrome.tabs.reload(tabId).catch(() => {});
  }, DECK_LOST_MS);
  deckLostTimers.set(deck, t);
}

function releaseDeck(deck, reason) {
  clearDeckLost(deck);
  const port = deckPorts.get(deck);
  deckPorts.delete(deck);
  if (port) postTo(port, { type: 'unassign' });
  for (const c of commands.removeWhere((x) => x.deck === deck)) {
    answerError(c.pagePort, c.pageId, ERR.DECK_CLOSED, `deck ${deck} was closed`);
  }
  for (const c of captures.removeWhere((x) => x.deck === deck)) {
    answerError(c.pagePort, c.pageId, ERR.DECK_CLOSED, `deck ${deck} was closed`);
  }
  broadcast({ type: 'decksClosed', decks: [deck], reason });
}

async function forgetTab(tabId, reason) {
  await ready;
  loosePorts.delete(tabId);
  const deck = registry.removeTab(tabId);
  if (!deck) return;
  await save();
  releaseDeck(deck, reason);
}

/** Find a deck tab that is still open after the registry was lost (title set by the deck agent). */
async function findOrphanDeckTab(deck) {
  try {
    const tabs = await chrome.tabs.query({ url: 'https://music.youtube.com/*' });
    return tabs.find((t) => typeof t.title === 'string' && t.title.startsWith(`SONARA Deck ${deck} · `)) || null;
  } catch {
    return null;
  }
}

async function openDecks(pagePort) {
  await ready;
  const consumer = pagePort.sender.tab;
  for (const deck of DECKS) {
    const e = registry.get(deck);
    let tab = e ? await getTab(e.tabId) : null;
    if (!tab && e) {
      registry.clear(deck);
      releaseDeck(deck, 'closed');
    }
    if (tab && !deckPorts.has(deck) && !loosePorts.has(tab.id) && tab.status === 'complete' && P.isYtmUrl(tab.url)) {
      // Registered and loaded on YouTube Music, but no relay: crashed renderer or stale content scripts.
      clearDeckLost(deck);
      await chrome.tabs.reload(tab.id).catch(() => {});
    }
    if (!tab) {
      const orphan = await findOrphanDeckTab(deck);
      if (orphan && !registry.deckOfTab(orphan.id)) {
        tab = orphan;
        registry.set(deck, tab.id, { windowId: tab.windowId, now: now() });
        // Its content scripts may belong to a previous extension instance: reload to get fresh ones.
        if (!loosePorts.has(tab.id)) await chrome.tabs.reload(tab.id).catch(() => {});
      }
    }
    if (!tab) {
      tab = await chrome.tabs.create({ url: YTM_URL, pinned: true, active: false, windowId: consumer && consumer.windowId });
      registry.set(deck, tab.id, { windowId: tab.windowId, now: now() });
    }
    await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
    const loose = loosePorts.get(tab.id);
    if (loose) assignPort(deck, loose);
    updateBadge(deck);
  }
  await save();
  return { decks: await describeDecks() };
}

async function closeDecks() {
  await ready;
  const ids = DECKS.map((d) => registry.get(d)).filter(Boolean).map((e) => e.tabId);
  for (const id of ids) await chrome.tabs.remove(id).catch(() => {});
  for (const id of ids) await forgetTab(id, 'closed');
  return { closed: ids.length };
}

/**
 * Self-repair, asked by the SONARA page when a deck stopped answering:
 *  1. close the other SONARA pages of the paired origin (an older SONARA tab steals or confuses the decks);
 *  2. close stray "SONARA Deck" tabs that are not the registered decks (left over from an earlier session);
 *  3. soft: reload every deck tab without a live relay; hard: close both deck tabs and open fresh ones.
 * The requesting page and the registered decks with a live relay are never touched in a soft repair.
 */
async function repairDecks(pagePort, req) {
  await ready;
  const own = pagePort.sender.tab && pagePort.sender.tab.id;
  const closedPages = [];
  const otherPageTabs = new Set();
  for (const [p, origin] of pagePorts) {
    const id = p.sender && p.sender.tab && p.sender.tab.id;
    if (id != null && id !== own && origin === pairedOrigin) otherPageTabs.add(id);
  }
  for (const id of otherPageTabs) {
    if (await chrome.tabs.remove(id).then(() => true, () => false)) closedPages.push(id);
  }
  const registered = new Set(DECKS.map((d) => registry.get(d)).filter(Boolean).map((e) => e.tabId));
  let strays = 0;
  try {
    const tabs = await chrome.tabs.query({ url: 'https://music.youtube.com/*' });
    for (const t of tabs) {
      if (registered.has(t.id) || typeof t.title !== 'string' || !/^SONARA Deck [AB] · /.test(t.title)) continue;
      if (await chrome.tabs.remove(t.id).then(() => true, () => false)) strays++;
    }
  } catch {
    /* no access to the tab list: skip */
  }
  const reloaded = [];
  if (req.hard) {
    await closeDecks();
    await openDecks(pagePort);
  } else {
    for (const deck of DECKS) {
      const e = registry.get(deck);
      if (!e || deckPorts.has(deck)) continue;
      const tab = await getTab(e.tabId);
      if (!tab) continue;
      clearDeckLost(deck);
      if (await chrome.tabs.reload(tab.id).then(() => true, () => false)) reloaded.push(deck);
    }
    await openDecks(pagePort); // re-creates a deck whose tab is gone and re-assigns loose relays
  }
  return { closedPages: closedPages.length, strayDecks: strays, reloaded, hard: req.hard === true, decks: await describeDecks() };
}

// ------------------------------------------------------------------------------------------------ capture
async function captureDeck(pagePort, req) {
  await ready;
  const e = registry.get(req.deck);
  if (!e || !(await getTab(e.tabId))) {
    return answerError(pagePort, req.id, ERR.DECK_NOT_OPEN, `deck ${req.deck} is not open: call openDecks first`);
  }
  const consumerTabId = pagePort.sender.tab.id;
  const t0 = now();
  try {
    const streamId = await mintStreamId(e.tabId, consumerTabId);
    return answer(pagePort, req.id, { streamId, deck: req.deck, via: 'direct' });
  } catch (err) {
    const code = P.classifyCaptureError(err);
    if (code !== ERR.NEEDS_GESTURE) return answerError(pagePort, req.id, code, err && err.message);
  }
  // Park the request until the user invokes the extension on the deck tab.
  for (const old of captures.removeWhere((c) => c.deck === req.deck && c.pagePort === pagePort)) {
    answerError(old.pagePort, old.pageId, ERR.SUPERSEDED, 'a newer captureDeck request replaced this one');
  }
  const parked = captures.add({ pagePort, pageId: req.id, deck: req.deck, consumerTabId, focus: req.focus }, P.timeoutFor(req), now());
  // The user may have clicked while the direct attempt was in flight: onInvoke found nothing parked then.
  const cur = registry.get(req.deck);
  if (cur && cur.tabId === e.tabId && cur.invokedAt >= t0) {
    const w = captures.take(parked);
    if (w) {
      try {
        const streamId = await mintStreamId(e.tabId, consumerTabId);
        answer(pagePort, req.id, { streamId, deck: req.deck, via: 'gesture' });
      } catch (err) {
        answerError(pagePort, req.id, P.classifyCaptureError(err), err && err.message);
      }
      updateBadge(req.deck);
      return;
    }
  }
  ensureSweep();
  updateBadge(req.deck);
  broadcast({
    type: 'captureNeeded',
    deck: req.deck,
    tabId: e.tabId,
    message: `Click the SONARA icon (or press Alt+Shift+S) while the tab "SONARA Deck ${req.deck}" is in front.`,
  });
  if (req.focus) await focusTab(e.tabId);
}

/** The user invoked the extension (action / shortcut / context menu) with `tab` in front. */
async function onInvoke(tab) {
  if (!tab || tab.id == null) return;
  await ready;
  const deck = registry.deckOfTab(tab.id);
  if (!deck) {
    // Clicked on a local page: that page becomes the decks' owner (a user gesture is the only way to move them
    // to another origin). Then bring forward the next deck that still needs a click.
    const origin = P.localPageOrigin(tab.url || tab.pendingUrl);
    if (origin && origin !== pairedOrigin) {
      await pairWith(origin);
      broadcast({ type: 'paired', origin });
      return;
    }
    const waiting = captures.list()[0];
    const target = waiting ? registry.get(waiting.deck) : null;
    if (target) await focusTab(target.tabId);
    return;
  }
  registry.markInvoked(deck, now());
  await save();
  const waiting = captures.removeWhere((c) => c.deck === deck);
  let returnTo = null;
  for (const w of waiting) {
    try {
      const streamId = await mintStreamId(tab.id, w.consumerTabId);
      answer(w.pagePort, w.pageId, { streamId, deck, via: 'gesture' });
      if (w.focus) returnTo = w.consumerTabId;
    } catch (err) {
      answerError(w.pagePort, w.pageId, P.classifyCaptureError(err), err && err.message);
    }
  }
  broadcast({ type: 'deckInvoked', deck });
  updateBadge(deck);
  if (returnTo != null) {
    // Go back to SONARA, or to the other deck if it is still waiting for its click.
    const next = captures.list()[0];
    const nextTab = next ? registry.get(next.deck) : null;
    await focusTab(nextTab ? nextTab.tabId : returnTo);
  }
}

// ------------------------------------------------------------------------------------------------ page requests
// SONARA's own port (origins come from P.localPageOrigin: 'http://localhost:4870' form).
function isDefaultSonaraOrigin(origin) {
  return /^http:\/\/(localhost|127\.0\.0\.1):4870\/?$/.test(String(origin || ''));
}

async function handlePageRequest(pagePort, msg) {
  if (msg && msg.type === 'keepalive') return;
  const parsed = P.parsePageRequest(msg);
  if (!parsed.ok) {
    if (parsed.id) answerError(pagePort, parsed.id, parsed.error.code, parsed.error.message);
    return;
  }
  const req = parsed.req;
  try {
    await ready;
    if (req.type !== 'status') {
      const origin = pagePorts.get(pagePort);
      // Automatic first pairing only for SONARA's own port; any other local page needs the icon click.
      if (req.type === 'openDecks' && pairedOrigin == null && origin && isDefaultSonaraOrigin(origin)) await pairWith(origin);
      if (pairedOrigin == null) {
        return answerError(pagePort, req.id, ERR.DECK_NOT_OPEN, 'no decks are open: call openDecks first');
      }
      if (!isPaired(pagePort)) {
        return answerError(
          pagePort,
          req.id,
          ERR.NOT_PAIRED,
          `SONARA Capture belongs to ${pairedOrigin}. To use it from this page, click the SONARA icon while this page is in front.`,
        );
      }
    }
    switch (req.type) {
      case 'openDecks':
        return answer(pagePort, req.id, await serialized(() => openDecks(pagePort)));
      case 'closeDecks':
        return answer(pagePort, req.id, await serialized(() => closeDecks()));
      case 'repairDecks':
        return answer(pagePort, req.id, await serialized(() => repairDecks(pagePort, req)));
      case 'status':
        // Unpaired pages learn nothing about the decks (tab ids, capture state).
        if (!isPaired(pagePort)) return answer(pagePort, req.id, { version: P.VERSION, paired: false, decks: await describeDecks(false) });
        return answer(pagePort, req.id, {
          version: P.VERSION, paired: true, decks: await describeDecks(),
          debug: { swAgeMs: Date.now() - swStartedAt, loose: [...loosePorts.keys()], assigned: Object.fromEntries([...deckPorts.keys()].map((d) => [d, true])), relayLog },
        });
      case 'reloadExtension':
        // After a SONARA update replaced the extension's files: answer first, then reload (the page bridge then
        // reports 'gone' and the page's content scripts come back fresh on its next load).
        answer(pagePort, req.id, { reloading: true });
        setTimeout(() => {
          try {
            chrome.runtime.reload();
          } catch {
            /* not available: the user reloads it from chrome://extensions */
          }
        }, RELOAD_DELAY_MS);
        return;
      case 'focusDeck': {
        await ready;
        const e = registry.get(req.deck);
        if (!e) return answerError(pagePort, req.id, ERR.DECK_NOT_OPEN, `deck ${req.deck} is not open`);
        return answer(pagePort, req.id, { focused: await focusTab(e.tabId) });
      }
      case 'captureDeck':
        return await captureDeck(pagePort, req);
      case 'deck': {
        await ready;
        if (!registry.get(req.deck)) return answerError(pagePort, req.id, ERR.DECK_NOT_OPEN, `deck ${req.deck} is not open`);
        const port = deckPorts.get(req.deck);
        if (!port) return answerError(pagePort, req.id, ERR.DECK_NOT_READY, `deck ${req.deck} is still loading`);
        const id = commands.add({ pagePort, pageId: req.id, deck: req.deck }, P.timeoutFor(req), now());
        ensureSweep();
        if (!postTo(port, { type: 'cmd', id, cmd: req.cmd, args: req.args })) {
          commands.take(id);
          answerError(pagePort, req.id, ERR.DECK_DISCONNECTED, `deck ${req.deck} disconnected`);
        }
        return;
      }
      default:
        return answerError(pagePort, req.id, ERR.BAD_REQUEST, 'unsupported');
    }
  } catch (err) {
    answerError(pagePort, req.id, ERR.INTERNAL, (err && err.message) || String(err));
  }
}

/**
 * The last paired SONARA page went away (reload, crash, tab closed). Its tab capture ended with it, and a tab that
 * is no longer captured plays to the speakers again: pause both decks. The short grace period skips the pause when
 * a page bridge reconnects at once.
 */
function schedulePauseDecks() {
  if (pageGoneTimer) clearTimeout(pageGoneTimer);
  pageGoneTimer = setTimeout(() => {
    pageGoneTimer = null;
    if (pairedPortCount() > 0) return;
    for (const deck of deckPorts.keys()) commandDeck(deck, 'pause');
  }, PAGE_GONE_GRACE_MS);
}

// ------------------------------------------------------------------------------------------------ deck messages
async function handleDeckMessage(port, msg) {
  if (!msg || typeof msg !== 'object') return;
  const tabId = port.sender.tab.id;
  if (msg.type === 'hello') {
    await ready;
    // Only the registry decides which tabs are decks. A tab-supplied hint (sessionStorage) is not trusted: the
    // page can write it and Chrome copies it into duplicated tabs.
    const deck = registry.deckOfTab(tabId);
    noteRelay({ tabId, event: 'hello', deck });
    if (deck) assignPort(deck, port);
    else loosePorts.set(tabId, port);
    return;
  }
  const deck = registry.deckOfTab(tabId);
  if (!deck || deckPorts.get(deck) !== port) return;
  if (msg.type === 'state' && msg.state && typeof msg.state === 'object') {
    broadcast({ ...msg.state, type: 'deckState', deck });
  } else if (msg.type === 'event') {
    broadcast({ type: 'deckError', deck, code: String(msg.code), message: String(msg.message || ''), fatal: !!msg.fatal });
  } else if (msg.type === 'result' && typeof msg.id === 'string') {
    const c = commands.take(msg.id);
    if (!c) return;
    if (msg.ok) answer(c.pagePort, c.pageId, msg.result);
    else answerError(c.pagePort, c.pageId, (msg.error && msg.error.code) || ERR.INTERNAL, msg.error && msg.error.message);
  }
}

// ------------------------------------------------------------------------------------------------ wiring
chrome.runtime.onConnect.addListener((port) => {
  const tab = port.sender && port.sender.tab;
  noteRelay({ tabId: tab && tab.id, event: `onConnect:${port.name}`, frameId: port.sender && port.sender.frameId, url: String((port.sender && port.sender.url) || '').slice(0, 50) });
  if (!tab || tab.id == null || port.sender.frameId !== 0) return port.disconnect();
  if (port.name === PORT.PAGE) {
    const origin = originOf(port);
    if (!origin) return port.disconnect();
    pagePorts.set(port, origin);
    if (pageGoneTimer && origin === pairedOrigin) {
      clearTimeout(pageGoneTimer);
      pageGoneTimer = null;
    }
    port.onMessage.addListener((msg) => handlePageRequest(port, msg));
    port.onDisconnect.addListener(() => {
      const wasPaired = isPaired(port);
      pagePorts.delete(port);
      commands.removeWhere((c) => c.pagePort === port);
      for (const c of captures.removeWhere((x) => x.pagePort === port)) updateBadge(c.deck);
      if (wasPaired && pairedPortCount() === 0) schedulePauseDecks();
    });
  } else if (port.name === PORT.DECK) {
    noteRelay({ tabId: tab.id, url: String(port.sender.url || tab.url || '').slice(0, 60), event: 'connect' });
    if (!P.isYtmUrl(port.sender.url || tab.url)) {
      noteRelay({ tabId: tab.id, event: 'refused-url' });
      return port.disconnect();
    }
    port.onMessage.addListener((msg) => handleDeckMessage(port, msg));
    port.onDisconnect.addListener(() => {
      const tabId = tab.id;
      noteRelay({ tabId, event: 'disconnect', deck: registry.deckOfTab(tabId) });
      if (loosePorts.get(tabId) === port) loosePorts.delete(tabId);
      for (const [deck, p] of deckPorts) {
        if (p !== port) continue;
        deckPorts.delete(deck);
        for (const c of commands.removeWhere((x) => x.deck === deck)) {
          answerError(c.pagePort, c.pageId, ERR.DECK_DISCONNECTED, `deck ${deck} disconnected (tab reloading?)`);
        }
        broadcast({
          type: 'deckError',
          deck,
          code: 'deck_disconnected',
          message: `The tab "SONARA Deck ${deck}" disconnected (reloading?). Waiting for it to come back.`,
          fatal: false,
        });
        watchDeck(deck, tabId);
      }
    });
  } else {
    port.disconnect();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  forgetTab(tabId, 'closed');
});

chrome.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  if (!change.url && change.status !== 'complete') return;
  await ready;
  const deck = registry.deckOfTab(tabId);
  if (!deck) return;
  // Without the "tabs" permission, tab.url is only visible for our host permissions: a missing url means the
  // deck tab left music.youtube.com (sign-in, cookie consent, another site). That revokes the capture grant, but
  // the tab stays the deck: it reconnects when it is back on music.youtube.com.
  const url = change.url || tab.url || tab.pendingUrl;
  if (P.isYtmUrl(url)) return;
  const e = registry.get(deck);
  if (e && e.invokedAt) {
    registry.markInvoked(deck, 0);
    await save();
  }
  broadcast({
    type: 'deckError',
    deck,
    code: 'navigated_away',
    message: `The tab "SONARA Deck ${deck}" left YouTube Music. Finish there (sign-in or consent?) and connect it again.`,
    fatal: true,
  });
  updateBadge(deck);
});

chrome.action.onClicked.addListener((tab) => {
  onInvoke(tab);
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === COMMAND) onInvoke(tab);
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_ID) onInvoke(tab);
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: 'Connect as SONARA deck',
      contexts: ['page', 'video', 'audio', 'frame', 'link', 'image'],
      documentUrlPatterns: ['https://music.youtube.com/*'],
    });
  });
});
