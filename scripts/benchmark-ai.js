// Times SONARA's two AI jobs on every device this computer has and prints a table. Run it yourself, at home, when
// the computer may be busy for a few minutes: `npm test` never runs it, and SONARA never runs it on its own.
//
//   1. Stem separation (Demucs htdemucs, the remix engine's worker.py `selftest`): NVIDIA CUDA, the laptop's own
//      graphics (OpenVINO "GPU": Intel Arc / Iris), the NPU (OpenVINO "NPU") and the processor. Speed is "× real
//      time" (seconds of music per second); on the OpenVINO devices the stems are compared with the processor's
//      (worst stem's difference against the mix in dB: 30 dB or more passes SONARA's check). The first OpenVINO run
//      converts and compiles the model (a few minutes; cached afterwards), reported separately as "compile".
//   2. The planner model (OpenVINO GenAI, server/openvino-llm.js: Qwen2.5 1.5B INT4) on the graphics, the NPU and the
//      processor, and Ollama (which runs on the NVIDIA card when it works) when it is running with a model.
//      Reported: first token (ms), tokens per second, and an estimated plan time (400 tokens).
//
// Needs: the remix engine set up (Remix tab → Set up remix engine) and, for the planner rows, the free AI model
// downloaded (Settings → AI planner → Run the free AI on this laptop's graphics). Nothing is downloaded or installed
// here; missing pieces are reported as "skipped". SONARA's server does not need to run (better: no set playing).
//
// Usage: node scripts/benchmark-ai.js [--only separation|llm] [--devices cuda,igpu,npu,cpu] [--seconds 10]
//                                     [--ollama-model qwen2.5:3b] [--json]
// The device order SONARA uses: NVIDIA CUDA, then the integrated graphics, then the NPU only when it is faster than
// the processor, then the processor (docs/REMIX.md, docs/FREE-AI.md 2.8).
//
// This file is part of SONARA (GPL-3.0-only).

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ALL_DEVICES = Object.freeze(['cuda', 'igpu', 'npu', 'cpu']);
const LABELS = Object.freeze({ cuda: 'NVIDIA CUDA', igpu: 'Integrated graphics', npu: 'NPU', cpu: 'Processor', ollama: 'Ollama' });
const PLAN_TOKENS = 400;

/** argv → { only: null|'separation'|'llm', devices: string[], seconds, ollamaModel, json } (throws on bad input). */
export function parseArgs(argv) {
  const out = { only: null, devices: [...ALL_DEVICES], seconds: 10, ollamaModel: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--only') {
      out.only = next();
      if (!['separation', 'llm'].includes(out.only)) throw new Error('--only is separation or llm');
    } else if (a === '--devices') {
      out.devices = next().split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);
      const bad = out.devices.find((d) => !ALL_DEVICES.includes(d));
      if (bad) throw new Error(`Unknown device ${bad} (use ${ALL_DEVICES.join(', ')})`);
    } else if (a === '--seconds') {
      out.seconds = Number(next());
      if (!Number.isFinite(out.seconds) || out.seconds < 1 || out.seconds > 30) throw new Error('--seconds is 1-30');
    } else if (a === '--ollama-model') {
      out.ollamaModel = next();
    } else if (a === '--json') {
      out.json = true;
    } else {
      throw new Error(`Unknown option ${a}`);
    }
  }
  return out;
}

const num = (v, digits = 1) => (Number.isFinite(v) ? Number(v).toFixed(digits) : '');

/** A plain text table: header row, a rule, the rows (columns padded to the widest cell). */
export function formatTable(headers, rows) {
  const cells = [headers, ...rows].map((r) => r.map((c) => String(c ?? '')));
  const widths = headers.map((_, i) => Math.max(...cells.map((r) => r[i]?.length ?? 0)));
  const line = (r) => r.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  return [line(cells[0]), widths.map((w) => '-'.repeat(w)).join('  '), ...cells.slice(1).map(line)].join('\n');
}

