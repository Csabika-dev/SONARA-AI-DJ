// SONARA host controller: the single place where commands (from this page's UI and from paired phones) are
// validated and applied to the DJ session and the audio engine, and where DJState is assembled and broadcast.
// Pure JavaScript with every dependency injected, so it runs (and is tested) in Node without a DOM.

export const MOOD_IDS = Object.freeze([
  'club', 'techno', 'hard-techno', 'house', 'deep-house', 'progressive-house', 'edm', 'rnb', 'hiphop',
  'chill', 'late-night', 'summer', 'melancholic', 'high-energy', 'focus', 'custom',
]);
export const FX_NAMES = Object.freeze(['reverb', 'delay', 'width', 'compressor', 'loudness', 'filter']);
export const COMMANDS = Object.freeze([
  'start', 'stop', 'pause', 'resume', 'skip', 'setMood', 'setVolume', 'setIntensity', 'setEq',
  'setBassBoost', 'setProfile', 'setFx', 'saveProfile',
  // Host-only extensions used by the Sound drawer (not part of the phone protocol table).
  'setGraphic', 'setParametric', 'deleteProfile',
  // Desktop output device (CONTRACTS §6; phones may send it too, it routes this computer's audio).
  'setOutput',
]);

export const STORAGE_KEYS = Object.freeze({ sound: 'sonara.sound', profiles: 'sonara.profiles', prefs: 'sonara.prefs' });
const SOUND_COMMANDS = new Set(['setEq', 'setBassBoost', 'setProfile', 'setFx', 'saveProfile', 'setGraphic', 'setParametric']);
export const PROVIDERS = Object.freeze(['local', 'youtube', 'youtube-capture']);
export const DEFAULT_OUTPUT_STATE = Object.freeze({ deviceId: '', label: 'System default' });
export const YOUTUBE_SOUND_MESSAGE = 'Sound shaping needs "Your music": YouTube audio can\'t be processed outside its player.';

const DEFAULT_THROTTLE_MS = 200;   // min gap between two state broadcasts to phones
const DEFAULT_HEARTBEAT_MS = 1000; // broadcast at least this often while a session runs
// start/setMood can take a minute (journey planning, discovery, first-track analysis or capture). Phones give up on
// an ack after 5 s, so these commands are acked as accepted after this long and finish in the background.
const DEFAULT_ACK_WITHIN_MS = 2500;
const METER_FLOOR_DB = -96;
const MAX_PROFILE_NAME = 40;
const MAX_MOOD_TEXT = 500;

/** Thrown for bad arguments or a command that can't run right now; becomes ack { ok: false, error }. */
export class CommandError extends Error {}

// ---------------------------------------------------------------- validation helpers

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const inRange = (v, lo, hi) => isNum(v) && v >= lo && v <= hi;
const fail = (msg) => { throw new CommandError(msg); };

function requireUnit(v, name) {
  if (!inRange(v, 0, 1)) fail(`${name} must be a number between 0 and 1`);
  return v;
}

function requireDb(v, name, limit = 12) {
  if (!inRange(v, -limit, limit)) fail(`${name} must be a number between -${limit} and +${limit} dB`);
  return v;
}

function requireBool(v, name) {
  if (typeof v !== 'boolean') fail(`${name} must be true or false`);
  return v;
}

function optionalText(v, name, max = MAX_MOOD_TEXT) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') fail(`${name} must be a string`);
  const t = v.trim();
  if (t.length > max) fail(`${name} is too long (max ${max} characters)`);
  return t || undefined;
}

/** Validates { mood?, text? } into { moodId, text } (mood "custom" needs text; text alone implies custom). */
function parseMoodArgs(args, { required }) {
  const text = optionalText(args.text, 'text');
  let moodId = args.mood;
  if (moodId === undefined || moodId === null || moodId === '') {
    if (required) fail('mood is required');
    moodId = text ? 'custom' : undefined;
  } else if (typeof moodId !== 'string' || !MOOD_IDS.includes(moodId)) {
    fail(`Unknown mood "${moodId}"`);
  }
  if (moodId === 'custom' && !text) fail('A custom mood needs a description in text');
  return { moodId, text };
}

