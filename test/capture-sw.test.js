// Service worker integration: sw.js runs in a vm with a fake chrome.* that models the tabCapture invocation rule
// (getMediaStreamId fails until the extension was invoked on the target tab).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromeEvent, portPair, loadScripts, trackedTimers, waitFor, tick, EXT_DIR } from './capture-fakes.js';

const PAGE_URL = 'http://localhost:4870/';
const NOT_INVOKED = 'Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.';

function fakeChrome({ session = {} } = {}) {
  const tabs = new Map();
  let nextTab = 100;
  let nextStream = 0;
  const invoked = new Set(); // tabs with an activeTab-style grant
  const log = { created: [], updated: [], minted: [], badges: [], reloaded: [], runtimeReloads: [] };
  const addTab = (t) => {
    tabs.set(t.id, { windowId: 1, active: false, pinned: false, title: '', ...t });
    return tabs.get(t.id);
  };
  addTab({ id: 1, url: PAGE_URL, active: true, title: 'SONARA' });
  const chrome = {
    runtime: {
      id: 'sonara-ext',
      onConnect: chromeEvent(),
      onInstalled: chromeEvent(),
      lastError: undefined,
      reload: () => log.runtimeReloads.push(Date.now()),
    },
    storage: {
      session: {
        get: async (k) => ({ [k]: session[k] === undefined ? undefined : structuredClone(session[k]) }),
        set: async (o) => Object.assign(session, structuredClone(o)),
      },
    },
    tabs: {
      get: async (id) => {
        if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
        return { ...tabs.get(id) };
      },
      create: async (props) => {
        const t = addTab({ id: nextTab++, url: '', pendingUrl: props.url, pinned: !!props.pinned, active: !!props.active, windowId: props.windowId ?? 1 });
        log.created.push({ ...props, id: t.id });
        return { ...t };
      },
      update: async (id, props) => {
        if (!tabs.has(id)) throw new Error('No tab');
        Object.assign(tabs.get(id), props);
        log.updated.push({ id, ...props });
        return { ...tabs.get(id) };
      },
      remove: async (id) => {
        tabs.delete(id);
      },
      reload: async (id) => {
        log.reloaded.push(id);
      },
      query: async ({ url }) => [...tabs.values()].filter((t) => !url || (t.url || '').startsWith(url.replace('*', ''))),
      onRemoved: chromeEvent(),
      onUpdated: chromeEvent(),
    },
    windows: { update: async () => ({}) },
    tabCapture: {
      getMediaStreamId: async ({ targetTabId, consumerTabId }) => {
        if (!invoked.has(targetTabId)) throw new Error(NOT_INVOKED);
        const id = `stream-${targetTabId}-${consumerTabId}-${++nextStream}`;
        log.minted.push(id);
        return id;
      },
      getCapturedTabs: async () => [],
    },
    action: {
      onClicked: chromeEvent(),
      setBadgeText: async (o) => log.badges.push(o),
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    commands: { onCommand: chromeEvent() },
    contextMenus: { onClicked: chromeEvent(), removeAll: (cb) => cb && cb(), create: (o) => (log.menu = o) },
  };
  return { chrome, tabs, invoked, log, session, addTab };
}

/** Run sw.js (and what it importScripts) in a fresh vm context. */
function startSw(fake, { timing } = {}) {
  const timers = trackedTimers();
  const ctx = loadScripts([], { chrome: fake.chrome, ...timers, ...(timing ? { SONARA_SW_TIMING: timing } : {}) });
  ctx.importScripts = (...files) => files.forEach((f) => vm.runInContext(readFileSync(join(EXT_DIR, f), 'utf8'), ctx, { filename: f }));
  vm.runInContext(readFileSync(join(EXT_DIR, 'sw.js'), 'utf8'), ctx, { filename: 'sw.js' });
  return { ctx, timers };
}

/** Connect a SONARA page port; returns helpers to send requests and collect messages. */
function connectPage(fake, { tabId = 1, url = PAGE_URL } = {}) {
  const { a, b } = portPair('sonara-page', { tab: { id: tabId, windowId: 1, url }, frameId: 0, url });
  const received = [];
  b.onMessage.addListener((m) => received.push(m));
  fake.chrome.runtime.onConnect.fire(a);
  let n = 0;
  return {
    port: b,
    received,
    send(msg) {
      const id = msg.id || `t${++n}`;
      b.postMessage({ ...msg, id });
      return id;
    },
    async request(msg, ms = 2000) {
      const id = this.send(msg);
      return waitFor(() => received.find((r) => r.type === 'response' && r.id === id), ms, `response to ${msg.type}`);
    },
    events: (type) => received.filter((r) => r.type === type),
  };
}

function connectDeckTab(fake, tabId, { deckHint = null } = {}) {
  const url = 'https://music.youtube.com/';
  const { a, b } = portPair('sonara-deck', { tab: { id: tabId, windowId: 1, url }, frameId: 0, url });
  const received = [];
  b.onMessage.addListener((m) => received.push(m));
  fake.chrome.runtime.onConnect.fire(a);
  b.postMessage({ type: 'hello', deckHint });
  return { port: b, received };
}

async function openTwoDecks(fake, page) {
  const res = await page.request({ type: 'openDecks' });
  assert.equal(res.ok, true, JSON.stringify(res));
  const { A, B } = res.result.decks;
  // tabs finish loading
  for (const id of [A.tabId, B.tabId]) Object.assign(fake.tabs.get(id), { url: 'https://music.youtube.com/', pendingUrl: undefined });
  return { A, B };
}

test('openDecks creates two pinned background YouTube Music tabs in the SONARA window and reuses them', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake);
  const page = connectPage(fake);
  const { A, B } = await openTwoDecks(fake, page);
  assert.equal(fake.log.created.length, 2);
  for (const c of fake.log.created) {
    assert.equal(c.url, 'https://music.youtube.com/');
    assert.equal(c.pinned, true);
    assert.equal(c.active, false);
    assert.equal(c.windowId, 1);
  }
  assert.notEqual(A.tabId, B.tabId);
  assert.ok(fake.log.updated.some((u) => u.id === A.tabId && u.autoDiscardable === false), 'deck tabs are not discarded');
  // second call: same tabs
  const again = await page.request({ type: 'openDecks' });
  assert.equal(fake.log.created.length, 2);
  assert.equal(again.result.decks.A.tabId, A.tabId);
  // persisted for service-worker restarts
  assert.equal(fake.session['sonara.registry'].decks.A.tabId, A.tabId);
  timers.clearAll();
});

