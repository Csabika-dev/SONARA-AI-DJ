// SONARA host controller: the single place where commands (from this page's UI and from paired phones) are
// validated and applied to the DJ session and the audio engine, and where DJState is assembled and broadcast.
// Pure JavaScript with every dependency injected, so it runs (and is tested) in Node without a DOM.

import { matchesSpecShape, normalizeSpec } from '../src/ai/journeySpec.js';
import { RESTYLE_IDS } from '../src/engine/restyle.js';
import { nextAnalysisState } from './analysisTracker.js';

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
  // A whole journey plan designed elsewhere (the Claude app over MCP) and specific tracks to play next (FREE-AI §3.3).
  'setJourney', 'queueTracks',
  // Taste learning (ARCHITECTURE §4): rate the playing track (or trackId); dislike and ban also skip it.
  'like', 'dislike', 'ban',
  // Rate the last mix (DJState.mix): the DJ uses its moves more or less often.
  'rateMix',
  // Techno style: every song plays as techno (src/engine/restyle.js), or as it is again.
  'setStyle',
  // Remix Studio phase 5 (host page, phones and MCP): render a remix or mashup, queue a ready asset, set the auto level.
  'remix.create', 'remix.enqueue', 'remix.setAuto',
  // Music source (Your music / YouTube Music / YouTube Music full mixing), switchable while stopped (MCP set_source).
  'setSource',
  // YouTube Music radio mode (phones, host page, MCP): discovery follows YouTube Music's radio for a seed song.
  // radio.search finds seed songs (the phone has no other way to search through the host in remote mode).
  'radio.start', 'radio.stop', 'radio.search',
]);
export const SOURCE_IDS = Object.freeze(['local', 'youtube', 'youtube-capture']);
/**
 * Commands a paired phone (hub role 'remote') may not send: they start GPU renders or change a saved setting, like the
 * host-only remix routes. The host page itself and MCP agents (host-paired) may. Unknown senders count as phones.
 */
export const HOST_ONLY_COMMANDS = Object.freeze(new Set(['remix.create', 'remix.setAuto', 'setSource']));
export const HOST_ONLY_MESSAGE = 'Only the host computer can do this';
export const REMIX_AUTO_LEVELS = Object.freeze(['off', 'suggest', 'auto']);
export const REMIX_UNAVAILABLE_MESSAGE = 'Remix Studio is not available on this host';
const REMIX_CREATE_KEYS = ['kind', 'trackId', 'preset', 'style', 'vocalTrackId', 'instTrackId', 'quality', 'gains', 'introBars',
  'intensity', 'vocalLevel', 'beatIntensity', 'effects', 'energy', 'length', 'drums', 'seed', 'mix'];
export const TASTE_UNAVAILABLE_MESSAGE = 'Taste learning isn\'t available on this host';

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
// AudioContext.resume() without a user gesture stays pending until the first click: wait at most this long.
const RESUME_WAIT_MS = 1000;
export const AUDIO_LOCKED_MESSAGE = 'Click once in the SONARA page to enable audio (the browser blocks sound until you do).';
const METER_FLOOR_DB = -96;
const MAX_PROFILE_NAME = 40;
const MAX_MOOD_TEXT = 500;
export const MAX_QUEUE_BATCH = 20;
const MAX_TRACK_ID = 128;
const MAX_TRACK_TEXT = 200;
export const JOURNEY_UNUSABLE_MESSAGE = 'That journey plan has no usable segment (each needs genres and a BPM range)';
export const JOURNEY_SHAPE_MESSAGE = 'A journey plan needs label, segments [{ share, genres, energyStart, energyEnd, bpmMin, bpmMax }], familiarity and searchQueries';
export const QUEUE_UNSUPPORTED_MESSAGE = 'Queueing specific tracks isn\'t supported with this music source';
export const RADIO_UNSUPPORTED_MESSAGE = 'YouTube Music radio needs YouTube Music as the music source';
export const RADIO_SEARCH_UNAVAILABLE_MESSAGE = 'YouTube search is not available here';
export const RADIO_SEARCH_MAX = 20;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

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