/** Picks the keys present in `args` from `allowed`, requiring at least one. */
function partialKeys(args, allowed, cmd) {
  const keys = allowed.filter((k) => args[k] !== undefined);
  if (!keys.length) fail(`${cmd} needs at least one of: ${allowed.join(', ')}`);
  return keys;
}

// ---------------------------------------------------------------- DJState normalisation

const num = (v, fallback = 0) => (isNum(v) ? v : fallback);
const str = (v, fallback = '') => (typeof v === 'string' ? v : fallback);
const nullableNum = (v) => (isNum(v) ? v : null);
const nullableStr = (v) => (typeof v === 'string' && v ? v : null);

/**
 * DJState is broadcast to every paired phone, so it must never carry a credential. Local catalogs hand out
 * same-origin artwork as /api/artwork/<id>?token=<host token> (for this page's <img>): drop the token parameter
 * from any /api/ URL. The host page and the phones each add their own token where they render the image.
 */
export function publicArtworkUrl(v) {
  const url = nullableStr(v);
  if (!url || !/[?&]token=/i.test(url)) return url;
  let parsed;
  try { parsed = new URL(url, 'http://sonara.invalid'); } catch { return null; }
  if (!parsed.pathname.startsWith('/api/')) return url;
  for (const key of [...parsed.searchParams.keys()]) if (key.toLowerCase() === 'token') parsed.searchParams.delete(key);
  const rest = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  return parsed.origin === 'http://sonara.invalid' ? rest : `${parsed.origin}${rest}`;
}

function normTrack(t) {
  if (!isObj(t)) return null;
  return {
    title: str(t.title, 'Unknown title'), artist: str(t.artist, 'Unknown artist'), artwork: publicArtworkUrl(t.artwork),
    bpm: nullableNum(t.bpm), key: nullableStr(t.key), energy: nullableNum(t.energy),
    position: num(t.position), duration: num(t.duration),
  };
}

function normUpcoming(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(isObj).map((t) => ({
    title: str(t.title, 'Unknown title'), artist: str(t.artist, 'Unknown artist'), artwork: publicArtworkUrl(t.artwork),
    bpm: nullableNum(t.bpm), key: nullableStr(t.key),
  }));
}

function normTransition(t) {
  if (!isObj(t)) return null;
  return { inSeconds: num(t.inSeconds), style: str(t.style, 'crossfade'), label: str(t.label) };
}

function normMood(m) {
  if (!isObj(m)) return { id: null, label: '' };
  const mood = { id: typeof m.id === 'string' ? m.id : null, label: str(m.label) };
  if (typeof m.text === 'string' && m.text) mood.text = m.text;
  return mood;
}

function normCapabilities(c) {
  const caps = isObj(c) ? c : {};
  return { eq: caps.eq === true, fx: caps.fx === true, tempo: caps.tempo === true };
}

function normSession(s) {
  const o = isObj(s) ? s : {};
  return { startedAt: nullableNum(o.startedAt), elapsed: num(o.elapsed), tracksPlayed: num(o.tracksPlayed) };
}

function normFx(fx) {
  const out = {};
  for (const name of FX_NAMES) {
    const f = isObj(fx) && isObj(fx[name]) ? fx[name] : {};
    out[name] = { enabled: f.enabled === true, amount: num(f.amount) };
  }
  return out;
}

function normOutput(o) {
  if (!isObj(o) || typeof o.deviceId !== 'string') return { ...DEFAULT_OUTPUT_STATE };
  return { deviceId: o.deviceId, label: str(o.label) || (o.deviceId ? 'Output device' : DEFAULT_OUTPUT_STATE.label) };
}

const MAX_DEVICE_ID = 256;
function requireDeviceId(v) {
  // eslint-disable-next-line no-control-regex
  if (typeof v !== 'string' || v.length > MAX_DEVICE_ID || /[\u0000-\u001f]/.test(v)) {
    fail('deviceId must be an output device id ("" for the system default)');
  }
  return v;
}

