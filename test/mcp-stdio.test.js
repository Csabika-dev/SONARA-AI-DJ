// End to end over stdio JSON-RPC: `node server/mcp.js` as the Claude app would run it, first with no SONARA at all,
// then against a real SONARA server (createServer) whose host page is a real controller over a fake DJ session.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server/index.js';
import { TOOL_NAMES } from '../server/mcp-tools.js';
import { instructionsFor, nodeProblem } from '../server/mcp.js';
import { messagesFor } from '../server/mcp-link.js';
import { createController } from '../web/controller.js';
import { FakeSession, fakeEngine, fakeProfiles, memoryStorage } from './web-fakes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP = path.join(ROOT, 'server', 'mcp.js');

/** Spawns the MCP server and speaks newline-delimited JSON-RPC to it. */
function startMcp(sonaraUrl) {
  const child = spawn(process.execPath, [MCP], {
    cwd: ROOT,
    env: { ...process.env, SONARA_URL: sonaraUrl },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const waiting = new Map();
  const stray = [];
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { stray.push(line); return; }
    const w = waiting.get(msg.id);
    if (w) { waiting.delete(msg.id); w(msg); }
  });
  let nextId = 1;
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`No reply to ${method}; stderr: ${stderr}`)), 20_000);
    waiting.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method, params = {}) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  return {
    child, request, stray,
    get stderr() { return stderr; },
    async init() {
      const res = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sonara-test', version: '1.0.0' } });
      notify('notifications/initialized');
      return res;
    },
    async call(name, args = {}) {
      const res = await request('tools/call', { name, arguments: args });
      if (res.error) throw new Error(`${name}: ${res.error.message}`);
      return res.result;
    },
    stop() {
      return new Promise((resolve) => {
        if (child.exitCode !== null) { resolve(); return; }
        child.once('exit', () => resolve());
        child.stdin.end();
        setTimeout(() => child.kill(), 3000).unref();
      });
    },
  };
}

/** A TCP port nothing listens on. */
async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

describe('MCP server over stdio, SONARA not running', () => {
  let mcp;
  let port;
  before(async () => {
    port = await freePort();
    mcp = startMcp(`http://127.0.0.1:${port}`);
  });
  after(() => mcp.stop());

  test('initialize, then tools/list has the 15 tools; the guide resource and dj_set prompt exist', async () => {
    const init = await mcp.init();
    assert.equal(init.result.serverInfo.name, 'sonara');
    assert.match(init.result.instructions, /plan_journey/);
    assert.ok(init.result.instructions.includes(`http://localhost:${port}`), 'names the configured SONARA page');
    assert.ok(!init.result.instructions.includes(':4870'));
    const list = await mcp.request('tools/list');
    assert.deepEqual(list.result.tools.map((t) => t.name).sort(), [...TOOL_NAMES].sort());
    const plan = list.result.tools.find((t) => t.name === 'plan_journey');
    assert.equal(plan.inputSchema.type, 'object');
    assert.ok(plan.inputSchema.properties.spec.properties.segments, 'the JourneySpec schema is published to Claude');
    const resources = await mcp.request('resources/list');
    assert.ok(resources.result.resources.some((r) => r.uri === 'sonara://guide/journey-planning'));
    const guide = await mcp.request('resources/read', { uri: 'sonara://guide/journey-planning' });
    assert.match(guide.result.contents[0].text, /Planning a SONARA journey/);
    const prompts = await mcp.request('prompts/list');
    assert.ok(prompts.result.prompts.some((p) => p.name === 'dj_set'));
  });

  test('tools explain how to start SONARA instead of failing obscurely', async () => {
    const status = await mcp.call('get_status');
    assert.deepEqual(status.structuredContent.connected, { server: false, host: false });
    const messages = messagesFor(`http://127.0.0.1:${port}`);
    assert.equal(status.structuredContent.message, messages.serverDown);
    assert.ok(messages.serverDown.includes(`http://localhost:${port}`), 'the message names the SONARA_URL port');
    const skip = await mcp.call('skip_track');
    assert.equal(skip.isError, true);
    assert.equal(skip.content[0].text, messages.serverDown);
    const moods = await mcp.call('list_moods');
    assert.ok(moods.structuredContent.moods.length >= 16, 'moods work offline');
    assert.deepEqual(mcp.stray, [], 'nothing but JSON-RPC on stdout');
  });
});

