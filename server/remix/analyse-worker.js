// worker_thread body for server/remix/analyse.js: one message in ({ task, samples, sampleRate, vocals }), one out
// ({ ok, result } | { ok: false, error }). The analysis code is the same pure JS the browser's Web Worker runs.

import { parentPort } from 'node:worker_threads';
import { analyzeTrack, detectVocalRegions } from '../../src/analysis/index.js';

parentPort.once('message', ({ task, samples, sampleRate, vocals }) => {
  try {
    let result;
    if (task === 'analyze') result = analyzeTrack(samples, sampleRate, { vocals: vocals || undefined });
    else if (task === 'vocals') result = detectVocalRegions(samples, sampleRate);
    else throw new Error(`Unknown analysis task: ${task}`);
    parentPort.postMessage({ ok: true, result });
  } catch (err) {
    parentPort.postMessage({ ok: false, error: err?.message || String(err) });
  }
});