test('capture flow: direct attempt fails → captureNeeded → user clicks the icon on the deck tab → stream id pushed', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake);
  const page = connectPage(fake);
  const { A } = await openTwoDecks(fake, page);
  const deckA = connectDeckTab(fake, A.tabId);
  await waitFor(() => deckA.received.find((m) => m.type === 'assign'), 1000, 'assign');
  assert.equal(deckA.received.find((m) => m.type === 'assign').deck, 'A');

  const capId = page.send({ type: 'captureDeck', deck: 'A', focus: true });
  const needed = await waitFor(() => page.events('captureNeeded')[0], 1000, 'captureNeeded');
  assert.equal(needed.deck, 'A');
  assert.equal(needed.tabId, A.tabId);
  assert.ok(fake.log.updated.some((u) => u.id === A.tabId && u.active === true), 'deck tab brought to the front');
  assert.ok(fake.log.badges.some((b) => b.tabId === A.tabId && b.text === 'A!'), 'badge shows the deck waits for a click');
  await tick(20);
  assert.equal(page.received.find((r) => r.id === capId), undefined, 'still pending until the gesture');

  // user clicks the toolbar icon while deck A is in front → Chrome grants the tab
  fake.invoked.add(A.tabId);
  fake.chrome.action.onClicked.fire({ ...fake.tabs.get(A.tabId) });
  const res = await waitFor(() => page.received.find((r) => r.id === capId), 1000, 'capture response');
  assert.equal(res.ok, true);
  assert.equal(res.result.via, 'gesture');
  assert.equal(res.result.streamId, fake.log.minted[0]);
  assert.match(res.result.streamId, new RegExp(`^stream-${A.tabId}-1-`), 'minted for the SONARA tab as consumer');
  await waitFor(() => page.events('deckInvoked').length, 1000, 'deckInvoked');
  await waitFor(() => fake.log.updated.some((u) => u.id === 1 && u.active === true), 1000, 'focus back to SONARA');

  // later (e.g. SONARA reloaded): the grant is still there → direct, no new click
  const again = await page.request({ type: 'captureDeck', deck: 'A' });
  assert.equal(again.ok, true);
  assert.equal(again.result.via, 'direct');
  assert.notEqual(again.result.streamId, res.result.streamId, 'a fresh id every time');
  timers.clearAll();
});

