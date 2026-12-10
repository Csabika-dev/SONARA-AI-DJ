// SONARA on the phone: the engine page. The desktop mixer (src/ and the web/ controller, imported read-only) runs in
// a react-native-webview as the phone's audio engine; mobile/scripts/build-standalone.mjs bundles this file into
// mobile/assets/standalone/. The React Native app is the "server" (mobile/src/standalone/core.js answers the api
// shim) and the "remote" (it speaks the desktop remote protocol to the controller through the bridge).
//
// Boot settings come from window.SONARA_BOOT (injected before the page loads): { source: 'local' | 'youtube' }.
// The two sources need different page origins: local files play from file:// (the app's cache), the YouTube IFrame
// player needs an http(s) embed origin. The app reloads the page to switch, only while no set is playing.
//
// Bridge events from the page: 'ready' { source }, 'socket' <remote protocol message>, 'library' <progress>,
// 'log' { level, message }, 'castChunk' <base64 WebM bytes>, 'castEnded' { reason }. Requests the page answers:
// 'library.analyse' { run: boolean }, 'library.progress', 'cast.start', 'cast.mute' { on }, 'cast.stop'.
// Events the page takes: 'socket' <remote protocol message> (commands from the phone UI).

import { createBridgeEndpoint } from '../src/standalone/protocol.js';
import { createBridgeApi } from './apiShim.js';
import { DJSession } from '../../src/engine/session.js';
import { createAudioEngine } from '../../src/audio/engine.js';
import { createLocalCatalog } from '../../src/providers/localCatalog.js';
import { createAnalyzer } from '../../src/providers/analyzerClient.js';
import { createLocalPerformer } from '../../src/providers/localPerformer.js';
import { createYouTubeCatalog } from '../../src/providers/youtubeCatalog.js';
import { createYouTubePerformer } from '../../src/providers/youtubePerformer.js';
import { isAnalysed } from '../../src/providers/common.js';
import * as profiles from '../../src/audio/profiles.js';
import { createTasteStore } from '../../src/engine/taste.js';
import { createController } from '../../web/controller.js';
import { createAnalysisTracker } from '../../web/analysisTracker.js';
import { bytesToBase64, castBlocker, createCastEncoder } from '../../src/cast/castEncoder.js';

/* global ANALYSIS_WORKER_SOURCE */

const TICK_MS = 250;
const BACKGROUND_GAP_MS = 1500; // pause between background analyses: the phone stays cool and the decks keep room
const boot = (typeof window !== 'undefined' && window.SONARA_BOOT) || {};
const source = boot.source === 'youtube' ? 'youtube' : 'local';

const endpoint = createBridgeEndpoint({
  idPrefix: 'p',
  post: (text) => window.ReactNativeWebView?.postMessage(text),
  handlers: {
    'library.analyse': async ({ run } = {}) => (run ? startLibraryAnalysis() : stopLibraryAnalysis()),
    'library.progress': async () => libraryProgress(),
    'cast.start': async () => castStart(),
    'cast.mute': async ({ on } = {}) => { engine?.setLocalMute?.(!!on); return { muted: !!on }; },
    'cast.stop': async () => castStop(),
  },
  onEvent: (type, payload) => {
    if (type === 'socket') controller?.handleMessage(payload);
  },
});
// The app delivers messages with injectJavaScript (works the same on Android and iOS).
window.__sonaraReceive = (text) => endpoint.receive(text);

const log = (a, b) => {
  const { level = 'info', message = '' } = typeof a === 'object' && a ? a : { level: a, message: b };
  endpoint.emit('log', { level, message: String(message).slice(0, 500) });
};
window.addEventListener('error', (e) => log('error', e?.message || 'page error'));
window.addEventListener('unhandledrejection', (e) => log('warn', e?.reason?.message || String(e?.reason)));

/** localStorage as the { get, set } storage the session and controller expect; memory when it is unavailable. */
const memory = new Map();
const storage = {
  get(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? null : JSON.parse(raw);
    } catch {
      return memory.has(key) ? memory.get(key) : null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      memory.set(key, value);
    }
  },
};

/** file:// tracks: fetch() does not do file URLs in Android WebView, XMLHttpRequest does (with file access on). */
function readFile(url, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => (xhr.response && xhr.response.byteLength ? resolve(xhr.response) : reject(new Error('empty audio file')));
    xhr.onerror = () => reject(new Error('the phone could not read the track'));
    signal?.addEventListener?.('abort', () => xhr.abort(), { once: true });
    xhr.send();
  });
}

const api = createBridgeApi({ request: endpoint.request, readFile });

