// Self-tests of the shared fakes in test/ytm-helpers.js, so other ytm-* tests can rely on their semantics.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFakeWindow,
  connectFrame,
  createFakeStorageArea,
  createFakeExt,
  createFakeEvent,
  createFakeDocument,
  createFakeVideo,
  createFakeAudioContext,
  createFakeParam,
  createFakeFetch,
  seededRng,
  flush,
  waitFor,
  ytmSrc,
} from './ytm-helpers.js';

test('window: same-window postMessage arrives async, cloned, with source === window', async () => {
  const win = createFakeWindow();
  const got = [];
  win.addEventListener('message', (e) => got.push(e));
  const data = { a: 1, nested: { b: 2 } };
  win.postMessage(data, win.location.origin);
  assert.equal(got.length, 0, 'asynchronous');
  await flush();
  assert.equal(got.length, 1);
  assert.equal(got[0].source, win);
  assert.equal(got[0].origin, 'https://music.youtube.com');
  assert.deepEqual(got[0].data, data);
  assert.notEqual(got[0].data, data, 'structured clone');
});

test('frames: e.source identity matches iframe.contentWindow / window.parent; origins are the sender origins', async () => {
  const top = createFakeWindow();
  const frame = createFakeWindow({ origin: 'https://www.youtube.com', href: 'https://www.youtube.com/embed/x', hash: '#sonara=abc&deck=A' });
  const { contentWindow, iframe } = connectFrame(top, frame);
  assert.equal(iframe.contentWindow, contentWindow);
  assert.notEqual(frame.top, frame, 'framed');
  assert.equal(frame.location.hash, '#sonara=abc&deck=A');

  const atTop = [];
  const inFrame = [];
  top.addEventListener('message', (e) => atTop.push(e));
  frame.addEventListener('message', (e) => inFrame.push(e));

  contentWindow.postMessage({ hi: 'frame' }, 'https://www.youtube.com');
  frame.parent.postMessage({ hi: 'top' }, 'https://music.youtube.com');
  await flush();
  assert.equal(inFrame.length, 1);
  assert.equal(inFrame[0].source, frame.parent, 'agent check: e.source === window.parent');
  assert.equal(inFrame[0].origin, 'https://music.youtube.com');
  assert.equal(atTop.length, 1);
  assert.equal(atTop[0].source, contentWindow, 'controller check: e.source === iframe.contentWindow');
  assert.equal(atTop[0].origin, 'https://www.youtube.com');
});

test('frames: wrong targetOrigin is dropped like in browsers; "*" is delivered', async () => {
  const top = createFakeWindow();
  const frame = createFakeWindow({ origin: 'https://www.youtube.com' });
  const { contentWindow } = connectFrame(top, frame);
  const got = [];
  frame.addEventListener('message', (e) => got.push(e.data));
  contentWindow.postMessage({ n: 1 }, 'https://www.youtube-nocookie.com');
  contentWindow.postMessage({ n: 2 }, '*');
  await flush();
  assert.deepEqual(got, [{ n: 2 }]);
  assert.equal(frame.dropped.length, 1);
  assert.equal(frame.dropped[0].targetOrigin, 'https://www.youtube-nocookie.com');
});

test('frames: transferables are moved (source buffer detached)', async () => {
  const top = createFakeWindow();
  const frame = createFakeWindow({ origin: 'https://www.youtube.com' });
  connectFrame(top, frame);
  const got = [];
  top.addEventListener('message', (e) => got.push(e.data));
  const samples = new Float32Array([1, 2, 3]);
  frame.parent.postMessage({ samples }, 'https://music.youtube.com', [samples.buffer]);
  assert.equal(samples.length, 0, 'detached after transfer');
  await flush();
  assert.deepEqual([...got[0].samples], [1, 2, 3]);
});