test('capture: keyboard shortcut and context menu are gestures too; clicks on other tabs do nothing', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake);
  const page = connectPage(fake);
  const { A, B } = await openTwoDecks(fake, page);
  const ida = page.send({ type: 'captureDeck', deck: 'A', focus: false });
  const idb = page.send({ type: 'captureDeck', deck: 'B', focus: false });
  await waitFor(() => page.events('captureNeeded').length === 2, 1000, 'two captureNeeded');
  // click on an unrelated tab
  fake.addTab({ id: 55, url: 'https://example.com/' });
  fake.chrome.action.onClicked.fire({ id: 55 });
  await tick(20);
  assert.equal(page.received.filter((r) => r.type === 'response' && (r.id === ida || r.id === idb)).length, 0);
  // shortcut on A, context menu on B
  fake.invoked.add(A.tabId);
  fake.chrome.commands.onCommand.fire('connect-deck', { ...fake.tabs.get(A.tabId) });
  fake.invoked.add(B.tabId);
  fake.chrome.contextMenus.onClicked.fire({ menuItemId: 'sonara-connect-deck' }, { ...fake.tabs.get(B.tabId) });
  const ra = await waitFor(() => page.received.find((r) => r.id === ida), 1000, 'A');
  const rb = await waitFor(() => page.received.find((r) => r.id === idb), 1000, 'B');
  assert.equal(ra.ok && rb.ok, true);
  assert.ok(!fake.log.updated.some((u) => u.id === 1 && u.active), 'focus:false leaves tabs alone');
  timers.clearAll();
});

test('context menu is registered only for YouTube Music pages', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake);
  fake.chrome.runtime.onInstalled.fire({ reason: 'install' });
  assert.equal(fake.log.menu.id, 'sonara-connect-deck');
  assert.deepEqual([...fake.log.menu.documentUrlPatterns], ['https://music.youtube.com/*']); // copy: vm realm array
  timers.clearAll();
});

