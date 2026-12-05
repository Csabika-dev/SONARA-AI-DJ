// SONARA for YouTube Music: local AI in the background (extension-ytm/src/ai/llmService.js via background.js).
// Sender checks, the optional host permission, loopback-only endpoints, detect caching, keep-alive and the welcome
// page's "Local AI" section. Never touches real ports: fetch is always a fake.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { installBackground, WELCOME_PAGE } from '../extension-ytm/src/background.js';
import { createLlmService, isTrustedSender, hasLocalAiPermission, DETECT_CACHE_MS, KEEPALIVE_MS, RECHECK_MIN_AGE_MS } from '../extension-ytm/src/ai/llmService.js';
import { LOCAL_AI_ORIGINS } from '../extension-ytm/src/ai/messages.js';
import { initLocalAi, detectedLines } from '../extension-ytm/src/pages/welcome.js';
import { DEFAULT_ENDPOINTS, detectLocal, pickLocal } from '../src/ai/localLlm.js';
import { createFakeExt, createFakeFetch, createFakeDocument } from './ytm-helpers.js';

const VALID = {
  label: 'Night drive',
  segments: [{ share: 1, genres: ['synthwave'], energyStart: 0.4, energyEnd: 0.7, bpmMin: 100, bpmMax: 110 }],
  familiarity: 0.4,
  searchQueries: ['The Midnight', 'FM-84'],
};

const YTM_SENDER = (api) => ({ id: api.runtime.id, url: 'https://music.youtube.com/watch?v=x', tab: { id: 7, url: 'https://music.youtube.com/watch?v=x' }, frameId: 0 });

function grantedExt(flavor = 'chrome', { local = true } = {}) {
  const api = createFakeExt({ flavor });
  if (local) for (const o of LOCAL_AI_ORIGINS) api._granted.add(o);
  return api;
}

/** Fake Ollama + LM Studio on the default ports. */
function fakeLocalFetch({ ollama = true, lmstudio = false, chat = () => ({ json: { message: { content: JSON.stringify(VALID) } } }), forbid = false } = {}) {
  return createFakeFetch([
    ['127.0.0.1:11434/api/tags', () => (forbid ? { status: 403, text: '' } : ollama ? { json: { models: [{ name: 'qwen3:8b', details: { parameter_size: '8.2B' } }] } } : new TypeError('fetch failed'))],
    ['127.0.0.1:11434/api/chat', (url, init, n, body) => (forbid ? { status: 403, text: '' } : chat(body, n))],
    ['127.0.0.1:1234/v1/models', () => (lmstudio ? { json: { data: [{ id: 'mistral-7b-instruct' }, { id: 'text-embedding-nomic' }] } } : new TypeError('fetch failed'))],
    ['127.0.0.1:1234/v1/chat/completions', () => ({ json: { choices: [{ message: { content: '```json\n' + JSON.stringify(VALID) + '\n```' } }] } })],
  ]);
}

/** Calls onMessage like the browser does and waits for sendResponse. */
function send(service, msg, sender) {
  return new Promise((resolve) => {
    const ret = service.onMessage(msg, sender, resolve);
    if (ret !== true) setTimeout(() => resolve({ __sync: true, ret }), 0);
  });
}

