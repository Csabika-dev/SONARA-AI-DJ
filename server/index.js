// SONARA local server: static web app, REST API and the WebSocket hub for phone remotes.
// `npm start` runs it; tests use createServer({ port: 0, dataDir, musicDir, ... }).

import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PROVIDERS, cleanAiSettings, createPlanner } from './ai.js';
import { createApi, lanUrls } from './api.js';
import { createTasteFile } from './taste.js';
import { createAuth } from './auth.js';
import { HttpError, bearerToken, isLocalRequest, sendError } from './http-util.js';
import { CLOSE_CODES, createHub } from './hub.js';
import { createLibrary } from './library.js';
import { createUpdater } from './updater.js';
import { createHardware } from './hardware.js';
import { createRemix } from './remix/index.js';
import { LINK_PATHS, serveLinkPage, serveStatic } from './static.js';
import { DEFAULT_MAX_PAYLOAD, acceptWebSocket, rejectUpgrade } from './ws.js';
import { createYouTubeSearch } from './youtube.js';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_PORT = 4870;

function consoleLog(level, message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  if (level === 'error' || level === 'warn') console.error(line);
  else console.log(line);
}

async function readConfig(dataDir) {
  try {
    const config = JSON.parse(await readFile(path.join(dataDir, 'config.json'), 'utf8'));
    return config && typeof config === 'object' ? config : {};
  } catch {
    return {};
  }
}

async function writeConfig(dataDir, config) {
  await mkdir(dataDir, { recursive: true });
  const file = path.join(dataDir, 'config.json');
  await writeFile(`${file}.tmp`, JSON.stringify(config, null, 2));
  await rename(`${file}.tmp`, file);
}

function defaultMusicDir() {
  const candidate = path.join(os.homedir(), 'Music');
  return existsSync(candidate) ? candidate : null;
}

