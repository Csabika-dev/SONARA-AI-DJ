import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { JOURNEY_SPEC_JSON_SCHEMA, LOCAL_SYSTEM_PROMPT } from '../src/ai/journeySpec.js';
import {
  DEFAULT_ENDPOINTS, chooseModel, detectLocal, isLoopbackUrl, pickLocal, planWithLocal,
} from '../src/ai/localLlm.js';

const SPEC = {
  label: 'Sunset to midnight',
  segments: [{ share: 1, genres: ['deep house'], energyStart: 0.3, energyEnd: 0.6, bpmMin: 118, bpmMax: 123 }],
  familiarity: 0.5,
  searchQueries: ['Bicep Glue'],
};

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** A fetch that answers from `routes` ({ 'GET http://…/api/tags': handler }) and records every call. */
function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ url, method, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers });
    const handler = routes[`${method} ${url}`];
    if (!handler) throw new TypeError('fetch failed: connect ECONNREFUSED');
    return handler({ url, init, calls });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

/** Never answers; rejects when the request is aborted. */
const hangingFetch = (url, init) => new Promise((_, reject) => {
  init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
});

const OLLAMA_TAGS = {
  models: [
    { name: 'nomic-embed-text:latest', model: 'nomic-embed-text:latest', details: { parameter_size: '137M', family: 'nomic-bert' } },
    { name: 'qwen3:8b', model: 'qwen3:8b', size: 5e9, details: { parameter_size: '8.2B', family: 'qwen3' } },
    { model: 'llama3.2:latest' },
  ],
};

describe('isLoopbackUrl', () => {
  test('accepts only http on this computer', () => {
    for (const ok of ['http://127.0.0.1:11434', 'http://localhost:1234', 'http://[::1]:11434', 'http://127.0.0.1:11434/', 'http://LOCALHOST:80']) {
      assert.equal(isLoopbackUrl(ok), true, ok);
    }
    for (const bad of ['https://127.0.0.1:11434', 'http://192.168.1.10:11434', 'http://example.com', 'http://127.0.0.2:1',
      'http://user:pw@127.0.0.1:11434', 'http://127.0.0.1:11434/api', 'http://127.0.0.1:1?x=1', 'http://localhost.evil.com',
      'ftp://127.0.0.1', '', null, 42, 'not a url']) {
      assert.equal(isLoopbackUrl(bad), false, String(bad));
    }
  });
});

