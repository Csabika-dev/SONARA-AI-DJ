import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { MODEL, buildUserMessage, createPlanner, normalizeSpec } from '../server/ai.js';
import { createServer } from '../server/index.js';

/**
 * A stand-in for the SDK client. It runs the request's own output format parser on `replyText`,
 * exactly like `client.messages.parse()` does, so schema failures surface the same way.
 */
function fakeClient(replyText, { stopReason = 'end_turn', throwError = null, stopDetails = null } = {}) {
  const calls = [];
  return {
    calls,
    messages: {
      async parse(params, options) {
        calls.push({ params, options });
        if (throwError) throw throwError;
        const parsed = stopReason === 'end_turn' ? params.output_config.format.parse(replyText) : null;
        return {
          stop_reason: stopReason,
          stop_details: stopDetails,
          content: [{ type: 'text', text: replyText }],
          parsed_output: parsed,
        };
      },
    },
  };
}

/** Local AI is never probed in these tests: nothing runs on this computer. */
const noLocal = async (endpoints) => ({
  ollama: { running: false, url: endpoints.ollama, models: [], error: 'not running' },
  lmstudio: { running: false, url: endpoints.lmstudio, models: [], error: 'not running' },
});
const refuseFetch = async () => { throw new Error('connect ECONNREFUSED'); };

const VALID = {
  label: 'Melodic dusk into warehouse',
  segments: [
    { share: 0.3, genres: ['Melodic Techno', 'progressive house'], energyStart: 0.35, energyEnd: 0.55, bpmMin: 120, bpmMax: 124 },
    { share: 0.4, genres: ['techno'], energyStart: 0.55, energyEnd: 0.8, bpmMin: 124, bpmMax: 130 },
    { share: 0.3, genres: ['techno', 'peak time techno'], energyStart: 0.8, energyEnd: 0.9, bpmMin: 128, bpmMax: 134 },
  ],
  familiarity: 0.45,
  searchQueries: ['Tale Of Us', 'Anyma Eternity', 'Adriatique', 'Amelie Lens', 'Charlotte de Witte Overdrive', 'melodic techno peak time'],
};

describe('normalizeSpec', () => {
  test('keeps a valid spec and lower-cases genres', () => {
    const spec = normalizeSpec(VALID);
    assert.equal(spec.label, 'Melodic dusk into warehouse');
    assert.deepEqual(spec.segments[0].genres, ['melodic techno', 'progressive house']);
    assert.equal(spec.segments.reduce((a, s) => a + s.share, 0), 1);
    assert.equal(spec.familiarity, 0.45);
    assert.equal(spec.searchQueries.length, 6);
  });

  test('clamps and repairs out-of-range values', () => {
    const spec = normalizeSpec({
      label: '  x\n'.repeat(1) + 'y'.repeat(200),
      segments: [
        { share: 3, genres: ['House', 'house', ''], energyStart: -1, energyEnd: 7, bpmMin: 130, bpmMax: 118 },
        { share: -1, genres: [], energyStart: 0.5, energyEnd: 0.5, bpmMin: 400, bpmMax: 401 },
        { share: 1, genres: ['dnb'], energyStart: 0.5, energyEnd: 0.5, bpmMin: 'fast', bpmMax: null },
        null,
      ],
      familiarity: 9,
      searchQueries: ['A', 'a', ' b ', '', 42, ...Array.from({ length: 20 }, (_, i) => `q${i}`)],
    });
    assert.ok(spec.label.length <= 80);
    assert.equal(spec.segments.length, 2, 'segment without any tempo is dropped');
    const [first, second] = spec.segments;
    assert.deepEqual(first.genres, ['house']);
    assert.equal(first.energyStart, 0);
    assert.equal(first.energyEnd, 1);
    assert.deepEqual([first.bpmMin, first.bpmMax], [118, 130]);
    assert.deepEqual(second.genres, ['house'], 'empty genres inherit the previous segment');
    assert.deepEqual([second.bpmMin, second.bpmMax], [196, 200], 'clamped to 200 and widened to a 4 BPM window');
    // An invalid share gets the average of the valid ones, then all are normalised.
    assert.deepEqual([first.share, second.share], [0.5, 0.5]);
    assert.equal(spec.familiarity, 1);
    assert.deepEqual(spec.searchQueries.slice(0, 2), ['A', 'b']);
    assert.equal(spec.searchQueries.length, 12);
  });

  test('rejects specs with nothing usable', () => {
    assert.equal(normalizeSpec(null), null);
    assert.equal(normalizeSpec({ segments: 'no' }), null);
    assert.equal(normalizeSpec({ segments: [{ genres: [], bpmMin: 120, bpmMax: 125 }] }), null);
  });

  test('user message frames the description and ignores unknown moods', () => {
    const msg = buildUserMessage({ moodId: 'techno', text: 'start melodic, build into techno' });
    assert.match(msg, /Preset mood: techno/);
    assert.match(msg, /<description>\nstart melodic, build into techno\n<\/description>/);
    assert.match(buildUserMessage({ moodId: 'not-a-mood' }), /Preset: none/);
  });
});

