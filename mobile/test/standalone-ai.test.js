// On-device AI planner (mobile/src/ai): device order, measured self-test, no silent device switch mid-job.
// Run: node --test mobile/test/
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseDevice, classifyDevice, deviceOrder, initParamsFor, tokensPerSecond } from '../src/ai/devices.js';
import { createLocalPlanner, STORAGE_KEY } from '../src/ai/localPlanner.js';
import { MODEL, isAllowedModelUrl } from '../src/ai/model.js';

const GB = 1024 ** 3;
const DEVICES = [
  { backend: 'CPU', type: 'cpu', deviceName: 'CPU', maxMemorySize: 12 * GB },
  { backend: 'OpenCL', type: 'gpu', deviceName: 'GPUOpenCL' },
  { backend: 'Hexagon', type: 'accel', deviceName: 'HTP0' },
];

const PLAN_JSON = JSON.stringify({
  label: 'Warm-up to peak',
  segments: [{ share: 1, genres: ['house'], energyStart: 0.4, energyEnd: 0.8, bpmMin: 120, bpmMax: 126 }],
  familiarity: 0.5,
  searchQueries: ['deep house'],
});

function memoryStorage(initial = {}) {
  const m = new Map(Object.entries(initial));
  return { m, getItem: async (k) => (m.has(k) ? m.get(k) : null), setItem: async (k, v) => void m.set(k, String(v)), removeItem: async (k) => void m.delete(k) };
}

/** Fake llama.rn + file system. speeds: tokens/s per kind; failing: kinds whose init throws. */
function fakeRuntime({ devices = DEVICES, speeds = { gpu: 40, npu: 12, cpu: 10 }, failing = [], installed = true, version = '1' } = {}) {
  const files = new Map();
  const dir = 'file:///docs/sonara-ai/';
  if (installed) files.set(`${dir}${MODEL.file}`, MODEL.sizeBytes);
  const log = { inits: [], completions: [] };
  const rt = {
    version,
    log,
    files,
    planFails: false,
    backendDevices: async () => devices,
    freeDiskBytes: () => 10 * GB,
    modelDir: () => dir,
    ensureDir: async () => {},
    fileSize: (p) => files.get(p) || 0,
    deleteFile: async (p) => void files.delete(p),
    moveFile: async (a, b) => {
      files.set(b, files.get(a));
      files.delete(a);
    },
    sha256: async () => MODEL.sha256,
    download: async ({ to, onBytes }) => {
      onBytes?.(MODEL.sizeBytes / 2);
      files.set(to, MODEL.sizeBytes);
    },
    initContext: async (params) => {
      const kind = params.devices?.[0]?.startsWith('HTP') ? 'npu' : params.n_gpu_layers > 0 ? 'gpu' : 'cpu';
      log.inits.push(kind);
      if (failing.includes(kind)) throw new Error(`${kind} broken`);
      return {
        gpu: kind === 'gpu',
        devices: kind === 'npu' ? ['HTP0'] : kind === 'gpu' ? ['GPUOpenCL'] : ['CPU'],
        completion: async (p) => {
          log.completions.push({ kind, test: p.n_predict === 32 });
          if (rt.planFails && p.n_predict !== 32) throw new Error('device lost');
          return { content: p.n_predict === 32 ? '1, 2, 3' : PLAN_JSON, timings: { predicted_per_second: speeds[kind] } };
        },
        stopCompletion: async () => {},
        release: async () => {},
      };
    },
  };
  return rt;
}

