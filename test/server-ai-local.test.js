import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  DEFAULT_AI_SETTINGS, STATUS_TTL_MS, cleanAiSettings, createPlanner, validateAiPatch, validateLocalReply,
} from '../server/ai.js';
import { resolveAiSettings } from '../server/index.js';

const SPEC = {
  label: 'Local sunset',
  segments: [
    { share: 0.5, genres: ['Deep House'], energyStart: 0.3, energyEnd: 0.5, bpmMin: 118, bpmMax: 123 },
    { share: 0.5, genres: ['melodic techno'], energyStart: 0.5, energyEnd: 0.8, bpmMin: 122, bpmMax: 126 },
  ],
  familiarity: 0.4,
  searchQueries: ['Bicep Glue', 'Tale Of Us'],
};
const CLAUDE_SPEC = { ...SPEC, label: 'Claude sunset' };

const running = (endpoints, { ollama = ['qwen3:8b'], lmstudio = null } = {}) => ({
  ollama: ollama ? { running: true, url: endpoints.ollama, models: ollama.map((id) => ({ id, label: id })) } : { running: false, url: endpoints.ollama, models: [], error: 'not running' },
  lmstudio: lmstudio ? { running: true, url: endpoints.lmstudio, models: lmstudio.map((id) => ({ id, label: id })) } : { running: false, url: endpoints.lmstudio, models: [], error: 'not running' },
});

/** Fake Ollama /api/chat: replies with `reply` (object → JSON string content). */
function ollamaFetch(reply) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (reply instanceof Error) throw reply;
    const content = typeof reply === 'string' ? reply : JSON.stringify(reply);
    return new Response(JSON.stringify({ message: { content } }), { status: 200 });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function fakeClaude(spec = CLAUDE_SPEC) {
  const calls = [];
  return {
    calls,
    messages: {
      async parse(params) {
        calls.push(params);
        return { stop_reason: 'end_turn', parsed_output: params.output_config.format.parse(JSON.stringify(spec)) };
      },
    },
  };
}

function setup({ provider = 'auto', local = {}, claude = true, models, reply = SPEC, detect, now } = {}) {
  const logs = [];
  const detectCalls = [];
  const fetchImpl = ollamaFetch(reply);
  const client = claude ? fakeClaude() : null;
  const planner = createPlanner({
    client,
    checkCredentials: async () => false,
    log: (level, message) => logs.push({ level, message }),
    fetchImpl,
    settings: { provider, local },
    detect: detect || (async (endpoints) => { detectCalls.push(endpoints); return running(endpoints, models); }),
    ...(now ? { now } : {}),
  });
  return { planner, logs, fetchImpl, client, detectCalls };
}