test('deck commands are relayed with service-worker ids and answered with the page id; state and events are pushed', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake);
  const page = connectPage(fake);
  const { B } = await openTwoDecks(fake, page);
  // before the deck tab connects: DECK_NOT_READY
  const early = await page.request({ type: 'deck', deck: 'B', cmd: 'play' });
  assert.equal(early.error.code, 'DECK_NOT_READY');
  const deckB = connectDeckTab(fake, B.tabId);
  await waitFor(() => page.events('deckReady').length, 1000, 'deckReady');

  const pageId = page.send({ type: 'deck', deck: 'B', cmd: 'load', args: { videoId: 'dQw4w9WgXcQ', startSeconds: 5 } });
  const cmd = await waitFor(() => deckB.received.find((m) => m.type === 'cmd'), 1000, 'cmd at deck');
  assert.equal(cmd.cmd, 'load');
  assert.deepEqual(cmd.args, { videoId: 'dQw4w9WgXcQ', startSeconds: 5, autoplay: true, timeoutMs: 20000 });
  assert.notEqual(cmd.id, pageId);
  deckB.port.postMessage({ type: 'result', id: cmd.id, ok: true, result: { videoId: 'dQw4w9WgXcQ' } });
  const res = await waitFor(() => page.received.find((r) => r.id === pageId), 1000, 'load response');
  assert.deepEqual(res.result, { videoId: 'dQw4w9WgXcQ' });

  // error results keep their code
  const id2 = page.send({ type: 'deck', deck: 'B', cmd: 'play' });
  const cmd2 = await waitFor(() => deckB.received.filter((m) => m.type === 'cmd')[1], 1000, 'cmd2');
  deckB.port.postMessage({ type: 'result', id: cmd2.id, ok: false, error: { code: 'AUTOPLAY_BLOCKED', message: 'click play' } });
  const res2 = await waitFor(() => page.received.find((r) => r.id === id2), 1000, 'play response');
  assert.equal(res2.error.code, 'AUTOPLAY_BLOCKED');

  // state: the deck letter comes from the registry, not from the tab
  deckB.port.postMessage({ type: 'state', state: { type: 'deckState', deck: 'A', position: 3, playing: true } });
  const st = await waitFor(() => page.events('deckState')[0], 1000, 'deckState');
  assert.equal(st.deck, 'B');
  assert.equal(st.position, 3);
  deckB.port.postMessage({ type: 'event', code: 'ad_started', message: 'ad', fatal: false });
  const ev = await waitFor(() => page.events('deckError')[0], 1000, 'deckError');
  assert.deepEqual({ deck: ev.deck, code: ev.code, fatal: ev.fatal }, { deck: 'B', code: 'ad_started', fatal: false });

  // invalid request
  const bad = await page.request({ type: 'deck', deck: 'B', cmd: 'rate', args: { rate: 99 } });
  assert.equal(bad.error.code, 'BAD_REQUEST');
  timers.clearAll();
});

test('closing a deck tab sends decksClosed and fails what was waiting for it', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake);
  const page = connectPage(fake);
  const { A } = await openTwoDecks(fake, page);
  connectDeckTab(fake, A.tabId);
  await waitFor(() => page.events('deckReady').length, 1000, 'deckReady');
  const capId = page.send({ type: 'captureDeck', deck: 'A', focus: false });
  await waitFor(() => page.events('captureNeeded').length, 1000, 'captureNeeded');
  fake.tabs.delete(A.tabId);
  fake.chrome.tabs.onRemoved.fire(A.tabId, {});
  const closed = await waitFor(() => page.events('decksClosed')[0], 1000, 'decksClosed');
  assert.deepEqual(closed.decks, ['A']);
  const res = await waitFor(() => page.received.find((r) => r.id === capId), 1000, 'capture failed');
  assert.equal(res.error.code, 'DECK_CLOSED');
  const st = await page.request({ type: 'status' });
  assert.equal(st.result.decks.A.open, false);
  timers.clearAll();
});

test('navigating a deck tab away keeps the deck but reports it and drops the grant flag', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake);
  const page = connectPage(fake);
  const { A } = await openTwoDecks(fake, page);
  fake.invoked.add(A.tabId);
  fake.chrome.action.onClicked.fire({ ...fake.tabs.get(A.tabId) });
  await waitFor(() => page.events('deckInvoked').length, 1000, 'invoked');
  // consent page: no host permission → url hidden
  fake.chrome.tabs.onUpdated.fire(A.tabId, { status: 'complete' }, { id: A.tabId, status: 'complete' });
  const err = await waitFor(() => page.events('deckError')[0], 1000, 'navigated_away');
  assert.equal(err.code, 'navigated_away');
  const st = await page.request({ type: 'status' });
  assert.equal(st.result.decks.A.open, true);
  assert.equal(st.result.decks.A.invoked, false);
  timers.clearAll();
});

test('service-worker restart: the registry comes back from storage.session and deck tabs are re-assigned', async () => {
  const fake = fakeChrome();
  const first = startSw(fake);
  const page = connectPage(fake);
  const { A } = await openTwoDecks(fake, page);
  first.timers.clearAll();

  // new service worker instance, same session storage and tabs; chrome.runtime events are fresh
  fake.chrome.runtime.onConnect = chromeEvent();
  const second = startSw(fake);
  const deckA = connectDeckTab(fake, A.tabId);
  await waitFor(() => deckA.received.find((m) => m.type === 'assign'), 1000, 're-assign');
  assert.equal(deckA.received.find((m) => m.type === 'assign').deck, 'A');
  second.timers.clearAll();
});

