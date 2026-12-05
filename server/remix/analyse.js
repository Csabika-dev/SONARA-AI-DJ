// Server-side analysis for Remix Studio (docs/REMIX.md): runs src/analysis (analyzeTrack, detectVocalRegions) in a
// Node worker_thread, so a multi-second analysis never blocks the HTTP server or the WebSocket hub. The audio comes
// from the Python sidecar as raw PCM (worker.py `pcm`: mono float32 little-endian at PCM_RATE).
//
// One worker per analysis (spawning costs ~30 ms against seconds of analysis): a timeout or a cancel simply
// terminates it, which is the only way to stop a running analysis.

import { readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import { Worker } from 'node:worker_threads';

export const PCM_RATE = 22050;
export const ANALYSE_TIMEOUT_MS = 120_000;
const WORKER_URL = new URL('./analyse-worker.js', import.meta.url);

const fail = (code, message) => Object.assign(new Error(message), { code });

/** Reads a raw mono float32 little-endian PCM file into a Float32Array (copied: aligned, owns its buffer). */
export async function readPcm(file, { remove = false } = {}) {
  const buf = await readFile(file);
  if (buf.length % 4 !== 0) throw fail('pcm', 'The decoded audio is incomplete');
  let out;
  if (os.endianness() === 'LE') {
    // one copy (no per-sample loop on the server's main thread): slice() gives an aligned buffer of its own
    out = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
  } else {
    out = new Float32Array(buf.length / 4);
    for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
  }
  if (remove) await rm(file, { force: true }).catch(() => {});
  return out;
}

/**
 * createAnalyser({ timeoutMs, createWorker }) → {
 *   analyse(samples, sampleRate, { vocals?: {samples, sampleRate}, signal? }) → Promise<analyzeTrack result>,
 *   vocalRegions(samples, sampleRate, { signal? }) → Promise<[{start, end, confidence}]>,
 *   get running() → number of analyses in progress,
 * }
 * Errors carry `code`: 'timeout' | 'aborted' | 'analysis' (the analysis threw or the worker died).
 * `createWorker(url)` is injectable for tests (default: new Worker(url)).
 */
export function createAnalyser({ timeoutMs = ANALYSE_TIMEOUT_MS, createWorker = (url) => new Worker(url) } = {}) {
  let running = 0;

  function run(task, payload, transfer, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(fail('aborted', 'Cancelled'));
    return new Promise((resolve, reject) => {
      let worker;
      try {
        worker = createWorker(WORKER_URL);
      } catch (err) {
        reject(fail('analysis', `The analysis could not start: ${err.message}`));
        return;
      }
      running += 1;
      let settled = false;
      const done = (err, value) => {
        if (settled) return;
        settled = true;
        running -= 1;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        worker.removeAllListeners?.();
        worker.terminate();
        if (err) reject(err); else resolve(value);
      };
      const onAbort = () => done(fail('aborted', 'Cancelled'));
      const timer = setTimeout(() => done(fail('timeout', `The analysis took longer than ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.on('message', (msg) => {
        if (msg && msg.ok) done(null, msg.result);
        else done(fail('analysis', String(msg?.error || 'The analysis failed').slice(0, 300)));
      });
      worker.on('error', (err) => done(fail('analysis', `The analysis failed: ${err?.message || err}`)));
      worker.on('exit', (code) => done(fail('analysis', `The analysis stopped (exit ${code})`)));
      worker.postMessage({ task, ...payload }, transfer);
    });
  }

  const checkInput = (samples, sampleRate) => {
    if (!(samples instanceof Float32Array)) throw new TypeError('samples must be a Float32Array');
    if (!(sampleRate > 0) || !Number.isFinite(sampleRate)) throw new TypeError(`Invalid sampleRate: ${sampleRate}`);
  };

  return {
    async analyse(samples, sampleRate, { vocals = null, signal } = {}) {
      checkInput(samples, sampleRate);
      const transfer = [samples.buffer];
      let v = null;
      if (vocals) {
        checkInput(vocals.samples, vocals.sampleRate);
        v = { samples: vocals.samples, sampleRate: vocals.sampleRate };
        if (vocals.samples.buffer !== samples.buffer) transfer.push(vocals.samples.buffer);
      }
      return run('analyze', { samples, sampleRate, vocals: v }, transfer, { signal });
    },
    async vocalRegions(samples, sampleRate, { signal } = {}) {
      checkInput(samples, sampleRate);
      return run('vocals', { samples, sampleRate }, [samples.buffer], { signal });
    },
    get running() { return running; },
  };
}
