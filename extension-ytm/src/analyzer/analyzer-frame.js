// Analyzer frame (web-accessible extension page analyzer/analyzer.html, hidden iframe on music.youtube.com).
// It runs a Worker from its own (extension) origin, so the heavy analysis never touches the main thread that
// YT Music shares with the same-site deck embeds. Accepts requests only from the YT Music parent with the
// session secret from its hash.

import { ANALYZER, YTM_ORIGIN, envelope, response, validate, readHashParams } from '../shared/protocol.js';

/**
 * @param {{ win?, WorkerImpl?, workerUrl? }} deps
 * Returns { dispose } or null when the frame was not opened by SONARA.
 */
export function startAnalyzerFrame({ win = globalThis.window, WorkerImpl = win?.Worker, workerUrl = 'analyzer-worker.js' } = {}) {
  const params = readHashParams(win?.location?.hash || '');
  if (!params || !win || win.parent === win) return null;
  const { secret } = params;
  let worker = null;
  const jobs = new Map(); // worker job id → request envelope

  function post(env, transfer) {
    try {
      win.parent.postMessage(env, YTM_ORIGIN, transfer || []);
    } catch (err) {
      console.warn('[sonara analyzer] postMessage failed', err);
    }
  }

  function getWorker() {
    if (worker) return worker;
    worker = new WorkerImpl(workerUrl);
    worker.onmessage = (e) => {
      const m = e.data || {};
      const req = jobs.get(m.id);
      if (!req) return;
      if ('progress' in m) {
        post(envelope(secret, 'evt', ANALYZER.PROGRESS, { id: req.id, fraction: m.progress }));
        return;
      }
      jobs.delete(m.id);
      post(m.ok ? response(secret, req, { ok: true, result: m.result }) : response(secret, req, { ok: false, error: m.error, code: 'ANALYSIS' }));
    };
    worker.onerror = (e) => {
      // A crashed worker fails every job in flight; the next job starts a fresh one.
      for (const req of jobs.values()) post(response(secret, req, { ok: false, error: e?.message || 'worker crashed', code: 'ANALYSIS' }));
      jobs.clear();
      try {
        worker.terminate();
      } catch {
        /* already gone */
      }
      worker = null;
    };
    return worker;
  }

  let seq = 0;
  function onMessage(e) {
    if (e.source !== win.parent || e.origin !== YTM_ORIGIN) return;
    const msg = validate(e.data, { secret, kinds: ['cmd'], types: [ANALYZER.ANALYZE] });
    if (!msg || msg.id === undefined) return;
    const { samples, sampleRate } = msg.payload || {};
    const data = samples instanceof Float32Array ? samples : samples instanceof ArrayBuffer ? new Float32Array(samples) : null;
    if (!data || !(sampleRate > 0)) {
      post(response(secret, msg, { ok: false, error: 'bad analysis request', code: 'BAD_REQUEST' }));
      return;
    }
    const id = ++seq;
    jobs.set(id, msg);
    try {
      getWorker().postMessage({ id, samples: data, sampleRate }, [data.buffer]);
    } catch (err) {
      jobs.delete(id);
      post(response(secret, msg, { ok: false, error: err?.message || 'worker unavailable', code: 'ANALYSIS' }));
    }
  }

  win.addEventListener('message', onMessage);
  post(envelope(secret, 'evt', ANALYZER.READY, {}));
  return {
    dispose() {
      win.removeEventListener('message', onMessage);
      worker?.terminate?.();
      worker = null;
    },
  };
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && !globalThis.__SONARA_TEST__) {
  startAnalyzerFrame();
}