test('a tab-supplied deck hint is not trusted: only registry tabs become decks', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake);
  // e.g. a duplicated deck tab (Chrome copies sessionStorage) after the real deck tab was closed
  fake.addTab({ id: 77, url: 'https://music.youtube.com/' });
  const dup = connectDeckTab(fake, 77, { deckHint: 'B' });
  fake.addTab({ id: 78, url: 'https://music.youtube.com/' });
  const plain = connectDeckTab(fake, 78);
  await tick(30);
  assert.equal(dup.received.length, 0);
  assert.equal(plain.received.length, 0);
  timers.clearAll();
});

test('extension reload: openDecks recovers the orphaned deck tabs by title and reloads them instead of opening new ones', async () => {
  const fake = fakeChrome(); // storage.session is empty after an extension reload
  // The old deck tabs are still open; their orphaned agents kept the "SONARA Deck X · " title (deck-agent orphan()).
  fake.addTab({ id: 41, url: 'https://music.youtube.com/watch?v=x', pinned: true, title: 'SONARA Deck A · Song' });
  fake.addTab({ id: 42, url: 'https://music.youtube.com/', pinned: true, title: 'SONARA Deck B · YouTube Music' });
  const { timers } = startSw(fake);
  const page = connectPage(fake);
  const res = await page.request({ type: 'openDecks' });
  assert.equal(res.ok, true);
  assert.equal(fake.log.created.length, 0, 'no second pair of deck tabs');
  assert.equal(res.result.decks.A.tabId, 41);
  assert.equal(res.result.decks.B.tabId, 42);
  assert.deepEqual([...fake.log.reloaded].sort(), [41, 42], 'reloaded to get fresh content scripts');
  // the reloaded tab's new relay is assigned from the registry
  const deckA = connectDeckTab(fake, 41);
  await waitFor(() => deckA.received.find((m) => m.type === 'assign'), 1000, 'assign');
  timers.clearAll();
});

test('openDecks is serialised: overlapping calls open one pair of tabs', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake);
  const page = connectPage(fake);
  const id1 = page.send({ type: 'openDecks' });
  const id2 = page.send({ type: 'openDecks' });
  const r1 = await waitFor(() => page.received.find((r) => r.id === id1), 1000, 'first');
  const r2 = await waitFor(() => page.received.find((r) => r.id === id2), 1000, 'second');
  assert.equal(fake.log.created.length, 2);
  assert.equal(r1.result.decks.A.tabId, r2.result.decks.A.tabId);
  assert.equal(r1.result.decks.B.tabId, r2.result.decks.B.tabId);
  timers.clearAll();
});

test('pairing: only the origin that opened the decks can use them; a click on another local page moves them', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake);
  const page = connectPage(fake);
  const { A } = await openTwoDecks(fake, page);
  const deckA = connectDeckTab(fake, A.tabId);
  await waitFor(() => page.events('deckReady').length, 1000, 'deckReady');
  fake.invoked.add(A.tabId); // deck A was connected once: direct captures work from now on

  const OTHER = 'http://localhost:3000/';
  fake.addTab({ id: 2, url: OTHER, title: 'other' });
  const other = connectPage(fake, { tabId: 2, url: OTHER });
  for (const msg of [
    { type: 'captureDeck', deck: 'A', focus: false },
    { type: 'deck', deck: 'A', cmd: 'pause' },
    { type: 'focusDeck', deck: 'A' },
    { type: 'closeDecks' },
    { type: 'openDecks' },
  ]) {
    const r = await other.request(msg);
    assert.equal(r.ok, false, msg.type);
    assert.equal(r.error.code, 'NOT_PAIRED', msg.type);
  }
  assert.equal(fake.log.minted.length, 0, 'no stream id for another local page');
  assert.equal(deckA.received.filter((m) => m.type === 'cmd').length, 0, 'no command reached the deck');
  const st = await other.request({ type: 'status' });
  assert.equal(st.result.paired, false);
  assert.equal(st.result.decks.A.tabId, null, 'no deck details for unpaired pages');
  deckA.port.postMessage({ type: 'state', state: { position: 1, playing: true } });
  await waitFor(() => page.events('deckState').length, 1000, 'state at the paired page');
  assert.equal(other.events('deckState').length, 0, 'events go to the paired page only');

  // the user clicks the SONARA icon on the other page → it owns the decks now
  fake.chrome.action.onClicked.fire({ id: 2, url: OTHER });
  await waitFor(() => other.events('paired').length, 1000, 'paired event');
  const cap = await other.request({ type: 'captureDeck', deck: 'A', focus: false });
  assert.equal(cap.ok, true);
  assert.match(cap.result.streamId, new RegExp(`^stream-${A.tabId}-2-`));
  const old = await page.request({ type: 'deck', deck: 'A', cmd: 'pause' });
  assert.equal(old.error.code, 'NOT_PAIRED');
  timers.clearAll();
});

