// REST routes (CONTRACTS §4). Every handler is small; auth is decided per route by a guard.

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ANALYSIS_ID_RE, MAX_ANALYSIS_BYTES, RX_ID_RE, TRACK_ID_RE, mergeStoredAnalysis, validateAnalysis } from './analysis-store.js';
import { MAX_TEXT_LENGTH, validateAiPatch } from './ai.js';
import { createCastHub } from './cast.js';
import { MAX_TASTE_BYTES } from './taste.js';
import { createOpenvinoLlm } from './openvino-llm.js';
import { createOllamaGpuCheck } from './ollama-gpu.js';
import { createPowerSource } from './power.js';
import { RECOMMENDED_MODEL, createOllamaSetup } from './ollama-setup.js';
import { MAX_STEM_CACHE_GB, MIN_STEM_CACHE_GB, REMIX_AUTO_LEVELS } from './remix/index.js';
import { JOB_ID_RE } from './remix/jobs.js';
import { AUTO_LEVELS as UPDATE_AUTO_LEVELS } from './updater.js';
import {
  HttpError, bearerToken, clientIp, isLocalRequest, readJson, sendJson,
} from './http-util.js';

const MAX_QUERY_LENGTH = 200;
const MAX_SETLIST_IDS = 1000;

/**
 * Parses a single-range "bytes=" header against a file size.
 * → { start, end } | 'unsatisfiable' | null (no usable range: serve the whole file)
 */
export function parseRange(header, size) {
  if (typeof header !== 'string') return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null; // multiple or malformed ranges: ignore and send everything
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  let start;
  let end;
  if (a === '') {
    const suffix = Number(b);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
  }
  if (start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}

/** Streams a file with HTTP Range support (single ranges). */
async function sendFile(req, res, file, mime) {
  let info;
  try {
    info = await stat(file);
  } catch {
    throw new HttpError(404, 'File missing; rescan the library');
  }
  const base = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
  };
  const range = parseRange(req.headers.range, info.size);
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...base, 'Content-Range': `bytes */${info.size}` });
    res.end();
    return;
  }
  const { start, end } = range || { start: 0, end: info.size - 1 };
  const headers = { ...base, 'Content-Length': info.size ? end - start + 1 : 0 };
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD' || info.size === 0) {
    res.end();
    return;
  }
  createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
}

/** http://<ip>:<port> for every external IPv4 interface of this machine. */
export function lanUrls(port) {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal)
    .map((a) => `http://${a.address}:${port}`);
}

function requireTrackId(id) {
  // Library tracks, and Remix Studio assets (rx-…, files SONARA made under its data folder).
  if (!TRACK_ID_RE.test(id) && !RX_ID_RE.test(id)) throw new HttpError(404, 'Unknown track');
  return id;
}

function requireAnalysisId(id) {
  if (!ANALYSIS_ID_RE.test(id)) throw new HttpError(404, 'Unknown track');
  return id;
}