function normMeters(m) {
  const o = isObj(m) ? m : {};
  return {
    peakDb: Math.max(METER_FLOOR_DB, num(o.peakDb, METER_FLOOR_DB)),
    clipping: o.clipping === true,
    limiterReductionDb: num(o.limiterReductionDb),
  };
}

// ---------------------------------------------------------------- controller

/**
 * createController({ session, engine, storage, socket, profiles, output, startGuard, clock, timers, throttleMs, heartbeatMs })
 *  - session:  DJSession (CONTRACTS §1) — may be swapped later with attachSession()
 *  - engine:   AudioEngine (CONTRACTS §2) or null
 *  - storage:  { get(key), set(key, value) } holding plain objects (or null)
 *  - socket:   { send(message: object) } — the host WebSocket wrapper (or null)
 *  - profiles: the src/audio/profiles.js module (PROFILES, defaultSound, applyProfile, clampSettings, saveCustomProfile)
 *  - output:   output device manager (web/output.js): { current, set(deviceId), restore?(), subscribe?(fn) } or null
 *  - startGuard: () => string|null — a reason why a set can't start yet (e.g. YouTube capture decks not connected)
 *  - ackWithinMs: start/setMood resolve (ok) after at most this long even if the session is still booting
 *  - onError: (message) => void — failures of start/setMood that happen after they were already acked
 */
