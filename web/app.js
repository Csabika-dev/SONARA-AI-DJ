// SONARA desktop host: boots the real modules (audio engine, catalogs, performers, DJ session), connects to the
// server as the host, and wires the views to the controller. All command logic lives in controller.js.

import { createController } from './controller.js';
import { h, toast } from './ui/dom.js';
import { analysisStatus, hexToRgbTriplet } from './ui/format.js';
import { createStartView, moodTint } from './ui/startView.js';
import { createRadioPanel } from './ui/radioPanel.js'; // YouTube Music radio
import { aiPlannerName, aiTone, createViewTabs, engineTone } from './ui/shellNav.js';
import { createLiveView } from './ui/liveView.js';
import { createRemixView } from './ui/remixView.js'; // Remix Studio (docs/REMIX.md)
import { mountLastSetOnStart } from './ui/saveSetDialog.js'; // save-set hook
import { createSoundDrawer } from './ui/soundDrawer.js';
import { createSettingsPanel } from './ui/settingsPanel.js';
import { createCaptureSetupPanel } from './ui/captureSetupPanel.js';
import { createOutputManager } from './output.js';
import { createCaptureSetup } from './captureSetup.js';
import { createDeckDoctor } from './deckDoctor.js';
import { browserOffNvidia, webglRenderer } from './browserGpu.js';
import { createHostSocket } from './hostSocket.js';
import { createAnalysisTracker } from './analysisTracker.js';
import { setArtworkResolver } from './ui/artwork.js';
import { journeyClockOffset } from './ui/journeyCurve.js';
import { createTasteStore } from '../src/engine/taste.js'; // taste hook
import { createTasteSaver } from './tasteSave.js'; // taste hook
import { createOnboarding, mountWelcomeButton } from './ui/onboarding.js'; // onboarding hook
import { L, applyDocumentLabels, initLanguage, lm, onLanguageChange, t, tFor } from './i18n/index.js'; // i18n
import { createLanguageSwitch } from './ui/languageSwitch.js'; // i18n
import { createYouTubeDock } from './ui/ytDock.js';
import { createGlassSwitch, initGlass } from './ui/glass.js'; // liquid glass: Full / Lite / Off, nav glider, lens
import { createPerformance, createPerformanceSwitch } from './ui/performance.js'; // Auto / High / Balanced / Low
import { checkLastVersion, createUpdatePanel, createUpdateWatcher, mountUpdateNotice } from './ui/updatePanel.js'; // updates

const TICK_MS = 250;
const LIBRARY_POLL_MS = 60_000;
const AI_POLL_MS = 60_000; // header AI chip: /api/health is cached server-side (STATUS_TTL_MS)
const SOURCE_KEY = 'sonara.source';
const LAST_SET_KEY = 'sonara.lastSet'; // { source, moodId, text, label, at }: offered as "Resume" after a restart
const RESUME_MAX_AGE_MS = 12 * 3600_000;
const SOURCES = ['local', 'youtube', 'youtube-capture'];
const CAPTURE = 'youtube-capture';
// Above the server's overall plan budget (server/ai.js PLAN_BUDGET_MS = 140 s: local model ≤ 120 s, then Claude only
// in the time left). Giving up aborts the request, which cancels the server's work; the built-in planner takes over.
const PLAN_TIMEOUT_MS = 150_000;

// ---------------------------------------------------------------- small infrastructure

/** localStorage as the { get, set } storage the session and controller expect (JSON values). */
const storage = {
  get(key) {
    try { const raw = localStorage.getItem(key); return raw === null ? null : JSON.parse(raw); } catch { return null; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full or disabled */ }
  },
};

async function fetchJson(path, init) {
  const res = await fetch(path, init);
  if (!res.ok) throw new Error(`${path} answered ${res.status}`);
  return res.json();
}

const fetchHostInfo = () => fetchJson('/api/host-token', { cache: 'no-store' });

// i18n: the remembered language, else the browser's (hu* -> Hungarian). Runs before anything is shown.
initLanguage({ storage, document });
applyDocumentLabels(document);
// Liquid glass (web/ui/glass.js): the remembered Full / Lite / Off, set before the page shows.
const glass = initGlass({ doc: document, win: window, storage });

function showBootError(title, detail) {
  const boot = document.getElementById('boot');
  boot.replaceChildren(h('div.boot-card', { role: 'alert' }, h('div.wordmark', {}, 'SONARA'), h('h1', {}, title), h('p', {}, detail)));
  boot.hidden = false;
}

// ---------------------------------------------------------------- boot