const pairOf = (v) => (Array.isArray(v) && v.length >= 2 ? [num(v[0]), num(v[1])] : [0, 0]);
const round2 = (v) => Math.round(v * 100) / 100;

/** The session's journey (DJState.journey): what the set is shaped like and where it is now. */
function normJourney(j) {
  if (!isObj(j) || !Array.isArray(j.segments)) return null;
  return {
    label: str(j.label), durationMin: num(j.durationMin), elapsedMin: round2(num(j.elapsedMin)), targetEnergy: round2(num(j.targetEnergy)),
    segments: j.segments.filter(isObj).slice(0, 8).map((s) => ({
      from: num(s.from), to: num(s.to),
      genres: Array.isArray(s.genres) ? s.genres.filter((g) => typeof g === 'string').slice(0, 6) : [],
      energy: pairOf(s.energy), bpm: pairOf(s.bpm),
    })),
  };
}

/** Tracks waiting from queueTracks, in play order (titles only: no ids, no artwork). */
function normQueue(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(isObj).slice(0, 50).map((t) => ({ title: str(t.title, 'Unknown title'), artist: str(t.artist, 'Unknown artist') }));
}

/** DJState.remix: { auto, pending: [{ trackId, action, status, percent }], ready: [assetIds], suggestions } */
export function normRemix(r) {
  const x = isObj(r) ? r : {};
  const id = (v) => (typeof v === 'string' && v.length <= MAX_TRACK_ID ? v : null);
  return {
    auto: REMIX_AUTO_LEVELS.includes(x.auto) ? x.auto : 'off',
    pending: (Array.isArray(x.pending) ? x.pending : []).filter(isObj).slice(0, 10).map((p) => ({
      trackId: id(p.trackId), action: str(p.action, 'remix'), status: str(p.status, 'queued'),
      percent: Math.max(0, Math.min(100, num(p.percent))),
    })),
    ready: (Array.isArray(x.ready) ? x.ready : []).map(id).filter(Boolean).slice(0, 200),
    prepared: (Array.isArray(x.prepared) ? x.prepared : []).map(id).filter(Boolean).slice(0, 50),
    suggestions: (Array.isArray(x.suggestions) ? x.suggestions : []).filter(isObj).slice(0, 10).map((g) => ({
      trackId: id(g.trackId), title: typeof g.title === 'string' ? g.title : null, action: str(g.action, 'remix'),
      ...(typeof g.style === 'string' ? { style: g.style } : {}), ...(typeof g.preset === 'string' ? { preset: g.preset } : {}),
      reasons: (Array.isArray(g.reasons) ? g.reasons : []).filter((t) => typeof t === 'string').slice(0, 4),
    })),
  };
}

/** DJState.radio: the radio's seed song { id, title, artist } while YouTube Music radio mode is on, else null. */
export function normRadio(r) {
  if (!isObj(r) || typeof r.id !== 'string' || !VIDEO_ID_RE.test(r.id)) return null;
  return { id: r.id, title: str(r.title).slice(0, MAX_TRACK_TEXT), artist: str(r.artist).slice(0, MAX_TRACK_TEXT) };
}

/** DJState.current: the playing track's id and the listener's explicit rating of it. */
function normCurrent(c, track) {
  if (!track || !isObj(c)) return track ? { trackId: null, liked: null } : null;
  const id = typeof c.trackId === 'string' && c.trackId.length <= MAX_TRACK_ID ? c.trackId : null;
  return { trackId: id, liked: c.liked === true || c.liked === false ? c.liked : null };
}

const normMixResult = (r) => ({ mix: r?.mix ?? null, label: str(r?.label).slice(0, MAX_TRACK_TEXT), good: typeof r?.good === 'boolean' ? r.good : null });

/** DJState.mix: the last mix and how the listener rated it, or null. */
function normMix(m) {
  if (!isObj(m) || !Number.isInteger(m.id)) return null;
  return { id: m.id, label: str(m.label).slice(0, MAX_TRACK_TEXT), good: typeof m.good === 'boolean' ? m.good : null };
}

