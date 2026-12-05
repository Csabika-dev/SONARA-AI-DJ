// Shared test harness and fakes for SONARA for YouTube Music (extension-ytm). Not a test file itself.
//
//   paths            ROOT, EXT_YTM_DIR, YTM_SRC_DIR, ytmSrc(rel)
//   timing           tick(ms), flush(rounds), waitFor(pred, ms, what)
//   events           createFakeEvent()                       chrome.events.Event lookalike (addListener/dispatch)
//   extension API    createFakeExt({...}), createFakeStorageArea(initial)
//   windows/frames   createFakeWindow({ origin, href }), connectFrame(parentWin, childWin, { src })
//   DOM              createFakeDocument()                    createElement/getElementById/querySelector(#id/tag)
//   media            createFakeVideo({ duration })
//   Web Audio        createFakeAudioContext({ sampleRate }), createFakeParam(value)
//   network          createFakeFetch(routes)
//   misc             seededRng(seed), MANIFEST_HOSTS
//
// The window fakes model WindowProxy identity: inside a frame pair, the parent holds `frame.contentWindow`
// and the child holds `childWin.parent`; a message posted through one of them arrives with `e.source` equal to the
// object the receiver holds for the sender, so checks like `e.source === iframe.contentWindow` and
// `e.source === window.parent` behave as in a browser. Messages are structured-cloned and delivered asynchronously,
// and dropped (recorded in `win.dropped`) when targetOrigin does not match the receiver, as browsers do.
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const EXT_YTM_DIR = join(ROOT, 'extension-ytm');
export const YTM_SRC_DIR = join(EXT_YTM_DIR, 'src');
/** Absolute file URL of a module under extension-ytm/src, for dynamic import(). */
export const ytmSrc = (rel) => new URL(`../extension-ytm/src/${rel}`, import.meta.url).href;

export const MANIFEST_HOSTS = Object.freeze([
  'https://music.youtube.com/*',
  'https://www.youtube.com/embed/*',
  'https://www.youtube-nocookie.com/embed/*',
]);

// ----------------------------------------------------------------------------------------------------------------
// timing

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** Let queued macrotasks/microtasks run (message deliveries use setTimeout 0). */
export async function flush(rounds = 5) {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
  await tick(0);
}

/** Poll until `pred()` is truthy; throws after `ms`. Returns the truthy value. */
export async function waitFor(pred, ms = 2000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await tick(5);
  }
}

/** Deterministic PRNG in [0, 1) (mulberry32). */
export function seededRng(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ----------------------------------------------------------------------------------------------------------------
// chrome.events lookalike

export function createFakeEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(fn) {
      if (!listeners.includes(fn)) listeners.push(fn);
    },
    removeListener(fn) {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    hasListener(fn) {
      return listeners.includes(fn);
    },
    hasListeners() {
      return listeners.length > 0;
    },
    /** Call every listener; returns their return values. */
    dispatch(...args) {
      return [...listeners].map((fn) => fn(...args));
    },
  };
}

// ----------------------------------------------------------------------------------------------------------------
// chrome.storage.local lookalike (promise API, JSON-ish clone semantics)

