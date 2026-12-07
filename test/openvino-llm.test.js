// The free AI planner on the laptop's own graphics / NPU (server/openvino-llm.js, docs/FREE-AI.md 2.8): device support,
// the measured device choice and the Auto preference, the download allowlist and manifest checks, the worker protocol,
// the setup job (needs-engine, packages, download, verify, measure, test, select, cancel, resume), the planner's
// backend choice and the host-only routes. Everything is fake: no network, no Python, no GPU, no NPU.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { LOCAL_BACKEND_CHOICES, createPlanner, validateAiPatch } from '../server/ai.js';
import { createApi } from '../server/api.js';
import { HttpError, sendError } from '../server/http-util.js';
import {
  LLM_WORKER_SCRIPT, MEASURE_FILE, MODEL_BYTES, MODEL_MAX_BYTES, OV_MODEL, PIPELINE, apiUrl, checkApiManifest, chooseLlmDevice,
  createAllowlistFetch, createOpenvinoLlm, describeWorkerError, deviceSupport, estimatePlanMs, gitBlobSha1, isAllowedDownloadUrl,
  needsCpuMeasure, nvidiaWorks, resolveUrl, venvPythonPath, workerEnv,
} from '../server/openvino-llm.js';
import { pickLocal } from '../src/ai/localLlm.js';
import { sleep, waitFor } from './remix-fakes.js';

const roots = [];
after(async () => { for (const r of roots) await rm(r, { recursive: true, force: true }); });
async function tmp() {
  const d = await mkdtemp(path.join(os.tmpdir(), 'sonara-ov-'));
  roots.push(d);
  return d;
}

const SPEC = {
  label: 'Arc sunrise',
  segments: [{ share: 1, genres: ['deep house'], energyStart: 0.3, energyEnd: 0.6, bpmMin: 118, bpmMax: 123 }],
  familiarity: 0.5,
  searchQueries: ['Bicep Glue'],
};

const INTEL = { cpu: { name: 'Intel(R) Core(TM) Ultra 9 285H', threads: 16 }, gpus: [{ name: 'Intel Arc 140T GPU', vendor: 'intel' }], npu: { name: 'Intel AI Boost' } };
const INTEL_NVIDIA = { ...INTEL, gpus: [...INTEL.gpus, { name: 'NVIDIA GeForce RTX 5070 Ti Laptop GPU', vendor: 'nvidia' }] };

