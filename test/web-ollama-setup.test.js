// Settings → AI planner: the one-click Ollama helper (pure view helpers and the host-token client).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  OLLAMA_DOWNLOAD_URL, createOllamaClient, downloadLabel, formatBytes, ollamaSetupView, pullSentence,
} from '../web/ui/settingsPanel.js';

const REC = { name: 'qwen2.5:3b', label: 'Qwen 2.5 3B', size: '1.9 GB', bytes: 1.9e9 };
const base = { installed: true, running: true, hasModel: false, starting: false, startError: null, probeError: null, recommended: REC, pull: { state: 'idle' } };

test('the view follows the setup state: install → start → download → pulling → hidden', () => {
  assert.equal(ollamaSetupView(null).mode, 'hidden');
  const install = ollamaSetupView({ ...base, installed: false, running: false });
  assert.equal(install.mode, 'install');
  assert.match(install.text, /install Ollama/i);
  assert.equal(ollamaSetupView({ ...base, running: false }).mode, 'start');
  assert.match(ollamaSetupView({ ...base, running: false, startError: 'Ollama did not answer within 20 s' }).text, /did not answer/);
  assert.equal(ollamaSetupView({ ...base, running: false, starting: true }).mode, 'starting');
  const dl = ollamaSetupView(base);
  assert.equal(dl.mode, 'download');
  assert.match(dl.text, /qwen2\.5:3b, 1\.9 GB/);
  assert.match(dl.text, /only downloaded when you press/);
  assert.equal(ollamaSetupView({ ...base, pull: { state: 'running', model: 'qwen2.5:3b' } }).mode, 'pulling');
  assert.equal(ollamaSetupView({ ...base, hasModel: true }).mode, 'hidden');
  // Something else answers on the port (403 / wrong reply): Start would not help, the backend line explains it.
  assert.equal(ollamaSetupView({ ...base, running: false, probeError: 'forbidden (403)' }).mode, 'hidden');
});

test('download label and progress sentences', () => {
  assert.equal(downloadLabel(REC), 'Download recommended model (qwen2.5:3b, 1.9 GB)');
  assert.equal(downloadLabel(null), 'Download recommended model');
  assert.equal(formatBytes(1_234_567_890), '1.2 GB');
  assert.equal(formatBytes(52_000_000), '52 MB');
  assert.equal(pullSentence({ state: 'idle' }), '');
  assert.equal(pullSentence({ state: 'running', model: 'qwen2.5:3b', status: 'pulling manifest', percent: null, total: 0 }), 'Downloading qwen2.5:3b: pulling manifest…');
  assert.equal(pullSentence({ state: 'running', model: 'qwen2.5:3b', percent: 42.5, completed: 807_500_000, total: 1.9e9 }), 'Downloading qwen2.5:3b: 42.5% (808 MB of 1.9 GB)');
  assert.equal(pullSentence({ state: 'running', model: 'qwen2.5:3b', status: 'selecting model', percent: 100, completed: 1.9e9, total: 1.9e9 }), 'qwen2.5:3b is downloaded. Selecting it…');
  assert.match(pullSentence({ state: 'error', error: 'max retries exceeded' }), /^Download failed: max retries/);
  assert.match(pullSentence({ state: 'cancelled' }), /cancelled/);
  assert.match(pullSentence({ state: 'done', model: 'qwen2.5:3b' }), /qwen2\.5:3b is downloaded and selected/);
});

test('the client sends the host token and re-reads it once after a 401', async () => {
  const calls = [];
  let tokens = ['old', 'new'];
  let hostCalls = 0;
  const hostInfo = async () => { hostCalls++; return { token: tokens.shift() }; };
  const fetchImpl = async (path, init) => {
    calls.push({ path, init });
    if (init.headers.Authorization === 'Bearer old') return new Response(JSON.stringify({ error: 'Host token required' }), { status: 401 });
    if (path === '/api/ai/ollama/pull' && init.method === 'POST' && JSON.parse(init.body).model === 'bad') return new Response(JSON.stringify({ error: 'model must be one of qwen2.5:3b' }), { status: 400 });
    return new Response(JSON.stringify({ ok: true, path }), { status: 200 });
  };
  const client = createOllamaClient(hostInfo, fetchImpl);
  assert.deepEqual(await client.info(true), { ok: true, path: '/api/ai/ollama?refresh=1' });
  assert.equal(hostCalls, 2);
  assert.equal(calls.length, 2);
  await client.start();
  assert.equal(calls.at(-1).init.method, 'POST');
  assert.equal(calls.at(-1).init.headers.Authorization, 'Bearer new');
  await client.pull('qwen2.5:3b');
  assert.deepEqual(JSON.parse(calls.at(-1).init.body), { model: 'qwen2.5:3b' });
  await assert.rejects(client.pull('bad'), /model must be one of/);
  await client.pullState();
  assert.equal(calls.at(-1).init.method, 'GET');
  await client.cancelPull();
  assert.equal(calls.at(-1).path, '/api/ai/ollama/pull/cancel');
  assert.equal(hostCalls, 2);
});

test('the panel links to the official download page and has the one-click buttons', () => {
  assert.equal(OLLAMA_DOWNLOAD_URL, 'https://ollama.com/download');
  const src = readFileSync(new URL('../web/ui/settingsPanel.js', import.meta.url), 'utf8');
  for (const s of ['Start Ollama', 'Download recommended model', 'Cancel download', "rel: 'noopener noreferrer'"]) assert.ok(src.includes(s), s);
  // The labels themselves live in the English dictionary (web/i18n/en.js).
  const en = readFileSync(new URL('../web/i18n/en.js', import.meta.url), 'utf8');
  for (const s of ['Start Ollama', 'Download recommended model', 'Cancel download']) assert.ok(en.includes(`'${s}'`), s);
});
