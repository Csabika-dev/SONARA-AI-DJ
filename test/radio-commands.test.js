// YouTube Music radio commands: the host controller (radio.start / radio.stop / radio.search, DJState.radio) and the
// MCP tools (start_radio / stop_radio, get_status radio).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { COMMANDS, HOST_ONLY_COMMANDS, RADIO_SEARCH_UNAVAILABLE_MESSAGE, RADIO_UNSUPPORTED_MESSAGE, createController, normRadio } from '../web/controller.js';
import { TOOL_NAMES, callTool, createTools, toStatus } from '../server/mcp-tools.js';
import { FakeSession, fakeEngine, fakeProfiles, memoryStorage, fakeSocket, manualTime } from './web-fakes.js';

const SEED = 'dQw4w9WgXcQ';

class RadioSession extends FakeSession {
  constructor(opts) {
    super(opts);
    this.catalog = { radio: opts.provider !== 'local' };
    this.state.radio = null;
  }
  async start(opts) {
    await super.start(opts);
    this.change({ radio: opts.radio || null });
  }
  async setRadio(seed) {
    this.record('setRadio', seed);
    this.change({ radio: seed });
  }
}

function setup({ provider = 'youtube', youtube = null } = {}) {
  const session = new RadioSession({ provider });
  const time = manualTime(10_000);
  const controller = createController({
    session, engine: fakeEngine(), storage: memoryStorage(), socket: fakeSocket(), profiles: fakeProfiles(),
    clock: time.clock, timers: time.timers, youtube,
  });
  return { controller, session };
}

describe('controller radio commands', () => {
  test('are protocol commands phones may send', () => {
    for (const c of ['radio.start', 'radio.stop', 'radio.search']) {
      assert.ok(COMMANDS.includes(c), c);
      assert.ok(!HOST_ONLY_COMMANDS.has(c), c);
    }
  });

  test('radio.start while stopped starts a set with the saved mood and the seed; DJState.radio shows it', async () => {
    const { controller, session } = setup();
    const res = await controller.dispatch('radio.start', { id: SEED, title: 'Never Gonna Give You Up', artist: 'Rick Astley' });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.result.started, true);
    const [, opts] = session.calls.find((c) => c[0] === 'start');
    assert.deepEqual(opts.radio, { id: SEED, title: 'Never Gonna Give You Up', artist: 'Rick Astley' });
    assert.equal(typeof opts.moodId, 'string');
    assert.deepEqual(controller.getState().radio, { id: SEED, title: 'Never Gonna Give You Up', artist: 'Rick Astley' });
  });

  test('radio.start while playing switches discovery; radio.stop leaves radio mode', async () => {
    const { controller, session } = setup();
    await controller.dispatch('start', { mood: 'club' });
    const res = await controller.dispatch('radio.start', { id: SEED });
    assert.equal(res.result.started, false);
    assert.deepEqual(session.calls.find((c) => c[0] === 'setRadio')[1], { id: SEED, title: '', artist: '' });
    const stop = await controller.dispatch('radio.stop', {});
    assert.deepEqual(stop.result, { stopped: true });
    assert.equal(session.calls.at(-1)[1], null);
    assert.equal(controller.getState().radio, null);
    assert.deepEqual((await controller.dispatch('radio.stop', {})).result, { stopped: false });
  });

  test('refuses bad ids and sources without radio', async () => {
    const { controller } = setup();
    assert.match((await controller.dispatch('radio.start', { id: 'x' })).error, /video id/);
    const local = setup({ provider: 'local' });
    assert.equal((await local.controller.dispatch('radio.start', { id: SEED })).error, RADIO_UNSUPPORTED_MESSAGE);
    assert.match((await local.controller.dispatch('radio.stop', {})).error, /Nothing is playing/);
  });

  test('radio.search returns clean seed candidates from the host search', async () => {
    const calls = [];
    const youtube = { async search(q, limit) { calls.push([q, limit]); return [
      { id: SEED, title: 'Song', artist: 'Artist', duration: 214, artwork: 'https://i.ytimg.com/a.jpg', popularity: 1 },
      { id: 'bad', title: 'No' },
    ]; } };
    const { controller } = setup({ youtube });
    const res = await controller.dispatch('radio.search', { q: ' rick astley ', limit: 5 });
    assert.deepEqual(calls, [['rick astley', 5]]);
    assert.deepEqual(res.result.results, [{ id: SEED, title: 'Song', artist: 'Artist', duration: 214, artwork: 'https://i.ytimg.com/a.jpg' }]);
    assert.match((await controller.dispatch('radio.search', { q: '' })).error, /1-200/);
    assert.match((await controller.dispatch('radio.search', { q: 'x', limit: 99 })).error, /limit/);
    assert.equal((await setup().controller.dispatch('radio.search', { q: 'x' })).error, RADIO_SEARCH_UNAVAILABLE_MESSAGE);
  });

  test('normRadio keeps only a well-formed seed', () => {
    assert.deepEqual(normRadio({ id: SEED, title: 'T', artist: 7, token: 'secret' }), { id: SEED, title: 'T', artist: '' });
    assert.equal(normRadio({ id: 'nope' }), null);
    assert.equal(normRadio(null), null);
  });
});