describe('detectLocal', () => {
  test('parses Ollama tags and LM Studio models', async () => {
    const fetchImpl = fakeFetch({
      'GET http://127.0.0.1:11434/api/tags': () => json(OLLAMA_TAGS),
      'GET http://127.0.0.1:1234/v1/models': () => json({ data: [{ id: 'qwen2.5-7b-instruct' }, { id: 'text-embedding-nomic' }, { id: 7 }] }),
    });
    const status = await detectLocal({ fetchImpl });
    assert.deepEqual(status.ollama, {
      running: true,
      url: DEFAULT_ENDPOINTS.ollama,
      models: [
        // nomic-embed-text is dropped: Ollama answers /api/chat for an embedding model with HTTP 400.
        { id: 'qwen3:8b', label: 'qwen3:8b (8.2B)' },
        { id: 'llama3.2:latest', label: 'llama3.2:latest' },
      ],
    });
    assert.deepEqual(status.lmstudio, { running: true, url: DEFAULT_ENDPOINTS.lmstudio, models: [{ id: 'qwen2.5-7b-instruct', label: 'qwen2.5-7b-instruct' }] });
  });

  test('Ollama cloud models are labelled "(cloud)" and never picked automatically', async () => {
    const fetchImpl = fakeFetch({
      'GET http://127.0.0.1:11434/api/tags': () => json({
        models: [
          { name: 'qwen3-coder:480b-cloud', model: 'qwen3-coder:480b-cloud', remote_model: 'qwen3-coder:480b', remote_host: 'https://ollama.com:443', details: { parameter_size: '480B' } },
          { name: 'gpt-oss:120b-cloud', model: 'gpt-oss:120b-cloud' },
          { name: 'mystery:latest', model: 'mystery:latest', remote_host: 'https://ollama.com:443' },
          { name: 'llama3.1:8b', model: 'llama3.1:8b', details: { parameter_size: '8.0B' } },
        ],
      }),
    });
    const status = await detectLocal({ fetchImpl });
    assert.deepEqual(status.ollama.models, [
      { id: 'qwen3-coder:480b-cloud', label: 'qwen3-coder:480b-cloud (480B) (cloud)', cloud: true },
      { id: 'gpt-oss:120b-cloud', label: 'gpt-oss:120b-cloud (cloud)', cloud: true },
      { id: 'mystery:latest', label: 'mystery:latest (cloud)', cloud: true },
      { id: 'llama3.1:8b', label: 'llama3.1:8b (8.0B)' },
    ]);
    assert.equal(chooseModel(status.ollama.models), 'llama3.1:8b');
    assert.equal(pickLocal(status).model, 'llama3.1:8b');
    assert.equal(chooseModel(status.ollama.models, 'gpt-oss:120b-cloud'), 'gpt-oss:120b-cloud', 'an explicit choice is kept');
    assert.equal(chooseModel([{ id: 'gpt-oss:20b-cloud' }, { id: 'x:cloud' }]), null, 'only cloud models: no automatic pick');
    assert.equal(chooseModel(['qwen3:480b-cloud', 'phi4']), 'phi4');
  });

  test('unreachable, 403, non-JSON and odd shapes are "not running"', async () => {
    const down = await detectLocal({ fetchImpl: fakeFetch({}) });
    assert.equal(down.ollama.running, false);
    assert.equal(down.ollama.error, 'not running');
    assert.equal(down.lmstudio.error, 'not running');

    const odd = await detectLocal({
      fetchImpl: fakeFetch({
        'GET http://127.0.0.1:11434/api/tags': () => new Response('<html>hi</html>', { status: 200 }),
        'GET http://127.0.0.1:1234/v1/models': () => json({ models: 'nope' }),
      }),
    });
    assert.deepEqual([odd.ollama.running, odd.ollama.error], [false, 'unexpected reply']);
    assert.deepEqual([odd.lmstudio.running, odd.lmstudio.error], [false, 'unexpected reply']);

    const blocked = await detectLocal({
      fetchImpl: fakeFetch({
        'GET http://127.0.0.1:11434/api/tags': () => new Response('Forbidden', { status: 403 }),
        'GET http://127.0.0.1:1234/v1/models': () => json({ error: 'x' }, 500),
      }),
    });
    assert.equal(blocked.ollama.error, 'forbidden (403)');
    assert.equal(blocked.lmstudio.error, 'unexpected reply');
  });

  test('times out quickly and never throws', async () => {
    const started = Date.now();
    const status = await detectLocal({ fetchImpl: hangingFetch, timeoutMs: 30 });
    assert.ok(Date.now() - started < 1000);
    assert.equal(status.ollama.error, 'timed out');
    assert.equal(status.lmstudio.error, 'timed out');
    const thrower = await detectLocal({ fetchImpl: () => { throw new Error('sync boom'); } });
    assert.equal(thrower.ollama.running, false);
  });

  test('uses the given endpoints and refuses non-loopback ones without fetching', async () => {
    const fetchImpl = fakeFetch({ 'GET http://localhost:5000/api/tags': () => json({ models: [] }) });
    const status = await detectLocal({ fetchImpl, endpoints: { ollama: 'http://localhost:5000/', lmstudio: 'http://10.0.0.2:1234' } });
    assert.equal(status.ollama.running, true);
    assert.equal(status.lmstudio.running, false);
    assert.deepEqual(fetchImpl.calls.map((c) => c.url), ['http://localhost:5000/api/tags']);
  });
});