/** DJState.restyle: is techno style on, and what it makes of the playing song. */
function normRestyle(r) {
  const o = isObj(r) ? r : {};
  return {
    style: typeof o.style === 'string' ? o.style : null, available: o.available === true,
    state: ['waiting', 'on', 'unfit'].includes(o.state) ? o.state : 'off', bpm: nullableNum(o.bpm),
  };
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
 *  - analysis: "listening ahead" tracker (web/analysisTracker.js): { current(), subscribe?(fn), reset?() } or null;
 *              feeds DJState.next
 *  - taste:    taste store (src/engine/taste.js createTasteStore) or null; handed to every attached session
 *              (session.setTaste) so Like / Dislike / Ban and the selector's taste term work and persist
 *  - remix:    Remix Studio hooks or null: { director (src/engine/remixDirector.js), create(body) (POST /api/remix),
 *              invalidate() (re-read the library so a new asset can be queued) }; DJState.remix comes from the session
 */
export function createController({
  session = null, engine = null, storage = null, socket = null, profiles, output = null, startGuard = null, analysis = null, sourceControl = null,
  taste = null, remix = null,
  // { search(q, limit) -> results[] } (GET /api/yt/search on this host): radio.search finds seed songs with it.
  youtube = null,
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

  let style = null; // setStyle

  function attachSession(next) {
    if (sessionUnsub) sessionUnsub();
    resetAnalysis();
    currentSession = next;
    sessionUnsub = null;
    // Carry the listener's intensity over (before subscribing: the single markDirty below covers it).
    if (next && typeof next.setIntensity === 'function') {
      try { next.setIntensity(prefs.intensity); } catch { /* not running yet is fine */ }
    }
    if (next && style && typeof next.setRestyle === 'function') {
      next.setRestyle(style).catch(() => {}); // this music source cannot: its songs play as they are
    }
    if (next && taste && typeof next.setTaste === 'function') {
      try { next.setTaste(taste); } catch { /* the session keeps working without taste */ }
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

  // ---- "listening ahead" (DJState.next)

  function resetAnalysis() {
    try { analysis?.reset?.(); } catch { /* the tracker is optional */ }
  }

  /** A finished entry is shown only while it is still the session's next track (upcoming[0]); see nextAnalysisState. */
  function readNext(running, track, upcoming) {
    if (!running || !analysis) return null;
    try { return nextAnalysisState(analysis.current(), { track, upcoming }); } catch { return null; }
  }

  // ---- DJState

  function getState() {
    const s = sessionState();
    const running = s.running === true;
    const status = str(s.status);
    const track = normTrack(s.track);
    const upcoming = normUpcoming(s.upcoming);
    return {
      running,
      paused: s.paused === true,
      provider: PROVIDERS.includes(s.provider) ? s.provider : 'local',
      capabilities: normCapabilities(s.capabilities),
      mood: normMood(s.mood),
      intensity: num(s.intensity, prefs.intensity),
      energy: num(s.energy),
      track,
      upcoming,
      next: readNext(running, track, upcoming),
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
      status: running && audioLocked() ? AUDIO_LOCKED_MESSAGE : (!running && hostStatus ? hostStatus : status),
      journey: running ? normJourney(s.journey) : null,
      queue: running ? normQueue(s.queue) : [],
      radio: running ? normRadio(s.radio) : null,
      current: running ? normCurrent(s.current, track) : null,
      mix: running ? normMix(s.mix) : null,
      restyle: normRestyle(s.restyle),
      remix: normRemix(isObj(s.remix) ? s.remix : readDirector()),
    };
  }

  function readDirector() {
    try { return remix?.director?.getState?.() ?? null; } catch { return null; }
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

  /** A set can't start while the start guard names a reason (e.g. capture decks not connected). */
  function checkStartGuard() {
    if (sessionState().running || typeof startGuard !== 'function') return;
    let reason = null;
    try { reason = startGuard(); } catch (err) { reason = err?.message || String(err); }
    if (reason) fail(reason);
  }

  /**
   * The browser still blocks audio (no user gesture on the page yet). Pause suspends the context on purpose (the
   * local performer follows the AudioContext clock), so a paused set, or a context that has already run once (the
   * browser's unlock is sticky for the page), is not "locked".
   */
  let audioWasRunning = false;
  function audioLocked() {
    try {
      const state = engine?.context?.state;
      if (state === 'running') { audioWasRunning = true; return false; }
      if (state !== 'suspended' || audioWasRunning) return false;
      return sessionState().paused !== true;
    } catch { return false; }
  }

  /**
   * Asks the engine to unlock audio, waiting at most RESUME_WAIT_MS: without a user gesture the browser keeps
   * resume() pending until the first click, and a remote command (phone, Claude app) must not wait for that.
   */
  function resumeAudio() {
    let p;
    try { p = engine?.resume?.(); } catch { return Promise.resolve(); }
    if (!p || typeof p.then !== 'function') return Promise.resolve();
    return new Promise((resolve) => {
      const id = timers.setTimeout(resolve, RESUME_WAIT_MS);
      p.then(() => { timers.clearTimeout(id); resolve(); }, () => { timers.clearTimeout(id); resolve(); });
    });
  }

  /** { notice } when the set runs but the browser still blocks audio; null otherwise. */
  const audioNotice = () => (audioLocked() ? { notice: AUDIO_LOCKED_MESSAGE } : null);

  /** Starts a fresh set (start, or setJourney while stopped); acked within ackWithinMs. */
  function beginSet(cmd, s, options) {
    playedLog = [];
    lastTrackKey = null;
    resetAnalysis(); // the previous set's "next" track is not this set's
    const intensity = prefs.intensity;
    return acceptWithin(cmd, (async () => {
      await resumeAudio(); // audio unlock is retried on the next user gesture
      try { await output?.restore?.(); } catch { /* keeps the current output; the manager reports its own notice */ }
      await s.start({ ...options, intensity });
    })());
  }

  /** Validates queueTracks' tracks into [{ id, title?, artist? }]. */
  function parseTrackRefs(list, replace) {
    if (!Array.isArray(list)) fail('tracks must be a list of { id, title?, artist? }');
    if (list.length > MAX_QUEUE_BATCH) fail(`Queue at most ${MAX_QUEUE_BATCH} tracks at a time`);
    if (!list.length && !replace) fail(`tracks needs 1 to ${MAX_QUEUE_BATCH} entries`);
    return list.map((t, i) => {
      if (!isObj(t) || typeof t.id !== 'string' || !t.id.trim() || t.id.length > MAX_TRACK_ID) {
        fail(`tracks[${i}].id must be a track id (at most ${MAX_TRACK_ID} characters)`);
      }
      const ref = { id: t.id.trim() };
      const title = optionalText(t.title, `tracks[${i}].title`, MAX_TRACK_TEXT);
      const artist = optionalText(t.artist, `tracks[${i}].artist`, MAX_TRACK_TEXT);
      if (title) ref.title = title;
      if (artist) ref.artist = artist;
      return ref;
    });
  }

  /** Validates { trackId?, undo? } of like / dislike / ban. */
  function parseTasteArgs(args) {
    const out = {};
    if (args.trackId !== undefined && args.trackId !== null && args.trackId !== '') {
      if (typeof args.trackId !== 'string' || args.trackId.length > MAX_TRACK_ID || !args.trackId.trim()) {
        fail(`trackId must be a track id (at most ${MAX_TRACK_ID} characters)`);
      }
      out.trackId = args.trackId.trim();
    }
    if (args.undo !== undefined) out.undo = requireBool(args.undo, 'undo');
    return out;
  }

  /** like / dislike / ban → { trackId, title, artist, liked, skipped, banned? } */
  async function rate(cmd, args) {
    const ref = parseTasteArgs(args);
    const s = requireRunning();
    if (typeof s[cmd] !== 'function') fail(TASTE_UNAVAILABLE_MESSAGE);
    let out;
    try {
      out = await s[cmd](ref);
    } catch (err) {
      fail(err?.message || String(err));
    }
    const result = {
      trackId: typeof out?.trackId === 'string' ? out.trackId : ref.trackId ?? null,
      title: str(out?.title), artist: str(out?.artist),
      liked: out?.liked === true || out?.liked === false ? out.liked : null,
      skipped: out?.skipped === true,
    };
    if (cmd === 'ban') result.banned = out?.banned !== false;
    return result;
  }

  const handlers = {
    /** Render a remix (vocal-remix / stem edit) or a mashup: the body goes to POST /api/remix as is (server-validated). */
    async 'remix.create'(args) {
      if (typeof remix?.create !== 'function') fail(REMIX_UNAVAILABLE_MESSAGE);
      const body = {};
      for (const k of REMIX_CREATE_KEYS) if (args[k] !== undefined) body[k] = args[k];
      if (body.kind === 'mashup') {
        if (typeof body.vocalTrackId !== 'string' || typeof body.instTrackId !== 'string') fail('A mashup needs vocalTrackId and instTrackId');
      } else if (typeof body.trackId !== 'string' || !body.trackId) fail('trackId is required');
      let out;
      try { out = await remix.create(body); } catch (err) { fail(err?.message || String(err)); }
      return isObj(out?.job) ? { job: { id: out.job.id, state: out.job.state, title: out.job.title, assetId: out.job.assetId ?? null } } : {};
    },
    /** Play a ready remix asset next (like queueTracks with one id). */
    async 'remix.enqueue'(args) {
      const id = typeof args.id === 'string' ? args.id : typeof args.assetId === 'string' ? args.assetId : null;
      if (!id || id.length > MAX_TRACK_ID) fail('id (the remix asset id) is required');
      const s = requireRunning();
      if (typeof s.enqueue !== 'function') fail(QUEUE_UNSUPPORTED_MESSAGE);
      try { await remix?.invalidate?.(); } catch { /* the cached library is used */ }
      let out;
      try { out = await s.enqueue([{ id }]); } catch (err) { fail(err?.message || String(err)); }
      const skipped = Array.isArray(out?.skipped) ? out.skipped.slice(0, 1) : [];
      return { queued: num(out?.queued), skipped };
    },
    /** off / suggest / auto: how far the DJ goes on its own with remixes (persisted with the remix settings). */
    async 'remix.setAuto'(args) {
      if (!REMIX_AUTO_LEVELS.includes(args.auto)) fail(`auto must be one of ${REMIX_AUTO_LEVELS.join(', ')}`);
      if (typeof remix?.director?.setAuto !== 'function') fail(REMIX_UNAVAILABLE_MESSAGE);
      try { await remix.director.setAuto(args.auto); } catch (err) { fail(err?.message || String(err)); }
      return { auto: args.auto };
    },
    like: (args) => rate('like', args),
    dislike: (args) => rate('dislike', args),
    ban: (args) => rate('ban', args),
    /** { good: bool, mix?: DJState.mix.id, undo?: bool } → { mix, label, good } */
    async rateMix(args) {
      const ref = {};
      if (args.undo !== undefined) ref.undo = requireBool(args.undo, 'undo');
      if (!ref.undo) ref.good = requireBool(args.good, 'good');
      if (args.mix !== undefined && args.mix !== null) {
        if (!Number.isInteger(args.mix)) fail('mix must be the id in DJState.mix');
        ref.mix = args.mix;
      }
      const s = requireRunning();
      if (typeof s.rateMix !== 'function') fail(TASTE_UNAVAILABLE_MESSAGE);
      try { return normMixResult(await s.rateMix(ref)); } catch (err) { return fail(err?.message || String(err)); }
    },
    async start(args) {
      const s = requireSession();
      const { moodId, text } = parseMoodArgs(args, { required: false });
      const chosen = moodId ?? prefs.moodId;
      const chosenText = moodId ? text : (chosen === 'custom' ? prefs.text : undefined);
      if (chosen === 'custom' && !chosenText) fail('A custom mood needs a description in text');
      checkStartGuard();
      prefs = { ...prefs, moodId: chosen, text: chosenText ?? prefs.text };
      savePrefs();
      await beginSet('start', s, { moodId: chosen, text: chosenText });
      return audioNotice();
    },
    /** A complete journey plan (JourneySpec) designed elsewhere; SONARA executes it without asking its planner. */
    async setJourney(args) {
      const s = requireSession();
      if (!isObj(args.spec) || !matchesSpecShape(args.spec)) fail(JOURNEY_SHAPE_MESSAGE);
      const spec = normalizeSpec(args.spec) || fail(JOURNEY_UNUSABLE_MESSAGE);
      const text = optionalText(args.text, 'text') || spec.label;
      const running = sessionState().running === true;
      if (!running) checkStartGuard();
      prefs = { ...prefs, moodId: 'custom', text };
      savePrefs();
      if (running) await acceptWithin('setJourney', s.setMood({ moodId: 'custom', text, spec }));
      else await beginSet('setJourney', s, { moodId: 'custom', text, spec });
      return { label: spec.label, segments: spec.segments.length, started: !running, ...audioNotice() };
    },
    /** Plays specific tracks (library ids or YouTube video ids) next, in order. */
    async queueTracks(args) {
      const replace = args.replace === undefined ? false : requireBool(args.replace, 'replace');
      const refs = parseTrackRefs(args.tracks, replace);
      const s = requireRunning();
      if (typeof s.enqueue !== 'function') fail(QUEUE_UNSUPPORTED_MESSAGE);
      let out;
      try {
        out = await s.enqueue(refs, { replace });
      } catch (err) {
        fail(err?.message || String(err));
      }
      const skipped = Array.isArray(out?.skipped) ? out.skipped.slice(0, MAX_QUEUE_BATCH) : [];
      const queue = sessionState().queue;
      return { queued: num(out?.queued), skipped, queueLength: Array.isArray(queue) ? queue.length : 0 };
    },
    /**
     * YouTube Music radio from a seed song { id, title?, artist? }: starts a set with the saved mood (no AI plan) when
     * nothing plays, otherwise discovery switches to the radio and the seed plays next.
     */
    async 'radio.start'(args) {
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      if (!VIDEO_ID_RE.test(id)) fail('id must be a YouTube video id');
      const seed = {
        id,
        title: optionalText(args.title, 'title', MAX_TRACK_TEXT) || '',
        artist: optionalText(args.artist, 'artist', MAX_TRACK_TEXT) || '',
      };
      const s = requireSession();
      if (typeof s.setRadio !== 'function' || s.catalog?.radio !== true) fail(RADIO_UNSUPPORTED_MESSAGE);
      if (sessionState().running === true) {
        await acceptWithin('radio.start', s.setRadio(seed));
        return { radio: seed, started: false };
      }
      checkStartGuard();
      const moodId = prefs.moodId;
      const text = moodId === 'custom' ? prefs.text : undefined;
      await beginSet('radio.start', s, { moodId: moodId === 'custom' && !text ? 'club' : moodId, text, radio: seed });
      return { radio: seed, started: true, ...audioNotice() };
    },
    /** Leaves radio mode: discovery goes back to the mood's searches (the music keeps playing). */
    async 'radio.stop'() {
      const s = requireRunning();
      if (!sessionState().radio || typeof s.setRadio !== 'function') return { stopped: false };
      await acceptWithin('radio.stop', s.setRadio(null));
      return { stopped: true };
    },
    /** Songs to start a radio from: { q, limit? } -> { results: [{ id, title, artist, duration, artwork }] }. */
    async 'radio.search'(args) {
      const q = optionalText(args.q, 'q', 200) || fail('q must be 1-200 characters');
      const limit = args.limit === undefined ? 10 : Number(args.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > RADIO_SEARCH_MAX) fail(`limit must be 1-${RADIO_SEARCH_MAX}`);
      if (typeof youtube?.search !== 'function') fail(RADIO_SEARCH_UNAVAILABLE_MESSAGE);
      let list;
      try { list = await youtube.search(q, limit); } catch (err) { fail(`YouTube search failed: ${err?.message || err}`); }
      const rows = Array.isArray(list) ? list : Array.isArray(list?.results) ? list.results : [];
      return {
        results: rows.filter((r) => isObj(r) && typeof r.id === 'string' && VIDEO_ID_RE.test(r.id)).slice(0, limit).map((r) => ({
          id: r.id, title: str(r.title).slice(0, MAX_TRACK_TEXT), artist: str(r.artist).slice(0, MAX_TRACK_TEXT),
          duration: Number.isFinite(r.duration) ? r.duration : null, artwork: publicArtworkUrl(r.artwork),
        })),
      };
    },
    /** Switch the music source while stopped: { source: 'local' | 'youtube' | 'youtube-capture' }. */
    async setSource(args) {
      if (!SOURCE_IDS.includes(args.source)) fail(`source must be one of ${SOURCE_IDS.join(', ')}`);
      if (typeof sourceControl?.set !== 'function') fail('This SONARA page cannot switch the source');
      if (sourceControl.get?.() === args.source) return { source: args.source };
      if (sessionState().running) fail('Stop the set before switching the source');
      let ok;
      try { ok = await sourceControl.set(args.source); } catch (err) { fail(err?.message || String(err)); }
      if (ok === false) fail(`Couldn't switch to ${args.source}`);
      return { source: sourceControl.get?.() ?? args.source };
    },
    async stop() {
      await requireSession().stop();
      resetAnalysis();
    },
    async pause() {
      const s = requireRunning();
      if (!sessionState().paused) await s.pause();
    },
    async resume() {
      const s = requireRunning();
      await resumeAudio();
      if (sessionState().paused) await s.resume();
      return audioNotice();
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
    /** { style: 'techno' | null } → { style } */
    async setStyle(args) {
      if (args.style !== null && !RESTYLE_IDS.includes(args.style)) fail(`style must be null or one of: ${RESTYLE_IDS.join(', ')}`);
      const s = requireSession();
      if (typeof s.setRestyle !== 'function') fail('Styles are not available on this host');
      try { await s.setRestyle(args.style); } catch (err) { return fail(err?.message || String(err)); }
      style = args.style; // kept when the music source changes
      return { style };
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

  /** Runs one command. Never throws: resolves { ok: true, result? } or { ok: false, error }. */
  async function dispatch(cmd, args = {}) {
    if (typeof cmd !== 'string' || !Object.hasOwn(handlers, cmd)) return { ok: false, error: `Unknown command "${cmd}"` };
    if (args === undefined || args === null) args = {};
    if (!isObj(args)) return { ok: false, error: 'args must be an object' };
    if (SOUND_COMMANDS.has(cmd) && !soundAllowed()) return { ok: false, error: YOUTUBE_SOUND_MESSAGE };
    try {
      const result = await handlers[cmd](args);
      return isObj(result) ? { ok: true, result } : { ok: true };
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
      const result = HOST_ONLY_COMMANDS.has(msg.cmd) && msg.from !== 'agent'
        ? { ok: false, error: HOST_ONLY_MESSAGE }
        : await dispatch(msg.cmd, msg.args);
      const ack = { type: 'ack', id: msg.id, ok: result.ok };
      if (!result.ok) ack.error = result.error;
      else if (result.result) ack.result = result.result;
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
  // Listening-ahead progress moves between session state changes: broadcast it (throttled like everything else).
  const analysisUnsub = typeof analysis?.subscribe === 'function' ? analysis.subscribe(() => markDirty()) : null;

  function dispose() {
    if (pendingTimer !== null) timers.clearTimeout(pendingTimer);
    pendingTimer = null;
    for (const id of ackTimers) timers.clearTimeout(id);
    ackTimers.clear();
    if (sessionUnsub) sessionUnsub();
    if (typeof outputUnsub === 'function') outputUnsub();
    if (typeof analysisUnsub === 'function') analysisUnsub();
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
