// scripts/benchmark-ai.js: the options and the table (the benchmark itself runs only when the user starts it).

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ALL_DEVICES, formatTable, llmRows, parseArgs, separationRows } from '../scripts/benchmark-ai.js';

describe('benchmark-ai script', () => {
  test('options: defaults, device lists and bad input', () => {
    assert.deepEqual(parseArgs([]), { only: null, devices: [...ALL_DEVICES], seconds: 10, ollamaModel: null, json: false });
    const o = parseArgs(['--only', 'llm', '--devices', 'NPU, cpu', '--seconds', '5', '--json', '--ollama-model', 'qwen2.5:3b']);
    assert.deepEqual(o, { only: 'llm', devices: ['npu', 'cpu'], seconds: 5, ollamaModel: 'qwen2.5:3b', json: true });
    assert.throws(() => parseArgs(['--devices', 'tpu']), /Unknown device tpu/);
    assert.throws(() => parseArgs(['--seconds', '99']), /1-30/);
    assert.throws(() => parseArgs(['--only']), /needs a value/);
    assert.throws(() => parseArgs(['--fast']), /Unknown option/);
  });

  test('rows and table', () => {
    const sep = separationRows([
      { device: 'cuda', ok: true, speed: 48.25, note: 'NVIDIA GeForce RTX' },
      { device: 'igpu', ok: true, speed: 6.5, minMixDb: 58.3, compileMs: 95000 },
      { device: 'npu', ok: false, note: 'not available: not found' },
    ]);
    assert.deepEqual(sep[0], ['NVIDIA CUDA', '48.25×', '', '', 'NVIDIA GeForce RTX']);
    assert.deepEqual(sep[1], ['Integrated graphics', '6.50×', '58.3', '95.0 s', '']);
    assert.equal(sep[2][1], 'no');
    const llm = llmRows([{ device: 'igpu', ok: true, ttftMs: 1000, tokPerS: 40, loadMs: 2500 }, { device: 'ollama', ok: false, note: 'skipped' }]);
    assert.deepEqual(llm[0], ['Integrated graphics', '1000', '40.0', '11.0 s', '2.5 s', '']);
    assert.equal(llm[1][0], 'Ollama');
    const table = formatTable(['Device', 'Speed'], [['NPU', '1×'], ['Processor', '2×']]).split('\n');
    assert.equal(table.length, 4);
    assert.equal(table[1], '---------  -----');
    assert.equal(table[3], 'Processor  2×');
  });
});