async function packageVersion() {
  try {
    return JSON.parse(await readFile(path.join(ROOT_DIR, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** data/config.json `ai` (lenient) plus the SONARA_AI_PROVIDER env override (startup only). */
export function resolveAiSettings(raw, envProvider, log = () => {}) {
  const settings = cleanAiSettings(raw);
  if (envProvider) {
    if (PROVIDERS.includes(envProvider)) settings.provider = envProvider;
    else log('warn', `SONARA_AI_PROVIDER must be one of ${PROVIDERS.join(', ')}; ignoring it`);
  }
  return settings;
}

/** Upgrade handler: authenticates, then hands the socket to the hub. */
function createUpgradeHandler({ auth, hub, sockets }) {
  return (req, socket, head) => {
    socket.on('error', () => {});
    // Upgraded sockets leave the HTTP server's bookkeeping; track them for shutdown.
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws') return rejectUpgrade(socket, 404, 'Not found');
    const role = url.searchParams.get('role');
    const token = url.searchParams.get('token') ?? bearerToken(req);
    if (role !== 'host' && role !== 'remote' && role !== 'agent') return rejectUpgrade(socket, 400, 'role must be host, remote or agent');
    if (role === 'host') {
      if (!isLocalRequest(req)) return rejectUpgrade(socket, 403, 'The host must run on this computer');
      if (!auth.isHostToken(token)) return rejectUpgrade(socket, 401, 'Host token required');
    } else if (role === 'agent') {
      // The MCP bridge (Claude Desktop / Claude Code) on this computer: loopback and the host token only.
      if (!isLocalRequest(req)) return rejectUpgrade(socket, 403, 'Agents must run on this computer');
      if (!auth.isHostToken(token)) return rejectUpgrade(socket, 401, 'Host token required');
    } else if (!auth.isValidToken(token)) {
      // Finish the handshake and close with an auth code: a refused HTTP upgrade reaches browser and
      // React Native clients only as close code 1006, which looks like a network drop, so a phone
      // whose token was revoked while it was offline would retry forever instead of pairing again.
      // The connection is never attached to the hub and receives no messages.
      const rejected = acceptWebSocket(req, socket, head, { maxPayload: 1024, heartbeatMs: 0 });
      rejected?.close(CLOSE_CODES.INVALID_TOKEN, 'Missing or invalid token');
      return undefined;
    }
    const conn = acceptWebSocket(req, socket, head, { maxPayload: DEFAULT_MAX_PAYLOAD });
    if (conn) hub.attach(conn, role);
    return undefined;
  };
}

/**
 * Creates and starts the server.
 * → { port, url, auth, hub, library, planner, youtube, remix, httpServer, ready, aiAutostarted, close() }
 * `ready` resolves when the first library scan has finished.
 */
export async function createServer({
  port = Number(process.env.PORT) || DEFAULT_PORT,
  host = '0.0.0.0',
  dataDir = path.join(ROOT_DIR, 'data'),
  musicDir,
  fetchImpl = globalThis.fetch,
  anthropicClient = null,
  aiSettings = null, // overrides data/config.json `ai` (tests)
  aiDetect = null, // local-AI detector override (tests); default probes Ollama / LM Studio with fetchImpl
  youtubeApiKey = process.env.YOUTUBE_API_KEY || null,
  rootDir = ROOT_DIR,
  log = consoleLog,
  ollamaOptions = {}, // fakes for the one-click Ollama helpers (tests)
  aiAutostart = false, // `npm start` passes true: start an installed Ollama when the saved AI setting uses it
  remixOptions = {}, // Remix Studio overrides (tests): { runtime, runtimeOptions, jobOptions, config }
  autoUpdate = false, // `npm start` passes true: check GitHub for new releases in the background (server/updater.js)
  updaterOptions = {}, // updater overrides (tests): { spawnImpl, fsImpl, exit, underLauncher, findGit, ... }
  exit = (code) => process.exit(code), // how the updater ends the process for a restart (main closes the server first)
} = {}) {
  await mkdir(dataDir, { recursive: true });
  const config = await readConfig(dataDir);
  const initialMusicDir = musicDir ?? config.musicDir ?? process.env.MUSIC_DIR ?? defaultMusicDir();

  const hub = createHub({ log });
  const auth = createAuth({
    dataDir,
    onPairingCodeChange: (code, reason) => {
      if (reason === 'too-many-failures') {
        // The startup banner showed the old code; print the new one so the terminal stays correct.
        log('warn', `Too many wrong pairing attempts: the pairing code is now ${code}`);
      }
      hub.notifyPairingCode(code, reason);
    },
  });
  await auth.load();
  const library = createLibrary({ dataDir, musicDir: initialMusicDir, log });
  await library.init();
  const planner = createPlanner({
    client: anthropicClient,
    log,
    fetchImpl,
    settings: resolveAiSettings(aiSettings ?? config.ai, process.env.SONARA_AI_PROVIDER, log),
    ...(aiDetect ? { detect: aiDetect } : {}),
  });
  const youtube = createYouTubeSearch({ fetchImpl, apiKey: youtubeApiKey });
  const version = await packageVersion();
  // Remix Studio (docs/REMIX.md): nothing is installed or started here; the queue resumes after the first scan.
  // Hardware profile (server/hardware.js): probed in the background, never blocks the start.
  let remixRuntime = null; // set below: the NPU counts as usable only when the remix engine's setup measured it
  const hardware = remixOptions.hardware ?? createHardware({ measured: () => ({ npu: remixRuntime?.accel?.npu ?? null, device: remixRuntime?.device ?? null }) });
  let hwProfile = null;
  hardware.profile().then((p) => {
    hwProfile = p;
    log('info', `Hardware: ${p.cpu.threads} threads, ${p.ramGB} GB RAM${p.gpus.length ? `, ${p.gpus.map((g) => g.name).join(' + ')}` : ''}${p.npu ? `, NPU: ${p.npu.name}${p.npu.driverOutdated ? ` (driver ${p.npu.driver}; ${p.npu.minDriver} or newer recommended)` : ''}` : ''} -> ${p.tier} tier`);
  }).catch(() => {});
  const remix = createRemix({
    dataDir, library, hub, log, version, config: remixOptions.config ?? config.remix,
    runtime: remixOptions.runtime ?? null,
    runtimeOptions: {
      cpuThreads: () => hwProfile?.settings.remixThreads ?? null,
      hardwareProfile: () => hardware.profile(), // the machine's architecture (emulated x64 Node on ARM64) and cards
      ...(remixOptions.runtimeOptions ?? {}),
    },
    jobOptions: remixOptions.jobOptions ?? {},
  });
  await remix.init();
  remixRuntime = remix.runtime ?? null;
  // Self-updater: a set counts as playing while the host page reports `running` (the same signal Remix Studio uses).
  const updater = createUpdater({
    rootDir,
    dataDir,
    version,
    fetchImpl,
    isSetRunning: () => hub.state?.running === true,
    log,
    config: config.update,
    saveConfig: async (patch) => writeConfig(dataDir, { ...(await readConfig(dataDir)), ...patch }),
    exit,
    ...updaterOptions,
  });
  const handleApi = createApi({
    auth,
    hub,
    library,
    planner,
    youtube,
    version,
    log,
    remix,
    taste: createTasteFile({ dataDir, log }), // data/taste.json (Like / Dislike / Ban, host only)
    saveConfig: async (patch) => writeConfig(dataDir, { ...(await readConfig(dataDir)), ...patch }),
    ollamaOptions,
    hardware,
    updater,
    fetchImpl,
  });

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (await handleApi(req, res, url)) return;
      if ((req.method === 'GET' || req.method === 'HEAD') && LINK_PATHS.includes(url.pathname)) return void (await serveLinkPage(req, res, rootDir));
      if ((req.method === 'GET' || req.method === 'HEAD') && (await serveStatic(req, res, rootDir, url.pathname))) return;
      throw new HttpError(404, 'Not found');
    } catch (err) {
      if (!(err instanceof HttpError)) log('error', `Request failed: ${err.stack || err.message}`);
      sendError(res, err);
    }
  });
  httpServer.headersTimeout = 20_000;
  httpServer.requestTimeout = 60_000;
  const upgradedSockets = new Set();
  httpServer.on('upgrade', createUpgradeHandler({ auth, hub, sockets: upgradedSockets }));
  httpServer.on('clientError', (err, socket) => socket.destroy());

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  const actualPort = httpServer.address().port;
  const ready = library.scan().catch((err) => log('error', `Library scan failed: ${err.message}`))
    .then(() => remix.start().catch((err) => log('warn', `Remix Studio could not start: ${err.message}`)))
    .then(() => { if (autoUpdate) updater.start(); });
  // After a reboot the free AI just works: start the installed Ollama in the background (never downloads).
  const aiAutostarted = aiAutostart && handleApi.autostartAi
    ? handleApi.autostartAi().catch((err) => { log('warn', `Could not start Ollama: ${err.message}`); return { ok: false }; })
    : Promise.resolve({ ok: false, skipped: 'off' });

  return {
    port: actualPort,
    url: `http://localhost:${actualPort}`,
    auth,
    hub,
    library,
    planner,
    youtube,
    remix,
    updater,
    httpServer,
    ready,
    aiAutostarted,
    async close() {
      updater.stop();
      handleApi.cast?.stop(); // open cast listeners end (a live stream never ends on its own)
      try { handleApi.openvino?.stop(); } catch { /* already stopped */ } // cancels its setup, stops the planner worker
      await remix.close().catch(() => {});
      hub.closeAll();
      for (const socket of upgradedSockets) socket.destroy();
      await new Promise((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
    },
  };
}

async function main() {
  let app = null;
  let closing = null;
  // Idempotent: Ctrl+C can arrive twice (from the console and from server/launcher.js).
  const closeAndExit = (code) => {
    closing ??= (app ? app.close() : Promise.resolve()).catch(() => {}).then(() => process.exit(code));
    return closing;
  };
  app = await createServer({ aiAutostart: true, autoUpdate: true, exit: closeAndExit });
  const lines = [
    '',
    '  SONARA is running',
    `  On this computer:  ${app.url}`,
    ...lanUrls(app.port).map((url) => `  On your network:   ${url}`),
    `  Phone pairing code: ${app.auth.pairingCode}`,
    `  Music folder: ${app.library.musicDir ?? '(not set: choose one in Settings)'}`,
    '',
  ];
  console.log(lines.join('\n'));
  const shutdown = () => closeAndExit(0);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