describe('devices and the Auto preference', () => {
  test('deviceSupport: Intel graphics and NPU; preferred when no NVIDIA card works', () => {
    const s = deviceSupport(INTEL, { platform: 'win32', arch: 'x64' });
    assert.deepEqual(s.igpu, { name: 'Intel Arc 140T GPU' });
    assert.equal(s.npu.name, 'Intel AI Boost');
    assert.equal(s.supported, true);
    assert.equal(s.preferred, true);
    // An NVIDIA card in the profile: Ollama plans (on CUDA) first …
    assert.equal(deviceSupport(INTEL_NVIDIA, { platform: 'win32', arch: 'x64' }).preferred, false);
    // … unless the remix engine's setup found it not working (switched off): then this backend is preferred.
    assert.equal(deviceSupport(INTEL_NVIDIA, { platform: 'win32', arch: 'x64', runtimeDevice: 'igpu' }).preferred, true);
    assert.equal(deviceSupport(INTEL, { platform: 'win32', arch: 'x64', runtimeDevice: 'cuda' }).preferred, false);
    assert.equal(nvidiaWorks(INTEL_NVIDIA, null), true);
    assert.equal(nvidiaWorks(INTEL_NVIDIA, 'cpu'), false);
    assert.equal(deviceSupport({ ...INTEL, gpus: [], npu: null }, { platform: 'win32', arch: 'x64' }).reason, 'none');
    assert.equal(deviceSupport(null).present, false);
    assert.equal(deviceSupport({ cpu: { name: 'AMD Ryzen AI 9' }, gpus: [{ name: 'AMD Radeon 890M', vendor: 'amd' }], npu: { name: 'AMD IPU Device' } }, { platform: 'win32', arch: 'x64' }).reason, 'vendor');
    // The PCI ID's vendor decides, not the name (an AMD NPU in a profile whose processor name says Intel).
    assert.equal(deviceSupport({ cpu: { name: 'Intel Core' }, gpus: [], npu: { name: 'NPU', vendor: 'amd', family: 'xdna2' } }, { platform: 'win32', arch: 'x64' }).reason, 'vendor');
    assert.equal(deviceSupport({ cpu: { name: 'x' }, gpus: [], npu: { name: 'NPU', vendor: 'intel' } }, { platform: 'win32', arch: 'x64' }).supported, true);
    assert.equal(deviceSupport(INTEL, { platform: 'darwin', arch: 'arm64' }).reason, 'platform');
    assert.equal(deviceSupport(INTEL, { platform: 'darwin', arch: 'arm64' }).preferred, false);
    // An NPU alone (no Intel graphics listed) is enough.
    assert.equal(deviceSupport({ ...INTEL, gpus: [] }, { platform: 'linux', arch: 'x64' }).supported, true);
  });

  test('chooseLlmDevice: the integrated GPU whenever it works; the NPU only without it and when faster than the processor', () => {
    const m = (tokPerS, ttftMs = 1000) => ({ ok: true, tokPerS, ttftMs });
    // Measured on a Core Ultra 9 285H (Arc 140T, NPU on driver 32.0.100.3159).
    assert.equal(chooseLlmDevice({ igpu: m(52.5, 3987), npu: m(5.32, 3726) }), 'igpu');
    assert.equal(needsCpuMeasure({ igpu: m(52.5), npu: m(5.3) }), false);
    assert.equal(chooseLlmDevice({ igpu: m(20), npu: m(60), cpu: m(30) }), 'igpu', 'graphics first, even when the NPU is faster');
    assert.equal(needsCpuMeasure({ igpu: m(20), npu: m(60) }), false, 'a working GPU: the processor is not needed');
    assert.equal(needsCpuMeasure({ igpu: { ok: false }, npu: m(5.3) }), true);
    assert.equal(chooseLlmDevice({ npu: m(50) }), null, 'the NPU needs a processor measurement');
    assert.equal(chooseLlmDevice({ igpu: { ok: false }, npu: m(5.3), cpu: m(41) }), null, 'slower than the processor');
    assert.equal(chooseLlmDevice({ npu: m(50), cpu: m(41) }), 'npu');
    assert.equal(chooseLlmDevice({}), null);
    assert.ok(Math.abs(estimatePlanMs(m(40, 1000)) - 11000) < 1);
    assert.equal(estimatePlanMs({ ok: false }), Infinity);
  });

  test('pickLocal: OpenVINO when chosen; Auto takes it first only when preferred, else after Ollama / LM Studio', () => {
    const ollama = { running: true, url: 'http://127.0.0.1:11434', models: [{ id: 'qwen3:8b' }] };
    const off = { running: false, url: 'http://127.0.0.1:1234', models: [] };
    const ov = (preferred) => ({ running: true, url: null, models: [{ id: OV_MODEL.id, label: 'Qwen' }], model: OV_MODEL.id, preferred });
    assert.deepEqual(pickLocal({ ollama, lmstudio: off, openvino: ov(false) }, { backend: 'openvino' }), { backend: 'openvino', url: null, model: OV_MODEL.id });
    assert.equal(pickLocal({ ollama, lmstudio: off, openvino: ov(true) }, { backend: 'auto' }).backend, 'openvino');
    assert.equal(pickLocal({ ollama, lmstudio: off, openvino: ov(false) }, { backend: 'auto' }).backend, 'ollama');
    assert.equal(pickLocal({ ollama: { ...ollama, running: false }, lmstudio: off, openvino: ov(false) }, { backend: 'auto' }).backend, 'openvino');
    assert.equal(pickLocal({ ollama, lmstudio: off, openvino: { ...ov(true), running: false } }, { backend: 'auto' }).backend, 'ollama');
    assert.equal(pickLocal({ ollama, lmstudio: off }, { backend: 'openvino' }), null);
    assert.equal(pickLocal({ ollama, lmstudio: off, openvino: ov(true) }, { backend: 'ollama' }).backend, 'ollama');
    // A model the user picked by name still wins in Auto.
    assert.equal(pickLocal({ ollama, lmstudio: off, openvino: ov(true) }, { backend: 'auto', model: 'qwen3:8b' }).backend, 'ollama');
  });

  test('settings accept the openvino backend', () => {
    assert.ok(LOCAL_BACKEND_CHOICES.includes('openvino'));
    const r = validateAiPatch({ provider: 'local', local: { backend: 'openvino', model: null } });
    assert.equal(r.ok, true);
    assert.equal(r.value.local.backend, 'openvino');
  });
});