describe('devices', () => {
  test('classifies llama.rn devices', () => {
    assert.deepEqual(DEVICES.map(classifyDevice), ['cpu', 'gpu', 'npu']);
    assert.equal(classifyDevice(null), null);
  });

  test('the self-test measures the GPU first, then the NPU, then the processor', () => {
    assert.deepEqual(deviceOrder(DEVICES), ['gpu', 'npu', 'cpu']);
    assert.deepEqual(deviceOrder([DEVICES[0]]), ['cpu']);
    assert.deepEqual(deviceOrder([]), ['cpu']);
  });

  test('GPU wins; the NPU only when it is faster than the processor; else the processor', () => {
    assert.equal(chooseDevice({ gpu: { ok: true, tokensPerSecond: 5 }, npu: { ok: true, tokensPerSecond: 50 }, cpu: { ok: true, tokensPerSecond: 10 } }), 'gpu');
    assert.equal(chooseDevice({ gpu: { ok: false }, npu: { ok: true, tokensPerSecond: 12 }, cpu: { ok: true, tokensPerSecond: 10 } }), 'npu');
    assert.equal(chooseDevice({ gpu: { ok: false }, npu: { ok: true, tokensPerSecond: 8 }, cpu: { ok: true, tokensPerSecond: 10 } }), 'cpu');
    assert.equal(chooseDevice({ npu: { ok: true, tokensPerSecond: 8 }, cpu: { ok: false } }), 'npu');
    assert.equal(chooseDevice({ cpu: { ok: false } }), null);
  });

  test('init parameters and measured speed', () => {
    assert.deepEqual(initParamsFor('npu'), { devices: ['HTP*'], n_gpu_layers: 99 });
    assert.deepEqual(initParamsFor('gpu', DEVICES), { devices: ['GPUOpenCL'], n_gpu_layers: 99, flash_attn_type: 'off' });
    assert.deepEqual(initParamsFor('cpu'), { n_gpu_layers: 0 });
    assert.equal(tokensPerSecond({ timings: { predicted_per_second: 21.5 } }, 1000), 21.5);
    assert.equal(tokensPerSecond({ tokens_predicted: 32 }, 2000), 16);
    assert.equal(tokensPerSecond({}, 0), null);
  });

  test('the model comes from huggingface.co over https only', () => {
    assert.equal(isAllowedModelUrl(MODEL.url), true);
    assert.equal(isAllowedModelUrl('http://huggingface.co/x'), false);
    assert.equal(isAllowedModelUrl('https://evil.example/x'), false);
  });
});

