// Test doubles for the host controller: a session, audio engine, storage, socket, clock/timers and a profiles
// module that follow the CONTRACTS interfaces closely enough to observe what the controller does.

export const BUILTIN_IDS = ['club', 'hard-bass', 'subwoofer', 'techno', 'festival', 'studio', 'balanced', 'night'];
const FX = ['reverb', 'delay', 'width', 'compressor', 'loudness', 'filter'];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Minimal profiles module per CONTRACTS §2 profiles.js. */
export function fakeProfiles() {
  const PROFILES = BUILTIN_IDS.map((id, i) => ({
    id, name: id[0].toUpperCase() + id.slice(1), description: `${id} sound`,
    graphic: Array.from({ length: 10 }, (_, b) => (b < 3 ? i % 5 : 0)),
    bass: { amount: i / 10, sub: 0.2 }, width: 1, compressor: { threshold: -18, ratio: 3, attack: 0.01, release: 0.2, knee: 6 },
    reverb: 0.1, loudness: id === 'night', ceilingDb: id === 'night' ? -3 : -1,
  }));
  const defaultSound = () => ({
    profile: 'balanced', volume: 0.8, eq: { bass: 0, mid: 0, treble: 0 }, bassBoost: { enabled: false, amount: 0.5 },
    graphic: Array(10).fill(0), parametric: [{ freq: 100, gain: 0, q: 1 }, { freq: 5000, gain: 0, q: 1 }],
    fx: Object.fromEntries(FX.map((n) => [n, { enabled: false, amount: 0.3 }])),
  });
  const clampSettings = (s) => ({
    ...s,
    volume: clamp(s.volume, 0, 1),
    eq: { bass: clamp(s.eq.bass, -12, 12), mid: clamp(s.eq.mid, -12, 12), treble: clamp(s.eq.treble, -12, 12) },
    graphic: s.graphic.map((g) => clamp(g, -12, 12)),
  });
  const applyProfile = (settings, profile) => ({
    ...settings, profile: profile.id, graphic: profile.graphic.slice(),
    bassBoost: { enabled: profile.bass.amount > 0, amount: profile.bass.amount },
    fx: { ...settings.fx, reverb: { enabled: profile.reverb > 0, amount: profile.reverb }, loudness: { enabled: profile.loudness, amount: 0.5 } },
  });
  const saveCustomProfile = (name, settings) => ({
    id: `custom-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`, name, description: 'Custom',
    graphic: settings.graphic.slice(), bass: { amount: settings.bassBoost.enabled ? settings.bassBoost.amount : 0, sub: 0 },
    width: 1, compressor: { threshold: -18, ratio: 2, attack: 0.01, release: 0.2, knee: 6 },
    reverb: settings.fx.reverb.enabled ? settings.fx.reverb.amount : 0, loudness: settings.fx.loudness.enabled, ceilingDb: -1,
  });
  return { PROFILES, GRAPHIC_BANDS: [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000], defaultSound, clampSettings, applyProfile, saveCustomProfile };
}

/** DJSession double: getState() returns the session-owned DJState subset; methods record calls and change state. */
export class FakeSession {
  constructor({ provider = 'local' } = {}) {
    this.calls = [];
    this.listeners = new Map();
    const eq = provider === 'local';
    this.state = {
      running: false, paused: false, provider,
      capabilities: { eq, fx: eq, tempo: eq },
      mood: { id: null, label: '' }, intensity: 0.5, energy: 0,
      track: null, upcoming: [], transition: null,
      session: { startedAt: null, elapsed: 0, tracksPlayed: 0 }, status: 'Ready',
    };
  }
  on(ev, fn) { if (!this.listeners.has(ev)) this.listeners.set(ev, new Set()); this.listeners.get(ev).add(fn); }
  off(ev, fn) { this.listeners.get(ev)?.delete(fn); }
  emit(ev, data) { for (const fn of this.listeners.get(ev) || []) fn(data); }
  change(patch) { Object.assign(this.state, patch); this.emit('state'); }
  getState() { return structuredClone(this.state); }
  record(name, arg) { this.calls.push(arg === undefined ? [name] : [name, arg]); }
  async start(opts) {
    this.record('start', opts);
    this.change({
      running: true, paused: false, intensity: opts.intensity,
      mood: { id: opts.moodId, label: opts.moodId, ...(opts.text ? { text: opts.text } : {}) },
      session: { startedAt: 1000, elapsed: 0, tracksPlayed: 0 }, status: 'Picking the first track…',
    });
  }
  async stop() { this.record('stop'); this.change({ running: false, paused: false, track: null }); }
  async pause() { this.record('pause'); this.change({ paused: true }); }
  async resume() { this.record('resume'); this.change({ paused: false }); }
  async skip() { this.record('skip'); }
  async setMood(opts) { this.record('setMood', opts); this.change({ mood: { id: opts.moodId, label: opts.moodId } }); }
  setIntensity(v) { this.record('setIntensity', v); this.change({ intensity: v }); }
  tick() { this.record('tick'); }
}

/** AudioEngine double recording every master call. */
export function fakeEngine() {
  const calls = [];
  const rec = (name) => (...args) => { calls.push([name, ...structuredClone(args)]); };
  return {
    calls,
    meterValues: { peakDb: -6.5, rmsDb: -14, clipping: false, limiterReductionDb: -0.4 },
    master: {
      setVolume: rec('setVolume'), setEq: rec('setEq'), setGraphic: rec('setGraphic'), setParametric: rec('setParametric'),
      setBassBoost: rec('setBassBoost'), setFx: rec('setFx'), applySettings: rec('applySettings'),
    },
    meters() { return { ...this.meterValues }; },
    resume: rec('resume'),
    last(name) { return calls.filter((c) => c[0] === name).at(-1); },
  };
}

/** localStorage-like { get, set } with structured copies (like JSON round-trips). */
export function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
  return {
    data,
    get: (k) => (data.has(k) ? structuredClone(data.get(k)) : null),
    set: (k, v) => { data.set(k, structuredClone(v)); },
  };
}

export function fakeSocket() {
  const sent = [];
  return { sent, send: (m) => sent.push(structuredClone(m)), states: () => sent.filter((m) => m.type === 'state') };
}

/** Manual clock + timers: advance(ms) fires due timeouts in order. */
export function manualTime(start = 0) {
  let now = start;
  let seq = 0;
  const pending = new Map();
  return {
    clock: { now: () => now },
    timers: {
      setTimeout: (fn, ms) => { const id = ++seq; pending.set(id, { at: now + ms, fn }); return id; },
      clearTimeout: (id) => { pending.delete(id); },
    },
    pendingCount: () => pending.size,
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
  };
}