function fakeLink({ acks = {}, routes = {} } = {}) {
  const commands = [];
  return {
    commands,
    async command(cmd, args) { commands.push([cmd, args]); return acks[cmd] || { ok: true }; },
    async status() { return { server: true, host: true, state: null }; },
    async get(path) {
      const route = Object.keys(routes).find((p) => path.startsWith(p));
      if (!route) throw new Error('no route');
      return routes[route];
    },
  };
}

async function call(link, name, args = {}) {
  const tool = createTools(link).find((t) => t.name === name);
  const parsed = z.object(tool.inputSchema).safeParse(args);
  if (!parsed.success) return { invalid: true };
  return callTool(tool, parsed.data);
}

describe('MCP radio tools', () => {
  test('start_radio and stop_radio are tools', () => {
    assert.ok(TOOL_NAMES.includes('start_radio'));
    assert.ok(TOOL_NAMES.includes('stop_radio'));
  });

  test('start_radio with an id sends radio.start', async () => {
    const link = fakeLink({ acks: { 'radio.start': { ok: true, result: { started: true } } } });
    const out = await call(link, 'start_radio', { id: SEED, title: 'Song', artist: 'Artist' });
    assert.deepEqual(link.commands, [['radio.start', { id: SEED, title: 'Song', artist: 'Artist' }]]);
    assert.deepEqual(out.structuredContent, { ok: true, radio: { id: SEED, title: 'Song', artist: 'Artist' }, started: true });
    assert.ok((await call(link, 'start_radio', { id: 'not valid' })).invalid);
  });

  test('start_radio with a query uses the first YouTube Music song; no match is a plain error', async () => {
    const link = fakeLink({ routes: { '/api/yt/search': [{ id: SEED, title: 'Song', artist: 'Artist' }] } });
    await call(link, 'start_radio', { query: 'rick astley' });
    assert.deepEqual(link.commands[0], ['radio.start', { id: SEED, title: 'Song', artist: 'Artist' }]);
    const none = await call(fakeLink({ routes: { '/api/yt/search': [] } }), 'start_radio', { query: 'zzz' });
    assert.equal(none.isError, true);
    assert.match(none.content[0].text, /found no song/);
    const neither = await call(fakeLink(), 'start_radio', {});
    assert.match(neither.content[0].text, /Give the seed song/);
  });

  test('stop_radio sends radio.stop; get_status reports the seed', async () => {
    const link = fakeLink({ acks: { 'radio.stop': { ok: true, result: { stopped: true } } } });
    assert.deepEqual((await call(link, 'stop_radio')).structuredContent, { ok: true, stopped: true });
    assert.deepEqual(link.commands, [['radio.stop', {}]]);
    assert.deepEqual(toStatus({ server: true, host: true, state: { radio: { id: SEED, title: 'T', artist: 'A' } } }).radio, { id: SEED, title: 'T', artist: 'A' });
    assert.equal(toStatus({ server: true, host: true, state: {} }).radio, null);
  });
});
