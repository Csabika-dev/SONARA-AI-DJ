import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createOutputManager, OUTPUT_STORAGE_KEY, DEFAULT_OUTPUT, isValidDeviceId } from '../web/output.js';
import { memoryStorage } from './web-fakes.js';
import { createOutputRouter } from '../src/audio/devices.js';

/** navigator.mediaDevices double: enumerateDevices, getUserMedia (labels after permission), devicechange. */
function fakeMediaDevices(outputs, { labelled = true, denyMic = false } = {}) {
  let granted = labelled;
  const listeners = new Set();
  const stopped = [];
  return {
    outputs,
    stopped,
    async enumerateDevices() {
      return [
        { kind: 'audioinput', deviceId: 'mic', label: granted ? 'Mic' : '' },
        { kind: 'audiooutput', deviceId: 'default', label: granted ? 'Default - Speakers' : '' },
        ...this.outputs.map((d) => ({ kind: 'audiooutput', deviceId: d.deviceId, label: granted ? d.label : '' })),
      ];
    },
    async getUserMedia(c) {
      assert.deepEqual(c, { audio: true });
      if (denyMic) throw new Error('Permission denied');
      granted = true;
      return { getTracks: () => [{ stop: () => stopped.push('mic') }] };
    },
    addEventListener: (ev, fn) => { if (ev === 'devicechange') listeners.add(fn); },
    removeEventListener: (ev, fn) => listeners.delete(fn),
    fireChange: () => { for (const fn of listeners) fn(); },
    listenerCount: () => listeners.size,
  };
}

/** AudioContext.setSinkId double on engine.context. */
function fakeEngine({ sinkFails = false, withEngineApi = false } = {}) {
  const sinks = [];
  const engine = {
    sinks,
    context: { async setSinkId(id) { if (sinkFails) throw new Error('NotFoundError'); sinks.push(id); } },
  };
  if (withEngineApi) {
    engine.setOutputDevice = async (id) => { sinks.push(`engine:${id}`); };
  }
  return engine;
}

const SPEAKERS = { deviceId: 'spk', label: 'Studio Monitors' };
const PHONES = { deviceId: 'hp', label: 'Headphones' };
const flush = () => new Promise((r) => setImmediate(r));