describe('chooseModel / pickLocal', () => {
  test('prefers the configured model, then known instruct families, skipping embeddings', () => {
    const models = [{ id: 'nomic-embed-text' }, { id: 'deepseek-r1:8b' }, { id: 'gemma3:4b' }, { id: 'llama3.2' }];
    assert.equal(chooseModel(models, 'deepseek-r1:8b'), 'deepseek-r1:8b');
    assert.equal(chooseModel(models, 'missing'), 'llama3.2');
    assert.equal(chooseModel(models), 'llama3.2');
    assert.equal(chooseModel([{ id: 'qwen3:8b' }, { id: 'llama3.2' }]), 'qwen3:8b');
    assert.equal(chooseModel([{ id: 'some-model' }, { id: 'other' }]), 'some-model');
    assert.equal(chooseModel([{ id: 'nomic-embed-text' }]), null);
    assert.equal(chooseModel([]), null);
    assert.equal(chooseModel(['phi4', 'x']), 'phi4');
  });

  test('picks a backend per setting', () => {
    const status = {
      ollama: { running: true, url: 'http://127.0.0.1:11434', models: [{ id: 'qwen3:8b' }] },
      lmstudio: { running: true, url: 'http://127.0.0.1:1234', models: [{ id: 'mistral-7b' }] },
    };
    assert.deepEqual(pickLocal(status), { backend: 'ollama', url: 'http://127.0.0.1:11434', model: 'qwen3:8b' });
    assert.deepEqual(pickLocal(status, { backend: 'lmstudio' }), { backend: 'lmstudio', url: 'http://127.0.0.1:1234', model: 'mistral-7b' });
    assert.deepEqual(pickLocal(status, { backend: 'auto', model: 'mistral-7b' }).backend, 'lmstudio');
    const noOllamaModels = { ...status, ollama: { ...status.ollama, models: [] } };
    assert.equal(pickLocal(noOllamaModels).backend, 'lmstudio');
    assert.equal(pickLocal(noOllamaModels, { backend: 'ollama' }), null);
    assert.equal(pickLocal({ ollama: { running: false, models: [] }, lmstudio: { running: false, models: [] } }), null);
    assert.equal(pickLocal(null), null);
  });
});

