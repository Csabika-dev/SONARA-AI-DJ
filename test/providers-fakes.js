// Test doubles for the browser-only provider modules: a manual clock, AudioParams, an audio engine,
// a YouTube IFrame API namespace and a minimal DOM.

/** Manual clock with setTimeout/setInterval; `advance(ms)` fires due timers in time order. */
export function createFakeClock(start = 0) {
  let t = start;
  let seq = 1;
  const timers = new Map(); // id → { at, fn, every }
  const clock = {
    now: () => t,
    setTimeout(fn, ms = 0) {
      const id = seq++;
      timers.set(id, { at: t + Math.max(0, ms), fn, every: 0 });
      return id;
    },
    setInterval(fn, ms = 0) {
      const id = seq++;
      timers.set(id, { at: t + Math.max(1, ms), fn, every: Math.max(1, ms) });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    clearInterval: (id) => timers.delete(id),
    /** Advance time, running every timer that falls due (including ones scheduled meanwhile). */
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let nextId = null;
        let next = null;
        for (const [id, tm] of timers) if (tm.at <= end && (!next || tm.at < next.at)) [nextId, next] = [id, tm];
        if (!next) break;
        t = Math.max(t, next.at);
        if (next.every) next.at += next.every;
        else timers.delete(nextId);
        next.fn();
      }
      t = end;
    },
    pending: () => timers.size,
  };
  return clock;
}

/** Let queued promise callbacks run. */
export const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

/** AudioParam double that records every call and tracks the last scheduled value. */
export function createFakeParam(value = 0) {
  const calls = [];
  const p = {
    value,
    calls,
    setValueAtTime(v, at) {
      calls.push(['set', v, at]);
      p.value = v;
    },
    linearRampToValueAtTime(v, at) {
      calls.push(['linear', v, at]);
      p.value = v;
    },
    exponentialRampToValueAtTime(v, at) {
      calls.push(['exp', v, at]);
      p.value = v;
    },
    cancelScheduledValues(at) {
      calls.push(['cancel', at]);
    },
  };
  return p;
}

export function createFakeElement() {
  const listeners = new Map();
  return {
    currentTime: 0,
    error: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type) {
      for (const fn of [...(listeners.get(type) || [])]) fn({ type });
    },
    listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
  };
}

const NEUTRAL = { gain: 1, eqLow: 0, eqMid: 0, eqHigh: 0, hpf: 20, lpf: 20000, echo: 0 };

function createFakeDeck(name, clock, log) {
  const element = createFakeElement();
  const params = Object.fromEntries(Object.entries(NEUTRAL).map(([k, v]) => [k, createFakeParam(v)]));
  const deck = {
    name,
    element,
    params,
    playing: false,
    rate: 1,
    rates: [],
    loadImpl: null, // (url, opts) => Promise; default resolves
    playImpl: null,
    load(url, opts) {
      log.push([name, 'load', url, opts]);
      element.currentTime = opts?.cue ?? 0;
      deck.rate = opts?.rate ?? 1;
      return deck.loadImpl ? deck.loadImpl(url, opts) : Promise.resolve();
    },
    play() {
      log.push([name, 'play', element.currentTime, deck.rate, clock.now()]);
      deck.playing = true;
      return deck.playImpl ? deck.playImpl() : Promise.resolve();
    },
    pause() {
      log.push([name, 'pause']);
      deck.playing = false;
    },
    stop() {
      log.push([name, 'stop', clock.now()]);
      deck.playing = false;
    },
    position: () => element.currentTime,
    duration: () => 300,
    setRate(r) {
      deck.rate = r;
      deck.rates.push(r);
    },
    isPlaying: () => deck.playing,
    param: (n) => params[n],
  };
  return deck;
}