async function boot() {
  let hostInfo;
  try {
    hostInfo = await fetchHostInfo();
  } catch {
    showBootError(t('boot.wrongComputer'), t('boot.wrongComputerDetail'));
    return;
  }

  let mods;
  try {
    mods = await loadModules();
  } catch (err) {
    showBootError(t('boot.loadFailed'), t('boot.loadFailedDetail', { error: err.message }));
    return;
  }

  // An api object whose token follows server restarts (performers keep a reference to it).
  let token = hostInfo.token;
  let apiImpl = mods.createApi({ token });
  const api = {
    get: (p) => apiImpl.get(p),
    put: (p, b) => apiImpl.put(p, b),
    post: (p, b) => apiImpl.post(p, b),
    raw: (p, opts) => apiImpl.raw(p, opts),
    url: (p) => apiImpl.url(p),
    withToken: (p) => apiImpl.withToken(p),
    get token() { return token; },
    get base() { return apiImpl.base; },
  };
  const refreshToken = async () => {
    const info = await fetchHostInfo();
    if (info.token !== token) { token = info.token; apiImpl = mods.createApi({ token }); }
    return token;
  };
  // DJState carries bare /api/artwork/<id> paths (it is broadcast to phones, so it must not hold the host token):
  // this page adds its current token only where an <img> loads the cover.
  setArtworkResolver((src) => (src.startsWith('/api/') ? api.withToken(src) : src));

  const engine = mods.createAudioEngine();
  // Performance tier (web/ui/performance.js): this computer's hardware profile from the server, or the user's choice.
  const perf = createPerformance({ storage, glass, fetchSystem: () => api.get('/api/system') });
  perf.load();
  const analyzer = mods.createAnalyzer({ api, backgroundGapMs: () => perf.settings().analysisGapMs });
  // AI calls can take a while (a local model may load from disk first): they get a longer, still bounded timeout.
  // A timeout or any error returns null, and the session uses its built-in planner.
  const postSlow = async (path, body, timeout) => {
    const res = await api.raw(path, { method: 'POST', body: JSON.stringify(body), timeout, headers: { 'Content-Type': 'application/json' } });
    return res.json();
  };
  const planner = {
    async planJourney({ moodId, text }) {
      try { return (await postSlow('/api/plan', { moodId, text }, PLAN_TIMEOUT_MS))?.spec ?? null; } catch { return null; }
    },
  };

  // Providers log as log(level, message); session 'log' events carry { level, message }. Accept both.
  const log = (a, b) => {
    const { level = 'info', message = '' } = typeof a === 'object' && a ? a : { level: a, message: b };
    (level === 'error' ? console.error : level === 'warn' ? console.warn : console.info)(`[sonara] ${message}`);
  };

  // ---- audio output (Settings → Audio output): remembered in sonara.output, re-applied now and on every start
  const output = createOutputManager({ engine, mediaDevices: navigator.mediaDevices || null, storage });
  let lastOutputNotice = null;
  output.subscribe(() => {
    if (output.notice && output.notice !== lastOutputNotice) toast(output.notice, { error: true });
    lastOutputNotice = output.notice;
  });
  output.watch();
  output.restore().catch((err) => console.warn('[sonara] output restore', err));

  // ---- YouTube Music (full mixing): the SONARA Capture bridge + setup checklist
  let bridge = null;
  if (mods.capture.createCaptureBridge) {
    try { bridge = mods.capture.createCaptureBridge({ window }); } catch (err) { console.warn('[sonara] capture bridge', err); }
  }
  const captureMissing = !mods.capture.createCapturePerformer || !mods.capture.createCaptureCatalog
    ? `YouTube Music (full mixing) is not available in this build: ${mods.capture.error || 'the capture player modules are missing'}.`
    : null;

  const sources = {
    local: {
      catalog: mods.createLocalCatalog({ api, analyzer, log }),
      performer: mods.createLocalPerformer({ engine, api, log }),
    },
    youtube: null, // created on first use: it loads the YouTube IFrame API
    [CAPTURE]: null, // created on first use
  };
  const ensureSource = (id) => {
    if (id === 'youtube' && !sources.youtube) {
      sources.youtube = {
        catalog: mods.createYouTubeCatalog({ api, log }),
        performer: mods.createYouTubePerformer({ container: document.getElementById('yt-players'), log }),
      };
    }
    if (id === CAPTURE && !sources[CAPTURE]) {
      if (captureMissing) throw new Error(captureMissing);
      if (!bridge) throw new Error('the SONARA Capture bridge could not start in this browser');
      const performer = mods.capture.createCapturePerformer({ engine, bridge, log });
      const catalog = mods.capture.createCaptureCatalog({
        api, bridge, engine, performer, log, youtube: mods.createYouTubeCatalog({ api, log }),
      });
      sources[CAPTURE] = { catalog, performer };
      // The performer re-captures a deck by itself after a lost stream: keep the checklist in step with it.
      performer.onStatus?.((s) => {
        setup.syncConnected(s?.connected);
        if (s?.message && controller?.getState().running) errorToast(s.message);
      });
    }
    return sources[id];
  };

  /** Captures a deck tab and attaches its audio to the engine deck (the capture performer owns the streams). */
  async function connectCaptureDeck(deck) {
    const performer = ensureSource(CAPTURE).performer;
    await performer.ensureStream(deck);
    setup.syncConnected(performer.status?.().connected);
  }
  const setup = createCaptureSetup({ bridge, connectDeck: connectCaptureDeck });
  const captureBlock = () => captureMissing || setup.blockingReason();
  // Session errors surface as toasts, but the same message at most once every 15 s (tick errors can repeat).
  const recentErrors = new Map();
  const errorToast = (message) => {
    const now = Date.now();
    if (now - (recentErrors.get(message) || 0) < 15_000) return;
    recentErrors.set(message, now);
    toast(message, { error: true });
  };
  // Remix Studio phase 5: one director for every session. It prepares remixes of upcoming tracks (auto level) and
  // lets the session play READY ones instead of the original; it never delays a deck load. Host-only routes.
  const remixServices = {
    getSettings: () => api.get('/api/remix/settings'),
    saveSettings: (patch) => api.post('/api/remix/settings', patch),
    runtime: () => api.get('/api/remix/runtime'),
    jobs: () => api.get('/api/remix/jobs'),
    createRemix: (body) => api.post('/api/remix', body),
    readyAssets: () => sources.local.catalog.remixes?.() ?? [],
    invalidate: () => sources.local.catalog.invalidate?.(),
  };
  let remixDirector = null;
  try {
    remixDirector = mods.createRemixDirector({ services: remixServices, advisor: mods.remixAdvisor, log });
  } catch (err) {
    console.warn('[sonara] remix director', err);
  }
  const createSession = (id) => {
    const { catalog, performer } = ensureSource(id);
    // The session's prepare() calls are observed for the Up-next "listening ahead" indicator (DJState.next).
    const session = new mods.DJSession({ catalog: analysisTracker.wrapCatalog(catalog), performer, planner, storage, rng: Math.random, log, remix: remixDirector });
    session.on('log', (e) => { if (e?.level === 'error') errorToast(e.message); }); // console logging via `log`
    return session;
  };

  const analysisTracker = createAnalysisTracker();
  const saved = storage.get(SOURCE_KEY);
  let source = SOURCES.includes(saved) ? saved : 'local';
  let firstSession;
  try {
    firstSession = createSession(source);
  } catch (err) {
    console.warn(`[sonara] ${source} unavailable, using your music`, err);
    source = 'local';
    firstSession = createSession(source);
  }
  const socket = createHostSocket({
    getToken: refreshToken,
    onMessage: (msg) => {
      // The server pushes a new pairing code when it rotates (server/hub.js notifyPairingCode).
      if (msg && msg.type === 'pairingCode') {
        try { settings.setPairingCode(msg.pairingCode); } catch { /* panel not built yet: it fetches the code when opened */ }
        try { welcome.setPairingCode(msg.pairingCode); } catch { /* onboarding hook: guide not built yet */ }
        return;
      }
      controller.handleMessage(msg);
    },
    onStatus: (s) => setLinkStatus(s),
  });
  // Taste learning (Like / Dislike / Ban + skips): kept in data/taste.json through the host-only /api/taste routes.
  const taste = createTasteStore({ load: () => api.get('/api/taste'), save: createTasteSaver({ api }), log }); // taste hook
  // Unsaved changes go out when the page is hidden (fires early enough for a request) and again on pagehide; both
  // start the request synchronously and use keepalive when the document fits (web/tasteSave.js). // taste hook
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') taste.flushNow(); });
  window.addEventListener('pagehide', () => { taste.flushNow(); }); // taste hook
  const controller = createController({
    session: firstSession, engine, storage, socket, profiles: mods.profiles, output, analysis: analysisTracker, taste,
    // start/setMood are acked before a slow boot finishes: a later failure is shown here.
    onError: (message) => errorToast(message),
    // Phones can press START too: refuse with the same plain reason the Start view shows.
    startGuard: () => (source === CAPTURE ? captureBlock() : null),
    // Remix Studio commands (remix.create / remix.enqueue / remix.setAuto) and DJState.remix.
    remix: { director: remixDirector, create: remixServices.createRemix, invalidate: remixServices.invalidate },
    // MCP set_source / start_set { source }: switch the source while stopped.
    sourceControl: { get: () => source, set: (id) => setSource(id) },
    // radio.search: seed songs for YouTube Music radio, from this computer's keyless search.
    youtube: { search: (q, limit) => api.get(`/api/yt/search?q=${encodeURIComponent(q)}&limit=${limit}`) },
  });

  /** Switches the music source while stopped. `persist: false` (automatic fallback) keeps the saved choice. */
  async function setSource(next, { persist = true } = {}) {
    if (!SOURCES.includes(next)) return false;
    if (next === source) return true;
    if (controller.getState().running) { toast(t('app.stopToSwitch'), { error: true }); return false; }
    try {
      controller.attachSession(createSession(next));
      source = next;
      if (persist) storage.set(SOURCE_KEY, source);
      document.body.classList.toggle('yt-mode', source === 'youtube');
      if (source === 'local') library.start(); else library.stop();
      if (source === CAPTURE) setup.activate(); else setup.deactivate();
      start?.refresh?.();
      return true;
    } catch (err) {
      toast(t('app.switchFailed', { error: lm(err.message) }), { error: true });
      return false;
    }
  }

  /** Starts the remembered vibe on the current source; a capture source that isn't ready falls back to plain YouTube. */
  async function startVibe({ moodId, text }) {
    if (source === CAPTURE && captureBlock()) {
      if (await setSource('youtube', { persist: false })) toast(t('doctor.fallback'));
    }
    const args = moodId === 'custom' ? { mood: 'custom', text } : moodId ? { mood: moodId } : {};
    const r = await controller.dispatch('start', args);
    if (!r?.ok) toast(lm(r?.error || ''), { error: true });
    return r;
  }

  // ---- self-repair of the YouTube Music (full mixing) decks: web/deckDoctor.js
  const doctor = createDeckDoctor({
    repair: async ({ hard }) => {
      if (typeof bridge?.repairDecks !== 'function') throw new Error('no bridge');
      const res = await bridge.repairDecks({ hard });
      console.info('[sonara] deck repair', res);
      await setup.refresh();
    },
    fallback: async () => {
      const { moodId, text } = controller.prefs;
      await controller.dispatch('stop');
      if (await setSource('youtube', { persist: false })) await startVibe({ moodId, text });
    },
    notify: (key) => toast(t(`doctor.${key}`), { error: key !== 'fixed' }),
  });

  // ---- "Resume" after a restart: the running set is remembered until it is stopped
  let lastRunning = false;
  let lastSetSavedAt = 0;
  let volumeHinted = false;
  function rememberSet(st) {
    const now = Date.now();
    if (st.running && !lastRunning && Number.isFinite(st.volume) && st.volume < 0.25 && !volumeHinted) {
      volumeHinted = true;
      toast(t('volume.low', { percent: Math.round(st.volume * 100) }), {
        action: { label: t('volume.raise'), onClick: () => controller.dispatch('setVolume', { value: 0.6 }) },
      });
    }
    if (st.running && (!lastRunning || now - lastSetSavedAt > 60_000)) {
      const p = controller.prefs;
      storage.set(LAST_SET_KEY, { source: storage.get(SOURCE_KEY) || source, moodId: p.moodId, text: p.text || '', label: st.mood?.label || '', at: now });
      lastSetSavedAt = now;
    } else if (!st.running && lastRunning && !doctorBusy()) {
      storage.set(LAST_SET_KEY, null);
    }
    lastRunning = st.running;
  }
  const doctorBusy = () => doctor.stage >= 3;
  function offerResume() {
    const last = storage.get(LAST_SET_KEY);
    if (!last || typeof last !== 'object' || controller.getState().running) return;
    if (!(Date.now() - Number(last.at) < RESUME_MAX_AGE_MS) || !last.moodId) return;
    toast(t('resume.offer', { label: last.label || last.text || last.moodId }), {
      action: {
        label: t('resume.button'),
        onClick: async () => {
          if (controller.getState().running) return; // a set started meanwhile: keep it
          if (last.source && last.source !== source) await setSource(last.source);
          await startVibe({ moodId: last.moodId, text: last.text });
        },
      },
    });
  }

  const library = createLibraryWatcher({
    api, analyzer, controller, isAnalysed: mods.isAnalysed, isActive: () => source === 'local',
    // Analyse tracks that fit the selected mood first, so a new library is useful within minutes.
    prioritize: (t) => {
      const genres = mods.getMood(controller.prefs.moodId)?.genres || [];
      return (t.genres || []).filter((g) => genres.includes(g)).length;
    },
    onReloaded: () => sources.local.catalog.invalidate?.(),
  });

  // ---- journey for the curve: the session's own journey when it exposes it, else the same deterministic plan
  const journeyCache = new Map();
  function journeyFor(state) {
    const own = controller.session?.journey;
    if (own && Array.isArray(own.segments)) {
      // The journey clock differs from the session clock: a restored session continues its journey (ahead), and a
      // mid-set mood change restarts the new journey at minute 0 (behind).
      const journeyMin = controller.session.getState?.().journey?.elapsedMin;
      return { journey: own, targetAt: mods.journey.targetAt, offsetMin: journeyClockOffset(journeyMin, state.session.elapsed) };
    }
    if (!state.mood.id) return null;
    const key = `${state.mood.id}|${state.mood.text || ''}`;
    if (!journeyCache.has(key)) {
      let j = null;
      try {
        j = state.mood.id === 'custom'
          ? mods.journey.journeyFromSpec(mods.journey.parseMoodText(state.mood.text || ''), { moodId: 'custom', text: state.mood.text })
          : mods.journey.journeyFromMood(state.mood.id);
      } catch { j = null; }
      journeyCache.set(key, j);
    }
    const journey = journeyCache.get(key);
    return journey ? { journey, targetAt: mods.journey.targetAt } : null;
  }

  // ---- views
  const moodById = new Map(mods.MOODS.map((m) => [m.id, m]));
  // Mood colours are pulled into the violet family (no pink / red / orange light anywhere): web/ui/startView.js moodTint.
  const moodColor = (id) => moodTint(moodById.get(id)?.color || '#8b5cf6');
  const capturePanel = createCaptureSetupPanel({ setup });
  const start = createStartView({
    controller, moods: mods.MOODS, getSource: () => source, setSource, capturePanel,
    radioPanel: createRadioPanel({ controller, getSource: () => source, setSource }),
    getStartBlock: () => (source === CAPTURE ? captureBlock() : null),
    journeyOf: (id) => mods.journey.journeyFromMood(id),
    onShowLive: () => showView('live'),
  });
  let lastSetupError = null;
  setup.subscribe((s) => {
    capturePanel.update(s);
    start.refresh();
    // While a set runs the panel is hidden: surface deck problems (deck lost, ads are handled by the DJ) as toasts.
    const msg = s.error?.message || null;
    if (msg && msg !== lastSetupError && controller.getState().running) toast(msg, { error: true });
    lastSetupError = msg;
  });
  capturePanel.update(setup.state);
  // The YouTube players' dock: minimise / move it; the page keeps room for it so it never covers the views.
  let ytDock = null;
  try {
    ytDock = createYouTubeDock({ dock: document.getElementById('yt-dock'), players: document.getElementById('yt-players') });
  } catch (err) { console.warn('[sonara] YouTube dock', err); }
  const live = createLiveView({ controller, moodColor, journeyFor, onChangeMood: () => showView('start'), api });
  const sound = createSoundDrawer({ controller, bands: mods.profiles.GRAPHIC_BANDS, onClose: () => { syncSoundExpanded(); soundBtn.focus(); } });
  let remixOff = false; // Remix Studio switched off in the config: /api/remix answers 404 (set below)
  // Updates (web/ui/updatePanel.js): GitHub releases, installed by the server; the page reloads after its restart.
  const fetchHealth = () => fetchJson('/api/health', { cache: 'no-store' });
  const updates = createUpdateWatcher({ api, fetchHealth });
  const settings = createSettingsPanel({
    languageSwitch: createLanguageSwitch({ storage }).el, // i18n
    appearanceSwitch: createGlassSwitch(glass).el, // liquid glass
    performanceSwitch: createPerformanceSwitch(perf).el, // hardware tier
    updateSection: createUpdatePanel(updates).el, // updates
    services: {
      openSound: () => { if (!sound.isOpen()) sound.open(); syncSoundExpanded(); },
      openRemix: () => { if (remixOff) return; showView('remix'); tabRemix?.focus?.(); },
      remixAvailable: () => !remixOff,
      health: () => fetchJson('/api/health', { cache: 'no-store' }),
      hostInfo: fetchHostInfo,
      setMusicDir: async (path) => { await api.post('/api/library/path', { path }); await library.reload(); },
      regeneratePairing: () => api.post('/api/pairing/regenerate', {}),
      forgetPhones: () => api.post('/api/tokens/revoke-all', {}),
      libraryProgress: () => library.progress(),
      output,
      setOutput: (deviceId) => controller.dispatch('setOutput', { deviceId }),
      aiStatus: (refresh) => api.get(refresh ? '/api/ai?refresh=1' : '/api/ai'),
      aiGpu: () => api.get('/api/ai/gpu'),
      restartOllama: () => postSlow('/api/ai/ollama/restart', {}, 200_000), // quit wait + start wait (90 s each)
      setAiSettings: (patch) => api.post('/api/ai/settings', patch),
      testAi: (text) => postSlow('/api/ai/test', text ? { text } : {}, PLAN_TIMEOUT_MS),
    },
  });

  // Remix Studio (docs/REMIX.md): host-only routes; the view polls only while its tab is open.
  const remix = createRemixView({
    controller,
    services: {
      runtime: () => api.get('/api/remix/runtime'),
      setup: () => api.post('/api/remix/runtime/setup', {}),
      cancelSetup: () => api.post('/api/remix/runtime/cancel', {}),
      jobs: () => api.get('/api/remix/jobs'),
      create: (body) => api.post('/api/remix', body),
      // Mashups and automatic mode (contract item 4).
      mashupCandidates: ({ vocal, inst, limit } = {}) => {
        const q = new URLSearchParams();
        if (vocal) q.set('vocal', vocal);
        if (inst) q.set('inst', inst);
        if (limit) q.set('limit', String(limit));
        const qs = q.toString();
        return api.get(`/api/remix/mashup/candidates${qs ? `?${qs}` : ''}`);
      },
      mashupScore: (vocal, inst) => api.get(`/api/remix/mashup/score?vocal=${encodeURIComponent(vocal)}&inst=${encodeURIComponent(inst)}`),
      createMashup: (body) => api.post('/api/remix', { ...body, kind: 'mashup' }),
      getSettings: () => remixServices.getSettings(),
      saveSettings: async (patch) => {
        const out = await remixServices.saveSettings(patch);
        // Keep the director in step with a level changed in the Studio (it also re-reads the settings every 15 s).
        if (patch && typeof patch.auto === 'string') remixDirector?.refresh?.({ force: true }).catch(() => {});
        return out;
      },
      cancelJob: (id) => api.post(`/api/remix/jobs/${encodeURIComponent(id)}/cancel`, {}),
      runNow: (id) => api.post(`/api/remix/jobs/${encodeURIComponent(id)}/run-now`, {}),
      assets: () => api.get('/api/remix/assets'),
      deleteAsset: async (id) => {
        const res = await api.raw(`/api/remix/assets/${encodeURIComponent(id)}`, { method: 'DELETE' });
        return res.json();
      },
      library: () => api.get('/api/library'),
      trackUrl: (id) => api.withToken(`/api/track/${encodeURIComponent(id)}`),
      addToSet: async (id) => {
        sources.local?.catalog?.invalidate?.(); // the new remix must be in the catalog's library copy
        const ack = await controller.dispatch('queueTracks', { tracks: [{ id }] });
        if (ack?.ok && !(Number(ack.result?.queued) > 0)) return { ok: false, error: t('remix.notAdded') };
        return ack;
      },
      onReady: () => library.reload(),
    },
  });

  const views = document.getElementById('views');
  views.append(start.el, live.el, remix.el);
  const lastSet = mountLastSetOnStart(start.el, { controller }); // save-set hook: Save set stays reachable after Stop
  document.getElementById('overlays').append(sound.el, settings.el);

  // onboarding hook: first-run welcome guide (web/ui/onboarding.js), reopenable from Settings.
  const welcome = createOnboarding({
    storage,
    services: {
      // onboarding hook: health plus `scanning`. While the first scan runs the track count stays 0, so when health has
      // no `scanning` field the token-gated /api/library says whether a scan is still going (only asked when 0 tracks).
      health: async () => {
        const hl = await fetchJson('/api/health', { cache: 'no-store' });
        if (hl && typeof hl.scanning !== 'boolean' && hl.musicDir && !(Number(hl.tracks) > 0)) {
          try {
            const lib = await api.get('/api/library');
            if (typeof lib?.scanning === 'boolean') hl.scanning = lib.scanning;
          } catch { /* unknown: the guide treats it as not scanning */ }
        }
        return hl;
      },
      hostInfo: fetchHostInfo,
      // onboarding hook: the server answers only after a full scan (minutes for a big library): long timeout, and the
      // guide follows /api/health if it still times out.
      setMusicDir: async (path) => { const r = await postSlow('/api/library/path', { path }, 10 * 60 * 1000); await library.reload(); return r; },
      reloadLibrary: () => library.reload(),
      libraryProgress: () => library.progress(),
      getSource: () => source,
      setSource,
      openSettings: (focusId) => openSettingsAt(focusId),
    },
  });
  document.getElementById('overlays').append(welcome.el);
  mountWelcomeButton(settings.el, () => { settings.el.close(); welcome.open(); }); // onboarding hook

  const tabStart = document.getElementById('tab-start');
  const tabLive = document.getElementById('tab-live');
  const tabRemix = document.getElementById('tab-remix');
  const soundBtn = document.getElementById('btn-sound');
  const settingsBtn = document.getElementById('btn-settings');
  const statusEl = document.getElementById('status');
  const engineDot = document.getElementById('engine-dot');
  const linkEl = document.getElementById('link');

  // Views as WAI-ARIA tabs: arrow keys move between them, the Live tab explains itself until a set plays, and the
  // incoming view slides in from the side of its tab (web/ui/shellNav.js, web/styles/shell.css).
  let view = null;
  let wasRunning = null;
  const tabs = createViewTabs({
    tablist: document.querySelector('.tabs'),
    views: [
      { name: 'start', tab: tabStart, panel: start.el },
      { name: 'live', tab: tabLive, panel: live.el },
      { name: 'remix', tab: tabRemix, panel: remix.el },
    ],
    onSelect: (name) => {
      view = name;
      if (name === 'remix') remix.attach();
      else remix.stop();
      if (window.scrollY > 0) window.scrollTo(0, 0);
      const appEl = document.querySelector('.app'); // the scroller while the YouTube dock reserves its strip
      if (appEl && appEl.scrollTop > 0) appEl.scrollTop = 0;
    },
  });
  function showView(name) { tabs.select(name); }

  // Remix Studio switched off in the config (the routes answer 404): no tab.
  api.get('/api/remix/runtime').catch((err) => {
    if (!/HTTP 404/.test(String(err?.message))) return;
    remixOff = true;
    if (tabRemix) tabRemix.hidden = true;
  });

  function syncSoundExpanded() {
    const open = String(Boolean(sound.isOpen()));
    if (soundBtn.getAttribute('aria-expanded') !== open) soundBtn.setAttribute('aria-expanded', open);
  }
  soundBtn.addEventListener('click', () => { if (sound.isOpen()) sound.close(); else sound.open(); syncSoundExpanded(); });

  /** Opens Settings and moves focus to one of its controls (AI provider, music folder…) when it exists. */
  function openSettingsAt(focusId) {
    settings.open();
    if (focusId) settings.el.querySelector(`#${focusId}`)?.focus();
  }
  settingsBtn.addEventListener('click', () => { settings.open(); updates.refresh(); });
  // Updates: a small notice when a new version is out, opening Settings at Updates; polling starts here. After an
  // update the capture extension is asked to reload so it runs its new files (first load only stores the version).
  mountUpdateNotice(updates, { onOpen: () => { settings.openAt('updates'); updates.refresh(); } });
  updates.start();
  checkLastVersion({ fetchHealth, storage, bridge, reloadPage: () => location.reload() }).catch(() => {});
  // i18n: the small EN | HU switch in the top bar (the same choice as Settings → Language).
  soundBtn.before(createLanguageSwitch({ storage, compact: true }).el);

  // Header AI chip: which planner shapes the set right now (built-in, a local model or Claude); opens AI settings.
  const aiBtn = document.getElementById('btn-ai');
  const aiName = document.getElementById('ai-name');
  const aiDot = document.getElementById('ai-dot');
  let aiInfo = null;
  function paintAi() {
    const name = aiPlannerName(aiInfo);
    aiBtn.hidden = !name;
    if (!name) return;
    if (aiName.textContent !== name) aiName.textContent = name;
    const label = t('app.ai.open', { name });
    aiBtn.setAttribute('aria-label', label);
    aiBtn.title = label;
    aiDot.dataset.tone = aiTone(aiInfo);
  }
  async function refreshAi() {
    if (document.visibilityState === 'hidden') return;
    try { aiInfo = (await fetchJson('/api/health', { cache: 'no-store' }))?.ai || null; } catch { /* keep the last answer */ }
    paintAi();
  }
  aiBtn.addEventListener('click', () => openSettingsAt('ai-provider'));
  settings.el.addEventListener('close', () => { refreshAi(); }); // the AI choice may have changed in Settings
  setInterval(refreshAi, AI_POLL_MS);
  refreshAi();

  // Shown when another SONARA tab took over the host role (the hub closes this tab's socket with code 4000).
  const takeOverBtn = h('button.btn-secondary', { type: 'button', onclick: () => { replacedEl.hidden = true; socket.takeOver(); } }, L('app.useThisTab'));
  const replacedEl = h('div.boot.replaced', { role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'replaced-title', hidden: true },
    h('div.boot-card', {},
      h('div.wordmark', {}, 'SONARA'),
      h('h1#replaced-title', {}, L('app.replacedTitle')),
      h('p', {}, L('app.replacedText')),
      takeOverBtn));
  document.body.append(replacedEl);

  let linkState = null;
  function paintLink(s) {
    linkEl.textContent = s === 'connected' ? t('link.connected') : s === 'replaced' ? t('link.replaced') : t('link.reconnecting');
    linkEl.title = s === 'connected' ? t('link.connectedTitle')
      : s === 'replaced' ? t('link.replacedTitle') : t('link.reconnectingTitle');
  }

  function setLinkStatus(s) {
    linkEl.dataset.state = s;
    linkState = s;
    paintLink(s);
    if (s === 'replaced') {
      // Two tabs must not play at once: pause this tab's set (it can resume after "Use this tab").
      if (controller.getState().running && !controller.getState().paused) controller.dispatch('pause');
      if (sound.isOpen()) sound.close();
      if (settings.el.open) settings.el.close();
      welcome.close(); // onboarding hook
      replacedEl.hidden = false;
      takeOverBtn.focus();
    }
  }

  let lastMoodRgb = null;
  function render(state) {
    if (state.running !== wasRunning) {
      // Follow the session: Live when a set starts, Start when it stops.
      showView(state.running ? 'live' : 'start');
      wasRunning = state.running;
    }
    tabs.setDisabled('live', !state.running);
    const status = lm(state.status); // i18n: engine / library status lines arrive in English
    if (statusEl.textContent !== status) statusEl.textContent = status;
    const tone = engineTone(state);
    if (engineDot.dataset.tone !== tone) engineDot.dataset.tone = tone;
    document.body.classList.toggle('yt-mode', state.provider === 'youtube');
    document.body.classList.toggle('is-running', state.running);
    ytDock?.update(state);
    const moodRgb = hexToRgbTriplet(moodColor(state.mood.id)); // ambient glow: written only when the mood changes
    if (moodRgb !== lastMoodRgb) { document.documentElement.style.setProperty('--mood-rgb', moodRgb); lastMoodRgb = moodRgb; }
    start.update(state);
    lastSet.update(state); // save-set hook
    live.update(state); // also when hidden: Space/pause reads its state; the curve skips drawing while hidden
    sound.update(state);
    syncSoundExpanded();
    remix.update(state);
    syncYouTubeVolume(state);
  }

  // The YouTube performer owns its players; forward master volume if it exposes a volume control.
  let ytVolume = null;
  function syncYouTubeVolume(state) {
    const performer = sources.youtube?.performer;
    if (state.provider !== 'youtube' || typeof performer?.setVolume !== 'function' || state.volume === ytVolume) return;
    ytVolume = state.volume;
    performer.setVolume(state.volume);
  }

  controller.subscribe(render);
  // i18n: a language switch re-renders everything built from state (static labels follow by themselves).
  onLanguageChange(() => {
    if (linkState) paintLink(linkState);
    paintAi();
    render(controller.getState());
  });
  installKeyboard({ controller, live, sound, isBlocked: () => socket.replaced });
  document.addEventListener('pointerdown', () => engine.resume?.(), { once: true }); // unlock audio on first gesture

  document.getElementById('boot').hidden = true;
  document.getElementById('app').hidden = false;
  render(controller.getState());
  glass.refresh(); // the views exist now: place the tab capsule and register the Live transport's lens
  setInterval(() => {
    controller.tick();
    const st = controller.getState();
    rememberSet(st);
    doctor.check(st, { capture: source === CAPTURE });
  }, TICK_MS);
  offerResume();
  // Chrome on the integrated graphics although there is an NVIDIA card: say once per renderer how to switch.
  api.get('/api/system').then((r) => {
    const renderer = webglRenderer();
    if (!browserOffNvidia(renderer, r?.system?.gpus) || storage.get('sonara.gpuHintFor') === renderer) return;
    storage.set('sonara.gpuHintFor', renderer);
    toast(t('gpu.browserOffNvidia'), { error: true });
  }).catch(() => {});
  socket.connect();
  if (source === 'local') library.start();
  if (source === CAPTURE) setup.activate();
  welcome.maybeShow().catch((err) => console.warn('[sonara] welcome guide', err)); // onboarding hook
}