describe('AI settings', () => {
  test('cleanAiSettings fills defaults and drops invalid values', () => {
    assert.deepEqual(cleanAiSettings(undefined), {
      provider: 'auto',
      local: { backend: 'auto', model: null, ollamaUrl: 'http://127.0.0.1:11434', lmstudioUrl: 'http://127.0.0.1:1234' },
    });
    assert.deepEqual(cleanAiSettings({ provider: 'gpt', local: { backend: 'vllm', model: 7, ollamaUrl: 'http://10.0.0.5:11434', lmstudioUrl: 'http://localhost:4321/' } }), {
      provider: 'auto',
      local: { backend: 'auto', model: null, ollamaUrl: 'http://127.0.0.1:11434', lmstudioUrl: 'http://localhost:4321' },
    });
    assert.equal(cleanAiSettings({ local: { model: 'x'.repeat(201) } }).local.model, null);
    assert.equal(cleanAiSettings({ provider: 'local', local: { model: ' qwen3:8b ' } }).local.model, 'qwen3:8b');
    assert.notEqual(cleanAiSettings(DEFAULT_AI_SETTINGS).local, DEFAULT_AI_SETTINGS.local, 'returns a fresh object');
  });

  test('validateAiPatch is strict and merges onto the base', () => {
    const base = cleanAiSettings({ provider: 'local', local: { model: 'qwen3:8b' } });
    const ok = validateAiPatch({ local: { backend: 'ollama' } }, base);
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.value, { provider: 'local', local: { ...base.local, backend: 'ollama' } });
    assert.equal(validateAiPatch({ local: { model: '' } }, base).value.local.model, null);
    assert.equal(validateAiPatch({ local: { model: null } }, base).value.local.model, null);
    assert.match(validateAiPatch({ local: { backend: 'ollama', model: 'nomic-embed-text:latest' } }, base).error, /embedding/);
    for (const bad of [null, [], 'auto', { provider: 'openai' }, { local: 'x' }, { local: { backend: 'x' } },
      { local: { model: 5 } }, { local: { model: 'x'.repeat(201) } }, { local: { ollamaUrl: 'http://192.168.0.2:11434' } },
      { local: { lmstudioUrl: 'https://localhost:1234' } }, { local: { ollamaUrl: 5 } }]) {
      const r = validateAiPatch(bad, base);
      assert.equal(r.ok, false, JSON.stringify(bad));
      assert.equal(typeof r.error, 'string');
    }
  });

  test('SONARA_AI_PROVIDER overrides the saved provider at startup', () => {
    assert.equal(resolveAiSettings({ provider: 'local' }, 'builtin').provider, 'builtin');
    const logs = [];
    assert.equal(resolveAiSettings({ provider: 'local' }, 'bogus', (l, m) => logs.push(m)).provider, 'local');
    assert.equal(logs.length, 1);
    assert.equal(resolveAiSettings(null, undefined).provider, 'auto');
  });
});

describe('validateLocalReply (zod schema, then normalizeSpec)', () => {
  test('accepts a valid reply and normalises it', () => {
    const { spec } = validateLocalReply(SPEC);
    assert.deepEqual(spec.segments[0].genres, ['deep house']);
  });
  test('rejects schema mismatches and unusable plans', () => {
    assert.match(validateLocalReply({ ...SPEC, familiarity: 'high' }).error, /schema/);
    assert.match(validateLocalReply({ label: 'x', segments: [] }).error, /schema/);
    assert.match(validateLocalReply({ ...SPEC, segments: [] }).error, /no usable segment/);
  });
});