export function createFakeStorageArea(initial = {}) {
  const data = new Map(Object.entries(structuredClone(initial)));
  const onChanged = createFakeEvent();
  const calls = [];
  const area = {
    calls,
    onChanged,
    /** Synchronous view of the stored data (a copy). */
    dump: () => Object.fromEntries([...data].map(([k, v]) => [k, structuredClone(v)])),
    async get(keys = null) {
      calls.push(['get', keys]);
      const out = {};
      if (keys === null || keys === undefined) {
        for (const [k, v] of data) out[k] = structuredClone(v);
      } else if (typeof keys === 'string') {
        if (data.has(keys)) out[keys] = structuredClone(data.get(keys));
      } else if (Array.isArray(keys)) {
        for (const k of keys) if (data.has(k)) out[k] = structuredClone(data.get(k));
      } else if (typeof keys === 'object') {
        for (const [k, def] of Object.entries(keys)) out[k] = data.has(k) ? structuredClone(data.get(k)) : def;
      }
      return out;
    },
    async set(items) {
      calls.push(['set', items]);
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        if (v === undefined) continue;
        changes[k] = { oldValue: data.get(k), newValue: structuredClone(v) };
        data.set(k, structuredClone(v));
      }
      if (Object.keys(changes).length) onChanged.dispatch(changes, 'local');
    },
    async remove(keys) {
      calls.push(['remove', keys]);
      const changes = {};
      for (const k of [].concat(keys)) {
        if (data.has(k)) {
          changes[k] = { oldValue: data.get(k) };
          data.delete(k);
        }
      }
      if (Object.keys(changes).length) onChanged.dispatch(changes, 'local');
    },
    async clear() {
      calls.push(['clear']);
      data.clear();
    },
    async getBytesInUse() {
      return JSON.stringify(Object.fromEntries(data)).length;
    },
  };
  return area;
}

// ----------------------------------------------------------------------------------------------------------------
// extension namespace (browser/chrome) lookalike

/**
 * @param {object} [o]
 * @param {'chrome'|'firefox'} [o.flavor]       picks the base URL scheme
 * @param {object} [o.manifest]                 returned by runtime.getManifest()
 * @param {boolean} [o.granted]                 whether the manifest host permissions are granted
 * @param {boolean|Error} [o.grantOnRequest]    permissions.request result (Error → rejects)
 * @param {Array} [o.tabs]                      initial tabs [{ id, url, active, windowId }]
 * @param {Record<number, Function|Error>} [o.tabReceivers]  per-tab sendMessage handler; missing → "Receiving end does not exist"
 */
