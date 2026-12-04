// Auto mode keeps one overall deadline (below the web client's wait) and stops when the client leaves.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { MIN_CLAUDE_MS, PLAN_BUDGET_MS, createPlanner } from '../server/ai.js';

const SPEC = {
  label: 'Budget sunset',
  segments: [{ share: 1, genres: ['deep house'], energyStart: 0.3, energyEnd: 0.6, bpmMin: 118, bpmMax: 123 }],
  familiarity: 0.5,
  searchQueries: ['Bicep Glue'],
};

const detect = async (e) => ({
  ollama: { running: true, url: e.ollama, models: [{ id: 'qwen3:8b', label: 'qwen3:8b' }] },
  lmstudio: { running: false, url: e.lmstudio, models: [], error: 'not running' },
});

function fakeClaude() {
  const calls = [];
  return {
    calls,
    messages: {
      async parse(params, options) {
        calls.push({ params, options });
        return { stop_reason: 'end_turn', parsed_output: params.output_config.format.parse(JSON.stringify(SPEC)) };
      },
    },
  };
}

/** Ollama that answers after `delayMs` with `content`, or never (until aborted) when delayMs is Infinity. */
function slowOllama(delayMs, content = 'not json at all') {
  const seen = { calls: 0, aborted: 0 };
  const fetchImpl = (url, init = {}) => new Promise((resolve, reject) => {
    seen.calls++;
    const timer = Number.isFinite(delayMs)
      ? setTimeout(() => resolve(new Response(JSON.stringify({ message: { content } }))), delayMs)
      : null;
    init.signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      seen.aborted++;
      reject(new DOMException('aborted', 'AbortError'));
    }, { once: true });
  });
  return { fetchImpl, seen };
}

function planner({ fetchImpl, client, logs = [], ...rest }) {
  return createPlanner({ client, fetchImpl, detect, settings: { provider: 'auto' }, log: (l, m) => logs.push({ l, m }), ...rest });
}

describe('Auto planning budget', () => {
  test('the server budget ends before the web client stops waiting (150 s)', () => {
    assert.ok(PLAN_BUDGET_MS < 150_000);
    assert.ok(MIN_CLAUDE_MS > 0 && MIN_CLAUDE_MS < PLAN_BUDGET_MS);
  });

  test('a slow local failure leaves too little time: Claude is skipped, not paid for and thrown away', async () => {
    const { fetchImpl } = slowOllama(60);
    const client = fakeClaude();
    const logs = [];
    const p = planner({ fetchImpl, client, logs, budgetMs: 100, minClaudeMs: 80 });
    const r = await p.plan({ moodId: 'custom', text: 'slow vibe' });
    assert.deepEqual(r, { spec: null, source: null });
    assert.equal(client.calls.length, 0);
    assert.ok(logs.some((e) => /Skipped the Claude fallback/.test(e.m)));
    const t = await p.test({ text: 'slow vibe' });
    assert.equal(t.ok, false);
    assert.match(t.error, /Not enough time was left to try Claude/);
    assert.equal(client.calls.length, 0);
  });

  test('the local attempt itself is cut to the overall budget', async () => {
    const { fetchImpl, seen } = slowOllama(Infinity);
    const client = fakeClaude();
    const p = planner({ fetchImpl, client, budgetMs: 80, minClaudeMs: 50 });
    const started = Date.now();
    const r = await p.plan({ moodId: 'custom', text: 'never answers' });
    assert.ok(Date.now() - started < 2000);
    assert.equal(r.spec, null);
    assert.equal(seen.aborted, 1);
    assert.equal(client.calls.length, 0, 'no time left for Claude');
  });

  test('Claude gets only the time that is left (never more than its own 90 s)', async () => {
    const { fetchImpl } = slowOllama(10);
    const client = fakeClaude();
    const p = planner({ fetchImpl, client, budgetMs: 60_000, minClaudeMs: 1000 });
    const r = await p.plan({ moodId: 'custom', text: 'quick fail' });
    assert.equal(r.source, 'claude');
    const { timeout } = client.calls[0].options;
    assert.ok(timeout > 0 && timeout <= 60_000, `timeout ${timeout}`);
    const bigClient = fakeClaude();
    await planner({ fetchImpl, client: bigClient, budgetMs: 10 * 60_000 }).plan({ moodId: 'house' });
    assert.equal(bigClient.calls[0].options.timeout, 90_000);
  });

  test('a client that leaves cancels the local call and Claude never starts', async () => {
    const { fetchImpl, seen } = slowOllama(Infinity);
    const client = fakeClaude();
    const logs = [];
    const p = planner({ fetchImpl, client, logs });
    const ctrl = new AbortController();
    const pending = p.plan({ moodId: 'custom', text: 'gone', signal: ctrl.signal });
    while (seen.calls === 0) await new Promise((r) => setTimeout(r, 2));
    ctrl.abort();
    assert.deepEqual(await pending, { spec: null, source: null });
    assert.equal(seen.aborted, 1);
    assert.equal(client.calls.length, 0);
    assert.ok(!logs.some((e) => e.l === 'warn' && /failed after/.test(e.m)), 'a cancel is not reported as a model failure');

    const t = await p.test({ text: 'gone', signal: ctrl.signal });
    assert.equal(t.ok, false);
    assert.equal(t.error, 'Cancelled');
    assert.equal(client.calls.length, 0);
  });

  test('the abort signal reaches the Claude SDK call', async () => {
    const client = fakeClaude();
    const p = createPlanner({ client, fetchImpl: slowOllama(1).fetchImpl, detect, settings: { provider: 'claude' } });
    const ctrl = new AbortController();
    const r = await p.plan({ moodId: 'house', signal: ctrl.signal });
    assert.equal(r.source, 'claude');
    assert.equal(client.calls[0].options.signal, ctrl.signal);
  });
});