/** Audio engine double: context clock follows the fake clock (seconds). */
export function createFakeEngine(clock) {
  const log = [];
  const bassPunch = createFakeParam(0);
  const syncs = [];
  const context = {
    state: 'running',
    get currentTime() {
      return context.frozenAt ?? clock.now() / 1000;
    },
    frozenAt: null,
    suspend() {
      context.state = 'suspended';
      context.frozenAt = clock.now() / 1000;
      log.push(['context', 'suspend']);
      return Promise.resolve();
    },
    resume() {
      context.state = 'running';
      context.frozenAt = null;
      log.push(['context', 'resume']);
      return Promise.resolve();
    },
  };
  const engine = {
    context,
    log,
    syncs,
    decks: { A: createFakeDeck('A', clock, log), B: createFakeDeck('B', clock, log) },
    master: { param: (n) => (n === 'bassPunch' ? bassPunch : null) },
    bassPunch,
    beatSync(outDeck, inDeck, outBeat, inBeat) {
      const sync = { outDeck, inDeck, outBeat, inBeat, stopped: false };
      syncs.push(sync);
      return () => {
        sync.stopped = true;
      };
    },
  };
  return engine;
}

export function createFakeApi({ token = 'tok' } = {}) {
  return {
    token,
    withToken: (path) => `${path}${path.includes('?') ? '&' : '?'}token=${token}`,
  };
}

// ---- YouTube ---------------------------------------------------------------------------------------

/**
 * Fake `YT` namespace. Behaviour per video id via `videos[id]`: { error: code } fires onError after cue,
 * { hang: true } never reaches the cued state. Everything else cues after 10 ms.
 */
export function createFakeYT(clock, { videos = {}, readyDelay = 5 } = {}) {
  const players = [];
  class Player {
    constructor(el, opts) {
      this.el = el;
      this.opts = opts;
      this.volumes = [];
      this.calls = [];
      this.state = -1;
      this.time = 0;
      this.destroyed = false;
      players.push(this);
      clock.setTimeout(() => opts.events.onReady({ target: this }), readyDelay);
    }
    emitState(s) {
      this.state = s;
      this.opts.events.onStateChange({ data: s, target: this });
    }
    cueVideoById({ videoId, startSeconds }) {
      this.calls.push(['cue', videoId, startSeconds]);
      this.videoId = videoId;
      this.time = startSeconds || 0;
      const v = videos[videoId] || {};
      if (v.hang) return;
      clock.setTimeout(() => {
        if (v.error) this.opts.events.onError({ data: v.error, target: this });
        else this.emitState(5);
      }, 10);
    }
    playVideo() {
      this.calls.push(['play']);
      this.emitState(1);
    }
    pauseVideo() {
      this.calls.push(['pause']);
      this.emitState(2);
    }
    stopVideo() {
      this.calls.push(['stop']);
      this.state = -1;
    }
    setVolume(v) {
      this.volumes.push(v);
    }
    unMute() {}
    getCurrentTime() {
      return this.time;
    }
    getDuration() {
      return 200;
    }
    getPlayerState() {
      return this.state;
    }
    destroy() {
      this.destroyed = true;
    }
  }
  return { Player, players, PlayerState: { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 } };
}

/** Minimal DOM: elements with children; `document.head.appendChild(script)` is recorded. */
export function createFakeDom() {
  const scripts = [];
  const makeEl = (tag) => {
    const el = {
      tag,
      children: [],
      parent: null,
      attrs: {},
      appendChild(child) {
        child.parent = el;
        el.children.push(child);
        if (child.tag === 'script') scripts.push(child);
        return child;
      },
      setAttribute(k, v) {
        el.attrs[k] = v;
      },
      remove() {
        if (el.parent) el.parent.children = el.parent.children.filter((c) => c !== el);
        el.parent = null;
      },
    };
    return el;
  };
  const document = { createElement: makeEl, head: makeEl('head'), body: makeEl('body') };
  return { document, scripts, container: makeEl('div'), window: { location: { origin: 'http://localhost:4870' } } };
}