test('storage area: get forms, set/remove, change events, clone semantics', async () => {
  const s = createFakeStorageArea({ 'sonara.a': 1 });
  const changes = [];
  s.onChanged.addListener((c, area) => changes.push([c, area]));
  await s.set({ 'sonara.b': { x: [1] } });
  assert.deepEqual(await s.get('sonara.b'), { 'sonara.b': { x: [1] } });
  assert.deepEqual(await s.get(['sonara.a', 'missing']), { 'sonara.a': 1 });
  assert.deepEqual(await s.get({ missing: 'def', 'sonara.a': 0 }), { missing: 'def', 'sonara.a': 1 });
  assert.deepEqual(Object.keys(await s.get(null)).sort(), ['sonara.a', 'sonara.b']);
  const v = (await s.get('sonara.b'))['sonara.b'];
  v.x.push(2);
  assert.deepEqual(s.dump()['sonara.b'], { x: [1] }, 'reads are copies');
  await s.remove('sonara.a');
  assert.deepEqual(s.dump(), { 'sonara.b': { x: [1] } });
  assert.equal(changes.length, 2);
  assert.equal(changes[0][1], 'local');
  assert.deepEqual(changes[1][0], { 'sonara.a': { oldValue: 1 } });
});

test('fake ext: URLs per flavour, tab queries by match pattern, permissions', async () => {
  const fx = createFakeExt({ flavor: 'firefox', id: 'id1', tabs: [{ id: 1, url: 'https://music.youtube.com/x' }, { id: 2, url: 'https://example.com' }] });
  assert.equal(fx.runtime.getURL('/a.html'), 'moz-extension://id1/a.html');
  assert.deepEqual((await fx.tabs.query({ url: 'https://music.youtube.com/*' })).map((t) => t.id), [1]);
  assert.equal(await fx.permissions.contains({ origins: ['https://music.youtube.com/*'] }), true);
  const cr = createFakeExt({ granted: false });
  assert.equal(await cr.permissions.contains({ origins: ['https://music.youtube.com/*'] }), false);
  assert.equal(await cr.permissions.request({ origins: ['https://music.youtube.com/*'] }), true);
  assert.equal(await cr.permissions.contains({ origins: ['https://music.youtube.com/*'] }), true);
  await assert.rejects(cr.tabs.sendMessage(5, {}), /Receiving end does not exist/);
  assert.equal(await cr.storage.local.get('x').then((r) => r.x), undefined);
});

test('fake event: add/remove/dispatch', () => {
  const ev = createFakeEvent();
  const fn = (x) => x * 2;
  ev.addListener(fn);
  ev.addListener(fn);
  assert.deepEqual(ev.dispatch(4), [8]);
  assert.ok(ev.hasListener(fn));
  ev.removeListener(fn);
  assert.ok(!ev.hasListeners());
});

test('document: createElement tree, textContent, attributes, querySelector, closed shadow roots, click', () => {
  const doc = createFakeDocument();
  const host = doc.createElement('div');
  host.id = 'sonara-ytm-root';
  doc.documentElement.appendChild(host);
  const root = host.attachShadow({ mode: 'closed' });
  assert.equal(host.shadowRoot, undefined, 'closed root is not exposed');
  const btn = doc.createElement('button');
  btn.className = 'tile active';
  btn.setAttribute('data-mood', 'house');
  btn.append('Ho', 'use');
  root.appendChild(btn);
  assert.equal(btn.textContent, 'House');
  assert.equal(root.querySelector('button.tile'), btn);
  assert.equal(root.querySelector('[data-mood="house"]'), btn);
  assert.equal(root.querySelector('.nope'), null);
  assert.equal(doc.getElementById('sonara-ytm-root'), host);
  let clicks = 0;
  btn.addEventListener('click', () => clicks++);
  btn.click();
  btn.disabled = true;
  btn.click();
  assert.equal(clicks, 1);
  btn.classList.toggle('active');
  assert.equal(btn.className, 'tile');
  btn.textContent = 'x';
  assert.equal(btn.children.length, 0);
});

test('video: play/pause events, rate changes fire ratechange, silent reset does not, advance follows rate', async () => {
  const v = createFakeVideo({ duration: 10 });
  const evs = [];
  for (const t of ['play', 'playing', 'pause', 'ratechange', 'ended', 'timeupdate']) v.addEventListener(t, () => evs.push(t));
  await v.play();
  v.playbackRate = 1.5;
  v.advance(2);
  assert.equal(v.currentTime, 3);
  v.silentRateReset();
  assert.equal(v.playbackRate, 1);
  v.advance(10);
  assert.equal(v.currentTime, 10);
  assert.ok(v.paused && v.ended);
  assert.deepEqual(evs, ['play', 'playing', 'ratechange', 'timeupdate', 'timeupdate', 'ended']);
});