/** Separation results → table rows. Each result: { device, ok, speed?, minMixDb?, compileMs?, note? }. */
export function separationRows(results) {
  return results.map((r) => [
    LABELS[r.device] || r.device, r.ok ? `${num(r.speed, 2)}×` : 'no', r.ok ? num(r.minMixDb) : '',
    r.ok && Number.isFinite(r.compileMs) ? `${num(r.compileMs / 1000)} s` : '', r.note || '',
  ]);
}

/** Planner results → table rows. Each result: { device, ok, ttftMs?, tokPerS?, loadMs?, note? }. */
export function llmRows(results) {
  return results.map((r) => {
    const plan = r.ok && Number.isFinite(r.tokPerS) && r.tokPerS > 0 ? ((r.ttftMs || 0) + (PLAN_TOKENS / r.tokPerS) * 1000) / 1000 : null;
    return [
      LABELS[r.device] || r.device, r.ok ? num(r.ttftMs, 0) : 'no', r.ok ? num(r.tokPerS) : '', plan != null ? `${num(plan)} s` : '',
      r.ok && Number.isFinite(r.loadMs) ? `${num(r.loadMs / 1000)} s` : '', r.note || '',
    ];
  });
}

const short = (err) => String(err?.message || err || 'failed').replace(/\s+/g, ' ').slice(0, 120);

async function benchSeparation(opts, log) {
  const { createRemixRuntime } = await import('../server/remix/runtime.js');
  const { cleanRemixConfig } = await import('../server/remix/index.js');
  const dataDir = path.join(ROOT, 'data');
  let config = {};
  try { config = JSON.parse(await readFile(path.join(dataDir, 'config.json'), 'utf8')); } catch { /* defaults */ }
  const rt = createRemixRuntime({ dataDir, runtimeDir: cleanRemixConfig(config.remix).runtimeDir });
  await rt.load?.();
  let worker;
  try { worker = await rt.ensureWorker(); } catch (err) {
    return opts.devices.map((device) => ({ device, ok: false, note: `skipped: the remix engine is not set up (${short(err)})` }));
  }
  const results = [];
  try {
    const devices = await worker.request('devices', {});
    const present = {
      cuda: devices?.device === 'cuda', igpu: Boolean(devices?.igpu), npu: Boolean(devices?.npu), cpu: true,
    };
    // The processor first: its stems are the reference the OpenVINO devices are compared with.
    const order = ['cpu', ...opts.devices.filter((d) => d !== 'cpu')];
    for (const device of order) {
      if (!opts.devices.includes(device) && device === 'cpu') {
        // Still needed as the reference when an OpenVINO device is measured.
        if (!opts.devices.some((d) => d === 'igpu' || d === 'npu')) continue;
      }
      if (!present[device]) {
        if (opts.devices.includes(device)) {
          const why = device === 'cuda' ? (devices?.cudaError || 'no working NVIDIA card') : (devices?.openvinoError || 'not found');
          results.push({ device, ok: false, note: `not available: ${short(why)}` });
        }
        continue;
      }
      log(`Separation on ${LABELS[device]}…`);
      try {
        const r = await worker.request('selftest', { model: 'htdemucs', seconds: opts.seconds, device, check: false }, {
          onProgress: ({ stage, frac }) => log(`  ${stage} ${Math.round(frac * 100)}%`, true),
        });
        if (opts.devices.includes(device)) {
          const name = device === 'cuda' ? r?.gpu : device === 'cpu' ? null : devices?.[device]?.name;
          results.push({
            device, ok: true, speed: r?.speed, minMixDb: r?.minMixDb, compileMs: r?.compileMs,
            note: [name, Number.isFinite(r?.minMixDb) && r.minMixDb < 30 ? 'fails the quality check' : ''].filter(Boolean).join('; '),
          });
        }
      } catch (err) {
        if (opts.devices.includes(device)) results.push({ device, ok: false, note: short(err) });
      }
    }
  } finally {
    rt.stop();
  }
  const rank = (d) => ALL_DEVICES.indexOf(d);
  return results.sort((a, b) => rank(a.device) - rank(b.device));
}

