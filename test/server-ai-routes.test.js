import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createServer } from '../server/index.js';

const SPEC = {
  label: 'Route sunset',
  segments: [{ share: 1, genres: ['deep house'], energyStart: 0.3, energyEnd: 0.6, bpmMin: 118, bpmMax: 123 }],
  familiarity: 0.5,
  searchQueries: ['Bicep Glue'],
};

/** Plain http.request so the Host header can be set (fetch forbids it). */
function request(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** Raw WebSocket upgrade; resolves with the HTTP status line. */
async function upgradeStatus(port, query, host = `127.0.0.1:${port}`) {
  const socket = net.connect(port, '127.0.0.1');
  await new Promise((resolve) => socket.once('connect', resolve));
  socket.write([`GET /ws?${query} HTTP/1.1`, `Host: ${host}`, 'Upgrade: websocket', 'Connection: Upgrade',
    `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, 'Sec-WebSocket-Version: 13', '', ''].join('\r\n'));
  const head = await new Promise((resolve) => {
    let buf = '';
    socket.on('data', (d) => {
      buf += d.toString('latin1');
      if (buf.includes('\r\n')) resolve(buf.split('\r\n')[0]);
    });
    socket.once('close', () => resolve(buf.split('\r\n')[0]));
  });
  socket.destroy();
  return head;
}

describe('AI routes', () => {
  let app;
  let dir;
  let dataDir;
  let release = null; // when set, the fake model waits for it
  const chatCalls = [];
  let chatAborts = 0;

  const fetchImpl = async (url, init = {}) => {
    if (url === 'http://127.0.0.1:11434/api/chat') {
      chatCalls.push(JSON.parse(init.body));
      if (release) {
        await Promise.race([release, new Promise((_, reject) => init.signal?.addEventListener('abort', () => {
          chatAborts++;
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true }))]);
      }
      return new Response(JSON.stringify({ message: { content: JSON.stringify(SPEC) } }));
    }
    throw new TypeError('fetch failed');
  };
  const detect = async (e) => ({
    ollama: { running: true, url: e.ollama, models: [{ id: 'qwen3:8b', label: 'qwen3:8b (8.2B)' }] },
    lmstudio: { running: false, url: e.lmstudio, models: [], error: 'not running' },
  });

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-ai-routes-'));
    dataDir = path.join(dir, 'data');
    await mkdir(dataDir, { recursive: true });
    // A saved config with an invalid URL: it is repaired on load, the rest kept.
    await writeFile(path.join(dataDir, 'config.json'), JSON.stringify({ musicDir: dir, ai: { provider: 'local', local: { ollamaUrl: 'http://192.168.1.2:11434' } } }));
    app = await createServer({ port: 0, host: '127.0.0.1', dataDir, musicDir: dir, fetchImpl, aiDetect: detect, log: () => {} });
    await app.ready;
  });
  after(async () => {
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  });

  const host = () => ({ Authorization: `Bearer ${app.auth.hostToken}`, 'Content-Type': 'application/json' });

  test('settings load from data/config.json leniently', () => {
    const s = app.planner.getSettings();
    assert.equal(s.provider, 'local');
    assert.equal(s.local.ollamaUrl, 'http://127.0.0.1:11434');
  });

  test('host-only routes refuse LAN requests and missing or remote tokens', async () => {
    const lan = { Host: `192.168.1.20:${app.port}` };
    for (const [method, p] of [['GET', '/api/ai'], ['POST', '/api/ai/settings'], ['POST', '/api/ai/test']]) {
      const fromLan = await request(app.port, { method, path: p, headers: { ...lan, ...host() }, body: method === 'POST' ? '{}' : undefined });
      assert.equal(fromLan.status, 403, `${method} ${p} from LAN`);
      const noToken = await request(app.port, { method, path: p, headers: { 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
      assert.equal(noToken.status, 401, `${method} ${p} without token`);
    }
    const paired = await app.auth.pair(app.auth.pairingCode, 'phone-ip');
    const phone = await request(app.port, { path: '/api/ai', headers: { Authorization: `Bearer ${paired.token}` } });
    assert.equal(phone.status, 401, 'a phone token is not the host token');
  });

  test('GET /api/ai returns settings, status and lastPlan', async () => {
    const res = await fetch(`${app.url}/api/ai?refresh=1`, { headers: host() });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.settings.provider, 'local');
    assert.equal(body.status.active, 'local');
    assert.deepEqual(body.status.local.selected, { backend: 'ollama', model: 'qwen3:8b' });
    assert.equal(body.status.local.ollama.models[0].label, 'qwen3:8b (8.2B)');
    assert.equal(body.lastPlan, null);
    assert.ok(!JSON.stringify(body).includes(app.auth.hostToken));
  });

  test('health reports which AI is active', async () => {
    const health = await (await fetch(`${app.url}/api/health`)).json();
    assert.deepEqual(health.ai, { provider: 'local', active: 'local', backend: 'ollama', model: 'qwen3:8b' });
    assert.equal(typeof health.claude, 'boolean');
  });

  test('health shows the installed model only to this computer or a paired device', async () => {
    const lan = { Host: `192.168.1.20:${app.port}` };
    const stranger = await request(app.port, { path: '/api/health', headers: lan });
    assert.equal(stranger.status, 200);
    assert.deepEqual(stranger.json.ai, { provider: 'local', active: 'local' });
    assert.equal(stranger.json.musicDir, undefined);
    const paired = await app.auth.pair(app.auth.pairingCode, 'health-phone-ip');
    const phone = await request(app.port, { path: '/api/health', headers: { ...lan, Authorization: `Bearer ${paired.token}` } });
    assert.deepEqual(phone.json.ai, { provider: 'local', active: 'local', backend: 'ollama', model: 'qwen3:8b' });
    const badToken = await request(app.port, { path: '/api/health', headers: { ...lan, Authorization: 'Bearer nope' } });
    assert.deepEqual(badToken.json.ai, { provider: 'local', active: 'local' });
  });

  test('/api/plan reports the source', async () => {
    const res = await fetch(`${app.url}/api/plan`, { method: 'POST', headers: host(), body: JSON.stringify({ moodId: 'house', text: 'sunset' }) });
    const body = await res.json();
    assert.equal(body.source, 'local');
    assert.equal(body.spec.label, 'Route sunset');
    const info = await (await fetch(`${app.url}/api/ai`, { headers: host() })).json();
    assert.equal(info.lastPlan.ok, true);
    assert.equal(info.lastPlan.provider, 'local');
  });

  test('POST /api/ai/settings validates, applies and persists', async () => {
    const bad = await fetch(`${app.url}/api/ai/settings`, { method: 'POST', headers: host(), body: JSON.stringify({ provider: 'openai' }) });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /provider/);
    const badUrl = await fetch(`${app.url}/api/ai/settings`, { method: 'POST', headers: host(), body: JSON.stringify({ local: { ollamaUrl: 'http://example.com:11434' } }) });
    assert.equal(badUrl.status, 400);
    const notJson = await fetch(`${app.url}/api/ai/settings`, { method: 'POST', headers: host(), body: 'nope' });
    assert.equal(notJson.status, 400);

    const res = await fetch(`${app.url}/api/ai/settings`, { method: 'POST', headers: host(), body: JSON.stringify({ provider: 'builtin', local: { backend: 'ollama', model: 'qwen3:8b' } }) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.settings.provider, 'builtin');
    assert.equal(body.settings.local.model, 'qwen3:8b');
    assert.equal(body.status.active, 'builtin');
    const saved = JSON.parse(await readFile(path.join(dataDir, 'config.json'), 'utf8'));
    assert.equal(saved.musicDir, dir, 'other config keys are kept');
    assert.deepEqual(saved.ai, body.settings);
    const plan = await (await fetch(`${app.url}/api/plan`, { method: 'POST', headers: host(), body: JSON.stringify({ moodId: 'house', text: 'x' }) })).json();
    assert.deepEqual(plan, { spec: null, source: null }, 'builtin never asks a model');
  });

  test('POST /api/ai/test plans, refuses bad input and parallel runs', async () => {
    await fetch(`${app.url}/api/ai/settings`, { method: 'POST', headers: host(), body: JSON.stringify({ provider: 'auto' }) });
    const tooLong = await fetch(`${app.url}/api/ai/test`, { method: 'POST', headers: host(), body: JSON.stringify({ text: 'x'.repeat(1001) }) });
    assert.equal(tooLong.status, 400);

    let open;
    release = new Promise((r) => { open = r; });
    const first = fetch(`${app.url}/api/ai/test`, { method: 'POST', headers: host(), body: JSON.stringify({ text: 'late night techno' }) });
    while (!chatCalls.some((c) => c.messages[1].content.includes('late night techno'))) await new Promise((r) => setTimeout(r, 5));
    const second = await fetch(`${app.url}/api/ai/test`, { method: 'POST', headers: host(), body: '{}' });
    assert.equal(second.status, 409);
    open();
    release = null;
    const body = await (await first).json();
    assert.equal(body.ok, true);
    assert.equal(body.provider, 'local');
    assert.equal(body.backend, 'ollama');
    assert.equal(body.model, 'qwen3:8b');
    assert.equal(body.spec.label, 'Route sunset');
    assert.equal(typeof body.ms, 'number');
  });

  test('a client that gives up cancels the model call and frees the test lock', async () => {
    let open;
    release = new Promise((r) => { open = r; });
    try {
      const before = chatAborts;
      const req = http.request({ host: '127.0.0.1', port: app.port, method: 'POST', path: '/api/ai/test', headers: host() });
      req.on('error', () => {});
      req.end(JSON.stringify({ text: 'walk away vibe' }));
      while (!chatCalls.some((c) => c.messages[1].content.includes('walk away vibe'))) await new Promise((r) => setTimeout(r, 5));
      req.destroy();
      const until = Date.now() + 3000;
      while (chatAborts === before && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
      assert.equal(chatAborts, before + 1, 'the local model request was aborted');
      open();
      release = null;
      let next;
      for (let i = 0; i < 100; i++) {
        next = await fetch(`${app.url}/api/ai/test`, { method: 'POST', headers: host(), body: '{}' });
        if (next.status !== 409) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(next.status, 200);
    } finally {
      open?.();
      release = null;
    }
  });

  test('agent WebSocket role: loopback + host token only', async () => {
    assert.match(await upgradeStatus(app.port, `role=agent&token=${app.auth.hostToken}`, `192.168.1.20:${app.port}`), / 403 /);
    assert.match(await upgradeStatus(app.port, 'role=agent&token=nope'), / 401 /);
    assert.match(await upgradeStatus(app.port, `role=agent&token=${app.auth.hostToken}`), / 101 /);
    assert.match(await upgradeStatus(app.port, 'role=robot'), / 400 /);
  });
});