test('a client that half-closes stdin after its request still gets the reply, then the process exits', async () => {
  const child = spawn(process.execPath, [MCP], {
    cwd: ROOT, env: { ...process.env, SONARA_URL: `http://127.0.0.1:${await freePort()}` }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const killer = setTimeout(() => child.kill(), 15_000);
  child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pipe', version: '1' } } })}\n`);
  const code = await exited;
  clearTimeout(killer);
  assert.equal(code, 0);
  const reply = JSON.parse(out.trim().split('\n')[0]);
  assert.equal(reply.id, 1);
  assert.equal(reply.result.serverInfo.name, 'sonara');
});

test('a non-loopback SONARA_URL makes the process exit with a message on stderr', async () => {
  const mcp = startMcp('http://192.168.1.20:4870');
  const code = await new Promise((resolve) => mcp.child.once('exit', resolve));
  assert.equal(code, 2);
  assert.match(mcp.stderr, /must point at this computer/);
});

/** A DJ session double that also keeps a journey and a queue, like DJSession. */
class AgentSession extends FakeSession {
  constructor(opts) {
    super(opts);
    this.state.queue = [];
    this.state.journey = null;
  }
  async start(opts) {
    await super.start(opts);
    this.journeyFrom(opts.spec);
  }
  async setMood(opts) {
    await super.setMood(opts);
    this.journeyFrom(opts.spec);
  }
  journeyFrom(spec) {
    if (!spec) return;
    this.change({
      journey: {
        label: spec.label, durationMin: 60, elapsedMin: 0, targetEnergy: spec.segments[0].energyStart,
        segments: spec.segments.map((s, i) => ({ from: i / spec.segments.length, to: (i + 1) / spec.segments.length, genres: s.genres, energy: [s.energyStart, s.energyEnd], bpm: [s.bpmMin, s.bpmMax] })),
      },
      track: { title: 'First', artist: 'DJ', artwork: '/api/artwork/x?token=t', bpm: 120, key: '8A', energy: 0.4, position: 3, duration: 300 },
    });
  }
  async enqueue(refs, { replace }) {
    this.record('enqueue', { refs, replace });
    if (replace) this.state.queue = [];
    this.state.queue.push(...refs.map((r) => ({ title: r.title || r.id, artist: r.artist || '?' })));
    this.change({});
    return { queued: refs.length, skipped: [] };
  }
}

/** Connects a host page (a real controller) to the server's WebSocket. */
async function connectHost(port, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?role=host&token=${token}`);
  const session = new AgentSession({ provider: 'local' });
  const received = [];
  const controller = createController({
    session, engine: fakeEngine(), storage: memoryStorage(), profiles: fakeProfiles(), throttleMs: 0,
    socket: { send: (msg) => ws.send(JSON.stringify(msg)) },
  });
  ws.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data);
    received.push(msg);
    controller.handleMessage(msg);
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', () => reject(new Error('host socket failed')));
  });
  return { ws, session, controller, received };
}

describe('MCP server over stdio against a running SONARA', () => {
  let app;
  let dir;
  let host;
  let mcp;

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-mcp-'));
    app = await createServer({
      port: 0, host: '127.0.0.1', dataDir: path.join(dir, 'data'), musicDir: dir, log: () => {},
      // No probe of real local AI ports or the network from this test.
      fetchImpl: async () => { throw new Error('offline'); },
    });
    await app.ready;
    host = await connectHost(app.port, app.auth.hostToken);
    mcp = startMcp(`http://127.0.0.1:${app.port}`);
    await mcp.init();
  });

  after(async () => {
    await mcp?.stop();
    host?.controller.dispose();
    host?.ws.close();
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  });

  test('get_status connects as an agent and sees the host', async () => {
    const res = await mcp.call('get_status');
    assert.ok(!res.isError, JSON.stringify(res));
    assert.deepEqual(res.structuredContent.connected, { server: true, host: true });
    assert.equal(res.structuredContent.running, false);
    assert.equal(app.hub.agentCount, 1);
    assert.equal(app.hub.remoteCount, 0);
    assert.ok(host.received.some((m) => m.type === 'agentStatus' && m.count === 1), 'the host page hears about the agent');
  });

  test('plan_journey starts a set with Claude\'s plan; get_status shows it', async () => {
    const spec = {
      label: 'Sunset to midnight',
      segments: [
        { share: 0.4, genres: ['deep house'], energyStart: 0.35, energyEnd: 0.55, bpmMin: 118, bpmMax: 123 },
        { share: 0.6, genres: ['melodic techno'], energyStart: 0.55, energyEnd: 0.85, bpmMin: 122, bpmMax: 126 },
      ],
      familiarity: 0.5,
      searchQueries: ['Bicep Glue', 'afro house vocal'],
    };
    const res = await mcp.call('plan_journey', { spec, text: 'sunset' });
    assert.ok(!res.isError, JSON.stringify(res));
    assert.deepEqual(res.structuredContent, { label: 'Sunset to midnight', segments: 2, started: true }, 'no audio notice: the fake engine is unlocked');
    const [, opts] = host.session.calls.find((c) => c[0] === 'start');
    assert.equal(opts.moodId, 'custom');
    assert.equal(opts.spec.segments.length, 2);

    await new Promise((r) => setTimeout(r, 100)); // the controller's state broadcast reaches the hub
    const st = (await mcp.call('get_status')).structuredContent;
    assert.equal(st.running, true);
    assert.equal(st.mood.id, 'custom');
    assert.equal(st.journey.label, 'Sunset to midnight');
    assert.equal(st.track.title, 'First');
    assert.ok(!JSON.stringify(st).includes(app.auth.hostToken), 'no token in tool output');
  });

  test('queue_tracks, set_volume, set_sound and skip reach the controller', async () => {
    const q = await mcp.call('queue_tracks', { tracks: [{ id: 'abcdefghijk', title: 'Glue', artist: 'Bicep' }] });
    assert.deepEqual(q.structuredContent, { queued: 1, skipped: [], queueLength: 1 });
    assert.ok(!(await mcp.call('set_volume', { value: 0.4 })).isError);
    assert.equal(host.controller.sound.volume, 0.4);
    const sound = await mcp.call('set_sound', { profile: 'club', eq: { bass: 2 } });
    assert.deepEqual(sound.structuredContent, { applied: ['profile club', 'eq'] });
    assert.ok(!(await mcp.call('skip_track')).isError);
    assert.ok(host.session.calls.some((c) => c[0] === 'skip'));
    const bad = await mcp.call('set_sound', { profile: 'no-such-profile' });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /Unknown sound profile/);
  });

  test('search_library uses the token-guarded library route', async () => {
    const res = await mcp.call('search_library', { query: 'anything' });
    assert.ok(!res.isError, JSON.stringify(res));
    assert.deepEqual(res.structuredContent, { tracks: [], total: 0 });
  });

  test('"Forget paired phones" does not disconnect the Claude app', async () => {
    const res = await fetch(`http://127.0.0.1:${app.port}/api/tokens/revoke-all`, {
      method: 'POST', headers: { Authorization: `Bearer ${app.auth.hostToken}` },
    });
    assert.equal(res.status, 200);
    assert.equal(app.hub.agentCount, 1);
    assert.ok(!(await mcp.call('stop_set')).isError);
    assert.ok(host.session.calls.some((c) => c[0] === 'stop'));
  });

  test('an agent socket needs the host token', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws?role=agent&token=wrong`);
    const outcome = await new Promise((resolve) => {
      ws.addEventListener('open', () => resolve('open'));
      ws.addEventListener('error', () => resolve('refused'));
    });
    assert.equal(outcome, 'refused');
  });
});

test('startup checks: Node 22+ (global WebSocket) and instructions that name the configured page', () => {
  assert.equal(nodeProblem(class {}), null);
  assert.match(nodeProblem(null, '20.11.0'), /needs Node\.js 22 or newer.*Node 20\.11\.0.*full path/);
  assert.match(instructionsFor('http://127.0.0.1:5000'), /http:\/\/localhost:5000 open in a browser/);
  assert.match(instructionsFor(), /http:\/\/localhost:4870 open in a browser/);
});