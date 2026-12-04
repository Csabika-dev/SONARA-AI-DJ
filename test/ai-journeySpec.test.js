import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import {
  JOURNEY_SPEC_JSON_SCHEMA, LOCAL_SYSTEM_PROMPT, MAX_TEXT_LENGTH, MOOD_IDS, SYSTEM_PROMPT,
  matchesSpecShape, normalizeSpec, parseJsonReply,
} from '../src/ai/journeySpec.js';
import * as serverAi from '../server/ai.js';
import { JourneySpecSchema } from '../server/ai.js';

const SEG = { share: 0.5, genres: ['deep house'], energyStart: 0.3, energyEnd: 0.5, bpmMin: 118, bpmMax: 123 };
const VALID = { label: 'Sunset', segments: [SEG, { ...SEG, genres: ['melodic techno'], bpmMin: 122, bpmMax: 126 }], familiarity: 0.5, searchQueries: ['Bicep Glue'] };

const FIXTURES = [
  ['valid spec', VALID],
  ['empty segments array', { ...VALID, segments: [] }],
  ['extra keys at the top', { ...VALID, mood: 'x', notes: 1 }],
  ['extra keys in a segment', { ...VALID, segments: [{ ...SEG, vibe: 'warm' }] }],
  ['missing label', (() => { const { label, ...rest } = VALID; return rest; })()],
  ['missing familiarity', (() => { const { familiarity, ...rest } = VALID; return rest; })()],
  ['missing searchQueries', (() => { const { searchQueries, ...rest } = VALID; return rest; })()],
  ['missing segments', (() => { const { segments, ...rest } = VALID; return rest; })()],
  ['label is a number', { ...VALID, label: 4 }],
  ['familiarity is a string', { ...VALID, familiarity: '0.5' }],
  ['familiarity is null', { ...VALID, familiarity: null }],
  ['segments is an object', { ...VALID, segments: { a: SEG } }],
  ['segment is null', { ...VALID, segments: [null] }],
  ['segment is an array', { ...VALID, segments: [[1, 2]] }],
  ['segment misses bpmMax', { ...VALID, segments: [(() => { const { bpmMax, ...rest } = SEG; return rest; })()] }],
  ['segment bpm is a string', { ...VALID, segments: [{ ...SEG, bpmMin: '120' }] }],
  ['segment share is a boolean', { ...VALID, segments: [{ ...SEG, share: true }] }],
  ['genres hold a number', { ...VALID, segments: [{ ...SEG, genres: ['house', 5] }] }],
  ['genres is a string', { ...VALID, segments: [{ ...SEG, genres: 'house' }] }],
  ['searchQueries hold null', { ...VALID, searchQueries: ['a', null] }],
  ['searchQueries is a string', { ...VALID, searchQueries: 'a' }],
  ['NaN number', { ...VALID, familiarity: Number.NaN }],
  ['Infinity number', { ...VALID, segments: [{ ...SEG, bpmMax: Infinity }] }],
  ['null', null],
  ['undefined', undefined],
  ['array', [VALID]],
  ['string', JSON.stringify(VALID)],
  ['number', 42],
];

describe('src/ai/journeySpec', () => {
  test('server/ai.js re-exports the shared helpers unchanged', () => {
    assert.equal(serverAi.SYSTEM_PROMPT, SYSTEM_PROMPT);
    assert.equal(serverAi.MAX_TEXT_LENGTH, MAX_TEXT_LENGTH);
    assert.equal(serverAi.MOOD_IDS, MOOD_IDS);
    assert.equal(serverAi.normalizeSpec, normalizeSpec);
    assert.equal(MOOD_IDS.length, 16);
    assert.ok(LOCAL_SYSTEM_PROMPT.startsWith(SYSTEM_PROMPT));
    assert.match(LOCAL_SYSTEM_PROMPT, /No prose, no markdown, no code fences\.$/);
  });

  test('matchesSpecShape agrees with the zod JourneySpecSchema on every fixture', () => {
    for (const [name, value] of FIXTURES) {
      assert.equal(matchesSpecShape(value), JourneySpecSchema.safeParse(value).success, name);
    }
    // Sanity: the table has both outcomes.
    assert.ok(FIXTURES.some(([, v]) => matchesSpecShape(v)));
    assert.ok(FIXTURES.some(([, v]) => !matchesSpecShape(v)));
  });

  test('JSON schema is strict and mirrors the zod schema keys', () => {
    const zodShape = JourneySpecSchema.shape;
    assert.deepEqual(Object.keys(JOURNEY_SPEC_JSON_SCHEMA.properties).sort(), Object.keys(zodShape).sort());
    assert.deepEqual([...JOURNEY_SPEC_JSON_SCHEMA.required].sort(), Object.keys(zodShape).sort());
    assert.equal(JOURNEY_SPEC_JSON_SCHEMA.additionalProperties, false);
    const seg = JOURNEY_SPEC_JSON_SCHEMA.properties.segments.items;
    assert.equal(seg.additionalProperties, false);
    assert.deepEqual([...seg.required].sort(), Object.keys(seg.properties).sort());
    assert.deepEqual(Object.keys(seg.properties).sort(), Object.keys(zodShape.segments.element.shape).sort());
  });

  test('parseJsonReply handles plain JSON, fences, prose around and think blocks', () => {
    const json = JSON.stringify(VALID);
    assert.deepEqual(parseJsonReply(json), VALID);
    assert.deepEqual(parseJsonReply(`  ${json}\n`), VALID);
    assert.deepEqual(parseJsonReply('```json\n' + json + '\n```'), VALID);
    assert.deepEqual(parseJsonReply('```\n' + json + '\n```'), VALID);
    assert.deepEqual(parseJsonReply(`Here is your plan:\n${json}\nEnjoy!`), VALID);
    assert.deepEqual(parseJsonReply(`<think>{ maybe techno }</think>\n${json}`), VALID);
    assert.equal(parseJsonReply(''), null);
    assert.equal(parseJsonReply('no json here'), null);
    assert.equal(parseJsonReply('{"label": "cut off'), null);
    assert.equal(parseJsonReply('[1,2]'), null);
    assert.equal(parseJsonReply(null), null);
    assert.equal(parseJsonReply(42), null);
  });

  test('environment-neutral: no Node built-ins, zod or SDK imports in src/ai', async () => {
    for (const file of ['journeySpec.js', 'localLlm.js']) {
      const src = await readFile(new URL(`../src/ai/${file}`, import.meta.url), 'utf8');
      const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
      for (const spec of imports) assert.match(spec, /^\.\/[\w]+\.js$/, `${file} imports ${spec}`);
      assert.doesNotMatch(src, /new Function|\beval\(/);
    }
  });
});