describe('downloads', () => {
  test('allowlist: HTTPS to huggingface.co and *.hf.co only', () => {
    for (const ok of ['https://huggingface.co/x', 'https://cas-bridge.xethub.hf.co/a?b=1', 'https://us.aws.cdn.hf.co/xet', 'https://cdn-lfs-us-1.hf.co/r']) {
      assert.equal(isAllowedDownloadUrl(ok), true, ok);
    }
    for (const bad of ['http://huggingface.co/x', 'https://evil.example/x', 'https://huggingface.co.evil.example/x', 'https://xhf.co/x',
      'https://hf.co.evil.example/x', 'https://user:pw@huggingface.co/x', 'https://huggingface.co:8443/x', 'not a url', 'file:///C:/x']) {
      assert.equal(isAllowedDownloadUrl(bad), false, bad);
    }
  });

  test('the pinned model: an exact revision, every file with a size and a hash, under the cap', () => {
    assert.match(OV_MODEL.revision, /^[0-9a-f]{40}$/);
    assert.equal(OV_MODEL.license, 'Apache-2.0');
    for (const f of OV_MODEL.files) {
      assert.ok(f.size > 0, f.name);
      assert.ok(/^[0-9a-f]{64}$/.test(f.sha256 || '') || /^[0-9a-f]{40}$/.test(f.blobId || ''), f.name);
    }
    assert.ok(OV_MODEL.files.some((f) => f.name === 'openvino_model.xml'));
    assert.ok(MODEL_BYTES < MODEL_MAX_BYTES);
    assert.match(resolveUrl(OV_MODEL, 'config.json'), new RegExp(`^https://huggingface\\.co/OpenVINO/.+/resolve/${OV_MODEL.revision}/config\\.json$`));
    assert.equal(isAllowedDownloadUrl(apiUrl(OV_MODEL)), true);
  });

  test('redirects are followed by hand and must stay on the allowlist; the Range header goes along', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, redirect: init.redirect, range: init.headers?.Range });
      if (url === 'https://huggingface.co/a') return new Response(null, { status: 302, headers: { location: 'https://cas-bridge.xethub.hf.co/blob' } });
      if (url.startsWith('https://huggingface.co/rel')) return new Response(null, { status: 307, headers: { location: '/api/resolve-cache/x' } });
      if (url.startsWith('https://huggingface.co/evil')) return new Response(null, { status: 302, headers: { location: 'https://evil.example/blob' } });
      if (url.startsWith('https://huggingface.co/loop')) return new Response(null, { status: 302, headers: { location: 'https://huggingface.co/loop' } });
      return new Response('data', { status: 200 });
    };
    const f = createAllowlistFetch(fetchImpl);
    assert.equal(await (await f('https://huggingface.co/a', { headers: { Range: 'bytes=5-' } })).text(), 'data');
    assert.deepEqual(calls.map((c) => [c.url, c.redirect, c.range]), [
      ['https://huggingface.co/a', 'manual', 'bytes=5-'], ['https://cas-bridge.xethub.hf.co/blob', 'manual', 'bytes=5-']]);
    assert.equal((await f('https://huggingface.co/rel')).status, 200);
    assert.equal(calls.at(-1).url, 'https://huggingface.co/api/resolve-cache/x');
    await assert.rejects(f('https://huggingface.co/evil'), (e) => e.code === 'insecure' && /evil\.example/.test(e.message));
    assert.ok(!calls.some((c) => c.url.includes('evil.example')), 'the refused host is never contacted');
    await assert.rejects(f('https://huggingface.co/loop'), /Too many redirects/);
    await assert.rejects(f('http://huggingface.co/x'), (e) => e.code === 'insecure');
  });

  test('checkApiManifest compares sizes and hashes for the pinned revision', () => {
    const body = {
      sha: OV_MODEL.revision,
      siblings: OV_MODEL.files.map((f) => ({ rfilename: f.name, size: f.size, ...(f.blobId ? { blobId: f.blobId } : {}), ...(f.sha256 ? { lfs: { sha256: f.sha256, size: f.size } } : {}) })),
    };
    assert.deepEqual(checkApiManifest(OV_MODEL, body), { ok: true });
    const bin = body.siblings.find((s) => s.rfilename === 'openvino_model.bin');
    assert.match(checkApiManifest(OV_MODEL, { ...body, siblings: body.siblings.map((s) => (s === bin ? { ...s, lfs: { ...s.lfs, sha256: '0'.repeat(64) } } : s)) }).error, /checksum/);
    assert.match(checkApiManifest(OV_MODEL, { ...body, siblings: body.siblings.map((s) => (s === bin ? { ...s, lfs: { ...s.lfs, size: 1 } } : s)) }).error, /size/);
    assert.match(checkApiManifest(OV_MODEL, { ...body, siblings: body.siblings.filter((s) => s !== bin) }).error, /missing/);
    assert.match(checkApiManifest(OV_MODEL, { ...body, sha: 'f'.repeat(40) }).error, /revision/);
    assert.equal(checkApiManifest(OV_MODEL, null).ok, false);
  });

  test('gitBlobSha1 is git’s blob hash', () => {
    assert.equal(gitBlobSha1(Buffer.from('hello\n')), 'ce013625030ba8dba906f756967f9e9ca394464a');
  });
});

describe('worker environment and errors', () => {
  test('OpenVINO and Hugging Face telemetry are off, the hub is offline', () => {
    const env = workerEnv({ PATH: 'x' });
    assert.equal(env.OPENVINO_TELEMETRY_OPTOUT, '1');
    assert.equal(env.HF_HUB_DISABLE_TELEMETRY, '1');
    assert.equal(env.HF_HUB_OFFLINE, '1');
    assert.equal(env.PATH, 'x');
  });

  test('the remix engine’s Python and the worker script', () => {
    assert.equal(venvPythonPath('C:\\L\\Sonara\\remix', 'win32'), 'C:\\L\\Sonara\\remix\\venv\\Scripts\\python.exe');
    assert.equal(venvPythonPath('/d/remix-runtime', 'linux'), '/d/remix-runtime/venv/bin/python');
    assert.match(LLM_WORKER_SCRIPT, /llm_worker\.py$/);
    assert.ok(existsSync(LLM_WORKER_SCRIPT));
  });

  test('worker errors become planner codes without paths', () => {
    assert.equal(describeWorkerError({ code: 'no-device' }).code, 'unreachable');
    assert.equal(describeWorkerError({ code: 'prompt-too-long' }).code, 'http');
    assert.equal(describeWorkerError({ code: 'aborted' }).code, 'timeout');
    assert.doesNotMatch(describeWorkerError({ code: 'internal', message: 'boom in C:\\Users\\someone\\x.py' }).error, /someone/);
  });
});

// ---------------------------------------------------------------------------------------------- fakes

function fakeChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.pid = 4343;
  c.killed = false;
  c.stdin = { write: (t) => { c.emit('stdin', t); return true; }, end: () => {} };
  c.kill = () => { if (c.killed) return; c.killed = true; setTimeout(() => { c.emit('exit', null); c.emit('close', null); }, 1); };
  c.exit = (code, out = '', err = '') => setTimeout(() => {
    if (out) c.stdout.emit('data', Buffer.from(out));
    if (err) c.stderr.emit('data', Buffer.from(err));
    c.emit('exit', code);
    c.emit('close', code);
  }, 1);
  return c;
}