test('when the SONARA page goes away the decks are paused (no unmixed audio through the speakers)', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake, { timing: { pageGoneGraceMs: 30 } });
  const page = connectPage(fake);
  const { A, B } = await openTwoDecks(fake, page);
  const deckA = connectDeckTab(fake, A.tabId);
  const deckB = connectDeckTab(fake, B.tabId);
  await waitFor(() => page.events('deckReady').length === 2, 1000, 'both ready');
  page.port.disconnect();
  await waitFor(() => deckA.received.find((m) => m.type === 'cmd' && m.cmd === 'pause'), 1000, 'A paused');
  await waitFor(() => deckB.received.find((m) => m.type === 'cmd' && m.cmd === 'pause'), 1000, 'B paused');
  // the agent's answer to the automatic pause is ignored
  const c = deckA.received.find((m) => m.type === 'cmd');
  deckA.port.postMessage({ type: 'result', id: c.id, ok: true, result: {} });
  await tick(20);

  // a page that reconnects within the grace period cancels the pause
  const page2 = connectPage(fake);
  await page2.request({ type: 'status' });
  const n = deckA.received.filter((m) => m.type === 'cmd').length;
  page2.port.disconnect();
  connectPage(fake);
  await tick(80);
  assert.equal(deckA.received.filter((m) => m.type === 'cmd').length, n);
  timers.clearAll();
});

test('a deck whose relay disconnects and never comes back is reported and its tab reloaded', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake, { timing: { deckLostMs: 40 } });
  const page = connectPage(fake);
  const { B } = await openTwoDecks(fake, page);
  fake.tabs.get(B.tabId).status = 'complete';
  const deckB = connectDeckTab(fake, B.tabId);
  await waitFor(() => page.events('deckReady').length, 1000, 'deckReady');
  deckB.port.disconnect(); // renderer crashed
  const warn = await waitFor(() => page.events('deckError').find((e) => e.code === 'deck_disconnected'), 1000, 'deck_disconnected');
  assert.equal(warn.fatal, false);
  const lost = await waitFor(() => page.events('deckError').find((e) => e.code === 'deck_lost'), 1000, 'deck_lost');
  assert.equal(lost.deck, 'B');
  assert.equal(lost.fatal, true);
  assert.deepEqual([...fake.log.reloaded], [B.tabId]);
  timers.clearAll();
});

test('a deck that reconnects in time is not reloaded', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake, { timing: { deckLostMs: 60 } });
  const page = connectPage(fake);
  const { A } = await openTwoDecks(fake, page);
  fake.tabs.get(A.tabId).status = 'complete';
  const first = connectDeckTab(fake, A.tabId);
  await waitFor(() => page.events('deckReady').length, 1000, 'deckReady');
  first.port.disconnect(); // tab reload
  await waitFor(() => page.events('deckError').length, 1000, 'deck_disconnected');
  const second = connectDeckTab(fake, A.tabId);
  await waitFor(() => second.received.find((m) => m.type === 'assign'), 1000, 're-assigned');
  await tick(120);
  assert.equal(fake.log.reloaded.length, 0);
  assert.equal(page.events('deckError').filter((e) => e.code === 'deck_lost').length, 0);
  timers.clearAll();
});