describe('planWithLocal', () => {
  const base = { url: 'http://127.0.0.1:11434', model: 'qwen3:8b', moodId: 'house', text: 'warm sunset' };

  test('Ollama: sends the contract request and parses message.content', async () => {
    const fetchImpl = fakeFetch({
      'POST http://127.0.0.1:11434/api/chat': () => json({ message: { role: 'assistant', content: '```json\n' + JSON.stringify(SPEC) + '\n```' }, done: true }),
    });
    const r = await planWithLocal({ ...base, backend: 'ollama', fetchImpl });
    assert.equal(r.ok, true);
    assert.deepEqual(r.raw, SPEC);
    assert.ok(r.ms >= 0);
    const [call] = fetchImpl.calls;
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert.equal(call.headers.Authorization, undefined);
    assert.deepEqual(Object.keys(call.body).sort(), ['format', 'keep_alive', 'messages', 'model', 'options', 'stream', 'think']);
    assert.equal(call.body.model, 'qwen3:8b');
    assert.equal(call.body.stream, false);
    assert.equal(call.body.think, false);
    assert.equal(call.body.keep_alive, '10m');
    assert.deepEqual(call.body.format, JOURNEY_SPEC_JSON_SCHEMA);
    assert.deepEqual(call.body.options, { temperature: 0.4, num_ctx: 8192 });
    assert.equal(call.body.messages[0].role, 'system');
    assert.equal(call.body.messages[0].content, LOCAL_SYSTEM_PROMPT);
    assert.match(call.body.messages[1].content, /Preset mood: house/);
    assert.match(call.body.messages[1].content, /warm sunset/);
  });

  test('Ollama: retries once without `think` when the server rejects it', async () => {
    const fetchImpl = fakeFetch({
      'POST http://127.0.0.1:11434/api/chat': ({ calls }) => (calls.at(-1).body.think === false
        ? json({ error: 'invalid option: think' }, 400)
        : json({ message: { content: JSON.stringify(SPEC) } })),
    });
    const r = await planWithLocal({ ...base, backend: 'ollama', fetchImpl });
    assert.equal(r.ok, true);
    assert.equal(fetchImpl.calls.length, 2);
    assert.equal('think' in fetchImpl.calls[1].body, false);
  });

  test('LM Studio: json_schema response_format, retry without it on 400', async () => {
    const fetchImpl = fakeFetch({
      'POST http://127.0.0.1:1234/v1/chat/completions': ({ calls }) => (calls.at(-1).body.response_format
        ? json({ error: { message: "'response_format.type' must be 'json_schema' or 'text'" } }, 400)
        : json({ choices: [{ message: { content: `Sure! ${JSON.stringify(SPEC)}` } }] })),
    });
    const r = await planWithLocal({ ...base, url: 'http://127.0.0.1:1234', model: 'qwen2.5-7b-instruct', backend: 'lmstudio', fetchImpl });
    assert.equal(r.ok, true);
    assert.deepEqual(r.raw, SPEC);
    const [first, second] = fetchImpl.calls;
    assert.deepEqual(first.body.response_format, { type: 'json_schema', json_schema: { name: 'journey_spec', strict: true, schema: JOURNEY_SPEC_JSON_SCHEMA } });
    assert.equal(first.body.temperature, 0.4);
    assert.equal(first.body.max_tokens, 2000);
    assert.equal(first.body.stream, false);
    assert.equal(second.body.response_format, undefined);
  });

  test('error codes: forbidden, http, bad-json, unreachable, timeout, bad-url', async () => {
    const respond = (res) => fakeFetch({ 'POST http://127.0.0.1:11434/api/chat': () => res() });
    const forbidden = await planWithLocal({ ...base, backend: 'ollama', fetchImpl: respond(() => new Response('', { status: 403 })) });
    assert.equal(forbidden.code, 'forbidden');
    const notFound = await planWithLocal({ ...base, backend: 'ollama', fetchImpl: respond(() => json({ error: 'model "qwen3:8b" not found, try pulling it first' }, 404)) });
    assert.equal(notFound.code, 'http');
    assert.match(notFound.error, /HTTP 404: model "qwen3:8b" not found/);
    const badRequest = await planWithLocal({ ...base, backend: 'ollama', fetchImpl: respond(() => json({ error: 'something else' }, 400)) });
    assert.equal(badRequest.code, 'http');
    const prose = await planWithLocal({ ...base, backend: 'ollama', fetchImpl: respond(() => json({ message: { content: 'I love house music!' } })) });
    assert.equal(prose.code, 'bad-json');
    const garbage = await planWithLocal({ ...base, backend: 'ollama', fetchImpl: respond(() => new Response('not json')) });
    assert.equal(garbage.code, 'bad-json');
    const down = await planWithLocal({ ...base, backend: 'ollama', fetchImpl: fakeFetch({}) });
    assert.equal(down.code, 'unreachable');
    const slow = await planWithLocal({ ...base, backend: 'ollama', fetchImpl: hangingFetch, timeoutMs: 30 });
    assert.equal(slow.code, 'timeout');
    assert.equal(slow.ok, false);

    const calls = [];
    const spy = async (...a) => { calls.push(a); throw new Error('must not fetch'); };
    for (const url of ['http://192.168.1.5:11434', 'https://127.0.0.1:11434', 'http://example.com']) {
      const r = await planWithLocal({ ...base, url, backend: 'ollama', fetchImpl: spy });
      assert.equal(r.code, 'bad-url', url);
    }
    assert.equal((await planWithLocal({ ...base, backend: 'gpt', fetchImpl: spy })).code, 'bad-url');
    assert.equal(calls.length, 0);
  });

  test('an outer abort signal cancels the request', async () => {
    const ctrl = new AbortController();
    const pending = planWithLocal({ ...base, backend: 'ollama', fetchImpl: hangingFetch, signal: ctrl.signal });
    ctrl.abort();
    const r = await pending;
    assert.equal(r.ok, false);
    assert.equal(r.code, 'timeout');
  });
});