/** Loads every module the host needs; a failure is reported on the boot screen. */
async function loadModules() {
  const [session, engineMod, api, localCatalog, analyzer, ytCatalog, localPerformer, ytPerformer, profiles, moods, journey, common, remixAdvisor, remixDirector] = await Promise.all([
    import('../src/engine/session.js'), import('../src/audio/engine.js'), import('../src/providers/api.js'),
    import('../src/providers/localCatalog.js'), import('../src/providers/analyzerClient.js'),
    import('../src/providers/youtubeCatalog.js'), import('../src/providers/localPerformer.js'),
    import('../src/providers/youtubePerformer.js'), import('../src/audio/profiles.js'),
    import('../src/engine/moods.js'), import('../src/engine/journey.js'), import('../src/providers/common.js'),
    import('../src/engine/remixAdvisor.js'), import('../src/engine/remixDirector.js'),
  ]);
  return {
    DJSession: session.DJSession, createAudioEngine: engineMod.createAudioEngine, createApi: api.createApi,
    createLocalCatalog: localCatalog.createLocalCatalog, createAnalyzer: analyzer.createAnalyzer,
    createYouTubeCatalog: ytCatalog.createYouTubeCatalog, createLocalPerformer: localPerformer.createLocalPerformer,
    createYouTubePerformer: ytPerformer.createYouTubePerformer, profiles, MOODS: moods.MOODS, getMood: moods.getMood, journey,
    isAnalysed: common.isAnalysed,
    remixAdvisor, createRemixDirector: remixDirector.createRemixDirector,
    capture: await loadCaptureModules(),
  };
}