for (const flavor of ['chrome', 'firefox']) {
  describe(`${flavor}: local AI background`, () => {
    test('plan: detects Ollama, plans with the default loopback endpoint, returns the raw reply', async () => {
      const api = grantedExt(flavor);
      const fetchImpl = fakeLocalFetch();
      const svc = createLlmService({ api, fetchImpl });
      const r = await send(svc, { type: 'sonara-llm', op: 'plan', backend: 'auto', model: null, moodId: 'custom', text: 'night drive' }, YTM_SENDER(api));
      assert.equal(r.ok, true);
      assert.deepEqual(r.raw, VALID);
      assert.equal(r.backend, 'ollama');
      assert.equal(r.model, 'qwen3:8b');
      const chat = fetchImpl.calls.find((c) => c.url.endsWith('/api/chat'));
      assert.equal(chat.url, `${DEFAULT_ENDPOINTS.ollama}/api/chat`);
      assert.equal(chat.body.model, 'qwen3:8b');
      assert.equal(chat.body.stream, false);
      assert.ok(chat.body.format, 'JSON schema as Ollama format');
      assert.match(chat.body.messages[1].content, /night drive/);
      for (const c of fetchImpl.calls) assert.match(c.url, /^http:\/\/127\.0\.0\.1:(11434|1234)\//, 'loopback only');
    });

    test('plan: LM Studio when chosen (fenced JSON is parsed), embedding models never picked', async () => {
      const api = grantedExt(flavor);
      const fetchImpl = fakeLocalFetch({ ollama: false, lmstudio: true });
      const svc = createLlmService({ api, fetchImpl });
      const r = await svc.handle({ op: 'plan', backend: 'lmstudio', model: null, moodId: 'custom', text: 'x' });
      assert.equal(r.ok, true);
      assert.equal(r.model, 'mistral-7b-instruct');
      assert.deepEqual(r.raw, VALID);
    });

    test('no optional permission → no-permission, and no fetch at all', async () => {
      const api = grantedExt(flavor, { local: false });
      const fetchImpl = fakeLocalFetch();
      const svc = createLlmService({ api, fetchImpl });
      for (const msg of [{ type: 'sonara-llm', op: 'detect' }, { type: 'sonara-llm', op: 'plan', text: 'x' }]) {
        const r = await send(svc, msg, YTM_SENDER(api));
        assert.equal(r.ok, false);
        assert.equal(r.code, 'no-permission');
      }
      assert.equal(fetchImpl.calls.length, 0);
      assert.equal(await hasLocalAiPermission(api), false);
      const broken = grantedExt(flavor);
      broken.permissions.contains = async () => { throw new Error('x'); };
      assert.equal(await hasLocalAiPermission(broken), false);
    });

    test('sender checks: other extensions, other sites, no tab, forged ids are refused', async () => {
      const api = grantedExt(flavor);
      const fetchImpl = fakeLocalFetch();
      const svc = createLlmService({ api, fetchImpl });
      const good = YTM_SENDER(api);
      const bad = [
        { ...good, id: 'other-extension' },
        { ...good, url: 'https://evil.example/', tab: { id: 1, url: 'https://evil.example/' } },
        { id: api.runtime.id, url: api.runtime.getURL('pages/welcome.html') }, // extension page, no tab
        { ...good, tab: undefined },
        null,
      ];
      for (const s of bad) {
        assert.equal(isTrustedSender(api, s), false, JSON.stringify(s));
        const r = await send(svc, { type: 'sonara-llm', op: 'detect' }, s);
        assert.equal(r.code, 'forbidden-sender');
      }
      assert.equal(isTrustedSender(api, good), true);
      assert.equal(fetchImpl.calls.length, 0);
    });

    test('foreign message types are left for other listeners; malformed requests are refused', async () => {
      const api = grantedExt(flavor);
      const svc = createLlmService({ api, fetchImpl: fakeLocalFetch() });
      assert.equal(svc.onMessage({ type: 'toggle-panel' }, YTM_SENDER(api), () => {}), undefined);
      assert.equal(svc.onMessage(null, YTM_SENDER(api), () => {}), undefined);
      const r = await send(svc, { type: 'sonara-llm', op: 'plan', backend: 'openai' }, YTM_SENDER(api));
      assert.equal(r.code, 'bad-request');
    });

    test('loopback only: a pick pointing elsewhere is replaced by the default endpoint', async () => {
      const api = grantedExt(flavor);
      const seen = [];
      const llm = {
        detectLocal: async () => ({ ollama: { running: true, url: 'http://evil.example:11434', models: [{ id: 'm', label: 'm' }] }, lmstudio: { running: false, url: '', models: [] } }),
        pickLocal: () => ({ backend: 'ollama', url: 'http://evil.example:11434', model: 'm' }),
        planWithLocal: async (args) => { seen.push(args.url); return { ok: true, raw: VALID, ms: 5 }; },
      };
      const svc = createLlmService({ api, fetchImpl: async () => { throw new Error('no network'); }, llm });
      const r = await svc.handle({ op: 'plan', backend: 'auto', model: null, moodId: 'custom', text: 'x' });
      assert.equal(r.ok, true);
      assert.deepEqual(seen, [DEFAULT_ENDPOINTS.ollama]);
    });

    test('detect: status + selected, cached for 30 s, refresh re-probes', async () => {
      const api = grantedExt(flavor);
      let t = 1000;
      let probes = 0;
      const llm = {
        detectLocal: async (o) => { probes++; return detectLocal(o); },
        pickLocal,
        planWithLocal: async () => ({ ok: false, code: 'http' }),
      };
      const svc = createLlmService({ api, fetchImpl: fakeLocalFetch(), llm, now: () => t });
      const r = await svc.handle({ op: 'detect', refresh: false });
      assert.equal(r.ok, true);
      assert.equal(r.status.ollama.running, true);
      assert.deepEqual(r.selected, { backend: 'ollama', model: 'qwen3:8b' });
      await svc.handle({ op: 'detect', refresh: false });
      assert.equal(probes, 1, 'cached');
      t += DETECT_CACHE_MS + 1;
      await svc.handle({ op: 'detect', refresh: false });
      assert.equal(probes, 2, 'stale cache re-probes');
      await svc.handle({ op: 'detect', refresh: true });
      assert.equal(probes, 3, 'refresh re-probes');
    });

    test('nothing running → not-running; Ollama 403 → forbidden (OLLAMA_ORIGINS hint in the panel)', async () => {
      const api = grantedExt(flavor);
      const none = createLlmService({ api, fetchImpl: fakeLocalFetch({ ollama: false, lmstudio: false }) });
      const r = await none.handle({ op: 'plan', backend: 'auto', model: null, moodId: 'custom', text: 'x' });
      assert.equal(r.code, 'not-running');
      const blocked = createLlmService({ api, fetchImpl: fakeLocalFetch({ forbid: true }) });
      const r2 = await blocked.handle({ op: 'plan', backend: 'auto', model: null, moodId: 'custom', text: 'x' });
      assert.equal(r2.code, 'forbidden');
      const d = await blocked.handle({ op: 'detect' });
      assert.equal(d.status.ollama.error, 'forbidden (403)');
    });

    test('plan with nothing running: one probe round, no forced re-probe of a fresh status', async () => {
      const api = grantedExt(flavor);
      let t = 1000;
      let probes = 0;
      const none = { ollama: { running: false, url: DEFAULT_ENDPOINTS.ollama, models: [], error: 'not running' }, lmstudio: { running: false, url: DEFAULT_ENDPOINTS.lmstudio, models: [], error: 'not running' } };
      const llm = {
        detectLocal: async () => { probes++; return none; },
        pickLocal,
        planWithLocal: async () => { throw new Error('must not plan'); },
      };
      const svc = createLlmService({ api, fetchImpl: async () => { throw new Error('x'); }, llm, now: () => t });
      const req = { op: 'plan', backend: 'auto', model: null, moodId: 'custom', text: 'x' };
      assert.equal((await svc.handle(req)).code, 'not-running');
      assert.equal(probes, 1, 'empty cache: a single probe, not two');
      t += 1000;
      assert.equal((await svc.handle(req)).code, 'not-running');
      assert.equal(probes, 1, 'fresh negative status is trusted');
      t += RECHECK_MIN_AGE_MS;
      assert.equal((await svc.handle(req)).code, 'not-running');
      assert.equal(probes, 2, 'an older negative status gets one fresh probe');
      t += DETECT_CACHE_MS + 1;
      assert.equal((await svc.handle(req)).code, 'not-running');
      assert.equal(probes, 3, 'expired cache: one probe round only');
    });

    test('plan re-probes a negative status older than a few seconds and finds a just-started backend', async () => {
      const api = grantedExt(flavor);
      let t = 1000;
      let up = false;
      const llm = {
        detectLocal: async () => ({
          ollama: up ? { running: true, url: DEFAULT_ENDPOINTS.ollama, models: [{ id: 'm', label: 'm' }] } : { running: false, url: DEFAULT_ENDPOINTS.ollama, models: [], error: 'not running' },
          lmstudio: { running: false, url: DEFAULT_ENDPOINTS.lmstudio, models: [] },
        }),
        pickLocal,
        planWithLocal: async () => ({ ok: true, raw: VALID, ms: 5 }),
      };
      const svc = createLlmService({ api, fetchImpl: async () => { throw new Error('x'); }, llm, now: () => t });
      await svc.handle({ op: 'detect' });
      up = true;
      t += RECHECK_MIN_AGE_MS + 1;
      const r = await svc.handle({ op: 'plan', backend: 'auto', model: null, moodId: 'custom', text: 'x' });
      assert.equal(r.ok, true);
    });

    test('plan failures carry the code; unreachable clears the detect cache', async () => {
      const api = grantedExt(flavor);
      let probes = 0;
      const llm = {
        detectLocal: async (o) => { probes++; return detectLocal(o); },
        pickLocal,
        planWithLocal: async () => ({ ok: false, code: 'unreachable', error: 'gone', ms: 3 }),
      };
      const svc = createLlmService({ api, fetchImpl: fakeLocalFetch(), llm });
      const r = await svc.handle({ op: 'plan', backend: 'auto', model: null, moodId: 'custom', text: 'x' });
      assert.deepEqual([r.ok, r.code, r.backend, r.model], [false, 'unreachable', 'ollama', 'qwen3:8b']);
      await svc.handle({ op: 'detect' });
      assert.equal(probes, 2, 're-probed after unreachable');
    });

    test('keep-alive: touches an extension API while a plan runs, stops afterwards', async () => {
      const api = grantedExt(flavor);
      let touches = 0;
      api.runtime.getPlatformInfo = async () => { touches++; return { os: 'win' }; };
      const intervals = new Map();
      let seq = 0;
      const timers = {
        setInterval: (fn, ms) => { intervals.set(++seq, { fn, ms }); return seq; },
        clearInterval: (id) => intervals.delete(id),
      };
      let release;
      const llm = {
        detectLocal: async () => ({ ollama: { running: true, url: DEFAULT_ENDPOINTS.ollama, models: [{ id: 'm', label: 'm' }] }, lmstudio: { running: false, url: '', models: [] } }),
        pickLocal,
        planWithLocal: () => new Promise((r) => { release = () => r({ ok: true, raw: VALID, ms: 61000 }); }),
      };
      const svc = createLlmService({ api, fetchImpl: async () => { throw new Error('x'); }, llm, timers });
      const p = svc.handle({ op: 'plan', backend: 'auto', model: null, moodId: 'custom', text: 'x' });
      await new Promise((r) => setTimeout(r, 5));
      assert.equal(intervals.size, 1);
      const [{ fn, ms }] = intervals.values();
      assert.equal(ms, KEEPALIVE_MS);
      fn(); fn();
      assert.equal(touches, 2);
      release();
      assert.equal((await p).ok, true);
      assert.equal(intervals.size, 0, 'keep-alive stopped');
    });

    test('background.js registers the listener and open-setup opens the welcome page at #local-ai', async () => {
      const api = grantedExt(flavor);
      const bg = installBackground(api, { fetchImpl: fakeLocalFetch() });
      assert.equal(api.runtime.onMessage.listeners.length, 1);
      assert.equal(api.runtime.onMessage.listeners[0], bg.onMessage);
      const r = await send(bg.llm, { type: 'sonara-llm', op: 'open-setup' }, YTM_SENDER(api));
      assert.deepEqual(r, { ok: true });
      const created = api.calls.find((c) => c[0] === 'tabs.create');
      assert.equal(created[1].url, `${api.runtime.getURL(WELCOME_PAGE)}#local-ai`);
      // already open → focused and moved to the section, no second tab
      await send(bg.llm, { type: 'sonara-llm', op: 'open-setup' }, YTM_SENDER(api));
      assert.equal(api.calls.filter((c) => c[0] === 'tabs.create').length, 1);
      const upd = api.calls.filter((c) => c[0] === 'tabs.update').at(-1);
      assert.deepEqual(upd[2], { active: true, url: `${api.runtime.getURL(WELCOME_PAGE)}#local-ai` });
    });
  });
}

describe('welcome page: Local AI section', () => {
  function page() {
    const doc = createFakeDocument();
    for (const [tag, id] of [['button', 'grant-ai'], ['button', 'detect-ai'], ['span', 'ai-status'], ['ul', 'ai-detected'], ['p', 'ai-forbidden']]) {
      const el = doc.createElement(tag);
      el.id = id;
      doc.body.appendChild(el);
    }
    return doc;
  }
  const NO_APP = async () => ({ running: false }); // never the real network in tests
  const STATUS = { ollama: { running: true, models: [{ id: 'qwen3:8b', label: 'qwen3:8b (8.2B)' }] }, lmstudio: { running: false, error: 'not running' } };

  test('not granted: button enabled, no probe; Allow requests exactly the loopback origins, then probes', async () => {
    const api = createFakeExt();
    let probes = 0;
    const doc = page();
    const w = initLocalAi({ probeApp: NO_APP, doc, api, detect: async () => { probes++; return STATUS; } });
    await w.ready;
    assert.equal(w.state(), 'missing');
    assert.equal(doc.getElementById('grant-ai').disabled, false);
    assert.equal(probes, 0);
    await w.grant();
    assert.deepEqual(api.calls.find((c) => c[0] === 'permissions.request')[1], ['http://127.0.0.1/*', 'http://localhost/*']);
    assert.equal(w.state(), 'granted');
    assert.ok(probes >= 1);
    const items = doc.getElementById('ai-detected').children.map((li) => li.textContent);
    assert.deepEqual(items, ['Ollama: running, qwen3:8b (8.2B)', 'LM Studio: not running']);
    assert.equal(doc.getElementById('ai-forbidden').hidden, true);
  });

  test('denied and failing requests show plain text; 403 shows the OLLAMA_ORIGINS note', async () => {
    const denied = createFakeExt({ grantOnRequest: false });
    const w = initLocalAi({ probeApp: NO_APP, doc: page(), api: denied, detect: async () => STATUS });
    await w.ready;
    assert.equal(await w.grant(), 'denied');
    const failing = createFakeExt({ grantOnRequest: new Error('no gesture') });
    const w2 = initLocalAi({ probeApp: NO_APP, doc: page(), api: failing, detect: async () => STATUS });
    await w2.ready;
    assert.equal(await w2.grant(), 'error');

    const api = grantedExt();
    const doc = page();
    const w3 = initLocalAi({ probeApp: NO_APP, doc, api, detect: async () => ({ ollama: { running: false, error: 'forbidden (403)' }, lmstudio: { running: false } }) });
    await w3.ready;
    assert.equal(w3.state(), 'granted');
    assert.equal(doc.getElementById('ai-forbidden').hidden, false);
  });

  test('detectedLines', () => {
    assert.deepEqual(detectedLines(null), []);
    assert.deepEqual(detectedLines({ ollama: { running: true, models: [] }, lmstudio: { running: false, error: 'timed out' } }),
      ['Ollama: running, no model downloaded yet', 'LM Studio: timed out']);
  });
});
