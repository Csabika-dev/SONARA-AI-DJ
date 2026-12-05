// App controller (YouTube Music MAIN world). createApp() builds everything, owns ONE dispatch(cmd, args) for the UI
// and keyboard shortcuts, merges DJSession state with deck/source/sound state, and drives session.tick() from a
// 250 ms timer plus deck heartbeats (heartbeats come from the decks' audio callbacks, so hidden tabs stay on time).
//
// Every factory from the other modules is injected through `deps` (main.js passes the real ones; tests pass fakes),
// so this file only imports the engine (read-only) and this builder's own modules.

import { DJSession } from '../../../src/engine/session.js';
import { getMood } from '../../../src/engine/moods.js';
import { isAnalysed } from '../../../src/engine/transitions.js';
import { mergeAnalysis } from '../../../src/providers/common.js';
import { withGrid } from '../catalog/pool.js';
import { isExtensionBase } from '../storage/client.js';
import { clampSettings as clampSound, FX_NAMES } from '../../../src/audio/profiles.js';
import { loadSettings, saveSettings, clampSource, clampAi, clampTasteOptions, sourceFromLink, TABS } from './settings.js';
import { isExcluded, bannedList, tasteCounts } from '../taste/taste.js';
import { createLocalPlanner } from '../ai/planner.js';
import { AI_SETUP_POLL_MS, phaseAfterDetect, settingsForSelected, isWaiting } from '../ai/freeAi.js';
import { tempoPct, pctText } from '../ui/format.js';
import { t, t as tx, setLang, getLang, resolveLang, LANG_PREFS, errorText, moodLabel } from '../i18n/index.js';
import { HOST_BLOCKED_STATUS } from '../performer/hostPlayer.js';
import { normalizeSetlist, toText, setTitle, youtubeVideoIds, ytmDescription, YTM_TITLE_MAX } from '../../../src/export/setlist.js';

export const TASTE_KEY = 'sonara.ytm.taste';
export const TICK_MS = 250;
export const HEARTBEAT_TICK_MS = 200;
export const EMIT_MIN_MS = 100;       // state is re-broadcast at most 10×/s
export const SAVE_DEBOUNCE_MS = 400;
export const NOTICE_MS = 8000;
export const COMPLETE_FRACTION = 0.8;
export const AI_DETECT_STALE_MS = 30_000;
export const BANNED_LIST_MAX = 20;

const VIDEO_ID = /^[\w-]{11}$/;

const REQUIRED = [
  'createStorageClient', 'makeSecret', 'mountUi', 'createInnertube', 'createYtmApi', 'createTasteStore',
  'createAnalysisCache', 'createYtmCatalog', 'createPrelistener', 'createDeckController', 'createYtmPerformer',
  'createHostGuard', 'createAnalyzerClient',
];

const other = (deck) => (deck === 'A' ? 'B' : 'A');
const errText = (e) => (e && e.message) || String(e); // English, for the log
const uiErr = (e) => errorText(e); // translated, for the panel
const isDeck = (d) => d === 'A' || d === 'B';
const finite = (x) => typeof x === 'number' && Number.isFinite(x);

/**
 * The default playlist name in the panel language: "SONARA set · Club · 4 Dec 2026" (src/export/setlist.js) in English,
 * "SONARA szett · Klub · 2026. dec. 4." in Hungarian (translated mood name, local date format). Pure but for the language.
 */
export function localSetTitle(setlist) {
  const set = normalizeSetlist(setlist);
  if (getLang() === 'en' || set.title) return setTitle(set);
  const m = set.mood || {};
  const clean = (s) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 60) : '');
  const mood = m.id === 'custom' ? clean(m.text) || clean(set.journey) || t('save.customMood')
    : clean(m.id ? moodLabel(m) : '') || clean(m.label) || clean(set.journey);
  let date = '';
  if (finite(set.startedAt)) {
    try { date = new Intl.DateTimeFormat(getLang(), { year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(set.startedAt)); } catch { date = ''; }
  }
  return [t('save.setPrefix'), mood, date].filter(Boolean).join(' · ').slice(0, YTM_TITLE_MAX);
}

/** In-memory stand-in when the storage bridge never answers (the app still works, nothing is remembered). */
export function memoryStorage() {
  const map = new Map();
  return {
    ready: async () => ({ extBase: null, version: null }),
    get: (k) => (map.has(k) ? map.get(k) : null),
    set: (k, v) => { map.set(k, v); },
    getAsync: async (k) => (map.has(k) ? map.get(k) : null),
    setAsync: async (k, v) => { map.set(k, v); },
    remove: async (keys) => { for (const k of [].concat(keys)) map.delete(k); },
    memory: true,
  };
}

/** Deck-controller event callbacks may be (payload, deck), (deck, payload) or ({ deck, ...payload }). */
export function eventArgs(a, b) {
  if (typeof a === 'string') return { deck: a, payload: b && typeof b === 'object' ? b : {} };
  if (typeof b === 'string') return { deck: b, payload: a && typeof a === 'object' ? a : {} };
  const obj = a && typeof a === 'object' ? a : {};
  const payload = obj.payload && typeof obj.payload === 'object' ? { ...obj, ...obj.payload } : obj;
  return { deck: obj.deck, payload };
}

function idleSessionState(settings) {
  const mood = getMood(settings.mood);
  return {
    running: false, paused: false, provider: 'youtube-music', capabilities: { tempo: true, eq: true, fx: true },
    mood: { id: settings.mood, label: settings.mood === 'custom' ? t('mood.custom') : mood?.label || settings.mood, ...(settings.text ? { text: settings.text } : {}) },
    intensity: settings.intensity, energy: 0, track: null, upcoming: [], transition: null,
    session: { startedAt: null, elapsed: 0, tracksPlayed: 0 }, status: 'Ready', journey: null,
  };
}