// The analysis worker is bundled into the page as text: a file:// page can not start a module worker from a URL.
let workerUrl = null;
const createWorker = () => {
  if (!workerUrl) workerUrl = URL.createObjectURL(new Blob([ANALYSIS_WORKER_SOURCE], { type: 'text/javascript' }));
  return new Worker(workerUrl);
};

const engine = source === 'local' ? createAudioEngine() : null;
const analyzer = source === 'local' ? createAnalyzer({ api, createWorker, backgroundGapMs: () => BACKGROUND_GAP_MS }) : null;

function makeSource() {
  if (source === 'youtube') {
    return {
      catalog: createYouTubeCatalog({ api, log }),
      performer: createYouTubePerformer({ container: document.getElementById('yt-players'), log }),
    };
  }
  const performer = createLocalPerformer({ engine, api, log });
  // The app copies the track into its cache first; the deck then loads the file:// copy.
  const load = performer.load.bind(performer);
  performer.load = async (deck, track, opts) => {
    if (track?.id != null) await api.prepareTrack(track.id, 'play');
    return load(deck, track, opts);
  };
  return { catalog: createLocalCatalog({ api, analyzer, log }), performer };
}

const { catalog, performer } = makeSource();
const planner = {
  async planJourney({ moodId, text }) {
    try {
      return (await api.post('/api/plan', { moodId, text }))?.spec ?? null;
    } catch {
      return null; // the session's built-in planner takes over
    }
  },
};
const analysisTracker = createAnalysisTracker();
const session = new DJSession({ catalog: analysisTracker.wrapCatalog(catalog), performer, planner, storage, rng: Math.random, log });
session.on?.('log', (e) => log(e));
const taste = createTasteStore({ load: () => api.get('/api/taste'), save: (doc) => api.put('/api/taste', doc), log });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') taste.flushNow?.();
});

const socket = { send: (msg) => endpoint.emit('socket', msg) };
const controller = createController({
  session, engine, storage, socket, profiles, analysis: analysisTracker, taste,
  // radio.search: seed songs for YouTube Music radio, from the phone's own keyless search (routes.js).
  youtube: { search: (q, limit) => api.get(`/api/yt/search?q=${encodeURIComponent(q)}&limit=${limit}`) },
  onError: (message) => log('error', message),
});
setInterval(() => controller.tick(), TICK_MS);

// ---- whole-library analysis (the Library screen's button; songs are also analysed one by one as they are picked)

let libraryRun = null;
let libraryTotals = { total: 0, analysed: 0 };

function libraryProgress() {
  const p = analyzer?.progress?.() || {};
  const analysed = p.active ? Math.min(libraryTotals.total, libraryTotals.analysed + (p.done || 0)) : libraryTotals.analysed;
  return { active: !!p.active, total: libraryTotals.total, analysed, failed: p.failed || 0 };
}

async function startLibraryAnalysis() {
  if (!analyzer) return { active: false, total: 0, analysed: 0, failed: 0 };
  if (libraryRun) return libraryProgress();
  const lib = await api.get('/api/library');
  const tracks = Array.isArray(lib?.tracks) ? lib.tracks : [];
  libraryTotals = { total: tracks.length, analysed: tracks.filter(isAnalysed).length };
  libraryRun = analyzer.analyzeLibrary(tracks, {
    onProgress: () => endpoint.emit('library', libraryProgress()),
    holdOutdated: () => Boolean(controller.getState().running),
  })
    .catch((err) => log('warn', `Library analysis: ${err?.message || err}`))
    .finally(() => {
      libraryRun = null;
      catalog.invalidate?.();
      endpoint.emit('library', { ...libraryProgress(), active: false, done: true });
    });
  return libraryProgress();
}

// ---- Cast the live mix: encode the master output and hand the bytes to the app, which relays them to the Chromecast.
let castEncoder = null;

function castStart() {
  const why = castBlocker({ provider: source, running: !!controller.getState().running, engine, MediaRecorderImpl: window.MediaRecorder });
  if (why) return { ok: false, reason: why };
  if (!castEncoder) {
    castEncoder = createCastEncoder({
      engine,
      onChunk: (bytes) => endpoint.emit('castChunk', bytesToBase64(bytes)),
      onError: (err) => {
        log('warn', `Casting: ${err?.message || err}`);
        castStop();
        endpoint.emit('castEnded', { reason: 'error' });
      },
    });
  }
  castEncoder.start();
  return { ok: true };
}

function castStop() {
  castEncoder?.stop();
  castEncoder = null;
  engine?.setLocalMute?.(false);
  return { ok: true };
}

async function stopLibraryAnalysis() {
  analyzer?.cancelLibrary?.();
  return libraryProgress();
}

endpoint.emit('ready', { source });
controller.broadcastNow?.();