/** Builds the API request handler over the server's services. */
export function createApi({ auth, hub, library, planner, youtube, saveConfig, version, log, taste = null, ollamaOptions = {}, remix = null, hardware = null, updater = null, openvinoOptions = {}, fetchImpl = globalThis.fetch, gpuCheck = null }) {
  // ---- guards ----
  const tokenFrom = (req, url, allowQuery) => bearerToken(req) ?? (allowQuery ? url.searchParams.get('token') : null);

  function requireToken(req, url, { allowQuery = false } = {}) {
    if (!auth.isValidToken(tokenFrom(req, url, allowQuery))) throw new HttpError(401, 'Missing or invalid token');
  }

  function requireHost(req, url) {
    if (!isLocalRequest(req)) throw new HttpError(403, 'Only available on this computer');
    if (!auth.isHostToken(tokenFrom(req, url, false))) throw new HttpError(401, 'Host token required');
  }

  // ---- handlers ----
  /** { provider, active, backend?, model? } from the cached status (a stale cache costs one ≤ 1.5 s probe). */
  // `detailed` adds backend + model (which model the user installed): only for this computer or a paired
  // device, like musicDir. Anyone else on the LAN sees only { provider, active } (the status is cached for
  // STATUS_TTL_MS, so health costs at most one short probe per 30 s whoever asks).
  async function aiSummary(detailed) {
    if (typeof planner.status !== 'function') return { provider: 'claude', active: (await planner.available()) ? 'claude' : 'builtin' };
    const s = await planner.status();
    const out = { provider: s.provider, active: s.active };
    if (detailed && s.active === 'local' && s.local?.selected) Object.assign(out, s.local.selected);
    return out;
  }

  /** A request from this computer, or one carrying a valid (paired or host) token. */
  function isTrusted(req, url) {
    if (isLocalRequest(req)) return true;
    try {
      return auth.isValidToken(tokenFrom(req, url, false));
    } catch {
      return false;
    }
  }

  /** Aborts when the HTTP client goes away before the answer was sent (browser timeout, tab closed). */
  function clientGone(res) {
    const ctrl = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) ctrl.abort();
    });
    return ctrl.signal;
  }

  async function health(req, res, url) {
    const body = {
      ok: true,
      version,
      claude: await planner.available(),
      youtubeApi: youtube.mode === 'data-api',
      tracks: library.size,
      ai: await aiSummary(isTrusted(req, url)),
    };
    // The absolute music path usually contains the OS account name, so only this computer sees it
    // (the desktop Settings panel reads it from here; LAN devices use the token-gated /api/library).
    if (isLocalRequest(req)) body.musicDir = library.musicDir;
    sendJson(res, 200, body);
  }

  function hostToken(req, res) {
    if (!isLocalRequest(req)) throw new HttpError(403, 'Only available on this computer');
    // lanUrls (extra): where phones on the same network reach this server; shown next to the pairing code.
    sendJson(res, 200, {
      token: auth.hostToken,
      pairingCode: auth.pairingCode,
      lanUrls: lanUrls(req.socket.localPort),
      musicDir: library.musicDir,
    });
  }

  async function pair(req, res) {
    const body = await readJson(req, 1024);
    const code = typeof body.code === 'string' || typeof body.code === 'number' ? String(body.code).trim() : '';
    const result = await auth.pair(code, clientIp(req));
    if (result.ok) return sendJson(res, 200, { token: result.token });
    if (result.status === 429) {
      throw new HttpError(429, 'Too many pairing attempts; wait a minute', { 'Retry-After': String(result.retryAfterSec) });
    }
    if (result.codeRotated) {
      throw new HttpError(401, 'Wrong pairing code. After too many wrong tries a new code was made: read it again in Settings on the computer');
    }
    throw new HttpError(401, 'Wrong pairing code. If it keeps failing, check the current code in Settings on the computer');
  }

  function regeneratePairing(req, res, url) {
    requireHost(req, url);
    sendJson(res, 200, { pairingCode: auth.regeneratePairingCode() });
  }

  async function revokeAll(req, res, url) {
    requireHost(req, url);
    await auth.revokeAll();
    hub.disconnectRemotes();
    sendJson(res, 200, { ok: true });
  }

  function listLibrary(req, res, url) {
    requireToken(req, url);
    sendJson(res, 200, { tracks: library.tracks(), musicDir: library.musicDir, scanning: library.scanning });
  }

  async function setLibraryPath(req, res, url) {
    requireHost(req, url);
    const body = await readJson(req, 8 * 1024);
    if (typeof body.path !== 'string' || !body.path.trim() || !path.isAbsolute(body.path.trim())) {
      throw new HttpError(400, 'path must be an absolute folder path');
    }
    try {
      await library.setMusicDir(body.path.trim());
    } catch {
      throw new HttpError(400, 'Folder not found or not readable');
    }
    await saveConfig({ musicDir: library.musicDir });
    sendJson(res, 200, { musicDir: library.musicDir, tracks: library.size });
  }

  /**
   * "Save this set" (.m3u8): absolute file paths of library tracks, by id. Host only: paths usually contain the OS
   * account name, so only this computer's SONARA page gets them. Body { ids: [trackId] (≤ 1000) } →
   * { paths: { id: absolutePath } } (unknown ids are left out).
   */
  async function setlistPaths(req, res, url) {
    requireHost(req, url);
    const body = await readJson(req, 64 * 1024);
    if (!Array.isArray(body.ids) || body.ids.length > MAX_SETLIST_IDS) {
      throw new HttpError(400, `ids must be a list of at most ${MAX_SETLIST_IDS} track ids`);
    }
    const paths = {};
    for (const id of body.ids) {
      if (typeof id !== 'string' || !(TRACK_ID_RE.test(id) || RX_ID_RE.test(id)) || Object.hasOwn(paths, id)) continue;
      const entry = library.getFile(id);
      if (entry) paths[id] = entry.file;
    }
    sendJson(res, 200, { paths });
  }

  async function streamTrack(req, res, url, id) {
    requireToken(req, url, { allowQuery: true });
    const entry = library.getFile(requireTrackId(id));
    if (!entry) throw new HttpError(404, 'Unknown track');
    await sendFile(req, res, entry.file, entry.mime);
  }

  async function artwork(req, res, url, id) {
    requireToken(req, url, { allowQuery: true });
    const art = await library.getArtwork(requireTrackId(id));
    if (!art) throw new HttpError(404, 'No artwork');
    res.writeHead(200, {
      'Content-Type': art.mime.startsWith('image/') ? art.mime : 'application/octet-stream',
      'Content-Length': art.data.length,
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'",
    });
    res.end(req.method === 'HEAD' ? undefined : art.data);
  }

  function getAnalysis(req, res, url, id) {
    requireToken(req, url);
    const analysis = library.analysis.get(requireAnalysisId(id));
    if (!analysis) throw new HttpError(404, 'Not analysed yet');
    sendJson(res, 200, analysis);
  }

  async function putAnalysis(req, res, url, id) {
    requireToken(req, url);
    requireAnalysisId(id);
    // Library tracks and remix assets (rx-…) must exist; `yt-<videoId>` entries come from capture-mode pre-listens
    // (CONTRACTS §6).
    if (!id.startsWith('yt-') && !library.getFile(id)) throw new HttpError(404, 'Unknown track');
    const body = await readJson(req, MAX_ANALYSIS_BYTES);
    const checked = validateAnalysis(body);
    if (!checked.ok) throw new HttpError(400, checked.error);
    await library.analysis.put(id, mergeStoredAnalysis(library.analysis.get?.(id), checked.value));
    sendJson(res, 200, { ok: true });
  }

  async function ytSearch(req, res, url) {
    requireToken(req, url);
    const q = (url.searchParams.get('q') || '').trim();
    if (!q || q.length > MAX_QUERY_LENGTH) throw new HttpError(400, `q must be 1-${MAX_QUERY_LENGTH} characters`);
    const limitParam = Number(url.searchParams.get('limit') || 20);
    const limit = Number.isInteger(limitParam) ? Math.min(50, Math.max(1, limitParam)) : 20;
    try {
      sendJson(res, 200, await youtube.search(q, limit));
    } catch (err) {
      log('warn', `YouTube search failed: ${err.message}`);
      throw new HttpError(502, 'YouTube search failed');
    }
  }

  /** GET /api/yt/radio?id=<videoId>&limit= → YouTube Music's radio for a seed song (seed first). */
  async function ytRadio(req, res, url) {
    requireToken(req, url);
    const id = (url.searchParams.get('id') || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw new HttpError(400, 'id must be a YouTube video id');
    const limitParam = Number(url.searchParams.get('limit') || 50);
    const limit = Number.isInteger(limitParam) ? Math.min(50, Math.max(1, limitParam)) : 50;
    if (typeof youtube.radio !== 'function') throw new HttpError(501, 'YouTube radio is not available');
    try {
      sendJson(res, 200, await youtube.radio(id, limit));
    } catch (err) {
      log('warn', `YouTube radio failed: ${err.message}`);
      throw new HttpError(502, 'YouTube radio failed');
    }
  }

  async function plan(req, res, url) {
    requireToken(req, url);
    const body = await readJson(req, 8 * 1024);
    const moodId = typeof body.moodId === 'string' ? body.moodId.slice(0, 40) : 'custom';
    const text = typeof body.text === 'string' ? body.text.slice(0, MAX_TEXT_LENGTH) : '';
    if (typeof planner.plan === 'function') {
      const { spec, source } = await planner.plan({ moodId, text, signal: clientGone(res) });
      if (source === 'local') checkGpuAfterPlan();
      if (res.writableEnded || res.destroyed) return;
      return sendJson(res, 200, { spec, source: spec ? source : null });
    }
    const spec = await planner.planJourney({ moodId, text });
    sendJson(res, 200, { spec, source: spec ? 'claude' : null });
  }

  // ---- AI planner settings (docs/FREE-AI.md 2.3; host only) ----
  let aiTestRunning = false;

  // Is Ollama running the planner on the NVIDIA card? (server/ollama-gpu.js: a read-only GET /api/ps, ≤ 1.5 s)
  const ollamaGpuCheck = gpuCheck || createOllamaGpuCheck({ fetchImpl, hardware, log, power: hardware ? createPowerSource() : null });

  /** → GpuInfo when Ollama is the planner in use (Auto or Local, backend Ollama, running), else null. Never throws. */
  async function ollamaGpu(status) {
    const selected = status?.local?.selected;
    if (!status || status.active !== 'local' || selected?.backend !== 'ollama' || !status.local?.ollama?.running) return null;
    try {
      return await ollamaGpuCheck.check({ url: planner.getSettings?.().local?.ollamaUrl, model: selected.model });
    } catch {
      return null;
    }
  }

  /** After a plan by Ollama the model is loaded: look where it runs (in the background, logged once if slow). */
  function checkGpuAfterPlan() {
    if (planner.lastPlan?.backend !== 'ollama' || typeof planner.peekStatus !== 'function') return;
    ollamaGpu(planner.peekStatus()).catch(() => {});
  }

  async function aiInfo(req, res, url) {
    requireHost(req, url);
    const refresh = url.searchParams.get('refresh') === '1';
    const status = await planner.status({ refresh });
    const gpu = await ollamaGpu(status);
    sendJson(res, 200, { settings: planner.getSettings(), status, lastPlan: planner.lastPlan ?? null, gpu });
  }

  /** Settings → "Check again": only the graphics card check (host only). */
  async function aiGpu(req, res, url) {
    requireHost(req, url);
    requireLocalPlanner();
    sendJson(res, 200, { gpu: await ollamaGpu(await planner.status()) });
  }

  async function aiSettings(req, res, url) {
    requireHost(req, url);
    const body = await readJson(req, 4 * 1024);
    const checked = validateAiPatch(body, planner.getSettings());
    if (!checked.ok) throw new HttpError(400, checked.error);
    const settings = planner.setSettings(checked.value);
    await saveConfig({ ai: settings });
    sendJson(res, 200, { settings, status: await planner.status() });
  }

  async function aiTest(req, res, url) {
    requireHost(req, url);
    const body = await readJson(req, 8 * 1024);
    if (body.text !== undefined && (typeof body.text !== 'string' || body.text.length > MAX_TEXT_LENGTH)) {
      throw new HttpError(400, `text must be a string of at most ${MAX_TEXT_LENGTH} characters`);
    }
    if (aiTestRunning) throw new HttpError(409, 'A test is already running');
    aiTestRunning = true;
    try {
      const result = await planner.test({ text: body.text, signal: clientGone(res) });
      if (result?.backend === 'ollama') checkGpuAfterPlan();
      if (!res.writableEnded && !res.destroyed) sendJson(res, 200, result);
    } finally {
      aiTestRunning = false;
    }
  }

  // ---- one-click free AI: start an installed Ollama, download the recommended model (FREE-AI 2.6; host only) ----
  // Nothing runs by itself: each action is one explicit POST from the host's Settings page (a button click).
  /** After a finished download: select the model (Ollama backend) and save it, so the next plan uses it. */
  async function selectPulledModel(model) {
    if (typeof planner.setSettings !== 'function') return;
    const checked = validateAiPatch({ local: { backend: 'ollama', model } }, planner.getSettings());
    if (!checked.ok) return;
    const settings = planner.setSettings(checked.value);
    await saveConfig({ ai: settings });
    await planner.status?.({ refresh: true });
  }

  /** "Set up free AI": use this Ollama model for every plan (provider Local, backend Ollama), saved. */
  async function activateFreeAi(model) {
    const checked = validateAiPatch({ provider: 'local', local: { backend: 'ollama', model } }, planner.getSettings());
    if (!checked.ok) throw new Error(checked.error);
    const settings = planner.setSettings(checked.value);
    await saveConfig({ ai: settings });
    await planner.status?.({ refresh: true });
  }

  const ollama = createOllamaSetup({
    getUrl: () => planner.getSettings?.().local?.ollamaUrl,
    onModelReady: selectPulledModel,
    getStatus: async (refresh) => (await planner.status({ refresh })).local?.ollama ?? null,
    activate: activateFreeAi,
    runTest: ({ signal } = {}) => planner.test({ signal }),
    log,
    ...ollamaOptions,
  });

  function requireLocalPlanner() {
    if (typeof planner.status !== 'function' || typeof planner.getSettings !== 'function') {
      throw new HttpError(404, 'Local AI is not available');
    }
  }

  async function ollamaInfo(refresh) {
    const status = await planner.status({ refresh });
    return ollama.info(status.local?.ollama);
  }

  async function ollamaGet(req, res, url) {
    requireHost(req, url);
    requireLocalPlanner();
    sendJson(res, 200, await ollamaInfo(url.searchParams.get('refresh') === '1'));
  }

  async function ollamaStart(req, res, url) {
    requireHost(req, url);
    requireLocalPlanner();
    await readJson(req, 1024).catch(() => ({})); // body optional
    const result = await ollama.start();
    const info = await ollamaInfo(true);
    sendJson(res, 200, { ...result, info });
  }

  /** Settings → "Restart Ollama" (graphics card warning): quit and start Ollama so it finds the NVIDIA card. */
  async function ollamaRestart(req, res, url) {
    requireHost(req, url);
    requireLocalPlanner();
    await readJson(req, 1024).catch(() => ({})); // body optional
    const result = await ollama.restart();
    const info = await ollamaInfo(true);
    sendJson(res, 200, { ...result, info });
  }

  async function ollamaPull(req, res, url) {
    requireHost(req, url);
    requireLocalPlanner();
    const body = await readJson(req, 1024);
    const model = body.model === undefined ? RECOMMENDED_MODEL.name : body.model;
    if (typeof model !== 'string') throw new HttpError(400, 'model must be a string');
    const status = await planner.status({ refresh: true });
    if (!status.local?.ollama?.running) throw new HttpError(409, 'Ollama is not running: start it first');
    const result = ollama.pull({ model });
    if (!result.ok) throw new HttpError(result.code === 'busy' ? 409 : 400, result.error);
    sendJson(res, 202, { pull: result.pull });
  }

  function ollamaPullState(req, res, url) {
    requireHost(req, url);
    sendJson(res, 200, { pull: ollama.pullState() });
  }

  async function ollamaPullCancel(req, res, url) {
    requireHost(req, url);
    sendJson(res, 200, { pull: ollama.cancelPull() });
  }

  // ---- "Set up free AI": one server-owned job (install Ollama on Windows, start it, download the model, select,
  // test). Started only by a click; the page follows it with GET and re-attaches after a reload.
  function setupGet(req, res, url) {
    requireHost(req, url);
    requireLocalPlanner();
    sendJson(res, 200, { setup: ollama.setupState() });
  }

  async function setupStart(req, res, url) {
    requireHost(req, url);
    requireLocalPlanner();
    await readJson(req, 1024).catch(() => ({})); // body optional
    sendJson(res, 202, { setup: ollama.setup() });
  }

  async function setupCancel(req, res, url) {
    requireHost(req, url);
    requireLocalPlanner();
    await readJson(req, 1024).catch(() => ({}));
    const r = ollama.cancelSetup();
    sendJson(res, 200, r);
  }

  // ---- the free AI on the laptop's own graphics / NPU (server/openvino-llm.js, docs/FREE-AI.md 2.8; host only) ----
  // One server-owned setup job (download the model, check it, measure the devices, test, select), started by a click.
  /** "Run the free AI on this laptop's graphics": every plan uses it (provider Local, backend OpenVINO), saved. */
  async function activateOpenvino() {
    const checked = validateAiPatch({ provider: 'local', local: { backend: 'openvino', model: null } }, planner.getSettings());
    if (!checked.ok) throw new Error(checked.error);
    const settings = planner.setSettings(checked.value);
    await saveConfig({ ai: settings });
  }

  const openvino = typeof planner.attachOpenvino === 'function'
    ? createOpenvinoLlm({
      hardware,
      runtime: remix?.enabled ? remix.runtime : null,
      runtimeDir: remix?.config?.runtimeDir ?? null,
      activate: activateOpenvino,
      onReady: () => planner.status?.({ refresh: true }),
      log,
      ...openvinoOptions,
    })
    : null;
  if (openvino) planner.attachOpenvino(openvino);

  function requireOpenvino(req, url) {
    requireHost(req, url);
    if (!openvino) throw new HttpError(404, 'The AI on the graphics / NPU is not available');
    return openvino;
  }

  async function openvinoGet(req, res, url) {
    const o = requireOpenvino(req, url);
    sendJson(res, 200, { openvino: await o.info({ refresh: url.searchParams.get('refresh') === '1' }) });
  }

  function openvinoSetupGet(req, res, url) {
    sendJson(res, 200, { setup: requireOpenvino(req, url).setupState() });
  }

  async function openvinoSetupStart(req, res, url) {
    const o = requireOpenvino(req, url);
    await readJson(req, 1024).catch(() => ({})); // body optional
    sendJson(res, 202, { setup: o.setup() });
  }

  async function openvinoSetupCancel(req, res, url) {
    const o = requireOpenvino(req, url);
    await readJson(req, 1024).catch(() => ({}));
    sendJson(res, 200, o.cancelSetup());
  }

  // ---- taste profile (data/taste.json; host only: it lists what the listener played and rated) ----
  function requireTaste() {
    if (!taste) throw new HttpError(404, 'Taste profile not available');
    return taste;
  }

  async function getTaste(req, res, url) {
    requireHost(req, url);
    sendJson(res, 200, await requireTaste().load());
  }

  async function putTaste(req, res, url) {
    requireHost(req, url);
    const store = requireTaste();
    const body = await readJson(req, MAX_TASTE_BYTES);
    if (body.tracks !== undefined && (typeof body.tracks !== 'object' || body.tracks === null || Array.isArray(body.tracks))) {
      throw new HttpError(400, 'tracks must be an object keyed by track id');
    }
    const saved = await store.save(body);
    sendJson(res, 200, { ok: true, tracks: Object.keys(saved.tracks).length, updatedAt: saved.updatedAt });
  }

  // ---- Remix Studio (docs/REMIX.md; host only, except that ready remixes stream like tracks) ----
  // Jobs and the runtime setup are server-owned: started by a click on this computer, followed with GET.
  function requireRemix(req, url) {
    requireHost(req, url);
    if (!remix?.enabled) throw new HttpError(404, 'Remix Studio is not enabled');
    return remix;
  }

  async function remixRuntimeGet(req, res, url) {
    const r = requireRemix(req, url);
    sendJson(res, 200, { runtime: await r.runtime.state() });
  }

  async function remixRuntimeSetup(req, res, url) {
    const r = requireRemix(req, url);
    await readJson(req, 1024).catch(() => ({})); // body optional
    if (r.jobs.active) throw new HttpError(409, 'The remix engine is working on a job: wait for it to finish');
    const setup = r.runtime.setup();
    if (setup.state === 'error' && setup.error?.code === 'busy') throw new HttpError(409, setup.error.message);
    sendJson(res, 202, { setup });
  }

  async function remixRuntimeCancel(req, res, url) {
    const r = requireRemix(req, url);
    await readJson(req, 1024).catch(() => ({}));
    sendJson(res, 200, r.runtime.cancelSetup());
  }

  async function remixCreate(req, res, url) {
    const r = requireRemix(req, url);
    const body = await readJson(req, 4 * 1024);
    const result = await r.jobs.submit(body);
    if (!result.ok) {
      // refusals carry their code (e.g. a mashup's scorer code) so the page can explain them
      if (result.status === 409 && result.code) return sendJson(res, 409, { error: result.error, code: result.code });
      throw new HttpError(result.status, result.error);
    }
    sendJson(res, 202, { job: result.job });
  }

  /** ?name=<track id> (optional): a short id-shaped string, else 400. */
  function queryId(url, name) {
    const v = url.searchParams.get(name);
    if (v === null || v === '') return null;
    if (!TRACK_ID_RE.test(v)) throw new HttpError(404, 'Unknown track');
    return v;
  }

  function remixMashupCandidates(req, res, url) {
    const r = requireRemix(req, url);
    const raw = url.searchParams.get('limit');
    const limit = raw === null || raw === '' ? 10 : Number(raw);
    if (!Number.isInteger(limit) || limit < 1) throw new HttpError(400, 'limit must be a whole number from 1');
    const result = r.mashups.candidates({ vocal: queryId(url, 'vocal'), inst: queryId(url, 'inst'), limit });
    if (!result.ok) throw new HttpError(result.status, result.error);
    sendJson(res, 200, { candidates: result.candidates });
  }

  function remixMashupScore(req, res, url) {
    const r = requireRemix(req, url);
    const vocal = queryId(url, 'vocal');
    const inst = queryId(url, 'inst');
    if (!vocal || !inst) throw new HttpError(400, 'vocal and inst are required');
    const result = r.mashups.score(vocal, inst);
    if (!result.ok) throw new HttpError(result.status, result.error);
    sendJson(res, 200, result.result);
  }

  function remixJobs(req, res, url) {
    const r = requireRemix(req, url);
    sendJson(res, 200, { jobs: r.jobs.list() });
  }

  function requireJobId(id) {
    if (!JOB_ID_RE.test(id)) throw new HttpError(404, 'Unknown remix job');
    return id;
  }

  function remixJob(req, res, url, id) {
    const r = requireRemix(req, url);
    const job = r.jobs.get(requireJobId(id));
    if (!job) throw new HttpError(404, 'Unknown remix job');
    sendJson(res, 200, { job });
  }

  async function remixJobCancel(req, res, url, id) {
    const r = requireRemix(req, url);
    await readJson(req, 1024).catch(() => ({}));
    const result = r.jobs.cancel(requireJobId(id));
    if (!result.ok) throw new HttpError(result.status, result.error);
    sendJson(res, 200, { job: result.job });
  }

  async function remixJobRunNow(req, res, url, id) {
    const r = requireRemix(req, url);
    await readJson(req, 1024).catch(() => ({}));
    const result = r.jobs.runNow(requireJobId(id));
    if (!result.ok) throw new HttpError(result.status, result.error);
    sendJson(res, 200, { job: result.job });
  }

  async function remixAssets(req, res, url) {
    const r = requireRemix(req, url);
    sendJson(res, 200, { assets: r.assets.list(), usage: { assetBytes: r.assets.bytes(), stems: await r.stems.usage() } });
  }

  async function remixAssetDelete(req, res, url, id) {
    const r = requireRemix(req, url);
    if (!RX_ID_RE.test(id) || !r.assets.has(id)) throw new HttpError(404, 'Unknown remix');
    if (r.jobs.list().some((j) => j.assetId === id && (j.state === 'queued' || j.state === 'running'))) {
      throw new HttpError(409, 'That remix is being made right now');
    }
    // A running set may be playing this remix or have it queued (DJState carries no queue ids): its deck streams
    // the file with range requests, so deleting it now would stop the music mid-track.
    if (hub?.state?.running === true) {
      throw new HttpError(409, 'Remixes can be deleted after the set: the set may be playing this one');
    }
    await r.assets.remove(id);
    sendJson(res, 200, { ok: true });
  }

  /** This computer's processor, memory, graphics, NPU and the quality tier SONARA picked (server/hardware.js). Host only. */
  async function systemProfile(req, res, url) {
    requireHost(req, url);
    if (!hardware) throw new HttpError(404, 'Not available');
    sendJson(res, 200, { system: await hardware.profile() });
  }

  function remixSettingsGet(req, res, url) {
    const r = requireRemix(req, url);
    const { enabled, stemCacheGB, auto } = r.config;
    sendJson(res, 200, { settings: { enabled, stemCacheGB, auto } });
  }

  /** A partial update: { stemCacheGB?, auto? } (at least one). */
  async function remixSettingsSet(req, res, url) {
    const r = requireRemix(req, url);
    const body = await readJson(req, 1024);
    const gb = body?.stemCacheGB;
    const auto = body?.auto;
    if (gb === undefined && auto === undefined) throw new HttpError(400, 'Nothing to change: send stemCacheGB or auto');
    if (gb !== undefined && (typeof gb !== 'number' || !Number.isFinite(gb) || gb < MIN_STEM_CACHE_GB || gb > MAX_STEM_CACHE_GB)) {
      throw new HttpError(400, `stemCacheGB must be a number from ${MIN_STEM_CACHE_GB} to ${MAX_STEM_CACHE_GB}`);
    }
    if (auto !== undefined && !REMIX_AUTO_LEVELS.includes(auto)) throw new HttpError(400, `auto must be one of ${REMIX_AUTO_LEVELS.join(', ')}`);
    if (gb !== undefined) r.setStemCacheGB(gb);
    if (auto !== undefined) r.setAuto(auto);
    await saveConfig({ remix: r.savedConfig() });
    if (gb !== undefined) r.stems.prune().catch((err) => log('warn', `Stem cache cleanup failed: ${err.message}`));
    const { enabled, stemCacheGB, auto: level } = r.config;
    sendJson(res, 200, { settings: { enabled, stemCacheGB, auto: level } });
  }

  // ---- self-update (server/updater.js; host only) ----
  function requireUpdater(req, url) {
    requireHost(req, url);
    if (!updater) throw new HttpError(404, 'Not available');
    return updater;
  }

  async function updateGet(req, res, url) {
    sendJson(res, 200, { update: await requireUpdater(req, url).state() });
  }

  async function updateCheck(req, res, url) {
    const u = requireUpdater(req, url);
    await readJson(req, 1024).catch(() => ({})); // body optional
    sendJson(res, 200, { update: await u.check({ manual: true }) });
  }

  /** Starts the install job (202); 409 { error, blocked } when it cannot run now (set playing, nothing new, ...). */
  async function updateInstall(req, res, url) {
    const u = requireUpdater(req, url);
    await readJson(req, 1024).catch(() => ({}));
    const r = await u.install();
    // `error` carries the blocked code when there is one: the page turns it into its own (translated) text.
    if (!r.ok) return sendJson(res, r.status || 409, { error: r.blocked || r.error, message: r.error, blocked: r.blocked ?? null, update: await u.state() });
    sendJson(res, 202, { update: await u.state() });
    return undefined;
  }

  async function updateSettings(req, res, url) {
    const u = requireUpdater(req, url);
    const body = await readJson(req, 1024);
    if (!UPDATE_AUTO_LEVELS.includes(body?.auto)) throw new HttpError(400, `auto must be one of ${UPDATE_AUTO_LEVELS.join(', ')}`);
    sendJson(res, 200, { update: await u.setSettings({ auto: body.auto }) });
  }

  // Casting the live mix (server/cast.js): the host page uploads, a Chromecast on the network plays.
  const cast = createCastHub({ requireHost, lanUrls, log });

  // ---- routing ----
  const routes = [
    ...cast.routes,
    ['GET', /^\/api\/taste$/, getTaste],
    ['PUT', /^\/api\/taste$/, putTaste],
    ['GET', /^\/api\/health$/, health],
    ['GET', /^\/api\/host-token$/, hostToken],
    ['POST', /^\/api\/pair$/, pair],
    ['POST', /^\/api\/pairing\/regenerate$/, regeneratePairing],
    ['POST', /^\/api\/tokens\/revoke-all$/, revokeAll],
    ['GET', /^\/api\/library$/, listLibrary],
    ['POST', /^\/api\/library\/path$/, setLibraryPath],
    ['POST', /^\/api\/setlist\/paths$/, setlistPaths],
    ['GET', /^\/api\/track\/([^/]+)$/, streamTrack],
    ['GET', /^\/api\/artwork\/([^/]+)$/, artwork],
    ['GET', /^\/api\/analysis\/([^/]+)$/, getAnalysis],
    ['PUT', /^\/api\/analysis\/([^/]+)$/, putAnalysis],
    ['GET', /^\/api\/yt\/search$/, ytSearch],
    ['GET', /^\/api\/yt\/radio$/, ytRadio],
    ['POST', /^\/api\/plan$/, plan],
    ['GET', /^\/api\/ai$/, aiInfo],
    ['GET', /^\/api\/ai\/gpu$/, aiGpu],
    ['POST', /^\/api\/ai\/settings$/, aiSettings],
    ['POST', /^\/api\/ai\/test$/, aiTest],
    ['GET', /^\/api\/ai\/ollama$/, ollamaGet],
    ['POST', /^\/api\/ai\/ollama\/start$/, ollamaStart],
    ['POST', /^\/api\/ai\/ollama\/restart$/, ollamaRestart],
    ['GET', /^\/api\/ai\/ollama\/pull$/, ollamaPullState],
    ['POST', /^\/api\/ai\/ollama\/pull$/, ollamaPull],
    ['POST', /^\/api\/ai\/ollama\/pull\/cancel$/, ollamaPullCancel],
    ['GET', /^\/api\/ai\/setup$/, setupGet],
    ['POST', /^\/api\/ai\/setup$/, setupStart],
    ['POST', /^\/api\/ai\/setup\/cancel$/, setupCancel],
    ['GET', /^\/api\/ai\/openvino$/, openvinoGet],
    ['GET', /^\/api\/ai\/openvino\/setup$/, openvinoSetupGet],
    ['POST', /^\/api\/ai\/openvino\/setup$/, openvinoSetupStart],
    ['POST', /^\/api\/ai\/openvino\/setup\/cancel$/, openvinoSetupCancel],
    ['POST', /^\/api\/remix$/, remixCreate],
    ['GET', /^\/api\/remix\/runtime$/, remixRuntimeGet],
    ['POST', /^\/api\/remix\/runtime\/setup$/, remixRuntimeSetup],
    ['POST', /^\/api\/remix\/runtime\/cancel$/, remixRuntimeCancel],
    ['GET', /^\/api\/remix\/jobs$/, remixJobs],
    ['GET', /^\/api\/remix\/jobs\/([^/]+)$/, remixJob],
    ['POST', /^\/api\/remix\/jobs\/([^/]+)\/cancel$/, remixJobCancel],
    ['POST', /^\/api\/remix\/jobs\/([^/]+)\/run-now$/, remixJobRunNow],
    ['GET', /^\/api\/remix\/assets$/, remixAssets],
    ['DELETE', /^\/api\/remix\/assets\/([^/]+)$/, remixAssetDelete],
    ['GET', /^\/api\/remix\/mashup\/candidates$/, remixMashupCandidates],
    ['GET', /^\/api\/remix\/mashup\/score$/, remixMashupScore],
    ['GET', /^\/api\/system$/, systemProfile],
    ['GET', /^\/api\/remix\/settings$/, remixSettingsGet],
    ['POST', /^\/api\/remix\/settings$/, remixSettingsSet],
    ['GET', /^\/api\/update$/, updateGet],
    ['POST', /^\/api\/update\/check$/, updateCheck],
    ['POST', /^\/api\/update\/install$/, updateInstall],
    ['POST', /^\/api\/update\/settings$/, updateSettings],
  ];

  /** Handles /api/* requests. Returns false for paths that aren't API routes. */
  async function handleApi(req, res, url) {
    if (!url.pathname.startsWith('/api/')) return false;
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const matching = routes.filter(([, re]) => re.test(url.pathname));
    if (!matching.length) throw new HttpError(404, 'Not found');
    const route = matching.find(([m]) => m === method);
    if (!route) throw new HttpError(405, 'Method not allowed', { Allow: matching.map(([m]) => m).join(', ') });
    const [, re, handler] = route;
    const [, param] = re.exec(url.pathname);
    await handler(req, res, url, param);
    return true;
  }

  /**
   * Server boot: when the saved AI setting uses Ollama (provider Auto or Local, backend Ollama) and Ollama is
   * installed but not running, start it in the background (loopback only). Never downloads or installs anything.
   */
  handleApi.autostartAi = async () => {
    const s = planner.getSettings?.();
    if (!s || (s.provider !== 'auto' && s.provider !== 'local') || s.local?.backend !== 'ollama') return { ok: false, skipped: 'not-ollama' };
    const r = await ollama.autostart();
    if (r.ok && !r.skipped) await planner.status?.({ refresh: true }).catch(() => {});
    return r;
  };
  handleApi.ollama = ollama;
  handleApi.openvino = openvino;
  handleApi.remix = remix;
  handleApi.cast = cast;
  return handleApi;
}