describe('createPlanner', () => {
  test('sends the contract request and returns a clean spec', async () => {
    const client = fakeClient(JSON.stringify(VALID));
    const planner = createPlanner({ client, detect: noLocal });
    assert.equal(await planner.available(), true);
    const spec = await planner.planJourney({ moodId: 'techno', text: 'start melodic, build into techno' });
    assert.equal(spec.segments.length, 3);
    assert.deepEqual(spec.segments[0].genres, ['melodic techno', 'progressive house']);

    const { params, options } = client.calls[0];
    assert.equal(params.model, MODEL);
    assert.equal(params.model, 'claude-opus-5-5');
    assert.equal(params.max_tokens, 16000);
    assert.equal(params.output_config.effort, 'low');
    assert.equal(params.output_config.format.type, 'json_schema');
    assert.deepEqual(params.output_config.format.schema.required.sort(), ['familiarity', 'label', 'searchQueries', 'segments']);
    assert.match(params.system, /DJ/);
    assert.equal(params.messages[0].role, 'user');
    assert.equal(params.thinking, undefined);
    assert.ok(options.timeout > 0);
  });

  test('clamps sloppy but schema-valid output', async () => {
    const sloppy = { ...VALID, familiarity: 1.7, segments: [{ ...VALID.segments[0], share: 5, bpmMin: 140, bpmMax: 120 }] };
    const spec = await createPlanner({ client: fakeClient(JSON.stringify(sloppy)), detect: noLocal }).planJourney({ moodId: 'custom', text: 'x' });
    assert.equal(spec.familiarity, 1);
    assert.equal(spec.segments[0].share, 1);
    assert.deepEqual([spec.segments[0].bpmMin, spec.segments[0].bpmMax], [120, 140]);
  });

  test('malformed or schema-invalid output → null', async () => {
    const logs = [];
    const log = (level, message) => logs.push({ level, message });
    assert.equal(await createPlanner({ client: fakeClient('{"label": "broken"', {}), log, detect: noLocal }).planJourney({}), null);
    assert.equal(await createPlanner({ client: fakeClient(JSON.stringify({ label: 'x', segments: 'nope' })), log, detect: noLocal }).planJourney({}), null);
    assert.equal(await createPlanner({ client: fakeClient(JSON.stringify({ ...VALID, segments: [] })), log, detect: noLocal }).planJourney({}), null);
    assert.ok(logs.length >= 3);
    assert.ok(logs.every((l) => l.level === 'warn'));
  });

  test('refusal and truncation → null', async () => {
    const logs = [];
    const refused = createPlanner({ client: fakeClient('', { stopReason: 'refusal', stopDetails: { type: 'refusal', category: 'cyber' } }), log: (l, m) => logs.push(m), detect: noLocal });
    assert.equal(await refused.planJourney({ moodId: 'club' }), null);
    assert.match(logs[0], /declined/);
    const cut = createPlanner({ client: fakeClient('{"label":', { stopReason: 'max_tokens' }), detect: noLocal });
    assert.equal(await cut.planJourney({ moodId: 'club' }), null);
  });

  test('API errors → null with a safe log line', async () => {
    const logs = [];
    const err = new Anthropic.APIConnectionError({ message: 'socket hang up' });
    const planner = createPlanner({ client: fakeClient('', { throwError: err }), log: (l, m) => logs.push(m), detect: noLocal });
    assert.equal(await planner.planJourney({ moodId: 'house' }), null);
    assert.deepEqual(logs, ['Could not reach the Claude API']);
  });

  test('without credentials no request is made', async () => {
    const planner = createPlanner({ checkCredentials: async () => false, detect: noLocal });
    assert.equal(await planner.available(), false);
    assert.equal(await planner.planJourney({ moodId: 'house' }), null);
  });

  test('/api/plan returns { spec } from the injected client, or { spec: null }', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-ai-'));
    const client = fakeClient(JSON.stringify(VALID));
    const app = await createServer({ port: 0, host: '127.0.0.1', dataDir: path.join(dir, 'data'), musicDir: dir, anthropicClient: client, fetchImpl: refuseFetch, log: () => {} });
    try {
      await app.ready;
      const headers = { Authorization: `Bearer ${app.auth.hostToken}`, 'Content-Type': 'application/json' };
      const res = await fetch(`${app.url}/api/plan`, { method: 'POST', headers, body: JSON.stringify({ moodId: 'techno', text: 'warehouse at 3am' }) });
      assert.equal(res.status, 200);
      const { spec, source } = await res.json();
      assert.equal(spec.label, VALID.label);
      assert.equal(source, 'claude', 'no local model runs, so auto falls through to Claude');
      assert.match(client.calls[0].params.messages[0].content, /warehouse at 3am/);
      const health = await (await fetch(`${app.url}/api/health`)).json();
      assert.equal(health.claude, true);
      assert.deepEqual(health.ai, { provider: 'auto', active: 'claude' });

      client.messages.parse = async () => { throw new Error('boom'); };
      const failed = await fetch(`${app.url}/api/plan`, { method: 'POST', headers, body: JSON.stringify({ moodId: 'techno' }) });
      assert.deepEqual(await failed.json(), { spec: null, source: null });
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