test('capture: a click that lands while the direct attempt is in flight is not lost', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake);
  const page = connectPage(fake);
  const { A } = await openTwoDecks(fake, page);
  const realMint = fake.chrome.tabCapture.getMediaStreamId;
  let first = true;
  fake.chrome.tabCapture.getMediaStreamId = async (o) => {
    if (first) {
      first = false;
      // Chrome checks the grant, then the user's click arrives before the rejection is handled.
      fake.invoked.add(A.tabId);
      fake.chrome.action.onClicked.fire({ ...fake.tabs.get(A.tabId) });
      await tick(20);
      throw new Error(NOT_INVOKED);
    }
    return realMint(o);
  };
  const r = await page.request({ type: 'captureDeck', deck: 'A', focus: false });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result.via, 'gesture');
  timers.clearAll();
});

test('ports from non-local pages, non-YouTube-Music tabs or sub-frames are refused', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake);
  const evil = portPair('sonara-page', { tab: { id: 9, url: 'https://evil.test/' }, frameId: 0, url: 'https://evil.test/' });
  let closed = 0;
  evil.b.onDisconnect.addListener(() => closed++);
  fake.chrome.runtime.onConnect.fire(evil.a);
  const fakeDeck = portPair('sonara-deck', { tab: { id: 9, url: 'https://www.youtube.com/' }, frameId: 0, url: 'https://www.youtube.com/' });
  fakeDeck.b.onDisconnect.addListener(() => closed++);
  fake.chrome.runtime.onConnect.fire(fakeDeck.a);
  const frame = portPair('sonara-page', { tab: { id: 1, url: PAGE_URL }, frameId: 3, url: PAGE_URL });
  frame.b.onDisconnect.addListener(() => closed++);
  fake.chrome.runtime.onConnect.fire(frame.a);
  await waitFor(() => closed === 3, 1000, 'three disconnects');
  timers.clearAll();
});

test('captureDeck before openDecks answers DECK_NOT_OPEN; a second capture request supersedes the first', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake);
  const page = connectPage(fake);
  const early = await page.request({ type: 'captureDeck', deck: 'A' });
  assert.equal(early.error.code, 'DECK_NOT_OPEN');
  await openTwoDecks(fake, page);
  const first = page.send({ type: 'captureDeck', deck: 'A', focus: false });
  await waitFor(() => page.events('captureNeeded').length === 1, 1000, 'first parked');
  page.send({ type: 'captureDeck', deck: 'A', focus: false });
  const r = await waitFor(() => page.received.find((x) => x.id === first), 1000, 'superseded');
  assert.equal(r.error.code, 'SUPERSEDED');
  timers.clearAll();
});

test('reloadExtension: only the paired page may ask; the answer goes out before chrome.runtime.reload', async () => {
  const fake = fakeChrome();
  const { timers } = startSw(fake);
  const page = connectPage(fake);
  // nothing paired yet: refused like every other non-status request
  const early = await page.request({ type: 'reloadExtension' });
  assert.equal(early.ok, false);
  assert.equal(early.error.code, 'DECK_NOT_OPEN');
  await openTwoDecks(fake, page);

  const OTHER = 'http://localhost:3000/';
  fake.addTab({ id: 2, url: OTHER, title: 'other' });
  const other = connectPage(fake, { tabId: 2, url: OTHER });
  const refused = await other.request({ type: 'reloadExtension' });
  assert.equal(refused.error.code, 'NOT_PAIRED');

  const res = await page.request({ type: 'reloadExtension' });
  assert.equal(res.ok, true);
  assert.equal(fake.log.runtimeReloads.length, 0, 'not reloaded before the answer was sent');
  await waitFor(() => fake.log.runtimeReloads.length === 1, 1000, 'chrome.runtime.reload');
  await tick(300);
  assert.equal(fake.log.runtimeReloads.length, 1, 'reloaded once (the refused requests did nothing)');
  timers.clearAll();
});