/** A tiny model for the setup job: three files with real hashes. */
function tinyModel() {
  const contents = { 'openvino_model.xml': '<net/>', 'openvino_model.bin': 'weights'.repeat(50), 'config.json': '{}' };
  const files = Object.entries(contents).map(([name, text]) => {
    const buf = Buffer.from(text);
    return name.endsWith('.bin')
      ? { name, size: buf.length, sha256: createHash('sha256').update(buf).digest('hex') }
      : { name, size: buf.length, blobId: gitBlobSha1(buf) };
  });
  const model = { id: 'tiny-int4-ov', name: 'Tiny', repo: 'OpenVINO/tiny-int4-ov', revision: 'a'.repeat(40), license: 'Apache-2.0', licenseUrl: 'https://huggingface.co/x', url: 'https://huggingface.co/OpenVINO/tiny-int4-ov', files };
  return { model, contents };
}

/**
 * A fake computer: hardware, remix runtime, Hugging Face (API + files behind a CDN redirect), the venv's Python
 * (import check), uv, and the worker process.
 */
function fakeWorld({ profile = INTEL, engineReady = true, packages = true, reply = JSON.stringify(SPEC), speeds = { igpu: 52.5, npu: 5.3, cpu: 41 } } = {}) {
  const { model, contents } = tinyModel();
  const world = {
    model, contents, reply,
    profile, engine: { ready: engineReady, state: 'idle' },
    packages, uvRuns: [], spawns: [], workers: [], requests: [], fetches: [],
    activated: 0, holdDownload: null, holdGenerate: null, workerError: null, tamper: null, apiBody: null, priority: [],
    speeds, missing: new Set(),
  };
  world.hardware = { profile: async () => world.profile };
  world.runtime = { get ready() { return world.engine.ready; }, get device() { return world.engine.device ?? null; }, setupState: () => ({ state: world.engine.state }) };
  world.fetchImpl = async (url, init = {}) => {
    world.fetches.push(url);
    const u = new URL(url);
    if (u.pathname.startsWith('/api/models/')) {
      return new Response(JSON.stringify(world.apiBody ?? {
        sha: model.revision,
        siblings: model.files.map((f) => ({ rfilename: f.name, size: f.size, ...(f.blobId ? { blobId: f.blobId } : {}), ...(f.sha256 ? { lfs: { sha256: f.sha256, size: f.size } } : {}) })),
      }), { status: 200 });
    }
    if (u.hostname === 'huggingface.co' && u.pathname.includes('/resolve/')) {
      const name = decodeURIComponent(u.pathname.split('/').pop());
      return new Response(null, { status: 302, headers: { location: `https://${world.cdnHost || 'cas-bridge.xethub.hf.co'}/${name}` } });
    }
    if (isAllowedDownloadUrl(url) && u.hostname !== 'huggingface.co') {
      const name = u.pathname.slice(1);
      if (world.holdDownload && name.endsWith('.bin')) {
        await new Promise((resolve, reject) => {
          world.releaseDownload = resolve;
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        });
      }
      const body = world.tamper === name ? 'X'.repeat(Buffer.byteLength(contents[name])) : contents[name];
      return new Response(body, { status: 200, headers: { etag: `"${name}"`, 'content-length': String(Buffer.byteLength(body)) } });
    }
    throw new TypeError(`unexpected fetch ${url}`);
  };
  world.spawnImpl = (bin, args, opts) => {
    world.spawns.push({ bin, args, env: opts?.env });
    const c = fakeChild();
    if (args.includes('-c')) { // the import check
      c.exit(world.packages ? 0 : 1, world.packages ? 'ok\n' : '', world.packages ? '' : 'ModuleNotFoundError: openvino_genai');
      return c;
    }
    if (args[0] === 'pip') {
      world.uvRuns.push(args);
      world.packages = true;
      c.exit(0);
      return c;
    }
    // the worker
    world.workers.push(c);
    setTimeout(() => c.stdout.emit('data', Buffer.from('{"type":"ready","protocol":1}\n')), 1);
    c.on('stdin', (text) => {
      for (const line of String(text).split('\n').filter(Boolean)) {
        const req = JSON.parse(line);
        world.requests.push(req);
        const send = (o) => c.stdout.emit('data', Buffer.from(`${JSON.stringify({ id: req.id, ...o })}\n`));
        const missing = (d) => world.missing.has(d) && send({ type: 'error', code: 'no-device', message: `The ${d} is not available right now` });
        if (req.cmd === 'load') {
          if (missing(req.args.device)) continue;
          send({ type: 'progress', stage: 'load', frac: 0.5 });
          send({ type: 'result', result: { device: req.args.device, loadMs: 4200, fresh: true } });
        } else if (req.cmd === 'generate') {
          if (missing(req.args.device)) continue;
          const measure = req.args.maxNewTokens === 48;
          const answer = () => {
            if (world.workerError && !measure) return send({ type: 'error', ...world.workerError });
            const tokPerS = world.speeds[req.args.device];
            return send({ type: 'result', result: { text: measure ? '{"segments": [' : world.reply, ms: 2100, device: req.args.device, ttftMs: 380.5, tokens: measure ? 48 : 140, tokPerS, loadMs: null } });
          };
          if (world.holdGenerate && !measure) world.holdGenerate.then(answer); else answer();
        } else if (req.cmd === 'unload') {
          send({ type: 'result', result: { unloaded: true } });
        } else send({ type: 'error', code: 'bad-request', message: 'Unknown command' });
      }
    });
    return c;
  };
  return world;
}