describe('output device manager', () => {
  test('lists outputs with the system default first and skips inputs and the "default" alias', async () => {
    const m = createOutputManager({ engine: fakeEngine(), mediaDevices: fakeMediaDevices([SPEAKERS, PHONES]) });
    assert.deepEqual(await m.list(), [DEFAULT_OUTPUT, SPEAKERS, PHONES]);
    assert.equal(m.labelsKnown, true);
    assert.equal(m.supported(), true);
  });

  test('Chrome before permission (one anonymous output, empty id and label): "Show device names" is offered', async () => {
    let granted = false;
    const md = {
      async enumerateDevices() {
        return granted
          ? [{ kind: 'audiooutput', deviceId: 'default', label: 'Default - Speakers' }, { kind: 'audiooutput', deviceId: 'spk', label: 'Studio Monitors' }]
          : [{ kind: 'audiooutput', deviceId: '', label: '', groupId: '' }];
      },
      async getUserMedia() { granted = true; return { getTracks: () => [{ stop() {} }] }; },
      addEventListener() {}, removeEventListener() {},
    };
    const m = createOutputManager({ engine: fakeEngine(), mediaDevices: md });
    assert.deepEqual((await m.list()).map((d) => d.deviceId), ['']);
    assert.equal(m.labelsKnown, false, 'devices are hidden, not absent');
    const after = await m.revealLabels();
    assert.deepEqual(after.map((d) => d.label), ['System default', 'Studio Monitors']);
    assert.equal(m.labelsKnown, true);

    // Same through the real engine helpers (src/audio/devices.js).
    granted = false;
    const router = createOutputRouter({ context: { destination: {}, setSinkId: async () => {} }, output: { connect() {}, disconnect() {} }, mediaDevices: md, createAudioElement: () => null });
    const viaEngine = createOutputManager({ engine: { listOutputDevices: router.listOutputDevices, requestDeviceLabels: router.requestDeviceLabels, outputCapabilities: router.capabilities, setOutputDevice: router.setOutputDevice }, mediaDevices: md });
    await viaEngine.list();
    assert.equal(viaEngine.labelsKnown, false);
  });

  test('unnamed devices are numbered until "Show device names" asks for permission once', async () => {
    const md = fakeMediaDevices([SPEAKERS, PHONES], { labelled: false });
    const m = createOutputManager({ engine: fakeEngine(), mediaDevices: md });
    const before = await m.list();
    assert.deepEqual(before.map((d) => d.label), ['System default', 'Output 1', 'Output 2']);
    assert.equal(m.labelsKnown, false);
    const after = await m.revealLabels();
    assert.deepEqual(after.map((d) => d.label), ['System default', 'Studio Monitors', 'Headphones']);
    assert.equal(m.labelsKnown, true);
    assert.deepEqual(md.stopped, ['mic'], 'the microphone is released at once');
  });

  test('a refused microphone permission is a clear error', async () => {
    const m = createOutputManager({ engine: fakeEngine(), mediaDevices: fakeMediaDevices([SPEAKERS], { labelled: false, denyMic: true }) });
    await assert.rejects(m.revealLabels(), (err) => err.code === 'PERMISSION_DENIED' && /never records/.test(err.message));
  });

  test('set routes the AudioContext and remembers the choice under sonara.output', async () => {
    const engine = fakeEngine();
    const storage = memoryStorage();
    const m = createOutputManager({ engine, mediaDevices: fakeMediaDevices([SPEAKERS, PHONES]), storage });
    const seen = [];
    m.subscribe((s) => seen.push(s.current.deviceId));
    assert.deepEqual(await m.set('hp'), PHONES);
    assert.deepEqual(engine.sinks, ['hp']);
    assert.deepEqual(storage.get(OUTPUT_STORAGE_KEY), PHONES);
    assert.deepEqual(m.current, PHONES);
    assert.ok(seen.includes('hp'));
    assert.deepEqual(await m.set(''), DEFAULT_OUTPUT);
    assert.deepEqual(engine.sinks, ['hp', '']);
    assert.deepEqual(storage.get(OUTPUT_STORAGE_KEY), DEFAULT_OUTPUT);
    await m.set('default');
    assert.equal(engine.sinks.at(-1), '', '"default" means the system default');
  });

  test('prefers the engine’s own setOutputDevice when it has one', async () => {
    const engine = fakeEngine({ withEngineApi: true });
    const m = createOutputManager({ engine, mediaDevices: fakeMediaDevices([SPEAKERS]) });
    await m.set('spk');
    assert.deepEqual(engine.sinks, ['engine:spk']);
  });

  test('rejects unknown devices and bad ids without touching the output', async () => {
    const engine = fakeEngine();
    const m = createOutputManager({ engine, mediaDevices: fakeMediaDevices([SPEAKERS]) });
    await assert.rejects(m.set('nope'), (err) => err.code === 'NOT_FOUND');
    await assert.rejects(m.set(42), (err) => err.code === 'BAD_DEVICE');
    assert.deepEqual(engine.sinks, []);
    assert.equal(isValidDeviceId(''), true);
    assert.equal(isValidDeviceId('a'.repeat(257)), false);
    assert.equal(isValidDeviceId('a\u0000'), false);
  });

  test('without setSinkId the browser is reported as unsupported', async () => {
    const m = createOutputManager({ engine: { context: {} }, mediaDevices: fakeMediaDevices([SPEAKERS]) });
    assert.equal(m.supported(), false);
    await assert.rejects(m.set('spk'), (err) => err.code === 'UNSUPPORTED');
  });

  test('restore re-applies the remembered device at start-up', async () => {
    const engine = fakeEngine();
    const storage = memoryStorage({ [OUTPUT_STORAGE_KEY]: SPEAKERS });
    const m = createOutputManager({ engine, mediaDevices: fakeMediaDevices([SPEAKERS, PHONES]), storage });
    assert.deepEqual(await m.restore(), SPEAKERS);
    assert.deepEqual(engine.sinks, ['spk']);
    assert.equal(m.notice, null);
    await m.restore();
    assert.deepEqual(engine.sinks, ['spk'], 'nothing to do when already applied');
  });

  test('a remembered device that is gone falls back to the default with a notice, and comes back when replugged', async () => {
    const engine = fakeEngine();
    const md = fakeMediaDevices([PHONES]);
    const storage = memoryStorage({ [OUTPUT_STORAGE_KEY]: SPEAKERS });
    const m = createOutputManager({ engine, mediaDevices: md, storage });
    assert.deepEqual(await m.restore(), DEFAULT_OUTPUT);
    assert.match(m.notice, /Studio Monitors.*not available.*default/);
    assert.deepEqual(engine.sinks, ['']);
    assert.deepEqual(storage.get(OUTPUT_STORAGE_KEY), SPEAKERS, 'the choice is kept for when the device returns');

    const stop = m.watch();
    md.outputs = [PHONES, SPEAKERS];
    md.fireChange();
    await flush();
    await flush();
    assert.deepEqual(m.current, SPEAKERS);
    assert.equal(m.notice, null);
    stop();
    assert.equal(md.listenerCount(), 0);
  });

  test('unplugging the device in use falls back on devicechange', async () => {
    const engine = fakeEngine();
    const md = fakeMediaDevices([SPEAKERS, PHONES]);
    const m = createOutputManager({ engine, mediaDevices: md, storage: memoryStorage() });
    await m.set('hp');
    m.watch();
    md.outputs = [SPEAKERS];
    md.fireChange();
    await flush();
    await flush();
    assert.deepEqual(m.current, DEFAULT_OUTPUT);
    assert.match(m.notice, /Headphones/);
  });

  test('a device that refuses the switch at start-up falls back with a notice', async () => {
    const engine = fakeEngine({ sinkFails: true });
    const m = createOutputManager({ engine, mediaDevices: fakeMediaDevices([SPEAKERS]), storage: memoryStorage({ [OUTPUT_STORAGE_KEY]: SPEAKERS }) });
    assert.deepEqual(await m.restore(), DEFAULT_OUTPUT);
    assert.match(m.notice, /Couldn.t switch to .Studio Monitors/);
  });

  test('corrupt saved values are ignored', async () => {
    for (const saved of ['spk', { deviceId: 7 }, { deviceId: '' }, null]) {
      const engine = fakeEngine();
      const m = createOutputManager({ engine, mediaDevices: fakeMediaDevices([SPEAKERS]), storage: memoryStorage({ [OUTPUT_STORAGE_KEY]: saved }) });
      assert.deepEqual(await m.restore(), DEFAULT_OUTPUT);
      assert.deepEqual(engine.sinks, []);
      assert.equal(m.notice, null);
    }
  });
});