describe('createLocalPlanner', () => {
  test('phones under 6 GB are unsupported, and plan() answers null', async () => {
    const rt = fakeRuntime({ devices: [{ type: 'cpu', deviceName: 'CPU', maxMemorySize: 4 * GB }] });
    const p = createLocalPlanner({ runtime: rt });
    assert.deepEqual((await p.status()).state, 'unsupported');
    assert.equal((await p.status()).error, 'low-ram');
    assert.equal(await p.plan({ moodId: 'club' }), null);
  });

  test('nothing is downloaded before setup(); setup downloads, verifies and self-tests', async () => {
    const rt = fakeRuntime({ installed: false });
    const storage = memoryStorage();
    const p = createLocalPlanner({ runtime: rt, storage });
    assert.equal((await p.status()).state, 'not-installed');
    assert.equal(rt.log.inits.length, 0);
    const phases = [];
    const s = await p.setup({ onProgress: (x) => phases.push(x.phase) });
    assert.equal(s.state, 'ready');
    assert.equal(s.device, 'gpu');
    assert.ok(phases.includes('download') && phases.includes('verify') && phases.includes('test'));
    assert.deepEqual(rt.log.inits, ['gpu', 'npu', 'cpu']); // every device measured once
    assert.equal(s.bench.gpu.tokensPerSecond, 40);
    assert.equal(JSON.parse(storage.m.get(STORAGE_KEY)).device, 'gpu');
  });

  test('without a GPU the NPU is chosen only when it beats the processor', async () => {
    const noGpu = DEVICES.filter((d) => classifyDevice(d) !== 'gpu');
    const slow = createLocalPlanner({ runtime: fakeRuntime({ devices: noGpu, speeds: { npu: 6, cpu: 9 } }) });
    assert.equal((await slow.setup()).device, 'cpu');
    const fast = createLocalPlanner({ runtime: fakeRuntime({ devices: noGpu, speeds: { npu: 25, cpu: 9 } }) });
    assert.equal((await fast.setup()).device, 'npu');
  });

  test('a GPU that fails the self-test is skipped by measurement, not guessed', async () => {
    const p = createLocalPlanner({ runtime: fakeRuntime({ failing: ['gpu'], speeds: { npu: 5, cpu: 9 } }) });
    const s = await p.setup();
    assert.equal(s.device, 'cpu');
    assert.equal(s.bench.gpu.ok, false);
  });

  test('plan() runs on the stored device and returns the desktop /api/plan body', async () => {
    const rt = fakeRuntime();
    const p = createLocalPlanner({ runtime: rt });
    await p.setup();
    rt.log.inits.length = 0;
    const out = await p.plan({ moodId: 'club', text: 'sunset' });
    assert.equal(out.source, 'local');
    assert.equal(out.spec.label, 'Warm-up to peak');
    assert.deepEqual(rt.log.inits, ['gpu']);
    assert.equal((await p.planJourney({ moodId: 'club' })).label, 'Warm-up to peak');
    await p.release();
  });

  test('a device failing mid-plan answers null and asks for a new self-test (no silent switch)', async () => {
    const rt = fakeRuntime();
    const p = createLocalPlanner({ runtime: rt });
    await p.setup();
    rt.planFails = true;
    rt.log.inits.length = 0;
    assert.equal(await p.plan({ moodId: 'club' }), null);
    assert.deepEqual(rt.log.inits, ['gpu']); // never tried the NPU or the processor behind the user's back
    const s = await p.status();
    assert.equal(s.state, 'error');
    assert.equal(s.error, 'device-failed');
    assert.equal(await p.plan({ moodId: 'club' }), null); // still no plan until a new self-test
    rt.planFails = false;
    const again = await p.selfTest();
    assert.equal(again.state, 'ready');
  });

  test('an app crash during the self-test is remembered and that device is skipped next time', async () => {
    const storage = memoryStorage({
      [STORAGE_KEY]: JSON.stringify({
        installed: { file: MODEL.file, sha256: MODEL.sha256, size: MODEL.sizeBytes },
        device: null, bench: null, pending: { kind: 'gpu', job: 'test' }, runtimeVersion: '1',
      }),
    });
    const rt = fakeRuntime();
    const p = createLocalPlanner({ runtime: rt, storage });
    assert.equal((await p.status()).state, 'needs-test');
    const s = await p.setup();
    assert.deepEqual(rt.log.inits, ['npu', 'cpu']);
    assert.equal(s.device, 'npu'); // 12 tokens/s beats the processor's 10
    assert.equal(s.bench.gpu.crashed, true);
    // "Run self-test" again: the device that closed the app is still skipped (it would close it again).
    const again = await p.selfTest();
    assert.deepEqual(rt.log.inits, ['npu', 'cpu', 'npu', 'cpu']);
    assert.equal(again.bench.gpu.crashed, true);
    assert.equal(again.device, 'npu');
  });

  test('a crash keeps why the app closed (for the AI screen), and every load asks for one full-context sequence', async () => {
    const storage = memoryStorage({
      [STORAGE_KEY]: JSON.stringify({
        installed: { file: MODEL.file, sha256: MODEL.sha256, size: MODEL.sizeBytes },
        device: null, bench: null, pending: { kind: 'gpu', job: 'test', at: 1234 }, runtimeVersion: '1',
      }),
    });
    const rt = fakeRuntime();
    const asked = [];
    rt.crashReport = async (since) => {
      asked.push(since);
      return 'Native crash (SIGABRT)\nggml_opencl: clBuildProgram failed';
    };
    const watched = [];
    rt.watch = (on) => watched.push(on);
    const params = [];
    const init = rt.initContext;
    rt.initContext = (p) => {
      params.push(p);
      return init(p);
    };
    const p = createLocalPlanner({ runtime: rt, storage });
    const s = await p.setup();
    assert.deepEqual(asked, [1234]);
    assert.equal(s.bench.gpu.crashed, true);
    assert.match(s.bench.gpu.detail, /SIGABRT[\s\S]*clBuildProgram/);
    assert.deepEqual(watched, [true, false, true, false], 'the log is watched while each device runs');
    for (const x of params) {
      assert.equal(x.n_parallel, 1);
      assert.equal(x.kv_unified, true);
    }
    // Kept across a restart.
    const again = createLocalPlanner({ runtime: rt, storage });
    assert.match((await again.status()).bench.gpu.detail, /clBuildProgram/);
  });

  test('a device that closed the app is measured again with a new llama.rn build', async () => {
    const storage = memoryStorage({
      [STORAGE_KEY]: JSON.stringify({
        installed: { file: MODEL.file, sha256: MODEL.sha256, size: MODEL.sizeBytes },
        device: 'npu', bench: { gpu: { ok: false, tokensPerSecond: null, crashed: true } }, pending: null, runtimeVersion: 'old',
      }),
    });
    const rt = fakeRuntime();
    const p = createLocalPlanner({ runtime: rt, storage });
    await p.setup();
    assert.equal(rt.log.inits[0], 'gpu');
  });

  test('a download that grows past the model size is stopped and thrown away (redirects are not host-checked)', async () => {
    const rt = fakeRuntime({ installed: false });
    let sawAbort = false;
    rt.download = async ({ to, onBytes, signal }) => {
      rt.files.set(to, MODEL.sizeBytes + 1);
      onBytes(MODEL.sizeBytes + 1);
      sawAbort = signal.aborted;
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    };
    const p = createLocalPlanner({ runtime: rt });
    const s = await p.setup();
    assert.equal(sawAbort, true);
    assert.equal(s.state, 'error');
    assert.equal(s.error, 'size-mismatch');
    assert.equal(rt.files.size, 0);
  });

  test('follow() joins the running setup (a screen opened again) and never starts one', async () => {
    const rt = fakeRuntime({ installed: false });
    let finish;
    const started = new Promise((resolve) => {
      rt.download = async ({ to, onBytes }) => {
        onBytes(MODEL.sizeBytes / 4);
        resolve();
        await new Promise((r) => (finish = r));
        rt.files.set(to, MODEL.sizeBytes);
      };
    });
    const p = createLocalPlanner({ runtime: rt });
    assert.equal((await p.follow()).state, 'not-installed');
    const first = p.setup();
    await started;
    assert.equal((await p.status()).state, 'downloading');
    const seen = [];
    const joined = p.follow({ onProgress: (x) => seen.push(x.phase) });
    finish();
    const [a, b] = await Promise.all([first, joined]);
    assert.equal(a.state, 'ready');
    assert.deepEqual(b, a);
    assert.ok(seen.includes('verify') && seen.includes('test'));
  });

  test('remove() deletes the model', async () => {
    const rt = fakeRuntime();
    const p = createLocalPlanner({ runtime: rt });
    await p.setup();
    const s = await p.remove();
    assert.equal(s.state, 'not-installed');
    assert.equal(rt.files.size, 0);
  });
});

