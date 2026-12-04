// Module worker: runs the signal analysis off the main thread.
// Message in:  { id, samples: Float32Array (mono), sampleRate, opts? }
// Message out: { id, ok: true, result } | { id, ok: false, error }

import { analyzeTrack } from '../src/analysis/index.js';

self.addEventListener('message', async (event) => {
  const { id, samples, sampleRate, opts } = event.data || {};
  try {
    if (!(samples instanceof Float32Array) || !samples.length) throw new Error('no samples to analyse');
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new Error('invalid sample rate');
    const result = await analyzeTrack(samples, sampleRate, opts);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
});