/**
 * The YouTube Music (full mixing) modules are optional: without them the other sources still work and the Start
 * view explains why that source can't start.
 */
async function loadCaptureModules() {
  const [bridge, performer, catalog] = await Promise.allSettled([
    import('../src/providers/captureBridge.js'), import('../src/providers/capturePerformer.js'),
    import('../src/providers/captureCatalog.js'),
  ]);
  const failed = [bridge, performer, catalog].find((r) => r.status === 'rejected');
  if (failed) console.warn('[sonara] capture modules', failed.reason);
  return {
    createCaptureBridge: bridge.status === 'fulfilled' ? bridge.value.createCaptureBridge : null,
    createCapturePerformer: performer.status === 'fulfilled' ? performer.value.createCapturePerformer : null,
    createCaptureCatalog: catalog.status === 'fulfilled' ? catalog.value.createCaptureCatalog : null,
    error: failed ? (failed.reason?.message || String(failed.reason)) : null,
  };
}

/**
 * Keeps the library list fresh, queues background analysis of every track, and reports progress in the status line
 * ("Analysing your library… 12 of 340") while no set is playing.
 */
function createLibraryWatcher({ api, analyzer, controller, isAnalysed, isActive, prioritize, onReloaded }) {
  let tracks = [];
  let analysedAtLoad = 0;
  let signature = null; // track ids of the last load: a change restarts the analysis queue
  let timer = null;

  async function reload({ force = false } = {}) {
    let res;
    try { res = await api.get('/api/library'); } catch { report(); return; } // the next poll retries
    tracks = Array.isArray(res?.tracks) ? res.tracks : [];
    analysedAtLoad = tracks.filter(isAnalysed).length;
    const next = tracks.map((t) => t.id).join(',');
    const changed = next !== signature;
    signature = next;
    if (changed || force) {
      onReloaded?.();
      if (isActive()) {
        // analyzeLibrary skips analysed tracks, replaces any earlier queue, and resolves when the queue drains.
        // Upgrades of older-version analyses wait while a set plays (those tracks still play fine meanwhile).
        analyzer.analyzeLibrary(tracks, { prioritize, onProgress: report, holdOutdated: () => Boolean(controller.getState().running) })
          .then(() => { if (!analyzer.progress().active) reload(); })
          .catch((err) => console.warn('[sonara] library analysis', err));
      }
    }
    report();
  }

  function progress() {
    const p = analyzer.progress();
    const analysed = p.active ? Math.min(tracks.length, analysedAtLoad + p.done) : analysedAtLoad;
    return { total: tracks.length, analysed };
  }

  function report() {
    const { total, analysed } = progress();
    const p = analyzer.progress();
    // DJState.status is broadcast to phones: English here, the host page shows it in its language (lm in render).
    controller.setHostStatus(!isActive() ? null
      : total === 0 ? tFor('en', 'library.addFolder')
        : p.active && p.freshPending > 0 && analysed < total ? analysisStatus(analysed, total, 'en')
          : p.active && p.outdatedDone < p.outdatedTotal
            ? tFor('en', 'library.updating', { count: total, done: p.outdatedDone, total: p.outdatedTotal })
            : tFor('en', 'library.ready', { count: total }));
  }

  function start() {
    clearInterval(timer);
    signature = null;
    reload();
    // Pick up files added to the folder; never while new tracks are being analysed (the queue reloads itself when
    // done). Upgrades of older analyses do not block discovery: a new file restarts the queue, new tracks first.
    timer = setInterval(() => {
      if (!isActive()) { controller.setHostStatus(null); return; }
      const p = analyzer.progress();
      if (!p.active || !(p.freshPending > 0)) reload();
    }, LIBRARY_POLL_MS);
  }

  function stop() {
    clearInterval(timer);
    analyzer.cancelLibrary();
    controller.setHostStatus(null);
  }

  return { start, stop, reload: () => reload({ force: true }), progress };
}

/** Space = pause/resume, → = skip, Escape closes the Sound drawer. Ignored while typing or on focused controls. */
function installKeyboard({ controller, live, sound, isBlocked = () => false }) {
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || isBlocked()) return;
    const t = e.target;
    const typing = t instanceof HTMLElement && (t.isContentEditable || t.closest('input, textarea, select, button, [role="switch"], dialog'));
    if (e.key === 'Escape' && sound.isOpen()) { sound.close(); return; }
    if (typing) return;
    if (e.code === 'Space') { e.preventDefault(); live.togglePause(); }
    else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (controller.getState().running) controller.dispatch('skip').then((r) => { if (!r.ok) toast(r.error, { error: true }); });
    } else if (!e.shiftKey && (e.key === 'l' || e.key === 'L')) { e.preventDefault(); live.like?.(); } // taste hook: L = like
    else if (!e.shiftKey && (e.key === 'd' || e.key === 'D')) { e.preventDefault(); live.dislike?.(); } // taste hook: D = dislike + skip
  });
}

boot();