describe('output device manager on the real engine router (src/audio/devices.js)', () => {
  test('lists, reveals names, routes and remembers through createOutputRouter', async (t) => {
    let devicesMod;
    try { devicesMod = await import('../src/audio/devices.js'); } catch { t.skip('src/audio/devices.js not available'); return; }
    const md = fakeMediaDevices([SPEAKERS, PHONES], { labelled: false });
    const sinks = [];
    const ctx = { destination: {}, async setSinkId(id) { sinks.push(id); }, createMediaStreamDestination: () => ({ stream: {} }) };
    const router = devicesMod.createOutputRouter({ context: ctx, output: { connect() {}, disconnect() {} }, mediaDevices: md, createAudioElement: () => null });
    const engine = {
      setOutputDevice: router.setOutputDevice, listOutputDevices: router.listOutputDevices,
      requestDeviceLabels: router.requestDeviceLabels, outputCapabilities: router.capabilities,
    };
    const storage = memoryStorage();
    const m = createOutputManager({ engine, mediaDevices: md, storage });
    assert.equal(m.supported(), true);
    const hidden = await m.list();
    assert.equal(m.labelsKnown, false, 'engine marks hidden names');
    assert.deepEqual(hidden.map((d) => d.label), ['System default', 'Output 1', 'Output 2']);
    const named = await m.revealLabels();
    assert.equal(m.labelsKnown, true);
    assert.equal(named[0].label, 'System default (Speakers)');
    assert.deepEqual(named.slice(1), [SPEAKERS, PHONES]);
    assert.deepEqual(await m.set('spk'), SPEAKERS);
    assert.deepEqual(sinks, ['spk']);
    assert.deepEqual(storage.get(OUTPUT_STORAGE_KEY), SPEAKERS);
    assert.deepEqual(await m.set(''), { deviceId: '', label: 'System default (Speakers)' });
  });

  test('an engine without any sink path is unsupported', () => {
    const m = createOutputManager({ engine: { outputCapabilities: () => ({ contextSink: false, elementSink: true, streamDestination: false }) } });
    assert.equal(m.supported(), false);
  });
});