async function benchOllama(opts) {
  const base = 'http://127.0.0.1:11434';
  let tags;
  try {
    const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(2000) });
    tags = await res.json();
  } catch {
    return { device: 'ollama', ok: false, note: 'skipped: Ollama is not running' };
  }
  const model = opts.ollamaModel || tags?.models?.[0]?.name;
  if (!model) return { device: 'ollama', ok: false, note: 'skipped: Ollama has no model' };
  const { LOCAL_SYSTEM_PROMPT, buildUserMessage } = await import('../src/ai/journeySpec.js');
  try {
    const body = {
      model, system: LOCAL_SYSTEM_PROMPT, prompt: buildUserMessage({ moodId: 'custom', text: 'late night drive, deep and warm' }),
      stream: false, options: { num_predict: 48, temperature: 0 },
    };
    const res = await fetch(`${base}/api/generate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(600_000),
    });
    const j = await res.json();
    if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`);
    const tokPerS = j.eval_count && j.eval_duration ? j.eval_count / (j.eval_duration / 1e9) : null;
    const ttftMs = Number.isFinite(j.prompt_eval_duration) ? j.prompt_eval_duration / 1e6 : null;
    return { device: 'ollama', ok: true, tokPerS, ttftMs, loadMs: Number.isFinite(j.load_duration) ? j.load_duration / 1e6 : null, note: model };
  } catch (err) {
    return { device: 'ollama', ok: false, note: short(err) };
  }
}

async function benchLlm(opts, log) {
  const { createOpenvinoLlm, MEASURE } = await import('../server/openvino-llm.js');
  const { cleanRemixConfig } = await import('../server/remix/index.js');
  const { LOCAL_SYSTEM_PROMPT, buildUserMessage } = await import('../src/ai/journeySpec.js');
  const dataDir = path.join(ROOT, 'data');
  let config = {};
  try { config = JSON.parse(await readFile(path.join(dataDir, 'config.json'), 'utf8')); } catch { /* defaults */ }
  const llm = createOpenvinoLlm({ dataDir, runtimeDir: cleanRemixConfig(config.remix).runtimeDir });
  const results = [];
  if (opts.devices.includes('cuda')) {
    log('Planner on Ollama…');
    results.push(await benchOllama(opts));
  }
  const user = buildUserMessage({ moodId: 'custom', text: 'late night drive, deep and warm' });
  try {
    for (const device of ['igpu', 'npu', 'cpu']) {
      if (!opts.devices.includes(device)) continue;
      log(`Planner on ${LABELS[device]}…`);
      try {
        const r = await llm.generate({ device, system: LOCAL_SYSTEM_PROMPT, user, maxNewTokens: MEASURE.maxNewTokens });
        results.push({ device, ok: true, ttftMs: r?.ttftMs, tokPerS: r?.tokPerS, loadMs: r?.loadMs });
      } catch (err) {
        const missing = err?.code === 'no-model' || err?.code === 'spawn' || err?.code === 'no-openvino';
        results.push({ device, ok: false, note: `${missing ? 'skipped: ' : ''}${short(err)}` });
      }
    }
  } finally {
    llm.stop();
  }
  return results;
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const log = (text, inline = false) => {
    if (opts.json) return;
    if (inline) process.stderr.write(`\r${text}          `);
    else process.stderr.write(`\n${text}\n`);
  };
  const report = { node: process.version, platform: process.platform, arch: process.arch, separation: null, llm: null };
  if (opts.only !== 'llm') report.separation = await benchSeparation(opts, log);
  if (opts.only !== 'separation') report.llm = await benchLlm(opts, log);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (report.separation) {
    console.log(`\nStem separation (htdemucs, ${opts.seconds} s of synthetic music; higher is faster)\n`);
    console.log(formatTable(['Device', 'Speed', 'Quality dB', 'Compile', 'Notes'], separationRows(report.separation)));
  }
  if (report.llm) {
    console.log('\nPlanner model (first token, tokens per second, estimated time for one plan)\n');
    console.log(formatTable(['Device', 'First token ms', 'Tokens/s', 'Plan', 'Load', 'Notes'], llmRows(report.llm)));
  }
  console.log('');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err?.stack || err);
    process.exit(1);
  });
}
