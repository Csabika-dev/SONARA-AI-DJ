import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeDeviceId, isDefaultDeviceId, normalizeOutputDevices, needsDeviceLabels, chooseOutputPath, outputErrorCode,
  createOutputRouter, DEFAULT_DEVICE_LABEL, OutputDeviceError,
} from '../src/audio/devices.js';
import {
  FakeNode, FakeSinkAudio, fakeContext, fakeMediaDevices, WINDOWS_DEVICES_LABELLED, DEVICES_UNLABELLED,
} from './audio-fakes.js';

const named = (name) => Object.assign(new Error(name), { name });

test('device ids: default/null/undefined all mean the system default', () => {
  for (const id of [undefined, null, '', 'default', ' default ']) assert.equal(normalizeDeviceId(id), '');
  assert.equal(normalizeDeviceId('abc'), 'abc');
  assert.equal(isDefaultDeviceId('default'), true);
  assert.equal(isDefaultDeviceId('abc'), false);
});

test('normalizeOutputDevices: outputs only, default first, no communications/duplicates', () => {
  const list = normalizeOutputDevices(WINDOWS_DEVICES_LABELLED);
  assert.deepEqual(list.map((d) => d.deviceId), ['', 'spk1', 'usb2']);
  assert.equal(list[0].label, `${DEFAULT_DEVICE_LABEL} (Speakers (Realtek(R) Audio))`);
  assert.equal(list[0].isDefault, true);
  assert.equal(list[2].label, 'Headset (USB)');
  assert.equal(list[2].groupId, 'g2');
  assert.ok(list.every((d) => d.labelled));
  assert.equal(needsDeviceLabels(list), false);
});

test('normalizeOutputDevices: hidden labels get generic names and ask for labels', () => {
  const only = normalizeOutputDevices(DEVICES_UNLABELLED);
  assert.deepEqual(only, [{ deviceId: '', label: DEFAULT_DEVICE_LABEL, groupId: '', isDefault: true, labelled: false }]);
  assert.equal(needsDeviceLabels(only), true);

  const anon = normalizeOutputDevices([
    { kind: 'audiooutput', deviceId: 'x1', label: '' },
    { kind: 'audiooutput', deviceId: 'x2', label: '' },
  ]);
  assert.deepEqual(anon.map((d) => d.label), [DEFAULT_DEVICE_LABEL, 'Output device 1', 'Output device 2']);
  assert.equal(needsDeviceLabels(anon), true);

  const none = normalizeOutputDevices(null);
  assert.equal(none.length, 1);
  assert.equal(needsDeviceLabels(none), true);
  assert.equal(needsDeviceLabels([]), true);
});

test('chooseOutputPath prefers AudioContext.setSinkId, then the <audio> fallback', () => {
  const all = { contextSink: true, elementSink: true, streamDestination: true };
  assert.equal(chooseOutputPath({ deviceId: 'x', ...all }), 'context');
  assert.equal(chooseOutputPath({ deviceId: '', ...all }), 'context');
  assert.equal(chooseOutputPath({ deviceId: 'x', elementSink: true, streamDestination: true }), 'element');
  assert.equal(chooseOutputPath({ deviceId: '', elementSink: true, streamDestination: true }), 'default');
  assert.equal(chooseOutputPath({ deviceId: 'x', elementSink: true }), null);
  assert.equal(chooseOutputPath({ deviceId: 'x' }), null);
  assert.equal(chooseOutputPath({ deviceId: 'default' }), 'default');
});

test('outputErrorCode maps DOMException names', () => {
  assert.equal(outputErrorCode(named('NotFoundError')), 'DEVICE_NOT_FOUND');
  assert.equal(outputErrorCode(named('NotAllowedError')), 'PERMISSION_DENIED');
  assert.equal(outputErrorCode(named('NotSupportedError')), 'SINK_UNSUPPORTED');
  assert.equal(outputErrorCode(named('AbortError')), 'SINK_FAILED');
  assert.equal(outputErrorCode(null), 'SINK_FAILED');
});

function routerSetup({ ctxOpts = {}, audio = () => new FakeSinkAudio(), md = fakeMediaDevices({ devices: WINDOWS_DEVICES_LABELLED }) } = {}) {
  const ctx = fakeContext(ctxOpts);
  const output = new FakeNode('output');
  output.connect(ctx.destination);
  const elements = [];
  const router = createOutputRouter({
    context: ctx, output, mediaDevices: md,
    createAudioElement: () => { const el = audio(); if (el) elements.push(el); return el; },
  });
  return { ctx, output, router, elements, md };
}

const dests = (node) => node.outputs.map((o) => o.dest.kind);

test('context path: AudioContext.setSinkId, label resolved, default resets the sink', async () => {
  const { ctx, output, router } = routerSetup({ ctxOpts: { setSinkId: true } });
  assert.deepEqual(router.current(), { deviceId: '', label: DEFAULT_DEVICE_LABEL, path: 'default' });
  const r = await router.setOutputDevice('usb2');
  assert.deepEqual(r, { deviceId: 'usb2', label: 'Headset (USB)', path: 'context' });
  assert.equal(ctx.sinkId, 'usb2');
  assert.deepEqual(dests(output), ['destination'], 'graph untouched');
  const d = await router.setOutputDevice('default');
  assert.equal(d.deviceId, '');
  assert.equal(d.path, 'context');
  assert.deepEqual(ctx.sinkCalls, ['usb2', '']);
});