async function makeOv(world, over = {}) {
  const root = await tmp();
  world.root = root;
  return createOpenvinoLlm({
    hardware: world.hardware,
    runtime: world.runtime,
    runtimeDir: path.join(root, 'remix'),
    modelsDir: path.join(root, 'models'),
    spawnImpl: world.spawnImpl,
    fetchImpl: world.fetchImpl,
    platform: 'win32',
    arch: 'x64',
    env: { PATH: '', PROGRAM: 'x' },
    model: world.model,
    activate: async () => { world.activated++; },
    findUv: async () => path.join(root, 'remix', 'bin', 'uv.exe'),
    stallMs: 5000,
    ...over,
  });
}

describe('worker protocol (through plan)', () => {
  test('plans on the measured device: the right Python, script, telemetry off, below-normal priority, the NPU shape only on the NPU', async () => {
    const world = fakeWorld();
    const priorities = [];
    const ov = await makeOv(world, {
      makeWorker: (opts) => {
        const real = createWorkerClientProxy(opts);
        return { ...real, request: real.request, setPriority: (l) => priorities.push(l), stop: real.stop, get running() { return real.running; }, get busy() { return real.busy; } };
      },
    });
    // Before the setup: not installed → no worker.
    const before = await ov.plan({ text: 'deep house' });
    assert.equal(before.ok, false);
    assert.equal(before.code, 'unreachable');
    assert.equal(world.workers.length, 0);

    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running', 5000);
    assert.equal(ov.setupState().state, 'done', JSON.stringify(ov.setupState().error));
    const r = await ov.plan({ moodId: 'custom', text: 'warm deep house' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.raw, SPEC);
    assert.equal(r.stats.tokPerS, 52.5);
    assert.equal(r.stats.device, 'igpu');
    const spawn = world.spawns.find((x) => x.args.some((arg) => /llm_worker\.py$/.test(arg)));
    assert.match(spawn.bin, /venv[\\/]Scripts[\\/]python\.exe$/);
    assert.equal(spawn.env.OPENVINO_TELEMETRY_OPTOUT, '1');
    assert.equal(spawn.env.HF_HUB_DISABLE_TELEMETRY, '1');
    assert.deepEqual(priorities, ['below-normal']);
    const gen = world.requests.filter((q) => q.cmd === 'generate').at(-1);
    assert.equal(gen.args.device, 'igpu');
    assert.equal(gen.args.maxPromptLen, PIPELINE.maxPromptLen);
    assert.match(gen.args.system, /JSON/);
    assert.match(gen.args.user, /warm deep house/);
    assert.equal(gen.args.schema.type, 'object');
    assert.match(gen.args.cacheDir, /cache-igpu$/);
    ov.stop();
  });

  test('concurrent plans queue behind each other (never "busy"); bad JSON and worker errors become codes', async () => {
    const world = fakeWorld();
    const ov = await makeOv(world);
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running', 5000);
    let release;
    world.holdGenerate = new Promise((r) => { release = r; });
    const a = ov.plan({ text: 'alpha vibe' });
    const b = ov.plan({ text: 'bravo vibe' });
    await sleep(20);
    assert.equal(world.requests.filter((q) => q.cmd === 'generate' && /alpha vibe|bravo vibe/.test(q.args.user)).length, 1, 'the second waits');
    release();
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.ok, true);
    assert.equal(rb.ok, true);
    world.holdGenerate = null;

    world.reply = 'Sure! Here is a set.';
    const bad = await ov.plan({ text: 'x' });
    assert.equal(bad.code, 'bad-json');
    world.reply = JSON.stringify(SPEC);
    ov.stop();
  });

  test('the chosen device is missing (graphics switched off): a clear error, never another device', async () => {
    const world = fakeWorld();
    const ov = await makeOv(world);
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running', 5000);
    world.missing.add('igpu');
    const before = world.requests.length;
    const r = await ov.plan({ text: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'unreachable');
    assert.match(r.error, /igpu is not available.*setup again/);
    const asked = world.requests.slice(before).filter((q) => q.cmd === 'generate').map((q) => q.args.device);
    assert.deepEqual(asked, ['igpu'], 'no fallback to the NPU or the processor');
    ov.stop();
  });

  test('a timeout stops the worker; the next plan starts a new one', async () => {
    const world = fakeWorld();
    const ov = await makeOv(world);
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running', 5000);
    world.holdGenerate = new Promise(() => {}); // never answers
    const r = await ov.plan({ text: 'slow', timeoutMs: 30 });
    assert.equal(r.code, 'timeout');
    await waitFor(() => world.workers.at(-1).killed);
    world.holdGenerate = null;
    const again = await ov.plan({ text: 'fast' });
    assert.equal(again.ok, true);
    assert.ok(world.workers.length >= 2);
    ov.stop();
  });
});

// The real worker client (server/remix/runtime.js) behind a pass-through, so the test can watch setPriority.
import { createWorkerClient } from '../server/remix/runtime.js';
function createWorkerClientProxy(opts) { return createWorkerClient({ ...opts, setPriorityImpl: () => {} }); }

describe('setup job', () => {
  test('no device, an unsupported one, Remix Studio off → errors; no engine → needs-engine and nothing downloaded', async () => {
    const none = fakeWorld({ profile: { ...INTEL, gpus: [], npu: null } });
    let ov = await makeOv(none);
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running');
    assert.equal(ov.setupState().error.code, 'none');

    const amd = fakeWorld({ profile: { cpu: { name: 'AMD Ryzen AI 9' }, gpus: [{ name: 'AMD Radeon 890M', vendor: 'amd' }], npu: { name: 'AMD IPU Device' } } });
    ov = await makeOv(amd);
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running');
    assert.equal(ov.setupState().error.code, 'vendor');

    const off = fakeWorld();
    ov = await makeOv(off, { runtime: null });
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running');
    assert.equal(ov.setupState().error.code, 'no-engine');

    const noEngine = fakeWorld({ engineReady: false });
    ov = await makeOv(noEngine);
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running');
    assert.equal(ov.setupState().state, 'needs-engine');
    assert.equal(ov.setupState().needs, 'engine');
    assert.equal(noEngine.fetches.length, 0);
    assert.equal(noEngine.spawns.length, 0);
    const info = await ov.info();
    assert.equal(info.engine.installed, false);
    assert.equal(info.supported, true);
  });

  test('full run: packages → download (via the CDN) → verify → measure → test → select; the second run skips the download', async () => {
    const world = fakeWorld({ packages: false });
    const ov = await makeOv(world, { env: { PATH: '', PROGRAM: 'x', UV_EXTRA_INDEX_URL: 'https://elsewhere.example/simple', PIP_INDEX_URL: 'https://elsewhere.example/simple' } });
    const percents = [];
    const job = ov.setup();
    assert.equal(job.state, 'running');
    await waitFor(() => { percents.push(ov.setupState().percent); return ov.setupState().state !== 'running'; }, 5000);
    const done = ov.setupState();
    assert.equal(done.state, 'done', JSON.stringify(done.error));
    assert.deepEqual(done.plan, ['check', 'packages', 'download', 'verify', 'measure', 'test', 'select']);
    assert.equal(done.percent, 100);
    assert.equal(done.device, 'igpu');
    assert.equal(done.test.label, 'Arc sunrise');
    assert.equal(done.test.loadMs, 4200);
    assert.equal(done.measured.igpu.tokPerS, 52.5);
    assert.equal(done.measured.npu.tokPerS, 5.3);
    assert.equal(done.measured.cpu, undefined, 'the processor is only measured when the NPU could win');
    assert.equal(world.activated, 1);
    assert.equal(world.uvRuns.length, 1);
    assert.ok(world.uvRuns[0].some((a) => /^openvino-genai/.test(a)));
    const pip = world.spawns.find((x) => x.args[0] === 'pip');
    assert.equal(pip.env.UV_EXTRA_INDEX_URL, undefined, 'an inherited index never reaches uv');
    assert.equal(pip.env.PIP_INDEX_URL, undefined);
    assert.equal(pip.env.UV_NO_CONFIG, '1');
    for (let i = 1; i < percents.length; i++) assert.ok(percents[i] >= percents[i - 1], 'the bar never goes back');
    assert.ok(world.fetches.some((u) => u.startsWith('https://cas-bridge.xethub.hf.co/')), 'files came through the CDN redirect');
    assert.ok(world.fetches.every((u) => isAllowedDownloadUrl(u)));
    const marker = JSON.parse(await readFile(path.join(world.root, 'models', world.model.id, 'sonara-model.json'), 'utf8'));
    assert.equal(marker.revision, world.model.revision);
    const stored = JSON.parse(await readFile(path.join(world.root, 'models', world.model.id, MEASURE_FILE), 'utf8'));
    assert.equal(stored.device, 'igpu');
    const info = await ov.info();
    assert.equal(info.model.installed, true);
    assert.equal(info.device, 'igpu');
    assert.ok(!JSON.stringify(info).includes(world.root), 'no paths reach the page');
    const st = await ov.status();
    assert.equal(st.running, true);
    assert.equal(st.preferred, true);
    assert.equal(st.device, 'igpu');
    assert.match(st.models[0].label, /Intel graphics/);

    const fetched = world.fetches.length;
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running', 5000);
    assert.equal(ov.setupState().state, 'done');
    assert.deepEqual(ov.setupState().plan, ['check', 'measure', 'test', 'select']);
    assert.equal(world.fetches.length, fetched, 'nothing downloaded again');
    ov.stop();
  });

  test('graphics first; the NPU only without working graphics and when faster than the processor', async () => {
    const both = fakeWorld({ speeds: { igpu: 20, npu: 60, cpu: 30 } });
    let ov = await makeOv(both);
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running', 5000);
    assert.equal(ov.setupState().device, 'igpu', 'working graphics win even when the NPU is faster');
    assert.equal(ov.setupState().measured.cpu, undefined);
    ov.stop();

    const fast = fakeWorld({ speeds: { igpu: 20, npu: 60, cpu: 30 } });
    fast.missing.add('igpu');
    ov = await makeOv(fast);
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running', 5000);
    assert.equal(ov.setupState().device, 'npu');
    assert.equal(ov.setupState().measured.cpu.tokPerS, 30);
    const gen = fast.requests.filter((q) => q.cmd === 'generate').at(-1);
    assert.equal(gen.args.device, 'npu');
    assert.equal(gen.args.minResponseLen, PIPELINE.minResponseLen);
    ov.stop();

    const slow = fakeWorld({ profile: { ...INTEL, gpus: [] }, speeds: { npu: 5.3, cpu: 41 } });
    ov = await makeOv(slow);
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running', 5000);
    assert.equal(ov.setupState().state, 'error');
    assert.equal(ov.setupState().error.code, 'slower');
    assert.equal(slow.activated, 0);
    ov.stop();

    const noGpu = fakeWorld();
    noGpu.missing.add('igpu');
    ov = await makeOv(noGpu);
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running', 5000);
    assert.equal(ov.setupState().measured.igpu.ok, false);
    assert.equal(ov.setupState().error.code, 'slower', 'NPU 5.3 tokens/s against the processor’s 41');
    ov.stop();
  });

  test('a file that does not match its checksum is deleted and the job stops; the next run downloads it again', async () => {
    const world = fakeWorld();
    world.tamper = 'openvino_model.bin';
    const ov = await makeOv(world);
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running', 5000);
    assert.equal(ov.setupState().state, 'error');
    assert.equal(ov.setupState().error.code, 'checksum');
    assert.equal(existsSync(path.join(world.root, 'models', world.model.id, 'openvino_model.bin')), false);
    assert.equal(world.activated, 0);
    world.tamper = null;
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running', 5000);
    assert.equal(ov.setupState().state, 'done');
    ov.stop();
  });

  test('the API must describe the pinned files; a redirect off Hugging Face is refused', async () => {
    const world = fakeWorld();
    world.apiBody = { sha: world.model.revision, siblings: [] };
    let ov = await makeOv(world);
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running', 5000);
    assert.equal(ov.setupState().error.code, 'manifest');

    const evil = fakeWorld();
    evil.cdnHost = 'evil.example';
    ov = await makeOv(evil);
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running', 5000);
    assert.equal(ov.setupState().state, 'error');
    assert.match(ov.setupState().error.message, /huggingface\.co/);
    assert.ok(!evil.fetches.some((u) => u.includes('evil.example')));
  });

  test('cancel during the download; Continue resumes and finishes', async () => {
    const world = fakeWorld();
    world.holdDownload = true;
    const ov = await makeOv(world);
    ov.setup();
    await waitFor(() => ov.setupState().stage === 'download' && world.releaseDownload);
    const r = ov.cancelSetup();
    assert.equal(r.ok, true);
    assert.equal(r.setup.state, 'cancelled');
    assert.equal(ov.cancelSetup().ok, false);
    await sleep(20);
    assert.equal(ov.setupState().state, 'cancelled', 'a late step does not overwrite the cancel');
    assert.equal(world.activated, 0);
    world.holdDownload = false;
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running', 5000);
    assert.equal(ov.setupState().state, 'done');
    ov.stop();
  });

  test('a failed test plan selects nothing', async () => {
    const world = fakeWorld({ reply: '{"label": 3}' });
    const ov = await makeOv(world);
    ov.setup();
    await waitFor(() => ov.setupState().state !== 'running', 5000);
    assert.equal(ov.setupState().error.code, 'test');
    assert.equal(world.activated, 0);
    assert.equal(existsSync(path.join(world.root, 'models', world.model.id, MEASURE_FILE)), false);
    ov.stop();
  });
});

describe('planner with the OpenVINO backend', () => {
  const ollamaUp = (e) => ({ running: true, url: e.ollama, models: [{ id: 'qwen3:8b', label: 'qwen3:8b' }] });
  const lmOff = (e) => ({ running: false, url: e.lmstudio, models: [], error: 'not running' });

  test('Auto without a working NVIDIA card plans here (not Ollama); backend ollama still uses Ollama', async () => {
    const calls = [];
    const openvino = {
      status: async () => ({ running: true, models: [{ id: OV_MODEL.id, label: 'Qwen2.5 1.5B Instruct (Intel graphics)' }], model: OV_MODEL.id, device: 'igpu', preferred: true }),
      plan: async (args) => { calls.push(args); return { ok: true, raw: SPEC, ms: 900 }; },
    };
    let ollamaCalls = 0;
    const fetchImpl = async (url) => {
      if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'qwen3:8b' }] }));
      if (url.endsWith('/api/chat')) { ollamaCalls++; return new Response(JSON.stringify({ message: { content: JSON.stringify(SPEC) } })); }
      throw new TypeError('fetch failed');
    };
    const planner = createPlanner({ fetchImpl, checkCredentials: async () => false, openvino });
    const st = await planner.status({ refresh: true });
    assert.deepEqual(st.local.selected, { backend: 'openvino', model: OV_MODEL.id });
    assert.equal(st.local.openvino.running, true);
    const r = await planner.plan({ text: 'sunset deep house' });
    assert.equal(r.source, 'local');
    assert.equal(r.spec.label, 'Arc sunrise');
    assert.equal(calls.length, 1);
    assert.equal(ollamaCalls, 0);
    assert.equal(planner.lastPlan.backend, 'openvino');

    planner.setSettings({ provider: 'local', local: { backend: 'ollama' } });
    await planner.plan({ text: 'x' });
    assert.equal(ollamaCalls, 1);
  });

  test('Auto with a working NVIDIA card keeps Ollama first; OpenVINO is the fallback', async () => {
    const openvino = { status: async () => ({ running: true, models: [{ id: OV_MODEL.id }], model: OV_MODEL.id, preferred: false }), plan: async () => ({ ok: true, raw: SPEC, ms: 1 }) };
    const planner = createPlanner({ checkCredentials: async () => false, detect: async (e) => ({ ollama: ollamaUp(e), lmstudio: lmOff(e), openvino: await openvino.status() }), openvino });
    assert.equal((await planner.status({ refresh: true })).local.selected.backend, 'ollama');
    const fallback = createPlanner({ checkCredentials: async () => false, detect: async (e) => ({ ollama: { ...ollamaUp(e), running: false }, lmstudio: lmOff(e), openvino: await openvino.status() }), openvino });
    assert.equal((await fallback.status({ refresh: true })).local.selected.backend, 'openvino');
  });

  test('backend openvino when it is not set up: no plan, a clear error, no Ollama call', async () => {
    const planner = createPlanner({
      checkCredentials: async () => false,
      settings: { provider: 'local', local: { backend: 'openvino' } },
      detect: async (e) => ({ ollama: ollamaUp(e), lmstudio: lmOff(e), openvino: { running: false, models: [], error: 'not set up' } }),
    });
    const r = await planner.test({ text: 'x' });
    assert.equal(r.ok, false);
    assert.match(r.error, /graphics \/ NPU is not set up/);
  });

  test('a planner without this backend reports no openvino status (the extension and older setups are unchanged)', async () => {
    const planner = createPlanner({ checkCredentials: async () => false, detect: async (e) => ({ ollama: ollamaUp(e), lmstudio: lmOff(e) }) });
    const st = await planner.status({ refresh: true });
    assert.equal(st.local.openvino, undefined);
  });
});