describe('provider routing', () => {
  test('auto + text → local model first', async () => {
    const { planner, fetchImpl, client, logs } = setup();
    const r = await planner.plan({ moodId: 'house', text: 'sunset vibes' });
    assert.equal(r.source, 'local');
    assert.equal(r.spec.label, 'Local sunset');
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(fetchImpl.calls[0].url, 'http://127.0.0.1:11434/api/chat');
    assert.equal(fetchImpl.calls[0].body.model, 'qwen3:8b');
    assert.equal(client.calls.length, 0);
    const info = logs.find((l) => l.level === 'info');
    assert.match(info.message, /Local AI \(Ollama, qwen3:8b\) planned "Local sunset" in \d+\.\d s/);
    assert.ok(!logs.some((l) => l.message.includes('sunset vibes')), 'never logs the prompt text');
    const { lastPlan } = planner;
    assert.equal(lastPlan.provider, 'local');
    assert.equal(lastPlan.backend, 'ollama');
    assert.equal(lastPlan.model, 'qwen3:8b');
    assert.equal(lastPlan.ok, true);
    assert.equal(typeof lastPlan.ms, 'number');
    assert.equal(typeof lastPlan.at, 'number');
  });

  test('auto + text, local reply fails the schema → Claude', async () => {
    const { planner, client, logs } = setup({ reply: { label: 'x', segments: 'none' } });
    const r = await planner.plan({ moodId: 'custom', text: 'something' });
    assert.equal(r.source, 'claude');
    assert.equal(r.spec.label, 'Claude sunset');
    assert.equal(client.calls.length, 1);
    assert.ok(logs.some((l) => l.level === 'warn' && /Local AI .* failed .*schema/.test(l.message)));
    assert.equal(planner.lastPlan.provider, 'claude');
  });

  test('auto + text, nothing local and no Claude → null (built-in)', async () => {
    const { planner, fetchImpl } = setup({ claude: false, models: { ollama: null } });
    assert.deepEqual(await planner.plan({ moodId: 'custom', text: 'x' }), { spec: null, source: null });
    assert.equal(await planner.planJourney({ moodId: 'custom', text: 'x' }), null);
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('auto + preset only → Claude when configured, never the local model', async () => {
    const withClaude = setup();
    const r = await withClaude.planner.plan({ moodId: 'techno' });
    assert.equal(r.source, 'claude');
    assert.equal(withClaude.fetchImpl.calls.length, 0);
    const without = setup({ claude: false });
    assert.equal(await without.planner.planJourney({ moodId: 'techno', text: '   ' }), null);
    assert.equal(without.fetchImpl.calls.length, 0);
  });

  test('local: always the local model, even for presets; failure → null', async () => {
    const ok = setup({ provider: 'local' });
    assert.equal((await ok.planner.plan({ moodId: 'techno' })).source, 'local');
    const bad = setup({ provider: 'local', reply: 'I cannot do JSON' });
    assert.equal(await bad.planner.planJourney({ moodId: 'techno', text: 'x' }), null);
    assert.equal(bad.client.calls.length, 0, 'never falls through to Claude');
    assert.equal(bad.planner.lastPlan.ok, false);
    assert.match(bad.planner.lastPlan.error, /JSON/);
    const none = setup({ provider: 'local', models: { ollama: null } });
    assert.equal(await none.planner.planJourney({ moodId: 'techno', text: 'x' }), null);
    assert.match(none.planner.lastPlan.error, /No local AI model is running/);
  });

  test('claude: always Claude; builtin: never any AI', async () => {
    const c = setup({ provider: 'claude' });
    assert.equal((await c.planner.plan({ moodId: 'custom', text: 'x' })).source, 'claude');
    assert.equal(c.fetchImpl.calls.length, 0);
    const b = setup({ provider: 'builtin' });
    assert.deepEqual(await b.planner.plan({ moodId: 'custom', text: 'x' }), { spec: null, source: null });
    assert.equal(b.fetchImpl.calls.length, 0);
    assert.equal(b.client.calls.length, 0);
    const noKey = setup({ provider: 'claude', claude: false });
    assert.equal(await noKey.planner.planJourney({ moodId: 'custom', text: 'x' }), null);
    assert.match(noKey.planner.lastPlan.error, /No Claude credentials/);
  });

  test('backend and model settings are honoured', async () => {
    // LM Studio answers in the OpenAI format.
    const calls = [];
    const planner = createPlanner({
      checkCredentials: async () => false,
      settings: { provider: 'local', local: { backend: 'lmstudio' } },
      detect: async (e) => running(e, { ollama: ['qwen3:8b'], lmstudio: ['mistral-7b'] }),
      fetchImpl: async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(SPEC) } }] }));
      },
    });
    const r = await planner.plan({ moodId: 'custom', text: 'x' });
    assert.equal(r.source, 'local');
    assert.equal(calls[0].url, 'http://127.0.0.1:1234/v1/chat/completions');
    assert.equal(calls[0].body.model, 'mistral-7b');
    assert.equal(planner.lastPlan.backend, 'lmstudio');

    const chosen = setup({ provider: 'local', local: { model: 'llama3.2' }, models: { ollama: ['qwen3:8b', 'llama3.2'] } });
    await chosen.planner.plan({ moodId: 'custom', text: 'x' });
    assert.equal(chosen.fetchImpl.calls[0].body.model, 'llama3.2');
  });

  test('a thrown fetch error is a warn, never an exception', async () => {
    const { planner, logs } = setup({ provider: 'local', reply: new Error('socket hang up') });
    assert.equal(await planner.planJourney({ moodId: 'custom', text: 'x' }), null);
    assert.ok(logs.some((l) => l.level === 'warn' && /Could not reach Ollama/.test(l.message)));
  });
});

