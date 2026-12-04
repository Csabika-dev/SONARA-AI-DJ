// Classic worker (bundled to analyzer/analyzer-worker.js): runs src/analysis analyzeTrack off every page's
// main thread. Message in: { id, samples: Float32Array, sampleRate }. Out: { id, progress } while working,
// then { id, ok: true, result } or { id, ok: false, error }.

import { analyzeTrack } from '../../../src/analysis/index.js';

/** Pure handler (exported for tests): returns the reply for one job, reporting progress through `post`. */
export function runJob(data, post) {
  const id = data?.id;
  try {
    const samples = data?.samples instanceof Float32Array ? data.samples : data?.samples instanceof ArrayBuffer ? new Float32Array(data.samples) : null;
    if (!samples || !samples.length) throw new Error('no samples');
    if (!(data.sampleRate > 0)) throw new Error('bad sample rate');
    let last = 0;
    const result = analyzeTrack(samples, data.sampleRate, {
      onProgress: (fraction) => {
        if (fraction - last >= 0.1 || fraction >= 1) {
          last = fraction;
          post({ id, progress: fraction });
        }
      },
    });
    return { id, ok: true, result };
  } catch (err) {
    return { id, ok: false, error: err?.message || String(err) };
  }
}

const scope = typeof self !== 'undefined' ? self : null;
if (scope && typeof scope.postMessage === 'function' && typeof scope.importScripts === 'function') {
  scope.onmessage = (e) => {
    scope.postMessage(runJob(e.data, (m) => scope.postMessage(m)));
  };
}