test('context path: a missing device rejects DEVICE_NOT_FOUND and keeps the current output', async () => {
  const { router } = routerSetup({ ctxOpts: { setSinkId: true } });
  await router.setOutputDevice('spk1');
  await assert.rejects(router.setOutputDevice('gone'), (e) => e instanceof OutputDeviceError && e.code === 'DEVICE_NOT_FOUND');
  assert.equal(router.current().deviceId, 'spk1');
});

test('element path: master → MediaStreamDestination → <audio>.setSinkId, default goes back direct', async () => {
  const { ctx, output, router, elements } = routerSetup();
  assert.deepEqual(router.capabilities(), { contextSink: false, elementSink: true, streamDestination: true });
  const r = await router.setOutputDevice('spk1');
  assert.equal(r.path, 'element');
  assert.equal(r.label, 'Speakers (Realtek(R) Audio)');
  assert.equal(elements.length, 1, 'one <audio> element, created once');
  const el = elements[0];
  assert.equal(el.sinkId, 'spk1');
  assert.equal(el.paused, false);
  assert.deepEqual(dests(output), ['streamDestination'], 'no longer feeds context.destination directly');
  assert.equal(el.srcObject, ctx.nodes.find((n) => n.kind === 'streamDestination').stream);

  await router.setOutputDevice('usb2');
  assert.equal(el.sinkId, 'usb2');
  assert.equal(ctx.nodes.filter((n) => n.kind === 'streamDestination').length, 1, 'reuses the stream destination');

  const back = await router.setOutputDevice('');
  assert.equal(back.path, 'default');
  assert.deepEqual(dests(output), ['destination']);
  assert.equal(el.paused, true);
  assert.equal(el.srcObject, null);
});

test('element path: failures leave the direct output in place', async () => {
  const notFound = routerSetup({ audio: () => new FakeSinkAudio({ failSink: 'NotFoundError' }) });
  await assert.rejects(notFound.router.setOutputDevice('spk1'), (e) => e.code === 'DEVICE_NOT_FOUND');
  assert.deepEqual(dests(notFound.output), ['destination']);
  assert.equal(notFound.router.current().path, 'default');

  const blocked = routerSetup({ audio: () => new FakeSinkAudio({ failPlay: true }) });
  await assert.rejects(blocked.router.setOutputDevice('spk1'), (e) => e.code === 'PLAYBACK_BLOCKED');
  assert.deepEqual(dests(blocked.output), ['destination']);
});

test('no sink support: only the default works, others reject SINK_UNSUPPORTED', async () => {
  const { router } = routerSetup({ audio: () => ({}) });
  assert.equal((await router.setOutputDevice('')).path, 'default');
  await assert.rejects(router.setOutputDevice('spk1'), (e) => e.code === 'SINK_UNSUPPORTED');
  const noStream = routerSetup({ ctxOpts: { streamDestination: false } });
  await assert.rejects(noStream.router.setOutputDevice('spk1'), (e) => e.code === 'SINK_UNSUPPORTED');
});

test('setOutputDevice calls are applied in order', async () => {
  const { ctx, router } = routerSetup({ ctxOpts: { setSinkId: true } });
  const results = await Promise.allSettled([
    router.setOutputDevice('spk1'), router.setOutputDevice('gone'), router.setOutputDevice('usb2'),
  ]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.deepEqual(ctx.sinkCalls, ['spk1', 'gone', 'usb2']);
  assert.equal(router.current().deviceId, 'usb2');
});

test('requestDeviceLabels asks for the microphone once, stops it, and returns labelled devices', async () => {
  const md = fakeMediaDevices({ devices: DEVICES_UNLABELLED, labelledAfterPermission: WINDOWS_DEVICES_LABELLED });
  const { router } = routerSetup({ md });
  const before = await router.listOutputDevices();
  assert.equal(needsDeviceLabels(before), true);
  const after = await router.requestDeviceLabels();
  assert.equal(md.gumCalls, 1);
  assert.deepEqual(md.lastConstraints, { audio: true });
  assert.ok(md.streams[0].tracks.every((t) => t.stopped), 'microphone track stopped');
  assert.deepEqual(after.map((d) => d.deviceId), ['', 'spk1', 'usb2']);
  await router.requestDeviceLabels();
  assert.equal(md.gumCalls, 1, 'no second prompt once labels are visible');
});

test('requestDeviceLabels: denial → PERMISSION_DENIED; no mediaDevices → default only', async () => {
  const { router } = routerSetup({ md: fakeMediaDevices({ devices: DEVICES_UNLABELLED, deny: true }) });
  await assert.rejects(router.requestDeviceLabels(), (e) => e.code === 'PERMISSION_DENIED');
  const none = routerSetup({ md: null });
  assert.deepEqual((await none.router.listOutputDevices()).map((d) => d.deviceId), ['']);
  await assert.rejects(none.router.requestDeviceLabels(), (e) => e.code === 'UNSUPPORTED');
});

test('dispose restores the direct output and refuses further changes', async () => {
  const { output, router } = routerSetup();
  await router.setOutputDevice('spk1');
  router.dispose();
  assert.deepEqual(dests(output), ['destination']);
  await assert.rejects(router.setOutputDevice('usb2'), (e) => e.code === 'DISPOSED');
});