describe('status', () => {
  test('reports the setting, the active source and the selected model; caches 30 s', async () => {
    let t = 1_000_000;
    const { planner, detectCalls } = setup({ claude: false, now: () => t });
    assert.equal(planner.peekStatus(), null);
    const s = await planner.status();
    assert.equal(s.provider, 'auto');
    assert.equal(s.active, 'local');
    assert.equal(s.claude, false);
    assert.deepEqual(s.local.selected, { backend: 'ollama', model: 'qwen3:8b' });
    assert.equal(s.local.ollama.running, true);
    assert.equal(s.local.lmstudio.running, false);
    assert.equal(s.checkedAt, t);
    await planner.status();
    assert.equal(detectCalls.length, 1, 'cached');
    t += STATUS_TTL_MS + 1;
    await planner.status();
    assert.equal(detectCalls.length, 2, 'expired');
    await planner.status({ refresh: true });
    assert.equal(detectCalls.length, 3, 'forced');
    assert.equal(planner.peekStatus().active, 'local');
  });

  test('active follows the provider', async () => {
    const cases = [
      [{ provider: 'builtin' }, 'builtin'],
      [{ provider: 'claude' }, 'claude'],
      [{ provider: 'claude', claude: false }, 'builtin'],
      [{ provider: 'local', models: { ollama: null } }, 'builtin'],
      [{ provider: 'auto', models: { ollama: null } }, 'claude'],
      [{ provider: 'auto', models: { ollama: null }, claude: false }, 'builtin'],
    ];
    for (const [opts, active] of cases) {
      assert.equal((await setup(opts).planner.status()).active, active, JSON.stringify(opts));
    }
  });

  test('a detector that throws or returns junk reads as "not running"', async () => {
    const thrower = setup({ detect: async () => { throw new Error('boom'); } });
    const s = await thrower.planner.status();
    assert.equal(s.local.ollama.running, false);
    assert.equal(s.local.selected, null);
    const junk = setup({ detect: async () => ({ ollama: 'yes' }) });
    assert.equal((await junk.planner.status()).local.lmstudio.running, false);
  });

  test('setSettings switches routing and re-probes new endpoints', async () => {
    const { planner, detectCalls } = setup();
    await planner.status();
    const next = planner.setSettings({ provider: 'builtin', local: { ollamaUrl: 'http://localhost:5555' } });
    assert.equal(next.provider, 'builtin');
    assert.equal(planner.getSettings().local.ollamaUrl, 'http://localhost:5555');
    const s = await planner.status();
    assert.equal(s.active, 'builtin');
    assert.equal(detectCalls.at(-1).ollama, 'http://localhost:5555');
    assert.equal(detectCalls.length, 2);
  });
});

describe('test()', () => {
  test('plans with the default text and reports the backend', async () => {
    const { planner, fetchImpl } = setup();
    const r = await planner.test({});
    assert.equal(r.ok, true);
    assert.equal(r.provider, 'local');
    assert.equal(r.backend, 'ollama');
    assert.equal(r.model, 'qwen3:8b');
    assert.equal(r.spec.label, 'Local sunset');
    assert.match(fetchImpl.calls[0].body.messages[1].content, /warm deep house building into melodic techno/);
  });

  test('explains failures', async () => {
    const builtin = await setup({ provider: 'builtin' }).planner.test({ text: 'x' });
    assert.deepEqual([builtin.ok, builtin.provider], [false, 'builtin']);
    const none = await setup({ claude: false, models: { ollama: null } }).planner.test({ text: 'x' });
    assert.equal(none.ok, false);
    assert.match(none.error, /No local AI model is running/);
    const fallback = await setup({ reply: 'nope' }).planner.test({ text: 'x' });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.provider, 'claude', 'auto falls back to Claude like a real plan');
  });
});