export function createController({
  session = null, engine = null, storage = null, socket = null, profiles, output = null, startGuard = null,
  // Wrapped so browsers don't throw "Illegal invocation" (window timers must not be called with another `this`).
  clock = { now: () => Date.now() }, timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
  throttleMs = DEFAULT_THROTTLE_MS, heartbeatMs = DEFAULT_HEARTBEAT_MS,
  ackWithinMs = DEFAULT_ACK_WITHIN_MS, onError = null,
} = {}) {
  if (!profiles || typeof profiles.defaultSound !== 'function') throw new TypeError('createController needs the profiles module');

  const listeners = new Set();
  let currentSession = null;
  let sessionUnsub = null;
  let customProfiles = restoreCustomProfiles();
  let sound = restoreSound();
  let prefs = restorePrefs();
  let hostStatus = null;          // e.g. "Analysing your library…" while no session runs
  let lastSentAt = -Infinity;
  let pendingTimer = null;
  let playedLog = [];             // [{ title, artist, energy, elapsed }] for the journey curve
  let lastTrackKey = null;
  let lastJourney = null;         // the session's journey object the playedLog belongs to

  // ---- persistence

  function storageGet(key) {
    try { return storage ? storage.get(key) : null; } catch { return null; }
  }
  function storageSet(key, value) {
    try { if (storage) storage.set(key, value); } catch { /* quota or privacy mode: settings stay in memory */ }
  }

  function isValidCustomProfile(p) {
    return isObj(p) && typeof p.id === 'string' && p.id.startsWith('custom-') && typeof p.name === 'string';
  }

  function restoreCustomProfiles() {
    const saved = storageGet(STORAGE_KEYS.profiles);
    return Array.isArray(saved) ? saved.filter(isValidCustomProfile) : [];
  }

  /** Saved settings are merged over defaults (so new fields get defaults) and clamped. */
  function restoreSound() {
    const base = profiles.defaultSound();
    const saved = storageGet(STORAGE_KEYS.sound);
    if (!isObj(saved)) return base;
    const merged = {
      ...base, ...saved,
      eq: { ...base.eq, ...(isObj(saved.eq) ? saved.eq : {}) },
      bassBoost: { ...base.bassBoost, ...(isObj(saved.bassBoost) ? saved.bassBoost : {}) },
      fx: mergeFx(base.fx, saved.fx),
      graphic: validGraphic(saved.graphic) ? saved.graphic.slice() : base.graphic,
      parametric: validParametric(saved.parametric) ? saved.parametric.map((b) => ({ ...b })) : base.parametric,
    };
    if (!findProfile(merged.profile)) merged.profile = base.profile;
    try { return profiles.clampSettings(merged); } catch { return base; }
  }

  function mergeFx(base, saved) {
    const out = {};
    for (const name of FX_NAMES) out[name] = { ...(base?.[name] || {}), ...(isObj(saved?.[name]) ? saved[name] : {}) };
    return out;
  }

  function restorePrefs() {
    const saved = storageGet(STORAGE_KEYS.prefs);
    const p = isObj(saved) ? saved : {};
    return {
      moodId: MOOD_IDS.includes(p.moodId) ? p.moodId : 'club',
      text: typeof p.text === 'string' ? p.text : '',
      intensity: inRange(p.intensity, 0, 1) ? p.intensity : 0.5,
    };
  }

  const saveSound = () => storageSet(STORAGE_KEYS.sound, sound);
  const saveProfiles = () => storageSet(STORAGE_KEYS.profiles, customProfiles);
  const savePrefs = () => storageSet(STORAGE_KEYS.prefs, prefs);

  // ---- profiles

  function allProfiles() {
    return [...profiles.PROFILES.map((p) => ({ ...p, custom: false })), ...customProfiles.map((p) => ({ ...p, custom: true }))];
  }
  function findProfile(id) {
    return allProfiles().find((p) => p.id === id);
  }

  // ---- engine

  const master = () => engine?.master ?? null;

  function applySoundToEngine() {
    try { master()?.applySettings(sound); } catch { /* engine not ready: settings are applied on the next change */ }
  }

  // ---- session

  function attachSession(next) {
    if (sessionUnsub) sessionUnsub();
    currentSession = next;
    sessionUnsub = null;
    // Carry the listener's intensity over (before subscribing: the single markDirty below covers it).
    if (next && typeof next.setIntensity === 'function') {
      try { next.setIntensity(prefs.intensity); } catch { /* not running yet is fine */ }
    }
    if (next && typeof next.on === 'function') {
      const onState = () => markDirty();
      next.on('state', onState);
      sessionUnsub = () => { if (typeof next.off === 'function') next.off('state', onState); };
    }
    markDirty();
  }

  function sessionState() {
    if (!currentSession) return {};
    try { return currentSession.getState() || {}; } catch { return {}; }
  }

  function requireSession() {
    return currentSession || fail('The DJ is not ready yet');
  }

  function requireRunning() {
    const s = requireSession();
    if (!sessionState().running) fail('Nothing is playing — start a session first');
    return s;
  }

  /** Sound commands need an EQ-capable chain (Your music). Without a session yet, the engine decides. */
  function soundAllowed() {
    const caps = sessionState().capabilities;
    return isObj(caps) ? caps.eq === true : Boolean(engine);
  }

  /** Remembers every new track with the session time it started at (dots on the journey curve). */
  function trackPlayedLog(state) {
    const t = state.track;
    if (!state.running) { lastTrackKey = null; return; }
    // A new journey (mood change mid-set) gets a new curve: the old dots belong to the old one. The current track is
    // logged again so it shows where the new journey starts.
    const journey = currentSession?.journey ?? null;
    if (journey !== lastJourney) {
      if (lastJourney !== null) { playedLog = []; lastTrackKey = null; }
      lastJourney = journey;
    }
    if (!t) return;
    const key = `${t.title}\u0000${t.artist}`;
    if (key === lastTrackKey) return;
    lastTrackKey = key;
    const elapsed = Math.max(0, state.session.elapsed - (t.position || 0));
    playedLog.push({ title: t.title, artist: t.artist, energy: t.energy, elapsed });
  }

  // ---- DJState

  function getState() {
    const s = sessionState();
    const running = s.running === true;
    const status = str(s.status);
    return {
      running,
      paused: s.paused === true,
      provider: PROVIDERS.includes(s.provider) ? s.provider : 'local',
      capabilities: normCapabilities(s.capabilities),
      mood: normMood(s.mood),
      intensity: num(s.intensity, prefs.intensity),
      energy: num(s.energy),
      track: normTrack(s.track),
      upcoming: normUpcoming(s.upcoming),
      transition: normTransition(s.transition),
      session: normSession(s.session),
      volume: sound.volume,
      eq: { bass: sound.eq.bass, mid: sound.eq.mid, treble: sound.eq.treble },
      bassBoost: { enabled: sound.bassBoost.enabled, amount: sound.bassBoost.amount },
      profile: sound.profile,
      profiles: allProfiles().map((p) => ({ id: p.id, name: p.name, custom: p.custom })),
      fx: normFx(sound.fx),
      meters: readMeters(),
      output: readOutput(),
      status: !running && hostStatus ? hostStatus : status,
    };
  }

  function readOutput() {
    try { return normOutput(output?.current); } catch { return normOutput(null); }
  }

  function readMeters() {
    try { return normMeters(engine?.meters?.()); } catch { return normMeters(null); }
  }

  // ---- broadcasting

  function emitLocal(state) {
    for (const fn of listeners) {
      try { fn(state); } catch { /* a broken view must not stop the DJ */ }
    }
  }

  function flush() {
    if (pendingTimer !== null) { timers.clearTimeout(pendingTimer); pendingTimer = null; }
    const state = getState();
    trackPlayedLog(state);
    lastSentAt = clock.now();
    if (socket) {
      try { socket.send({ type: 'state', state }); } catch { /* socket closed: the next reconnect resends */ }
    }
    emitLocal(state);
    return state;
  }

  /** Something changed: broadcast now, or once the throttle window ends (trailing edge, never dropped). */
  function markDirty() {
    const wait = lastSentAt + throttleMs - clock.now();
    if (wait <= 0) { flush(); return; }
    if (pendingTimer === null) pendingTimer = timers.setTimeout(() => { pendingTimer = null; flush(); }, wait);
  }

  /** Called by the host every 250 ms: drives the session and keeps phones updated ≥ 1×/s while running. */
  function tick() {
    if (currentSession) {
      try { currentSession.tick(); } catch { /* the session must never throw out of tick, but be safe */ }
    }
    const state = getState();
    if (state.running && clock.now() - lastSentAt >= heartbeatMs) { flush(); return; }
    trackPlayedLog(state);
    emitLocal(state); // the local UI animates position/timer at tick rate; phones get the throttled stream
  }

  // ---- long-running commands

  const ackTimers = new Set();

  /**
   * Waits for `work` at most ackWithinMs. A quick result (or failure) is reported as usual; after that the command
   * counts as accepted (ack ok) and keeps running: a later failure goes to onError instead of a phone that has
   * stopped waiting.
   */
  function acceptWithin(cmd, work) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const id = timers.setTimeout(() => {
        ackTimers.delete(id);
        if (settled) return;
        settled = true;
        resolve();
      }, ackWithinMs);
      ackTimers.add(id);
      const finish = () => { ackTimers.delete(id); timers.clearTimeout(id); };
      Promise.resolve(work).then(
        () => { if (!settled) { settled = true; finish(); resolve(); } markDirty(); },
        (err) => {
          if (!settled) { settled = true; finish(); reject(err); return; }
          const message = err instanceof CommandError ? err.message : `Couldn't ${cmd}: ${err?.message || err}`;
          try { onError?.(message); } catch { /* a broken reporter must not break the DJ */ }
          markDirty();
        },
      );
    });
  }

  // ---- command handlers (each validates args, then applies)

  const handlers = {
    async start(args) {
      const s = requireSession();
      const { moodId, text } = parseMoodArgs(args, { required: false });
      const chosen = moodId ?? prefs.moodId;
      const chosenText = moodId ? text : (chosen === 'custom' ? prefs.text : undefined);
      if (chosen === 'custom' && !chosenText) fail('A custom mood needs a description in text');
      if (!sessionState().running && typeof startGuard === 'function') {
        let reason = null;
        try { reason = startGuard(); } catch (err) { reason = err?.message || String(err); }
        if (reason) fail(reason);
      }
      prefs = { ...prefs, moodId: chosen, text: chosenText ?? prefs.text };
      savePrefs();
      playedLog = [];
      lastTrackKey = null;
      const intensity = prefs.intensity;
      await acceptWithin('start', (async () => {
        try { await engine?.resume?.(); } catch { /* audio unlock is retried on the next user gesture */ }
        try { await output?.restore?.(); } catch { /* keeps the current output; the manager reports its own notice */ }
        await s.start({ moodId: chosen, text: chosenText, intensity });
      })());
    },
    async stop() { await requireSession().stop(); },
    async pause() {
      const s = requireRunning();
      if (!sessionState().paused) await s.pause();
    },
    async resume() {
      const s = requireRunning();
      try { await engine?.resume?.(); } catch { /* see start */ }
      if (sessionState().paused) await s.resume();
    },
    async skip() { await requireRunning().skip(); },
    async setMood(args) {
      const { moodId, text } = parseMoodArgs(args, { required: true });
      prefs = { ...prefs, moodId, text: text ?? (moodId === 'custom' ? prefs.text : '') };
      savePrefs();
      const s = requireSession();
      if (sessionState().running) await acceptWithin('setMood', s.setMood({ moodId, text }));
    },
    setVolume(args) {
      const value = requireUnit(args.value, 'value');
      sound = { ...sound, volume: value };
      master()?.setVolume(value);
      saveSound();
    },
    setIntensity(args) {
      const value = requireUnit(args.value, 'value');
      prefs = { ...prefs, intensity: value };
      savePrefs();
      currentSession?.setIntensity(value);
    },
    setEq(args) {
      const keys = partialKeys(args, ['bass', 'mid', 'treble'], 'setEq');
      const eq = { ...sound.eq };
      for (const k of keys) eq[k] = requireDb(args[k], k);
      sound = { ...sound, eq };
      master()?.setEq(eq);
      saveSound();
    },
    setBassBoost(args) {
      const keys = partialKeys(args, ['enabled', 'amount'], 'setBassBoost');
      const bassBoost = { ...sound.bassBoost };
      if (keys.includes('enabled')) bassBoost.enabled = requireBool(args.enabled, 'enabled');
      if (keys.includes('amount')) bassBoost.amount = requireUnit(args.amount, 'amount');
      sound = { ...sound, bassBoost };
      master()?.setBassBoost(bassBoost);
      saveSound();
    },
    setFx(args) {
      if (!FX_NAMES.includes(args.name)) fail(`Unknown effect "${args.name}"`);
      const keys = partialKeys(args, ['enabled', 'amount'], 'setFx');
      const fx = { ...sound.fx[args.name] };
      if (keys.includes('enabled')) fx.enabled = requireBool(args.enabled, 'enabled');
      if (keys.includes('amount')) fx.amount = requireUnit(args.amount, 'amount');
      sound = { ...sound, fx: { ...sound.fx, [args.name]: fx } };
      master()?.setFx(args.name, fx);
      saveSound();
    },
    setProfile(args) {
      if (typeof args.id !== 'string') fail('id must be a profile id');
      const profile = findProfile(args.id) || fail(`Unknown sound profile "${args.id}"`);
      // A profile shapes the tone; the listener's volume is theirs and stays put.
      sound = { ...profiles.clampSettings(profiles.applyProfile(sound, profile)), profile: profile.id, volume: sound.volume };
      applySoundToEngine();
      saveSound();
    },
    saveProfile(args) {
      const name = optionalText(args.name, 'name', MAX_PROFILE_NAME) || fail('name is required');
      const profile = profiles.saveCustomProfile(name, sound);
      if (profiles.PROFILES.some((p) => p.id === profile.id)) fail('That name is taken by a built-in profile');
      customProfiles = [...customProfiles.filter((p) => p.id !== profile.id), profile];
      sound = { ...sound, profile: profile.id };
      saveProfiles();
      saveSound();
    },
    deleteProfile(args) {
      const target = customProfiles.find((p) => p.id === args.id) || fail('Only saved custom profiles can be deleted');
      customProfiles = customProfiles.filter((p) => p !== target);
      if (sound.profile === target.id) sound = { ...sound, profile: profiles.defaultSound().profile };
      saveProfiles();
      saveSound();
    },
    async setOutput(args) {
      const deviceId = requireDeviceId(args.deviceId);
      if (!output || typeof output.set !== 'function') fail('Choosing an output device isn’t available on this host');
      try {
        await output.set(deviceId);
      } catch (err) {
        fail(err?.message || String(err));
      }
    },
    setGraphic(args) {
      if (!validGraphic(args.gains)) fail('gains must be 10 numbers between -12 and +12 dB');
      sound = { ...sound, graphic: args.gains.slice() };
      master()?.setGraphic(sound.graphic);
      saveSound();
    },
    setParametric(args) {
      if (!validParametric(args.bands)) fail('bands must be 2 × { freq 20..20000 Hz, gain ±12 dB, q 0.3..10 }');
      sound = { ...sound, parametric: args.bands.map((b) => ({ freq: b.freq, gain: b.gain, q: b.q })) };
      master()?.setParametric(sound.parametric);
      saveSound();
    },
  };

  /** Runs one command. Never throws: resolves { ok: true } or { ok: false, error }. */
  async function dispatch(cmd, args = {}) {
    if (typeof cmd !== 'string' || !Object.hasOwn(handlers, cmd)) return { ok: false, error: `Unknown command "${cmd}"` };
    if (args === undefined || args === null) args = {};
    if (!isObj(args)) return { ok: false, error: 'args must be an object' };
    if (SOUND_COMMANDS.has(cmd) && !soundAllowed()) return { ok: false, error: YOUTUBE_SOUND_MESSAGE };
    try {
      await handlers[cmd](args);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof CommandError ? err.message : `Couldn't ${cmd}: ${err?.message || err}` };
    } finally {
      markDirty();
    }
  }

  /** Handles one parsed message from the server socket; commands are answered with an ack. */
  async function handleMessage(msg) {
    if (!isObj(msg)) return;
    if (msg.type === 'command') {
      const result = await dispatch(msg.cmd, msg.args);
      const ack = { type: 'ack', id: msg.id, ok: result.ok };
      if (!result.ok) ack.error = result.error;
      try { socket?.send(ack); } catch { /* the remote retries or times out */ }
    } else if (msg.type === 'hello') {
      flush(); // (re)connected: give the hub a fresh cached state right away
    }
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function setHostStatus(text) {
    const next = typeof text === 'string' && text ? text : null;
    if (next === hostStatus) return;
    hostStatus = next;
    markDirty();
  }

  // The output can also change without a command (device unplugged → fallback): broadcast it.
  const outputUnsub = typeof output?.subscribe === 'function' ? output.subscribe(() => markDirty()) : null;

  function dispose() {
    if (pendingTimer !== null) timers.clearTimeout(pendingTimer);
    pendingTimer = null;
    for (const id of ackTimers) timers.clearTimeout(id);
    ackTimers.clear();
    if (sessionUnsub) sessionUnsub();
    if (typeof outputUnsub === 'function') outputUnsub();
    listeners.clear();
  }

  applySoundToEngine();
  if (session) attachSession(session);

  return {
    dispatch, handleMessage, getState, tick, subscribe, attachSession, setHostStatus, dispose,
    broadcastNow: flush,
    get session() { return currentSession; },
    get sound() { return structuredClone(sound); },
    get prefs() { return { ...prefs }; },
    get playedLog() { return playedLog.map((p) => ({ ...p })); },
    customProfiles: () => customProfiles.map((p) => ({ ...p })),
  };
}

function validGraphic(g) {
  return Array.isArray(g) && g.length === 10 && g.every((v) => inRange(v, -12, 12));
}

function validParametric(bands) {
  return Array.isArray(bands) && bands.length === 2 && bands.every((b) => isObj(b)
    && inRange(b.freq, 20, 20000) && inRange(b.gain, -12, 12) && inRange(b.q, 0.3, 10));
}