export function createFakeExt({
  flavor = 'chrome',
  id = 'abcdefghijklmnopabcdefghijklmnop',
  manifest = { manifest_version: 3, name: 'SONARA for YouTube Music', version: '0.1.0', host_permissions: [...MANIFEST_HOSTS] },
  granted = true,
  grantOnRequest = true,
  tabs = [],
  tabReceivers = {},
  storage = createFakeStorageArea(),
} = {}) {
  const base = flavor === 'firefox' ? `moz-extension://${id}/` : `chrome-extension://${id}/`;
  const calls = [];
  const log = (name, ...args) => calls.push([name, ...args]);
  let nextTabId = Math.max(100, ...tabs.map((t) => t.id + 1));
  const tabList = tabs.map((t) => ({ active: false, windowId: 1, ...t }));
  const grantedOrigins = new Set(granted ? manifest.host_permissions || [] : []);

  const matches = (pattern, url) => {
    if (!url) return false;
    if (!pattern.includes('*')) return pattern === url;
    const re = new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    return re.test(url);
  };

  const api = {
    calls,
    _tabs: tabList,
    _granted: grantedOrigins,
    runtime: {
      id,
      lastError: undefined,
      getURL: (p = '') => base + String(p).replace(/^\//, ''),
      getManifest: () => structuredClone(manifest),
      onInstalled: createFakeEvent(),
      onMessage: createFakeEvent(),
      onStartup: createFakeEvent(),
      async sendMessage(msg) {
        log('runtime.sendMessage', msg);
        const results = api.runtime.onMessage.dispatch(msg, { id });
        return results.find((r) => r !== undefined);
      },
    },
    permissions: {
      onAdded: createFakeEvent(),
      onRemoved: createFakeEvent(),
      async contains({ origins = [], permissions = [] } = {}) {
        log('permissions.contains', origins);
        return origins.every((o) => grantedOrigins.has(o)) && permissions.length === 0;
      },
      request({ origins = [] } = {}) {
        log('permissions.request', origins);
        if (grantOnRequest instanceof Error) return Promise.reject(grantOnRequest);
        if (grantOnRequest) {
          origins.forEach((o) => grantedOrigins.add(o));
          api.permissions.onAdded.dispatch({ origins, permissions: [] });
        }
        return Promise.resolve(Boolean(grantOnRequest));
      },
      async remove({ origins = [] } = {}) {
        origins.forEach((o) => grantedOrigins.delete(o));
        api.permissions.onRemoved.dispatch({ origins, permissions: [] });
        return true;
      },
    },
    tabs: {
      async query(q = {}) {
        log('tabs.query', q);
        return tabList
          .filter((t) => (q.url ? [].concat(q.url).some((p) => matches(p, t.url)) : true))
          .filter((t) => (q.active === undefined ? true : t.active === q.active))
          .map((t) => ({ ...t }));
      },
      async create(props) {
        log('tabs.create', props);
        for (const t of tabList) t.active = false;
        const tab = { id: nextTabId++, url: props.url, active: props.active !== false, windowId: 1 };
        tabList.push(tab);
        return { ...tab };
      },
      async update(tabId, props) {
        log('tabs.update', tabId, props);
        const tab = tabList.find((t) => t.id === tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}.`);
        if (props.active) for (const t of tabList) t.active = t === tab;
        if (props.url) tab.url = props.url;
        return { ...tab };
      },
      async reload(tabId) {
        log('tabs.reload', tabId);
      },
      async sendMessage(tabId, msg) {
        log('tabs.sendMessage', tabId, msg);
        const r = tabReceivers[tabId];
        if (!r) throw new Error('Could not establish connection. Receiving end does not exist.');
        if (r instanceof Error) throw r;
        return r(msg);
      },
    },
    windows: {
      async update(windowId, props) {
        log('windows.update', windowId, props);
        return { id: windowId, ...props };
      },
    },
    action: {
      onClicked: createFakeEvent(),
      async setBadgeText(d) {
        log('action.setBadgeText', d);
      },
      async setTitle(d) {
        log('action.setTitle', d);
      },
    },
    storage: { local: storage, session: createFakeStorageArea(), onChanged: storage.onChanged },
  };
  return api;
}

// ----------------------------------------------------------------------------------------------------------------
// windows and frames

let fakeTimeOrigin = 1_765_000_000_000;

/**
 * A window lookalike: EventTarget-based ('message' events carry { data, origin, source, ports }), location,
 * performance (with timeOrigin), crypto, parent/top (itself until connectFrame), optional document.
 */
export function createFakeWindow({ origin = 'https://music.youtube.com', href, hash = '', document } = {}) {
  const target = new EventTarget();
  const url = new URL(href || origin + '/');
  if (hash) url.hash = hash;
  const win = {
    origin: url.origin,
    location: {
      get origin() {
        return url.origin;
      },
      get href() {
        return url.href;
      },
      get hash() {
        return url.hash;
      },
      set hash(v) {
        url.hash = v;
      },
      get pathname() {
        return url.pathname;
      },
      get search() {
        return url.search;
      },
      assign(h) {
        win.assigned.push(h);
      },
      reload() {
        win.reloads += 1;
      },
    },
    assigned: [],
    reloads: 0,
    posted: [],
    dropped: [],
    performance: { timeOrigin: (fakeTimeOrigin += 1000), now: () => performance.now() },
    crypto: globalThis.crypto,
    document: document || null,
    setTimeout: (...a) => setTimeout(...a),
    clearTimeout: (h) => clearTimeout(h),
    setInterval: (...a) => setInterval(...a),
    clearInterval: (h) => clearInterval(h),
    requestAnimationFrame: (fn) => setTimeout(() => fn(performance.now()), 4),
    cancelAnimationFrame: (h) => clearTimeout(h),
    addEventListener: (type, fn, opts) => target.addEventListener(type, fn, opts),
    removeEventListener: (type, fn, opts) => target.removeEventListener(type, fn, opts),
    dispatchEvent: (e) => target.dispatchEvent(e),
    /** Same-window postMessage (source === this window). */
    postMessage(data, targetOrigin = '/', transfer) {
      deliver(win, win, data, targetOrigin, transfer);
    },
  };
  win.window = win;
  win.self = win;
  win.parent = win;
  win.top = win;
  if (document) document.defaultView = win;
  return win;
}

function originMatches(targetOrigin, receiver) {
  if (targetOrigin === '*') return true;
  if (targetOrigin === '/') return true; // same-origin shorthand: callers in tests post to themselves
  try {
    return new URL(targetOrigin).origin === receiver.origin;
  } catch {
    return false;
  }
}

function deliver(receiver, sourceProxy, data, targetOrigin, transfer, senderOrigin = sourceProxy.origin) {
  const opts = Array.isArray(transfer) ? { transfer } : typeof transfer === 'object' && transfer ? transfer : undefined;
  (senderWindow(sourceProxy) || receiver).posted?.push({ to: receiver, data, targetOrigin });
  if (!originMatches(targetOrigin, receiver)) {
    receiver.dropped.push({ data, targetOrigin, from: senderOrigin });
    return;
  }
  const clone = structuredClone(data, opts);
  setTimeout(() => {
    const ev = new Event('message');
    Object.defineProperties(ev, {
      data: { value: clone },
      origin: { value: senderOrigin },
      source: { value: sourceProxy },
      ports: { value: [] },
    });
    receiver.dispatchEvent(ev);
  }, 0);
}

const proxyWindow = new WeakMap(); // proxy -> the window it stands for
function senderWindow(proxy) {
  return proxyWindow.get(proxy) || proxy;
}

/**
 * Connect `child` as an iframe of `parent`. Returns { contentWindow, iframe } where `contentWindow` is the proxy
 * the parent holds for the child. Sets child.parent / child.top to the proxy the child holds for the parent.
 */
export function connectFrame(parent, child, { src } = {}) {
  const childProxy = {
    postMessage(data, targetOrigin = '/', transfer) {
      deliver(child, parentProxy, data, targetOrigin === '/' ? parent.origin : targetOrigin, transfer, parent.origin);
    },
    get origin() {
      return child.origin;
    },
  };
  const parentProxy = {
    postMessage(data, targetOrigin = '/', transfer) {
      deliver(parent, childProxy, data, targetOrigin === '/' ? child.origin : targetOrigin, transfer, child.origin);
    },
    get origin() {
      return parent.origin;
    },
  };
  proxyWindow.set(childProxy, child);
  proxyWindow.set(parentProxy, parent);
  child.parent = parentProxy;
  child.top = parentProxy;
  return { contentWindow: childProxy, parentProxy, iframe: { src: src || child.location.href, contentWindow: childProxy } };
}

// ----------------------------------------------------------------------------------------------------------------
// DOM (just enough for createElement-based UIs)

class FakeClassList {
  constructor(el) {
    this.el = el;
  }
  _get() {
    return (this.el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
  }
  _set(list) {
    this.el.setAttribute('class', list.join(' '));
  }
  add(...c) {
    this._set([...new Set([...this._get(), ...c])]);
  }
  remove(...c) {
    this._set(this._get().filter((x) => !c.includes(x)));
  }
  contains(c) {
    return this._get().includes(c);
  }
  toggle(c, force) {
    const has = this.contains(c);
    const want = force === undefined ? !has : force;
    if (want && !has) this.add(c);
    if (!want && has) this.remove(c);
    return want;
  }
}

export class FakeElement extends EventTarget {
  constructor(tagName, ownerDocument) {
    super();
    this.tagName = String(tagName).toUpperCase();
    this.localName = String(tagName).toLowerCase();
    this.ownerDocument = ownerDocument;
    this.attributes = new Map();
    this.children = [];
    this.parentNode = null;
    this.style = {};
    this.dataset = {};
    this.classList = new FakeClassList(this);
    this._text = '';
    this.disabled = false;
    this.value = '';
    this.checked = false;
  }
  get id() {
    return this.getAttribute('id') || '';
  }
  set id(v) {
    this.setAttribute('id', v);
  }
  get className() {
    return this.getAttribute('class') || '';
  }
  set className(v) {
    this.setAttribute('class', v);
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._text = String(v ?? '');
  }
  get firstChild() {
    return this.children[0] || null;
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
  }
  getAttribute(k) {
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  hasAttribute(k) {
    return this.attributes.has(k);
  }
  removeAttribute(k) {
    this.attributes.delete(k);
  }
  appendChild(c) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  append(...cs) {
    for (const c of cs) this.appendChild(typeof c === 'string' ? this.ownerDocument.createTextNode(c) : c);
  }
  replaceChildren(...cs) {
    this.textContent = '';
    this.append(...cs);
  }
  insertBefore(c, ref) {
    if (!ref) return this.appendChild(c);
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.children.splice(this.children.indexOf(ref), 0, c);
    return c;
  }
  removeChild(c) {
    const i = this.children.indexOf(c);
    if (i >= 0) this.children.splice(i, 1);
    c.parentNode = null;
    return c;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  attachShadow({ mode = 'open' } = {}) {
    const root = new FakeElement('#shadow-root', this.ownerDocument);
    root.mode = mode;
    root.host = this;
    if (mode === 'open') this.shadowRoot = root;
    return root;
  }
  *_walk() {
    for (const c of this.children) {
      yield c;
      yield* c._walk();
    }
  }
  querySelectorAll(sel) {
    return [...this._walk()].filter((el) => matchesSelector(el, sel));
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  getElementById(id) {
    return this.querySelector(`#${id}`);
  }
  click() {
    if (!this.disabled) this.dispatchEvent(new Event('click'));
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  getBoundingClientRect() {
    return { x: 0, y: 0, width: Number.parseFloat(this.style.width) || 0, height: Number.parseFloat(this.style.height) || 0, top: 0, left: 0 };
  }
}

function matchesSelector(el, sel) {
  return sel.split(',').some((part) => {
    const s = part.trim();
    if (!s || el.tagName === '#TEXT') return false;
    const m = /^([a-zA-Z][\w-]*)?(?:#([\w-]+))?((?:\.[\w-]+)*)(?:\[([\w-]+)(?:="?([^"\]]*)"?)?\])?$/.exec(s);
    if (!m) return false;
    const [, tag, id, classes, attr, attrVal] = m;
    if (tag && el.localName !== tag.toLowerCase()) return false;
    if (id && el.id !== id) return false;
    if (classes) for (const c of classes.split('.').filter(Boolean)) if (!el.classList.contains(c)) return false;
    if (attr && (!el.hasAttribute(attr) || (attrVal !== undefined && el.getAttribute(attr) !== attrVal))) return false;
    return true;
  });
}

/** A document lookalike with documentElement/head/body, createElement, getElementById, querySelector(All). */
export function createFakeDocument() {
  const doc = new EventTarget();
  doc.createElement = (tag) => new FakeElement(tag, doc);
  doc.createTextNode = (text) => {
    const t = new FakeElement('#text', doc);
    t._text = String(text);
    return t;
  };
  doc.documentElement = doc.createElement('html');
  doc.head = doc.createElement('head');
  doc.body = doc.createElement('body');
  doc.documentElement.append(doc.head, doc.body);
  doc.getElementById = (id) => doc.documentElement.getElementById(id);
  doc.querySelector = (s) => doc.documentElement.querySelector(s);
  doc.querySelectorAll = (s) => doc.documentElement.querySelectorAll(s);
  doc.visibilityState = 'visible';
  doc.hidden = false;
  doc.activeElement = null;
  return doc;
}

// ----------------------------------------------------------------------------------------------------------------
// HTMLVideoElement lookalike

export function createFakeVideo({ duration = 200, currentTime = 0 } = {}) {
  const v = new EventTarget();
  let rate = 1;
  let paused = true;
  Object.assign(v, {
    tagName: 'VIDEO',
    currentTime,
    duration,
    defaultPlaybackRate: 1,
    preservesPitch: true,
    muted: false,
    volume: 1,
    readyState: 4,
    src: '',
    ended: false,
    playCalls: 0,
    pauseCalls: 0,
    emit(type) {
      v.dispatchEvent(new Event(type));
    },
    play() {
      v.playCalls += 1;
      if (paused) {
        paused = false;
        v.emit('play');
        v.emit('playing');
      }
      return Promise.resolve();
    },
    pause() {
      v.pauseCalls += 1;
      if (!paused) {
        paused = true;
        v.emit('pause');
      }
    },
    /** Advance media time by `sec` of wall time (× playbackRate) while playing; emits timeupdate/ended. */
    advance(sec) {
      if (paused) return;
      v.currentTime = Math.min(v.duration, v.currentTime + sec * rate);
      v.emit('timeupdate');
      if (v.currentTime >= v.duration) {
        paused = true;
        v.ended = true;
        v.emit('ended');
      }
    },
    /** Simulate the player resetting its rate without an event (what YouTube does on reload). */
    silentRateReset() {
      rate = 1;
    },
  });
  Object.defineProperty(v, 'paused', { get: () => paused });
  Object.defineProperty(v, 'playbackRate', {
    get: () => rate,
    set: (r) => {
      if (r !== rate) {
        rate = r;
        v.emit('ratechange');
      }
    },
  });
  return v;
}

// ----------------------------------------------------------------------------------------------------------------
// Web Audio lookalikes

/** AudioParam lookalike recording every automation call; valueAt(t) evaluates set/linear/exponential/target. */
export function createFakeParam(value = 0, { minValue = -3.4e38, maxValue = 3.4e38 } = {}) {
  const events = [];
  const param = {
    defaultValue: value,
    minValue,
    maxValue,
    _value: value,
    events,
    get value() {
      return param._value;
    },
    set value(v) {
      param._value = v;
      events.push({ type: 'value', value: v });
    },
    setValueAtTime(v, t) {
      events.push({ type: 'set', value: v, time: t });
      return param;
    },
    linearRampToValueAtTime(v, t) {
      events.push({ type: 'linear', value: v, time: t });
      return param;
    },
    exponentialRampToValueAtTime(v, t) {
      if (v === 0) throw new RangeError('exponentialRampToValueAtTime: value must be non-zero');
      events.push({ type: 'exponential', value: v, time: t });
      return param;
    },
    setTargetAtTime(v, t, tc) {
      events.push({ type: 'target', value: v, time: t, timeConstant: tc });
      return param;
    },
    setValueCurveAtTime(curve, t, d) {
      events.push({ type: 'curve', curve: Array.from(curve), time: t, duration: d });
      return param;
    },
    cancelScheduledValues(t) {
      events.push({ type: 'cancel', time: t });
      return param;
    },
    cancelAndHoldAtTime(t) {
      events.push({ type: 'cancelHold', time: t });
      return param;
    },
    /** Scheduled events only (no cancels/direct sets), in call order. */
    scheduled() {
      return events.filter((e) => ['set', 'linear', 'exponential', 'target', 'curve'].includes(e.type));
    },
    /** Evaluate the automation timeline at time t (honours the last cancel). */
    valueAt(t) {
      let timeline = [];
      let base = param.defaultValue;
      for (const e of events) {
        if (e.type === 'value') {
          base = e.value;
          timeline = [];
        } else if (e.type === 'cancel' || e.type === 'cancelHold') timeline = timeline.filter((x) => x.time < e.time);
        else timeline.push(e);
      }
      timeline.sort((a, b) => a.time - b.time);
      // Value just after the last event at or before `at`, following setTarget decays.
      let prevT = 0;
      let prevV = base;
      let target = null; // active setTargetAtTime { value, time, timeConstant, from }
      const valueWithTarget = (at) =>
        target ? target.value + (target.from - target.value) * Math.exp(-(at - target.time) / target.timeConstant) : prevV;
      for (const e of timeline) {
        if (e.time > t) {
          const startV = valueWithTarget(prevT);
          if (e.type === 'linear') return startV + ((e.value - startV) * (t - prevT)) / Math.max(1e-9, e.time - prevT);
          if (e.type === 'exponential') return startV * Math.pow(e.value / startV, (t - prevT) / Math.max(1e-9, e.time - prevT));
          return valueWithTarget(t);
        }
        if (e.type === 'target') {
          target = { value: e.value, time: e.time, timeConstant: e.timeConstant, from: valueWithTarget(e.time) };
        } else {
          target = null;
          prevV = e.type === 'curve' ? e.curve[e.curve.length - 1] : e.value;
        }
        prevT = e.time;
      }
      return valueWithTarget(t);
    },
  };
  return param;
}

function fakeNode(ctx, kind, params = {}, extra = {}) {
  const node = {
    kind,
    context: ctx,
    connections: [],
    disconnected: 0,
    connect(dest) {
      node.connections.push(dest);
      return dest;
    },
    disconnect(dest) {
      node.disconnected += 1;
      node.connections = dest ? node.connections.filter((d) => d !== dest) : [];
    },
    ...extra,
  };
  for (const [k, v] of Object.entries(params)) node[k] = createFakeParam(v);
  ctx.nodes.push(node);
  return node;
}

/** AudioContext lookalike: creates recordable nodes; `advance(sec)` moves currentTime; state is controllable. */
export function createFakeAudioContext({ sampleRate = 48000, state = 'running', resumeTo = 'running', epochOrigin } = {}) {
  const ctx = {
    sampleRate,
    currentTime: 0,
    state,
    baseLatency: 0.01,
    outputLatency: 0.02,
    nodes: [],
    mediaSources: [],
    epochAtZero: epochOrigin ?? performance.timeOrigin + performance.now(),
    destination: null,
    listeners: new Map(),
    addEventListener(type, fn) {
      if (!ctx.listeners.has(type)) ctx.listeners.set(type, new Set());
      ctx.listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      ctx.listeners.get(type)?.delete(fn);
    },
    _emit(type) {
      for (const fn of ctx.listeners.get(type) || []) fn(new Event(type));
      ctx[`on${type}`]?.(new Event(type));
    },
    async resume() {
      if (ctx.state !== 'closed') {
        ctx.state = resumeTo;
        ctx._emit('statechange');
      }
    },
    async suspend() {
      ctx.state = 'suspended';
      ctx._emit('statechange');
    },
    async close() {
      ctx.state = 'closed';
      ctx._emit('statechange');
    },
    advance(sec) {
      ctx.currentTime += sec;
    },
    getOutputTimestamp() {
      return { contextTime: ctx.currentTime, performanceTime: ctx.epochAtZero - performance.timeOrigin + ctx.currentTime * 1000 };
    },
    createGain: () => fakeNode(ctx, 'gain', { gain: 1 }),
    createBiquadFilter: () => fakeNode(ctx, 'biquad', { frequency: 350, Q: 1, gain: 0, detune: 0 }, { type: 'lowpass' }),
    createDelay: (max = 1) => fakeNode(ctx, 'delay', { delayTime: 0 }, { maxDelayTime: max }),
    createDynamicsCompressor: () =>
      fakeNode(ctx, 'compressor', { threshold: -24, knee: 30, ratio: 12, attack: 0.003, release: 0.25 }, { reduction: 0 }),
    createWaveShaper: () => fakeNode(ctx, 'waveshaper', {}, { curve: null, oversample: 'none' }),
    createConvolver: () => fakeNode(ctx, 'convolver', {}, { buffer: null, normalize: true }),
    createStereoPanner: () => fakeNode(ctx, 'panner', { pan: 0 }),
    createChannelSplitter: (n = 6) => fakeNode(ctx, 'splitter', {}, { numberOfOutputs: n }),
    createChannelMerger: (n = 6) => fakeNode(ctx, 'merger', {}, { numberOfInputs: n }),
    createConstantSource: () => fakeNode(ctx, 'constant', { offset: 1 }, { start() {}, stop() {} }),
    createOscillator: () => fakeNode(ctx, 'oscillator', { frequency: 440, detune: 0 }, { type: 'sine', start() {}, stop() {} }),
    createAnalyser() {
      const node = fakeNode(ctx, 'analyser', {}, { fftSize: 2048, smoothingTimeConstant: 0.8, level: 0 });
      node.getFloatTimeDomainData = (arr) => arr.fill(node.level);
      node.getByteTimeDomainData = (arr) => arr.fill(128 + Math.round(node.level * 127));
      node.getFloatFrequencyData = (arr) => arr.fill(node.level ? -30 : -Infinity);
      node.getByteFrequencyData = (arr) => arr.fill(node.level ? 200 : 0);
      Object.defineProperty(node, 'frequencyBinCount', { get: () => node.fftSize / 2 });
      return node;
    },
    createScriptProcessor(bufferSize = 4096, inCh = 1, outCh = 1) {
      const node = fakeNode(ctx, 'scriptProcessor', {}, { bufferSize, numberOfInputs: inCh, numberOfOutputs: outCh, onaudioprocess: null });
      /** Fire one audioprocess callback with the given mono input. */
      node.fire = (input = new Float32Array(bufferSize)) => {
        const inBuf = { numberOfChannels: inCh, length: input.length, sampleRate, getChannelData: () => input };
        const out = new Float32Array(input.length);
        const outBuf = { numberOfChannels: outCh, length: input.length, sampleRate, getChannelData: () => out };
        const ev = { inputBuffer: inBuf, outputBuffer: outBuf, playbackTime: ctx.currentTime };
        node.onaudioprocess?.(ev);
        for (const fn of node._listeners || []) fn(ev);
        ctx.currentTime += input.length / sampleRate;
        return out;
      };
      node.addEventListener = (type, fn) => {
        if (type === 'audioprocess') (node._listeners ||= []).push(fn);
      };
      node.removeEventListener = (type, fn) => {
        if (type === 'audioprocess') node._listeners = (node._listeners || []).filter((f) => f !== fn);
      };
      return node;
    },
    createMediaElementSource(el) {
      if (el.__fakeSourced) throw new DOMException('HTMLMediaElement already connected previously to a different MediaElementSourceNode.', 'InvalidStateError');
      el.__fakeSourced = true;
      const node = fakeNode(ctx, 'mediaElementSource', {}, { mediaElement: el });
      ctx.mediaSources.push(node);
      return node;
    },
    createBuffer(channels, length, rate) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return { numberOfChannels: channels, length, sampleRate: rate, duration: length / rate, getChannelData: (c) => data[c] };
    },
    /** Nodes of one kind, in creation order. */
    nodesOf: (kind) => ctx.nodes.filter((n) => n.kind === kind),
  };
  ctx.destination = fakeNode(ctx, 'destination', {}, { maxChannelCount: 2 });
  return ctx;
}

// ----------------------------------------------------------------------------------------------------------------
// fetch

/**
 * fetch lookalike. `routes` maps a matcher (string prefix, RegExp or function(url, init)) to a responder
 * ({ status, json, text, headers } | function(url, init, n) → that | Error to reject). Records every call.
 */
export function createFakeFetch(routes = []) {
  const calls = [];
  const counts = new Map();
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const body = init.body && typeof init.body === 'string' ? safeJson(init.body) : init.body;
    calls.push({ url, init, body });
    const route = routes.find(([m]) =>
      typeof m === 'string' ? url.includes(m) : m instanceof RegExp ? m.test(url) : m(url, init),
    );
    if (!route) return response({ status: 404, json: { error: 'no route' } });
    const n = (counts.get(route) || 0) + 1;
    counts.set(route, n);
    let r = route[1];
    if (typeof r === 'function') r = await r(url, init, n, body);
    if (r instanceof Error) throw r;
    return response(r);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

function response({ status = 200, json, text, headers = {} } = {}) {
  const bodyText = text ?? (json === undefined ? '' : JSON.stringify(json));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    json: async () => JSON.parse(bodyText),
    text: async () => bodyText,
  };
}