describe('crash note for the AI screen', () => {
  test('names why Android closed the app, with the trace and the last log lines', async () => {
    const { describeExit } = await import('../src/ai/crashReport.js');
    const text = describeExit({
      sinceMs: 10_000,
      exits: [
        { reason: 5, status: 6, description: 'crash', timestamp: 12_000, trace: 'Abort message: ggml_opencl: clBuildProgram failed' },
        { reason: 10, status: 0, description: '', timestamp: 1_000, trace: '' },
      ],
      log: ['INFO: loading', 'ERROR: ggml_opencl: kernel compile error'],
    });
    assert.match(text, /^Android: native crash \(status 6\)/);
    assert.match(text, /clBuildProgram failed/);
    assert.match(text, /Last log:\nINFO: loading\nERROR: ggml_opencl/);
  });

  test('ignores exits from before the device started, and says nothing when there is nothing', async () => {
    const { describeExit } = await import('../src/ai/crashReport.js');
    assert.equal(describeExit({ sinceMs: 100_000, exits: [{ reason: 10, timestamp: 1 }] }), null);
    assert.equal(describeExit(), null);
    assert.match(describeExit({ log: ['x'] }), /Last log:\nx/);
    assert.ok(describeExit({ exits: [{ reason: 1, status: 1, timestamp: 5, trace: 'y'.repeat(5000) }] }).length <= 1500);
  });
});

test('crash note: the crash wins over a later harmless exit, and the oldest exit otherwise', async () => {
  const { describeExit } = await import('../src/ai/crashReport.js');
  const exits = [
    { reason: 10, status: 0, timestamp: 30_000 }, // swiped away later
    { reason: 5, status: 6, timestamp: 20_000, trace: 'Abort message: ggml' },
  ];
  assert.match(describeExit({ sinceMs: 10_000, exits }), /^Android: native crash/);
  const harmless = [{ reason: 10, timestamp: 30_000 }, { reason: 13, timestamp: 20_000 }];
  assert.match(describeExit({ sinceMs: 10_000, exits: harmless }), /^Android: other/);
});