test('audio context: nodes, single MediaElementSource per element, script processor, resume states, output timestamp', async () => {
  const ctx = createFakeAudioContext({ state: 'suspended', resumeTo: 'running' });
  const v = createFakeVideo();
  const src = ctx.createMediaElementSource(v);
  const g = ctx.createGain();
  src.connect(g).connect(ctx.destination);
  assert.deepEqual(src.connections, [g]);
  assert.throws(() => ctx.createMediaElementSource(v), /already connected/);
  const sp = ctx.createScriptProcessor(4096, 1, 1);
  let seen = 0;
  sp.onaudioprocess = (e) => {
    seen = e.inputBuffer.getChannelData(0).length;
  };
  sp.fire(new Float32Array(4096));
  assert.equal(seen, 4096);
  assert.ok(Math.abs(ctx.currentTime - 4096 / 48000) < 1e-12);
  await ctx.resume();
  assert.equal(ctx.state, 'running');
  const ts = ctx.getOutputTimestamp();
  assert.equal(ts.contextTime, ctx.currentTime);
  assert.equal(typeof ts.performanceTime, 'number');
  assert.equal(ctx.nodesOf('gain').length, 1);
  const blocked = createFakeAudioContext({ state: 'suspended', resumeTo: 'suspended' });
  await blocked.resume();
  assert.equal(blocked.state, 'suspended', 'autoplay-blocked context stays suspended');
});

test('audio param: records automation and evaluates set / linear / exponential / target / cancel', () => {
  const p = createFakeParam(1);
  p.setValueAtTime(0, 1);
  p.linearRampToValueAtTime(1, 3);
  assert.equal(p.valueAt(0.5), 1);
  assert.equal(p.valueAt(1), 0);
  assert.equal(p.valueAt(2), 0.5);
  assert.equal(p.valueAt(5), 1);
  const e = createFakeParam(1);
  e.setValueAtTime(100, 0);
  e.exponentialRampToValueAtTime(10000, 2);
  assert.ok(Math.abs(e.valueAt(1) - 1000) < 1e-6);
  assert.throws(() => e.exponentialRampToValueAtTime(0, 3), RangeError);
  const t = createFakeParam(0);
  t.setTargetAtTime(1, 0, 0.5);
  assert.ok(Math.abs(t.valueAt(0.5) - (1 - Math.exp(-1))) < 1e-9);
  const c = createFakeParam(0);
  c.setValueAtTime(0, 0);
  c.linearRampToValueAtTime(1, 10);
  c.cancelScheduledValues(5);
  assert.equal(c.valueAt(8), 0, 'ramp cancelled');
  assert.equal(c.scheduled().length, 2);
});

test('fetch: routes by prefix/regex/function, call log, JSON bodies, errors', async () => {
  const f = createFakeFetch([
    ['/youtubei/v1/search', { json: { ok: 1 } }],
    [/browse/, (url, init, n) => (n === 1 ? { status: 503 } : { json: { n } })],
    [(url) => url.endsWith('/boom'), new TypeError('network')],
  ]);
  const r = await f('https://music.youtube.com/youtubei/v1/search?prettyPrint=false', { method: 'POST', body: JSON.stringify({ q: 'x' }) });
  assert.deepEqual(await r.json(), { ok: 1 });
  assert.deepEqual(f.calls[0].body, { q: 'x' });
  assert.equal((await f('https://x/browse')).status, 503);
  assert.deepEqual(await (await f('https://x/browse')).json(), { n: 2 });
  await assert.rejects(f('https://x/boom'), TypeError);
  assert.equal((await f('https://x/none')).status, 404);
});

test('misc: seeded rng is deterministic, waitFor resolves/rejects, ytmSrc points into extension-ytm/src', async () => {
  const a = seededRng(42);
  const b = seededRng(42);
  const xs = [a(), a(), a()];
  assert.deepEqual(xs, [b(), b(), b()]);
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  let n = 0;
  assert.equal(await waitFor(() => ++n >= 3 && n), 3);
  await assert.rejects(waitFor(() => false, 30, 'never'), /timed out waiting for never/);
  assert.match(ytmSrc('shared/env.js'), /^file:.*extension-ytm\/src\/shared\/env\.js$/);
  const env = await import(ytmSrc('shared/env.js'));
  assert.equal(typeof env.getExt, 'function');
});