export function createApp({ win = globalThis.window, doc = globalThis.document, deps = {} } = {}) {
  const d = {
    DJSession,
    setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
    clearInterval: (id) => globalThis.clearInterval(id),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    now: () => Date.now(),
    console: globalThis.console,
    ...deps,
  };

  // ---- long-lived parts (built in init)
  let storage = null;
  let settings = null;
  let secret = null;
  let extBase = null;
  let ui = null;
  let api = null;
  let tasteInner = null;
  let cache = null;
  let hostGuard = null;
  let inited = false;
  let offToggle = null;
  let aiPlanner = null;
  // Local AI view state (settings.ai holds the choices; this holds what was detected and tested).
  let ai = {
    detecting: false, detectedAt: 0, permission: null, status: null, selected: null, error: null, testing: false, test: null, planning: null,
    sonara: null, setup: null, // setup: "Use free AI" phase (ai/freeAi.js SETUP_PHASES) or null
  };
  let detectRun = null;   // the detection in flight
  let setupTimer = null;  // re-checks while the free AI setup waits and the panel is open
  let setupRun = null;    // the setup round in flight
  let disposed = false;

  // ---- engine (built on the first panel open or Start)
  let engine = null;
  let engineStatus = 'idle'; // 'idle' | 'starting' | 'ready' | 'error'
  let tickTimer = null;
  let lastTick = 0;

  // ---- UI and runtime state
  let panelOpen = false;
  let tab = 'mix';
  let starting = false;
  let notice = null; // { text, level, until, kind }
  let library = { items: [], loading: false, error: null, loaded: false };
  let savingSet = false; // a "Save set to YouTube Music" request is in flight (no double playlists)
  const listeners = new Set();
  const logs = [];
  let emitTimer = null;
  let lastEmit = 0;
  let saveTimer = null;

  // ---- deck tracking (what the session put on which deck)
  let live = null;
  let liveTrack = null;
  let transitioning = false;
  const deckTracks = { A: null, B: null };
  const blocked = { A: false, B: false };
  let analysing = null; // { deck, track, fraction }
  const likedIds = new Set();
  const ytmLikedIds = new Set(); // track ids liked on YouTube Music (or with that request in flight) this run
  const feedbackDone = new Set(); // track ids that already got skip/dislike feedback this play (no 'complete')
  let sourceGen = 0;
  const srcOf = new Map();
  const liveAnalysed = new Set(); // live tracks whose analysis was already attempted
  let lastBanned = null; // { id, title, artist } of the last "Never play" (offered as Undo)
  let tasteViewCache = { src: undefined, view: null };

  // A taste store whose target can be swapped (reset) while the catalog keeps its reference.
  const taste = new Proxy({}, {
    get(_, key) {
      const v = tasteInner?.[key];
      return typeof v === 'function' ? v.bind(tasteInner) : v;
    },
    has(_, key) { return Boolean(tasteInner) && key in tasteInner; },
  });

  // ------------------------------------------------------------------------------------------------------
  // Logging, notices, state broadcast

  function log(a, b) {
    let level = 'info';
    let message;
    if (typeof a === 'string' && b !== undefined) { level = a; message = String(b); }
    else if (a && typeof a === 'object') { level = a.level || 'info'; message = String(a.message ?? ''); }
    else message = String(a);
    logs.push({ at: d.now(), level, message });
    if (logs.length > 100) logs.splice(0, logs.length - 100);
    try {
      if (level === 'error') d.console?.warn?.(`[SONARA] ${message}`);
      else d.console?.debug?.(`[SONARA] ${message}`);
    } catch { /* console may be unavailable */ }
  }

  function setNotice(text, level = 'info', ms = NOTICE_MS, kind = null) {
    notice = text ? { text: String(text), level, until: d.now() + ms, kind } : null;
    if (level === 'error') log('error', text);
    emitSoon();
  }

  function on(event, fn) {
    if (event !== 'state' || typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function emitNow() {
    if (emitTimer !== null) { d.clearTimeout(emitTimer); emitTimer = null; }
    if (disposed) return;
    lastEmit = d.now();
    let state;
    try { state = getState(); } catch (e) { log('error', `state: ${errText(e)}`); return; }
    try { ui?.update(state); } catch (e) { log('error', `UI update failed: ${errText(e)}`); }
    for (const fn of listeners) { try { fn(state); } catch { /* listener bug */ } }
  }

  function emitSoon() {
    if (disposed || emitTimer !== null) return;
    const wait = Math.max(0, EMIT_MIN_MS - (d.now() - lastEmit));
    if (wait === 0) { emitNow(); return; }
    emitTimer = d.setTimeout(() => { emitTimer = null; emitNow(); }, wait);
  }

  function saveSoon() {
    if (saveTimer !== null) d.clearTimeout(saveTimer);
    saveTimer = d.setTimeout(() => { saveTimer = null; saveNow(); }, SAVE_DEBOUNCE_MS);
  }

  function saveNow() {
    if (saveTimer !== null) { d.clearTimeout(saveTimer); saveTimer = null; }
    if (storage && settings) settings = saveSettings(storage, { ...settings, ui: { ...settings.ui, tab } });
  }

  // ------------------------------------------------------------------------------------------------------
  // Feedback

  function feedback(type, track, playedSec) {
    if (!track || !tasteInner) return;
    try { taste.feedback({ type, track, ...(finite(playedSec) ? { playedSec } : {}) }); } catch (e) { log('warn', `Taste: ${errText(e)}`); }
  }

  function tasteNow() {
    try { return typeof tasteInner?.get === 'function' ? tasteInner.get() : null; } catch { return null; }
  }

  /** The panel's taste block: the opt-in toggle, Undo for the last "Never play", the never-play list and counts. */
  function tasteView() {
    const t = tasteNow();
    if (t !== tasteViewCache.src) {
      tasteViewCache = { src: t, view: t ? { banned: bannedList(t, BANNED_LIST_MAX), counts: tasteCounts(t) } : { banned: [], counts: { liked: 0, disliked: 0, banned: 0 } } };
    }
    return {
      likeOnYtm: settings.taste.likeOnYtm,
      lastBanned: lastBanned ? { id: lastBanned.id, title: lastBanned.title } : null,
      ...tasteViewCache.view,
    };
  }

  /**
   * "Listening ahead": how far the next track's pre-listen is, or what is known about it.
   * phase: 'idle' | 'choosing' | 'listening' | 'analysing' | 'ready' | 'estimated' | 'live' (pre-listening the end of
   * the playing track, so the next transition can be beat-matched).
   */
  function aheadView() {
    if (!engine?.session?.running) return { phase: 'idle' };
    const an = analysing;
    if (an?.track && an.track.id !== liveTrack?.id) {
      return {
        phase: an.phase === 'analysing' ? 'analysing' : 'listening',
        fraction: finite(an.fraction) ? Math.min(1, Math.max(0, an.fraction)) : 0,
        title: an.track.title || '',
      };
    }
    const nd = live && !transitioning ? other(live) : null;
    const nt = nd ? deckTracks[nd] : null;
    if (nt) {
      return {
        phase: nt.estimated ? 'estimated' : 'ready', title: nt.title || '', bpm: finite(nt.bpm) ? nt.bpm : null,
        key: nt.key ?? null, partial: Boolean(nt.analysisPartial),
      };
    }
    if (an?.track) return { phase: 'live', fraction: finite(an.fraction) ? Math.min(1, Math.max(0, an.fraction)) : 0, title: an.track.title || '' };
    return { phase: 'choosing' };
  }

  function trackLabel(track) {
    const names = Array.isArray(track?.artists) && track.artists.length
      ? track.artists.map((a) => (typeof a === 'string' ? a : a?.name)).filter(Boolean).join(', ')
      : track?.artist || '';
    return { id: track.videoId || track.id, title: track.title || t('notice.this'), artist: names };
  }

  /**
   * Opt-in: also like the song on YouTube Music (one request, never retried automatically). Never throws; returns a
   * short note for the notice. Only a successful request marks the track as liked there, so pressing Like again
   * after a failure, or after turning the option on, tries once more.
   */
  async function likeOnYtm(track) {
    if (!settings.taste.likeOnYtm) return null;
    const videoId = track?.videoId || track?.id;
    if (!signedIn()) return { key: 'notice.likedSignIn' };
    if (typeof api?.likeSong !== 'function' || !VIDEO_ID.test(String(videoId || ''))) return null;
    ytmLikedIds.add(track.id); // in flight: a second press meanwhile sends nothing
    try {
      await api.likeSong(videoId);
      return { key: 'notice.likedYtm' };
    } catch (e) {
      ytmLikedIds.delete(track.id);
      log('warn', `Like on YouTube Music: ${errText(e)}`);
      return { key: 'notice.likedYtmFailed', error: uiErr(e) };
    }
  }

  /** The stored taste entry of a track (or null). */
  function tasteEntry(track) {
    const id = track?.videoId || track?.id;
    const e = id ? tasteNow()?.tracks?.[id] : null;
    return e && typeof e === 'object' ? e : null;
  }

  function goLive(deck) {
    live = deck;
    const track = deckTracks[deck];
    if (track && track.id !== liveTrack?.id) {
      liveTrack = track;
      feedbackDone.delete(track.id);
      feedback('play', track, 0);
    } else if (track) {
      liveTrack = track;
    }
    emitSoon();
  }

  // ------------------------------------------------------------------------------------------------------
  // Wrappers around the performer, prelistener and catalog (tracking only; behaviour passes through)

  function wrapPerformer(p) {
    return {
      get capabilities() { return p.capabilities; },
      async load(deck, track, opts) {
        if (deck !== live) deckTracks[deck] = null;
        await p.load(deck, track, opts);
        deckTracks[deck] = track;
        emitSoon();
      },
      play(deck) {
        const r = p.play(deck);
        if (!transitioning) goLive(deck);
        return r;
      },
      pause() { return p.pause(); },
      resume() { return p.resume(); },
      stop(deck) {
        const r = p.stop(deck);
        if (!transitioning) {
          deckTracks[deck] = null;
          if (deck === live) { live = null; liveTrack = null; }
        }
        emitSoon();
        return r;
      },
      position: (deck) => p.position(deck),
      duration: (deck) => p.duration(deck),
      isPlaying: (deck) => p.isPlaying(deck),
      async runTransition(plan, decks) {
        const { from, to } = decks;
        const out = deckTracks[from];
        if (out && !feedbackDone.has(out.id)) {
          let pos = NaN;
          let dur = NaN;
          try { pos = p.position(from); dur = p.duration(from); } catch { /* deck gone */ }
          if (!(dur > 0)) dur = out.duration;
          if (dur > 0 && finite(pos) && pos / dur >= COMPLETE_FRACTION) feedback('complete', out, pos);
        }
        transitioning = true;
        emitSoon();
        try {
          await p.runTransition(plan, decks);
        } finally {
          transitioning = false;
        }
        if (from !== to) deckTracks[from] = null;
        goLive(to);
      },
      automate: (deck, events, at) => p.automate(deck, events, at),
      onError: (fn) => p.onError(fn),
      onEnded: (fn) => p.onEnded(fn),
    };
  }

  function getIdleDeck() {
    if (!engine?.session?.running || !live || transitioning) return null;
    return other(live);
  }

  function getLiveTimeLeft() {
    const p = engine?.performerRaw;
    if (!p || !live) return 0;
    try {
      const dur = p.duration(live);
      const pos = p.position(live);
      const rate = p.deckInfo?.(live)?.rate;
      const r = finite(rate) && rate > 0 ? rate : 1;
      return finite(dur) && finite(pos) ? Math.max(0, (dur - pos) / r) : 0;
    } catch {
      return 0;
    }
  }

  /** createPrelistener's onState: { deck, videoId, phase: 'listening'|'analysing'|'done'|'failed', mode }. */
  function onPrelistenState(st) {
    if (!analysing || !st) return;
    if (isDeck(st.deck)) analysing.deck = st.deck;
    if (st.phase === 'analysing') { analysing.fraction = 1; analysing.phase = 'analysing'; }
    else if (st.phase) analysing.phase = st.phase;
    emitSoon();
  }

  /** Every pre-listen gets an AbortController, so Skip/Dislike can stop them (abortPrelistens). */
  const prelistenJobs = new Set();
  function abortPrelistens(reason = 'skipped') {
    for (const ac of [...prelistenJobs]) {
      try { ac.abort(reason); } catch { /* already */ }
    }
    prelistenJobs.clear();
  }

  function wrapPrelistener(raw) {
    return {
      async analyze(track, opts = {}) {
        const deck = getIdleDeck();
        const job = { deck, track, fraction: 0 };
        const AC = win?.AbortController || globalThis.AbortController;
        const ac = AC ? new AC() : null;
        const outer = opts?.signal;
        const relay = () => ac?.abort();
        if (outer?.aborted) relay();
        else outer?.addEventListener?.('abort', relay, { once: true });
        if (ac) prelistenJobs.add(ac);
        analysing = job;
        emitSoon();
        try {
          return await raw.analyze(track, ac ? { ...opts, signal: ac.signal } : opts);
        } finally {
          if (ac) prelistenJobs.delete(ac);
          outer?.removeEventListener?.('abort', relay);
          if (analysing === job) analysing = null;
          emitSoon();
        }
      },
    };
  }

  /**
   * The live track started on estimates (first track of a mix, or analysis was skipped): pre-listen its last
   * 75 s on the idle deck (≈ 40 s at 2x) and merge the result INTO the track object the session and performer
   * hold, so the next transition is planned and beat-matched with a real tempo, key, beat grid and outro.
   * Cached analyses (an earlier full pre-listen) are used directly.
   */
  async function analyseLiveTrack() {
    const lt = liveTrack;
    if (!lt || !engine || liveAnalysed.has(lt.id) || isAnalysed(lt)) return false;
    liveAnalysed.add(lt.id);
    const videoId = lt.videoId || lt.id;
    let a = null;
    try { a = cache ? await cache.get(videoId) : null; } catch { a = null; }
    if (!a && engine.analyzer) {
      try {
        a = await engine.prelistener.analyze({ ...lt, videoId }, { mode: 'tail' });
      } catch (e) {
        log('warn', `Could not analyse the playing track (${errText(e)})`);
        a = null;
      }
    }
    if (!a || !(a.bpm > 0) || liveTrack !== lt) return false;
    const merged = withGrid(mergeAnalysis(lt, a), a);
    if (a.partial || a.structure?.partial) merged.analysisPartial = true;
    Object.assign(lt, merged);
    log('info', `Analysed the playing track: ${Math.round(lt.bpm * 10) / 10} BPM${lt.key ? `, key ${lt.key}` : ''}`);
    emitSoon();
    return true;
  }

  /** Make the session re-plan the next transition (it re-reads the playing track). */
  function forceReplan() {
    const s = engine?.session;
    if (!s?.running || typeof s.setIntensity !== 'function') return false;
    const v = Number(s.intensity);
    if (!finite(v)) return false;
    s.setIntensity(v >= 0.5 ? v - 1e-6 : v + 1e-6);
    return true;
  }

  function wrapCatalog(raw) {
    return {
      get id() { return raw.id ?? 'youtube-music'; },
      get capabilities() { return raw.capabilities ?? { tempo: true, eq: true, fx: true }; },
      async discover(target, opts) {
        const gen = sourceGen;
        let list = await raw.discover(target, opts);
        // Disliked and "Never play" tracks are never picked, whatever the catalog returned.
        const t0 = tasteNow();
        if (t0 && Array.isArray(list)) list = list.filter((t) => !(t && isExcluded(t0, t)));
        for (const t of Array.isArray(list) ? list : []) if (t && t.id !== undefined) srcOf.set(t.id, gen);
        return list;
      },
      async prepare(track) {
        const gen = srcOf.get(track?.id);
        if (gen !== undefined && gen !== sourceGen) {
          throw Object.assign(new Error('from the previous music source'), { code: 'STALE_SOURCE' });
        }
        // The session plans the transition right after this returns: make sure the playing track is analysed
        // too (the first track of a mix starts on estimates), or there is no tempo/beat matching.
        if (await analyseLiveTrack()) {
          // DJSession snapshots the playing track when it starts planning, so this plan would still use the
          // estimates: invalidate it (a no-op intensity change is the engine's public "plan again") and return
          // the candidate unprepared. The session drops this result and plans again with the analysed track.
          if (forceReplan()) return { ...track };
        }
        return raw.prepare(track);
      },
    };
  }

  // ------------------------------------------------------------------------------------------------------
  // Engine

  function ensureEngine() {
    if (engine) return engine;
    engineStatus = 'starting';
    ui?.showDock?.(true);
    const decks = d.createDeckController({ mount: ui.deckMount(), secret, win, doc, log });
    const analyzer = extBase && isExtensionBase(extBase) && !storage?.isTampered?.()
      ? d.createAnalyzerClient({ frameUrl: `${extBase.replace(/\/?$/, '/')}analyzer/analyzer.html`, secret, mount: ui.hiddenMount(), win, doc, log })
      : null;
    const performerRaw = d.createYtmPerformer({ decks, log });
    const performer = wrapPerformer(performerRaw);
    const prelistenerRaw = analyzer
      ? d.createPrelistener({ decks, analyzer, getIdleDeck, getLiveTimeLeft, log, onState: onPrelistenState })
      : { analyze: async () => null }; // no extension base URL: play on estimates
    if (!analyzer) log('warn', 'Analyzer unavailable (no extension URL from the bridge): tracks play on estimates');
    const prelistener = wrapPrelistener(prelistenerRaw);
    const catalogRaw = d.createYtmCatalog({
      api, taste, cache, prelistener, getSource: () => settings.source, log, now: d.now,
      // The first track (nothing live yet) and transitions start on estimates; later tracks are pre-listened.
      canPrelisten: () => getIdleDeck() !== null,
    });
    const catalog = wrapCatalog(catalogRaw);
    const session = new d.DJSession({ catalog, performer, planner: aiPlanner, storage, clock: { now: () => d.now() }, log: (e) => log(e) });
    session.on('state', () => emitSoon());

    const offs = [];
    const sub = (event, fn) => {
      try {
        const off = decks.on(event, fn);
        if (typeof off === 'function') offs.push(off);
      } catch (e) { log('warn', `Deck event ${event}: ${errText(e)}`); }
    };
    sub('heartbeat', () => { if (d.now() - lastTick > HEARTBEAT_TICK_MS) tick(); });
    sub('state', () => emitSoon());
    sub('prelisten-progress', (a, b) => {
      const { deck, payload } = eventArgs(a, b);
      if (analysing && (!isDeck(deck) || analysing.deck === null || analysing.deck === deck)) {
        const f = Number(payload.fraction);
        if (finite(f)) analysing.fraction = Math.min(1, Math.max(0, f));
        emitSoon();
      }
    });
    sub('audio-blocked', (a, b) => {
      const { deck } = eventArgs(a, b);
      if (isDeck(deck)) blocked[deck] = true;
      setNotice(isDeck(deck) ? t('notice.tapDeck', { deck }) : t('notice.tapDecks'), 'error', 60000, 'tap');
    });
    sub('audio-ok', (a, b) => {
      const { deck } = eventArgs(a, b);
      if (isDeck(deck)) blocked[deck] = false;
      if (!blocked.A && !blocked.B && notice?.kind === 'tap') setNotice(null);
      emitSoon();
    });
    sub('graph-silent', (a, b) => {
      const { deck } = eventArgs(a, b);
      setNotice(t('notice.safeMode', { deck: isDeck(deck) ? deck : '' }).replace('  ', ' ').trim(), 'info');
    });

    tickTimer = d.setInterval(() => tick(), TICK_MS);
    engine = { decks, analyzer, performerRaw, performer, prelistener, catalogRaw, catalog, session, offs };
    engine.ready = Promise.resolve()
      .then(() => decks.init())
      .then(() => {
        engineStatus = 'ready';
        applySound();
        emitSoon();
      }, (e) => {
        engineStatus = 'error';
        setNotice(t('notice.decksFailed', { error: uiErr(e) }), 'error', 30000);
        throw e;
      });
    engine.ready.catch(() => {});
    emitSoon();
    return engine;
  }

  function teardownEngine() {
    if (!engine) return;
    const e = engine;
    engine = null;
    engineStatus = 'idle';
    if (tickTimer !== null) { d.clearInterval(tickTimer); tickTimer = null; }
    for (const off of e.offs) { try { off(); } catch { /* ignore */ } }
    try { if (e.session.running) e.session.stop(); } catch { /* ignore */ }
    try { e.analyzer?.dispose?.(); } catch { /* ignore */ }
    try { e.decks.dispose?.(); } catch { /* ignore */ }
    live = null; liveTrack = null; transitioning = false; analysing = null;
    deckTracks.A = deckTracks.B = null;
  }

  function tick() {
    lastTick = d.now();
    if (notice && notice.until <= lastTick) { notice = null; emitSoon(); }
    const s = engine?.session;
    if (!s) return;
    try { s.tick(); } catch (e) { log('error', `tick: ${errText(e)}`); }
    if (s.running) emitSoon();
  }

  function applySound() {
    const p = engine?.performerRaw;
    if (!p) return;
    try { p.setSound?.(settings.sound); } catch (e) { log('warn', `Sound: ${errText(e)}`); }
    try { p.setVolume?.(settings.sound.volume); } catch (e) { log('warn', `Volume: ${errText(e)}`); }
  }

  // ------------------------------------------------------------------------------------------------------
  // State

  function signedIn() {
    try { return Boolean(api?.signedIn?.()); } catch { return false; }
  }

  function sourceInfo() {
    let info = null;
    try { info = engine?.catalogRaw?.sourceInfo?.() ?? null; } catch { info = null; }
    if (info) return info;
    const src = settings.source;
    return { kind: src.kind, title: src.playlistTitle || null, count: null, loading: false, error: null };
  }

  function deckView(deck) {
    let info = {};
    try { info = engine?.performerRaw?.deckInfo?.(deck) || engine?.decks?.state?.(deck) || {}; } catch { info = {}; }
    const running = Boolean(engine?.session?.running);
    const an = analysing && analysing.deck === deck ? analysing : null;
    const track = an ? an.track : deckTracks[deck];
    const rate = an ? 1 : finite(info.rate) ? info.rate : 1;
    return {
      title: track?.title || '',
      artist: track?.artist || '',
      bpm: track?.bpm ?? null,
      key: track?.key ?? null,
      estimated: Boolean(track?.estimated),
      rate,
      tempoPct: track && !an ? tempoPct(rate) : '',
      playing: Boolean(info.playing),
      live: running && deck === live,
      next: running && Boolean(track) && deck !== live && !an,
      ad: Boolean(info.ad),
      analysing: Boolean(an),
      progress: an ? an.fraction : 0,
      blocked: blocked[deck],
      nofx: Boolean(info.nofx),
      videoId: info.videoId || track?.videoId || null,
    };
  }

  function statusLine(base) {
    const now = d.now();
    if (notice && notice.until > now) return { status: notice.text, statusLevel: notice.level };
    if (engineStatus === 'starting' && !base.running) return { status: t('status.loadingDecks'), statusLevel: 'info' };
    if (base.running && analysing) {
      const name = analysing.track?.title ? t('status.quoted', { title: analysing.track.title }) : t('status.theNext');
      if (analysing.phase === 'analysing') return { status: t('status.workingOut', { name }), statusLevel: 'info' };
      return { status: t('status.analysing', { name, pct: pctText(analysing.fraction) }), statusLevel: 'info' };
    }
    if (ai.planning) return { status: t('ai.planning'), statusLevel: 'info' };
    if (!base.running && library.error && tab === 'music') return { status: library.error, statusLevel: 'info' };
    return { status: base.status || t('status.ready'), statusLevel: 'info' };
  }

  function aiView() {
    const s = settings.ai;
    return {
      provider: s.provider, backend: s.backend, model: s.model,
      detecting: ai.detecting, permission: ai.permission, status: ai.status, selected: ai.selected, error: ai.error,
      testing: ai.testing, test: ai.test, planning: Boolean(ai.planning), last: aiPlanner?.lastPlan ?? null,
      sonara: ai.sonara, setup: ai.setup, openFailed: Boolean(ai.openFailed),
    };
  }

  function detectAi(opts = {}) {
    if (!aiPlanner || ai.detecting) return Promise.resolve({ ok: false, error: t('err.alreadyChecking') });
    detectRun = runDetect(opts).finally(() => { detectRun = null; });
    return detectRun.then((r) => (r.ok ? { ok: true } : { ok: false, error: r.error }));
  }

  /** One detection round; resolves to the planner's reply ({ ok, code, status, selected, sonara }). */
  async function runDetect({ refresh = false } = {}) {
    ai = { ...ai, detecting: true, error: null };
    emitSoon();
    let r;
    try {
      r = await aiPlanner.detect({ refresh });
    } catch (e) {
      r = { ok: false, code: 'error', error: uiErr(e) };
    }
    if (!r || typeof r !== 'object') r = { ok: false, code: 'error', error: t('ai.err.failed') };
    ai = {
      ...ai,
      detecting: false,
      detectedAt: d.now(),
      permission: r.ok ? true : r.code === 'no-permission' ? false : ai.permission,
      status: r.ok ? r.status : r.code === 'no-permission' ? null : ai.status,
      selected: r.ok ? r.selected : null,
      error: r.ok ? null : r.error,
      sonara: r.ok ? r.sonara ?? ai.sonara : ai.sonara,
    };
    emitSoon();
    return r;
  }

  // ------------------------------------------------------------------------------------------------------
  // "Use free AI": permission → detect → select + quick test, or explain the desktop app's one-click setup and
  // re-check every AI_SETUP_POLL_MS while the panel is open (ai/freeAi.js).

  function setSetup(phase) {
    ai = { ...ai, setup: phase };
    emitSoon();
  }

  function stopSetupPoll() {
    if (setupTimer !== null) { d.clearInterval(setupTimer); setupTimer = null; }
  }

  function startSetupPoll() {
    if (setupTimer !== null || disposed) return;
    setupTimer = d.setInterval(() => {
      if (!panelOpen || !isWaiting(ai.setup)) { stopSetupPoll(); return; }
      if (setupRun || ai.detecting || ai.testing) return;
      setupRound({ askPermission: false }).catch(() => {});
    }, AI_SETUP_POLL_MS);
  }

  /** One setup round. askPermission: open the extension page that asks for 127.0.0.1 (only on the click). */
  function setupRound(opts) {
    if (setupRun) return setupRun;
    setupRun = runSetupRound(opts).finally(() => { setupRun = null; });
    return setupRun;
  }

  async function runSetupRound({ askPermission }) {
    if (detectRun) await detectRun.catch(() => {});
    const r = await runDetect({ refresh: true });
    if (disposed || !ai.setup) return ai.setup;
    const phase = phaseAfterDetect(r);
    if (phase !== 'testing') {
      if (phase === 'permission' && askPermission) {
        const o = await aiPlanner.openSetup().catch(() => null);
        ai = { ...ai, openFailed: !o?.ok };
      }
      setSetup(phase);
      if (panelOpen) startSetupPoll();
      return phase;
    }
    // A chat model is there: switch the planner on with it and plan one test set.
    stopSetupPoll();
    const next = clampAi(settingsForSelected(settings.ai, ai.status));
    if (JSON.stringify(next) !== JSON.stringify(settings.ai)) {
      settings = { ...settings, ai: next };
      saveNow();
    }
    setSetup('testing');
    const res = await handlers.testAi({});
    if (disposed || !ai.setup) return ai.setup;
    const done = res?.test?.ok ? 'ready' : 'failed';
    setSetup(done);
    return done;
  }

  function getState() {
    const base = engine?.session ? engine.session.getState() : idleSessionState(settings);
    const st = statusLine(base);
    return {
      ...base,
      ...st,
      decks: { A: deckView('A'), B: deckView('B') },
      liveDeck: base.running ? live : null,
      source: sourceInfo(),
      signedIn: signedIn(),
      sound: settings.sound,
      settings: { mood: settings.mood, text: settings.text, intensity: settings.intensity, source: settings.source },
      panelOpen,
      tab,
      lang: getLang(),
      langPref: settings.ui.lang,
      engine: engineStatus,
      starting,
      library: { ...library },
      ai: aiView(),
      liked: Boolean(liveTrack && likedIds.has(liveTrack.id)),
      taste: tasteView(),
      ahead: aheadView(),
      setlist: { count: setlistCount(), saving: savingSet },
      log: logs.slice(-20),
    };
  }

  // ------------------------------------------------------------------------------------------------------
  // Save this set

  function rawSetlist() {
    try { return engine?.session?.getSetlist?.() ?? null; } catch { return null; }
  }

  function setlistCount() {
    const s = rawSetlist();
    return Array.isArray(s?.tracks) ? s.tracks.length : 0;
  }

  /**
   * What the confirmation shows: { title, count, youtube (distinct videos that go in the playlist), repeats (tracks
   * that played again: one playlist entry), missing (tracks without a video id), text, running }.
   */
  function setlistInfo() {
    const set = normalizeSetlist(rawSetlist());
    const youtube = youtubeVideoIds(set).length;
    const missing = set.tracks.filter((t) => !t.videoId).length;
    return {
      title: localSetTitle(set), count: set.tracks.length, youtube, repeats: set.tracks.length - missing - youtube, missing,
      text: `${localSetTitle(set)}\n\n${toText(set, { header: false })}`, running: Boolean(engine?.session?.running),
    };
  }

  /** The setlist cut to its first `upTo` tracks (what the user confirmed while the set kept playing). */
  function confirmedSetlist(upTo) {
    const raw = rawSetlist();
    if (!Number.isInteger(upTo) || upTo < 0 || !Array.isArray(raw?.tracks) || upTo >= raw.tracks.length) return normalizeSetlist(raw);
    const last = raw.tracks[upTo - 1];
    const next = raw.tracks[upTo];
    // elapsed ends where the next (unconfirmed) track began, so the last confirmed track's length stays right.
    return normalizeSetlist({ ...raw, tracks: raw.tracks.slice(0, upTo), elapsed: last && Number.isFinite(next?.at) ? next.at : raw.elapsed });
  }

  // ------------------------------------------------------------------------------------------------------
  // Commands

  function setPanel(open) {
    panelOpen = Boolean(open);
    ui?.setOpen?.(panelOpen);
    if (panelOpen && !engine) {
      try { ensureEngine(); } catch (e) { engineStatus = 'error'; setNotice(t('notice.decksSetup', { error: uiErr(e) }), 'error'); }
    }
    // Show what local AI is available (cheap: two 1.5 s loopback probes in the background, none without permission).
    if (!panelOpen) {
      stopSetupPoll();
    } else if (isWaiting(ai.setup)) {
      // The free AI setup was waiting (permission, install, 403): check again now and keep checking.
      startSetupPoll();
      if (!setupRun && !ai.detecting && !ai.testing) setupRound({ askPermission: false }).catch(() => {});
    } else if (settings.ai.provider !== 'builtin' && !ai.detecting && d.now() - ai.detectedAt > AI_DETECT_STALE_MS) {
      detectAi({}).catch(() => {});
    }
  }

  function requireTrack() {
    if (!engine?.session?.running || !liveTrack) throw new Error(t('err.nothingPlayingYet'));
    return liveTrack;
  }

  function livePosition() {
    try { return live ? engine.performerRaw.position(live) : 0; } catch { return 0; }
  }

  const handlers = {
    async start({ mood, text } = {}) {
      if (starting) return { ok: false, error: t('err.alreadyStarting') };
      if (engineStatus === 'error') teardownEngine();
      const eng = ensureEngine();
      // Inside the click: ask the decks to unlock audio before anything is awaited.
      let resume = null;
      if (engineStatus === 'ready') {
        try { resume = Promise.resolve(eng.decks.resumeAudio()); } catch (e) { resume = Promise.reject(e); }
      }
      starting = true;
      emitSoon();
      try {
        const moodId = mood ?? settings.mood;
        const vibe = typeof text === 'string' ? text.trim() : moodId === 'custom' ? settings.text : '';
        if (moodId === 'custom' && !vibe) throw new Error(t('err.describeFirstStart'));
        if (!getMood(moodId)) throw new Error(t('err.unknownMood', { mood: moodId }));
        settings = { ...settings, mood: moodId, text: moodId === 'custom' ? vibe : settings.text };
        saveNow();
        await eng.ready;
        if (!resume) resume = Promise.resolve(eng.decks.resumeAudio());
        const audio = await resume.catch((e) => { log('warn', `Audio unlock: ${errText(e)}`); return null; });
        for (const k of ['A', 'B']) if (audio && audio[k] !== undefined) blocked[k] = audio[k] === 'suspended';
        if (blocked.A || blocked.B) setNotice(t('notice.tapDecks'), 'error', 60000, 'tap');
        try { hostGuard?.engage?.(); } catch (e) { log('warn', `Host player: ${errText(e)}`); }
        try { taste.decay?.(); } catch (e) { log('warn', `Taste decay: ${errText(e)}`); }
        const ok = await eng.session.start({ moodId, text: moodId === 'custom' ? vibe : undefined, intensity: settings.intensity });
        if (!ok && eng.session.running) setNotice(t('notice.stillLooking'), 'info');
        return { ok: true, playing: Boolean(ok) };
      } finally {
        starting = false;
        emitSoon();
      }
    },

    async stop() {
      engine?.session?.stop();
      try { hostGuard?.release?.(); } catch (e) { log('warn', `Host player: ${errText(e)}`); }
      try { await taste.flush?.(); } catch { /* best effort */ }
      live = null; liveTrack = null; analysing = null;
      return { ok: true };
    },

    async pause() { engine?.session?.pause(); return { ok: true }; },
    async resume() { engine?.session?.resume(); return { ok: true }; },
    async startStop() { return engine?.session?.running ? handlers.stop() : handlers.start({}); },
    async pauseResume() {
      const s = engine?.session;
      if (!s?.running) return { ok: false, error: t('err.nothingPlaying') };
      if (s.paused) s.resume(); else s.pause();
      return { ok: true };
    },

    async skip() {
      const track = requireTrack();
      if (!feedbackDone.has(track.id)) feedback('skip', track, livePosition());
      feedbackDone.add(track.id);
      // Skip means now: don't wait minutes for a running pre-listen (the next track then plays on its
      // cached analysis or on estimates).
      abortPrelistens();
      const ok = await engine.session.skip();
      if (!ok) setNotice(t('notice.alreadyMixing'), 'info', 3000);
      return { ok: true, skipped: Boolean(ok) };
    },

    async like() {
      const track = requireTrack();
      const already = likedIds.has(track.id);
      // Already liked in SONARA: only a YouTube Music like that has not gone through yet is still worth sending.
      if (already && (!settings.taste.likeOnYtm || ytmLikedIds.has(track.id))) return { ok: true, already: true };
      if (!already) {
        likedIds.add(track.id);
        feedback('like', track, livePosition());
        setNotice(t('notice.moreLike', { title: track.title || t('notice.this') }), 'info', 3000);
      }
      if (settings.taste.likeOnYtm) {
        const note = await likeOnYtm(track);
        if (note) setNotice(t(note.key, { title: track.title || t('notice.this'), error: note.error }), note.error ? 'error' : 'info', 5000);
      }
      return already ? { ok: true, already: true } : { ok: true };
    },

    /** "Never play": this track is never picked again (until Undo / Play again); skips it now. */
    async ban() {
      const track = requireTrack();
      likedIds.delete(track.id);
      // Pressed again while the track is still live (skip refused, or mid-crossfade): no second artist penalty.
      if (tasteEntry(track)?.banned !== true) feedback('ban', track, livePosition());
      feedbackDone.add(track.id);
      lastBanned = trackLabel(track);
      setNotice(t('notice.banned', { title: track.title || t('notice.thisTrack') }), 'info', 4000);
      abortPrelistens();
      const ok = await engine.session.skip();
      return { ok: true, skipped: Boolean(ok) };
    },

    /** Undo "Never play" for `id` (default: the last banned track). */
    async unban({ id } = {}) {
      let target = null;
      if (id === undefined || id === null || id === '') target = lastBanned;
      else if (lastBanned?.id === id) target = lastBanned;
      else target = bannedList(tasteNow() || {}, Infinity).find((b) => b.id === id) || null;
      if (!target) throw new Error(t('err.nothingToUndo'));
      feedback('unban', { videoId: target.id, title: target.title, artist: target.artist });
      if (lastBanned?.id === target.id) lastBanned = null;
      setNotice(t('notice.unbanned', { title: target.title }), 'info', 3000);
      return { ok: true };
    },

    /** { likeOnYtm }: also like songs on YouTube Music when you press Like (off by default). */
    async setTasteOptions({ likeOnYtm } = {}) {
      settings = { ...settings, taste: clampTasteOptions({ ...settings.taste, ...(likeOnYtm !== undefined ? { likeOnYtm: likeOnYtm === true } : {}) }) };
      saveNow();
      return { ok: true };
    },

    async dislike() {
      const track = requireTrack();
      likedIds.delete(track.id);
      // Pressed again while the track is still live (skip refused, or mid-crossfade): no second artist penalty.
      if (tasteEntry(track)?.disliked !== true) feedback('dislike', track, livePosition());
      feedbackDone.add(track.id);
      setNotice(t('notice.lessLike', { title: track.title || t('notice.this') }), 'info', 3000);
      abortPrelistens();
      const ok = await engine.session.skip();
      return { ok: true, skipped: Boolean(ok) };
    },

    async setMood({ mood, text } = {}) {
      const vibe = typeof text === 'string' ? text.trim().slice(0, 300) : '';
      if (mood === 'custom' && !vibe) throw new Error(t('err.describeFirst'));
      if (!getMood(mood)) throw new Error(t('err.unknownMood', { mood }));
      settings = { ...settings, mood, text: mood === 'custom' ? vibe : settings.text };
      saveNow();
      emitSoon();
      if (engine?.session?.running) await engine.session.setMood({ moodId: mood, text: mood === 'custom' ? vibe : undefined });
      return { ok: true };
    },

    async setIntensity({ value } = {}) {
      const v = Number(value);
      if (!finite(v)) throw new Error(t('err.intensityNumber'));
      settings = { ...settings, intensity: Math.min(1, Math.max(0, v)) };
      saveSoon();
      engine?.session?.setIntensity(settings.intensity);
      return { ok: true };
    },

    async setSource({ source } = {}) {
      if (!source || typeof source !== 'object') throw new Error(t('err.noSource'));
      let wanted = { ...settings.source, ...source };
      if (wanted.kind === 'link' && source.link && !source.playlistId) {
        const res = sourceFromLink(source.link, d.parseSourceUrl, settings.source);
        if (res.error) throw new Error(res.error);
        wanted = res.source;
      }
      if ((wanted.kind === 'playlist' || wanted.kind === 'liked') && !signedIn()) {
        throw new Error(t('err.signInSources'));
      }
      const next = clampSource(wanted);
      if (next.kind !== wanted.kind) {
        throw new Error(wanted.kind === 'playlist' ? t('err.choosePlaylist')
          : wanted.kind === 'link' ? t('err.pasteLink') : wanted.kind === 'artists' ? t('err.addArtist') : t('err.sourceUnavailable'));
      }
      const changed = JSON.stringify(next) !== JSON.stringify(settings.source);
      settings = { ...settings, source: next };
      saveNow();
      if (!changed) return { ok: true, changed: false };
      try { taste.setSeeds?.({ artists: next.artists, playlists: next.playlistId ? [next.playlistId] : [] }); } catch (e) { log('warn', `Seeds: ${errText(e)}`); }
      sourceGen++;
      emitSoon();
      if (engine) {
        try {
          await engine.catalogRaw.refreshSource?.();
        } catch (e) {
          log('warn', `Source: ${errText(e)}`);
          setNotice(t('notice.sourceFailed', { error: uiErr(e) }), 'error');
          return { ok: false, error: uiErr(e) };
        }
        const s = engine.session;
        if (s.running) {
          setNotice(t('notice.switchingSource'), 'info', 5000);
          await s.setMood({ moodId: s.moodId, text: s.text });
        }
      }
      return { ok: true, changed: true };
    },

    async loadLibrary({ force = false } = {}) {
      if (!signedIn()) {
        library = { ...library, error: t('err.signInPlaylists'), loading: false };
        return { ok: false, error: library.error };
      }
      if (library.loading || (library.loaded && !force)) return { ok: true };
      library = { ...library, loading: true, error: null };
      emitSoon();
      try {
        const items = await api.libraryPlaylists();
        library = { items: Array.isArray(items) ? items.filter((p) => p && p.id) : [], loading: false, error: null, loaded: true };
        return { ok: true };
      } catch (e) {
        const error = e?.code === 'AUTH' ? t('err.signInPlaylists') : t('err.playlistsFailed', { error: uiErr(e) });
        library = { ...library, loading: false, error, loaded: false };
        return { ok: false, error };
      }
    },

    async setEq({ bass, mid, treble } = {}) {
      const eq = { ...settings.sound.eq };
      for (const [k, v] of Object.entries({ bass, mid, treble })) if (finite(Number(v)) && v !== undefined && v !== null) eq[k] = Number(v);
      return updateSound({ ...settings.sound, eq });
    },

    async setBassBoost({ enabled, amount } = {}) {
      const bb = { ...settings.sound.bassBoost };
      if (enabled !== undefined) bb.enabled = Boolean(enabled);
      if (finite(Number(amount)) && amount !== null && amount !== undefined) bb.amount = Number(amount);
      return updateSound({ ...settings.sound, bassBoost: bb });
    },

    async setFx({ name, enabled, amount } = {}) {
      if (!FX_NAMES.includes(name)) throw new Error(t('err.unknownEffect', { name }));
      const cur = { ...settings.sound.fx[name] };
      if (enabled !== undefined) cur.enabled = Boolean(enabled);
      if (finite(Number(amount)) && amount !== null && amount !== undefined) cur.amount = Number(amount);
      return updateSound({ ...settings.sound, fx: { ...settings.sound.fx, [name]: cur } });
    },

    async setVolume({ value } = {}) {
      const v = Number(value);
      if (!finite(v)) throw new Error(t('err.volumeNumber'));
      settings = { ...settings, sound: clampSound({ ...settings.sound, volume: Math.min(1, Math.max(0, v)) }) };
      saveSoon();
      try { engine?.performerRaw?.setVolume?.(settings.sound.volume); } catch (e) { log('warn', `Volume: ${errText(e)}`); }
      return { ok: true };
    },

    /** AI planner choices: { provider?, backend?, model? } (model null = automatic pick). */
    async setAi(patch = {}) {
      const next = clampAi({ ...settings.ai, ...patch });
      for (const k of ['provider', 'backend']) {
        if (patch[k] !== undefined && next[k] !== patch[k]) throw new Error(`Unknown AI ${k} "${patch[k]}"`);
      }
      settings = { ...settings, ai: next };
      saveNow();
      if (next.provider === 'builtin' && ai.setup) { stopSetupPoll(); setSetup(null); }
      if (next.provider !== 'builtin' && !ai.detectedAt) detectAi({}).catch(() => {});
      return { ok: true };
    },

    async detectAi() { return detectAi({ refresh: true }); },

    async testAi({ text } = {}) {
      if (ai.testing) return { ok: false, error: t('err.testRunning') };
      ai = { ...ai, testing: true, test: null };
      emitSoon();
      try {
        const r = await aiPlanner.test(typeof text === 'string' ? text : '');
        ai = { ...ai, test: r.ok
          ? { ok: true, label: r.spec.label, segments: r.spec.segments.length, backend: r.backend, model: r.model, ms: r.ms }
          : { ok: false, code: r.code, error: r.error, backend: r.backend, model: r.model, ms: r.ms } };
        if (r.code === 'no-permission') ai = { ...ai, permission: false };
        else if (r.ok) ai = { ...ai, permission: true };
        return { ok: true, test: ai.test };
      } finally {
        ai = { ...ai, testing: false };
        emitSoon();
      }
    },

    /**
     * "Use free AI" (one button): asks for the 127.0.0.1 permission when needed (opens the extension page with
     * "Allow free AI"), detects Ollama / LM Studio, selects the model and runs a quick test; otherwise explains the
     * desktop app's one-click setup and re-checks every few seconds while the panel is open.
     * → { ok: true, phase }
     */
    async useFreeAi() {
      if (!aiPlanner) return { ok: false, error: t('ai.err.noReply') };
      if (setupRun) return { ok: true, phase: ai.setup };
      if (settings.ai.provider === 'builtin') {
        settings = { ...settings, ai: clampAi({ ...settings.ai, provider: 'auto' }) };
        saveNow();
      }
      ai = { ...ai, test: null, error: null, openFailed: false };
      setSetup('checking');
      const phase = await setupRound({ askPermission: true });
      return { ok: true, phase };
    },

    /** Opens the extension page where the user allows SONARA to reach 127.0.0.1 / localhost. */
    async openAiSetup() {
      const r = await aiPlanner.openSetup();
      if (!r?.ok) throw new Error(t('err.openSetup'));
      return { ok: true };
    },

    /** The played tracklist (text + what a saved playlist would hold), for Copy and the save confirmation. */
    async setlistInfo() {
      return { ok: true, ...setlistInfo() };
    },

    /**
     * "Save set to YouTube Music": creates a PRIVATE playlist in the signed-in user's library. Only on an explicit,
     * confirmed click: the panel shows the name and track count first and passes confirmed: true. `upTo` = the
     * track count the user saw (setlistInfo().count): tracks that started playing after that are not added.
     */
    async saveSetToYtm({ title, confirmed, upTo } = {}) {
      if (confirmed !== true) throw new Error(t('err.confirmFirst'));
      if (savingSet) return { ok: false, error: t('err.alreadySaving') };
      if (!signedIn()) throw new Error(t('err.signInSave'));
      const set = confirmedSetlist(upTo);
      const videoIds = youtubeVideoIds(set);
      if (!videoIds.length) throw new Error(t('err.nothingToSave'));
      const name = (typeof title === 'string' && title.trim() ? title.trim() : localSetTitle(set)).slice(0, YTM_TITLE_MAX);
      savingSet = true;
      emitSoon();
      try {
        const r = await api.createPlaylist({ title: name, description: ytmDescription(set), videoIds });
        setNotice(r.failed
          ? t('notice.savedPartial', { title: name, added: r.added, total: videoIds.length })
          : t('notice.saved', { title: name, count: r.added }), r.failed ? 'error' : 'info', 8000);
        return { ok: true, playlistId: r.playlistId, url: r.url, added: r.added, failed: r.failed, title: name };
      } finally {
        savingSet = false;
        emitSoon();
      }
    },

    async togglePanel() { setPanel(!panelOpen); return { ok: true }; },
    async openPanel() { setPanel(true); return { ok: true }; },
    async closePanel() { setPanel(false); return { ok: true }; },

    async setTab({ tab: t } = {}) {
      if (!TABS.includes(t)) throw new Error(tx('err.unknownTab', { tab: t }));
      tab = t;
      saveSoon();
      if (t === 'music' && signedIn() && !library.loaded && !library.loading) handlers.loadLibrary({}).then(() => emitSoon(), () => {});
      return { ok: true };
    },

    /** Panel language: 'en' | 'hu', or 'auto' to follow the browser language again. Remembered in the settings. */
    async setLang({ lang } = {}) {
      if (!LANG_PREFS.includes(lang)) throw new Error(t('err.unknownLang', { lang: String(lang) }));
      settings = { ...settings, ui: { ...settings.ui, lang } };
      saveNow();
      applyLang();
      return { ok: true, lang: getLang() };
    },

    async resetTaste() {
      try { await taste.flush?.(); } catch { /* best effort */ }
      if (typeof tasteInner?.reset === 'function') {
        await tasteInner.reset();
      } else {
        await storage.remove?.([TASTE_KEY]);
        tasteInner = d.createTasteStore({ storage });
      }
      likedIds.clear();
      lastBanned = null;
      setNotice(t('notice.forgot'), 'info', 4000);
      return { ok: true };
    },
  };

  /** The saved language preference, or the browser language for 'auto' (only this page's navigator). */
  function applyLang() {
    let nav = null;
    try { nav = win?.navigator ?? null; } catch { nav = null; }
    setLang(resolveLang(settings?.ui?.lang, nav));
  }

  function updateSound(next) {
    settings = { ...settings, sound: clampSound(next) };
    saveSoon();
    applySound();
    return { ok: true };
  }

  async function dispatch(cmd, args = {}) {
    const fn = Object.prototype.hasOwnProperty.call(handlers, cmd) ? handlers[cmd] : null;
    if (!fn) return { ok: false, error: `Unknown command "${cmd}"` };
    if (!inited) return { ok: false, error: t('err.stillLoading') };
    try {
      const r = await fn(args && typeof args === 'object' ? args : {});
      emitSoon();
      return r || { ok: true };
    } catch (e) {
      if (e?.code || e?.i18nKey) log('warn', `${cmd}: ${errText(e)}`);
      setNotice(uiErr(e), 'error');
      return { ok: false, error: uiErr(e) };
    }
  }

  // ------------------------------------------------------------------------------------------------------
  // Init

  function onWindowMessage(e) {
    // The storage bridge (ISOLATED world, same window) forwards the toolbar click as evt 'toggle-panel'.
    if (e.source !== win) return;
    const m = e.data;
    if (!m || m.sonara !== 1 || m.kind !== 'evt' || m.type !== 'toggle-panel') return;
    dispatch('togglePanel', {});
  }

  function onPageHide() {
    try { taste.flush?.(); } catch { /* best effort */ }
    saveNow();
  }

  async function init() {
    if (inited) return;
    const missing = REQUIRED.filter((k) => typeof d[k] !== 'function');
    if (missing.length) throw new Error(`SONARA: missing dependencies: ${missing.join(', ')}`);

    storage = d.createStorageClient({ win });
    try {
      const info = await storage.ready();
      // The analyzer frame is loaded from this URL and receives recorded audio: only the extension's own origin.
      extBase = isExtensionBase(info?.extBase) ? info.extBase : null;
    } catch (e) {
      log('warn', `Storage bridge unavailable (${errText(e)}): settings won't be remembered`);
      storage = memoryStorage();
    }
    settings = loadSettings(storage);
    tab = settings.ui.tab;
    applyLang();
    const llmRequest = (msg, opts) => (typeof storage.llm === 'function'
      ? storage.llm(msg, opts)
      : Promise.resolve({ ok: false, code: 'no-bridge', error: 'The extension bridge is not connected' }));
    aiPlanner = (d.createLocalPlanner || createLocalPlanner)({
      request: llmRequest,
      getSettings: () => settings.ai,
      log,
      now: d.now,
      onStatus: (text) => { ai = { ...ai, planning: text || null }; emitSoon(); },
    });
    secret = d.makeSecret();

    const innertube = d.createInnertube({ win });
    api = d.createYtmApi({ innertube, log });
    tasteInner = d.createTasteStore({ storage });
    cache = d.createAnalysisCache({ storage });
    hostGuard = d.createHostGuard({ doc, onStatus: (m) => setNotice(m === HOST_BLOCKED_STATUS ? t('notice.hostBlocked') : m, 'info') });

    ui = d.mountUi({ doc, win, dispatch, parseSourceUrl: d.parseSourceUrl, clipboard: win?.navigator?.clipboard ?? null });
    if (typeof storage.on === 'function') {
      // The storage client validates the bridge secret on every forwarded event.
      offToggle = storage.on('toggle-panel', () => dispatch('togglePanel', {}));
    } else {
      win.addEventListener?.('message', onWindowMessage);
    }
    win.addEventListener?.('pagehide', onPageHide);
    inited = true;
    emitNow();
  }

  function dispose() {
    disposed = true;
    stopSetupPoll();
    teardownEngine();
    if (emitTimer !== null) d.clearTimeout(emitTimer);
    if (saveTimer !== null) saveNow();
    win.removeEventListener?.('message', onWindowMessage);
    try { offToggle?.(); } catch { /* ignore */ }
    win.removeEventListener?.('pagehide', onPageHide);
    try { ui?.destroy?.(); } catch { /* ignore */ }
    listeners.clear();
  }

  return {
    init,
    dispatch,
    getState: () => (settings ? getState() : null),
    on,
    dispose,
    /** For tests and debugging: the internals (never exposed on window). */
    _internals: () => ({ engine, settings, storage, deckTracks, live, liveTrack, sourceGen, tick, ensureEngine }),
  };
}