describe('routes (host only)', () => {
  async function serve(world) {
    // No injected detect: Ollama / LM Studio are probed through a fetch that finds nothing, OpenVINO through its module.
    const planner = createPlanner({ checkCredentials: async () => false, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
    const auth = { isValidToken: (t) => t === 'host' || t === 'phone', isHostToken: (t) => t === 'host' };
    const saved = [];
    const root = await tmp();
    const handle = createApi({
      auth, hub: {}, library: {}, planner, youtube: {}, version: 't', log: () => {}, saveConfig: async (p) => saved.push(p),
      hardware: world.hardware, remix: { enabled: true, runtime: world.runtime, config: {} },
      openvinoOptions: {
        spawnImpl: world.spawnImpl, fetchImpl: world.fetchImpl, platform: 'win32', arch: 'x64', env: {}, model: world.model,
        runtimeDir: path.join(root, 'remix'), modelsDir: path.join(root, 'models'), findUv: async () => 'uv.exe',
      },
    });
    const server = http.createServer(async (req, res) => {
      try {
        if (!(await handle(req, res, new URL(req.url, 'http://localhost')))) throw new HttpError(404, 'Not found');
      } catch (err) { sendError(res, err); }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, port: server.address().port, planner, saved, handle };
  }

  function request(port, { method = 'GET', path: p, headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json }); });
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  test('every /api/ai/openvino route refuses the LAN, missing tokens and phone tokens', async () => {
    const world = fakeWorld();
    const { server, port } = await serve(world);
    try {
      const routes = [['GET', '/api/ai/openvino'], ['GET', '/api/ai/openvino/setup'], ['POST', '/api/ai/openvino/setup'], ['POST', '/api/ai/openvino/setup/cancel']];
      for (const [method, p] of routes) {
        const body = method === 'POST' ? '{}' : undefined;
        const json = { 'Content-Type': 'application/json' };
        assert.equal((await request(port, { method, path: p, headers: { ...json, Host: `192.168.1.20:${port}`, Authorization: 'Bearer host' }, body })).status, 403, `${method} ${p} LAN`);
        assert.equal((await request(port, { method, path: p, headers: json, body })).status, 401, `${method} ${p} no token`);
        assert.equal((await request(port, { method, path: p, headers: { ...json, Authorization: 'Bearer phone' }, body })).status, 401, `${method} ${p} phone`);
      }
      assert.equal(world.fetches.length, 0, 'nothing started');
      const ok = await request(port, { path: '/api/ai/openvino', headers: { Authorization: 'Bearer host' } });
      assert.equal(ok.status, 200);
      assert.equal(ok.json.openvino.supported, true);
      assert.equal(ok.json.openvino.devices.igpu.name, 'Intel Arc 140T GPU');
      assert.equal(ok.json.openvino.model.installed, false);
    } finally { server.close(); }
  });

  test('POST /api/ai/openvino/setup runs the job and selects backend openvino (saved)', async () => {
    const world = fakeWorld();
    const { server, port, planner, saved, handle } = await serve(world);
    try {
      const start = await request(port, { method: 'POST', path: '/api/ai/openvino/setup', headers: { Authorization: 'Bearer host', 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(start.status, 202);
      assert.equal(start.json.setup.state, 'running');
      await waitFor(async () => (await request(port, { path: '/api/ai/openvino/setup', headers: { Authorization: 'Bearer host' } })).json.setup.state !== 'running', 5000);
      const end = (await request(port, { path: '/api/ai/openvino/setup', headers: { Authorization: 'Bearer host' } })).json.setup;
      assert.equal(end.state, 'done', JSON.stringify(end.error));
      assert.deepEqual(planner.getSettings().local.backend, 'openvino');
      assert.equal(planner.getSettings().provider, 'local');
      assert.equal(saved.at(-1).ai.local.backend, 'openvino');
      const st = await planner.status({ refresh: true });
      assert.equal(st.active, 'local');
      assert.equal(st.local.selected.backend, 'openvino');
      handle.openvino.stop();
    } finally { server.close(); }
  });
});

// Keep unused-import linters quiet about helpers only some runs use.
void stat; void mkdir; void writeFile;
