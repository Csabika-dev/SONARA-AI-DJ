// MAIN-world client of the analyzer frame: creates the hidden extension iframe and sends it sample buffers
// (transferred, not copied). One job at a time, 90 s timeout per job.

import { ANALYZER, envelope, validate, originOf, codedError } from '../shared/protocol.js';

/**
 * @param {{
 *   frameUrl: string,               // ext.runtime.getURL('analyzer/analyzer.html') (from the storage bridge's hello)
 *   secret: string,
 *   doc?, win?, mount?: Element,    // where the hidden iframe goes (default document.documentElement)
 *   timeoutMs?: number, readyTimeoutMs?: number, timers?,
 *   onProgress?: (fraction) => void,
 * }} deps
 * → { ready() → Promise, analyze(samples, sampleRate) → Promise<Analysis>, dispose() }
 */
export function createAnalyzerClient({ frameUrl, secret, doc = globalThis.document, win = globalThis.window, mount, timeoutMs = 90000, readyTimeoutMs = 20000, timers = globalThis, onProgress = () => {} }) {
  if (!frameUrl || !secret) throw new Error('createAnalyzerClient: frameUrl and secret are required');
  const origin = originOf(frameUrl);
  if (!origin) throw new Error('createAnalyzerClient: bad frameUrl');
  let iframe = null;
  let readyPromise = null;
  let readyResolve = null;
  let chain = Promise.resolve();
  let seq = 0;
  const pending = new Map(); // id → { resolve, reject, timer }
  let disposed = false;

  function onMessage(e) {
    if (!iframe || e.source !== iframe.contentWindow || e.origin !== origin) return;
    const msg = validate(e.data, { secret, kinds: ['res', 'evt'], types: Object.values(ANALYZER) });
    if (!msg) return;
    if (msg.kind === 'evt') {
      if (msg.type === ANALYZER.READY) readyResolve?.();
      else if (msg.type === ANALYZER.PROGRESS && pending.has(msg.payload?.id)) onProgress(Number(msg.payload.fraction) || 0);
      return;
    }
    const job = pending.get(msg.id);
    if (!job) return;
    pending.delete(msg.id);
    timers.clearTimeout(job.timer);
    if (msg.payload.ok) job.resolve(msg.payload.result);
    else job.reject(codedError(msg.payload.error || 'analysis failed', msg.payload.code || 'ANALYSIS'));
  }

  function ready() {
    if (disposed) return Promise.reject(codedError('analyzer disposed', 'ABORTED'));
    if (readyPromise) return readyPromise;
    readyPromise = new Promise((resolve, reject) => {
      const timer = timers.setTimeout(() => {
        readyPromise = null;
        reject(codedError('The analyzer did not start', 'TIMEOUT'));
      }, readyTimeoutMs);
      readyResolve = () => {
        timers.clearTimeout(timer);
        readyResolve = null;
        resolve();
      };
      win.addEventListener('message', onMessage);
      iframe = doc.createElement('iframe');
      iframe.setAttribute('aria-hidden', 'true');
      iframe.setAttribute('tabindex', '-1');
      iframe.title = 'SONARA analyzer';
      Object.assign(iframe.style, { position: 'fixed', width: '1px', height: '1px', left: '-10px', top: '-10px', opacity: '0', border: '0', pointerEvents: 'none' });
      iframe.src = `${frameUrl.split('#')[0]}#sonara=${secret}`;
      (mount || doc.documentElement).appendChild(iframe);
    });
    return readyPromise;
  }

  function analyzeNow(samples, sampleRate) {
    return ready().then(
      () =>
        new Promise((resolve, reject) => {
          if (disposed) return reject(codedError('analyzer disposed', 'ABORTED'));
          let data = samples instanceof Float32Array ? samples : Float32Array.from(samples || []);
          if (data.byteOffset !== 0 || data.byteLength !== data.buffer.byteLength) data = data.slice();
          const id = `a${++seq}`;
          const timer = timers.setTimeout(() => {
            pending.delete(id);
            reject(codedError('Analysis took too long', 'TIMEOUT'));
          }, timeoutMs);
          pending.set(id, { resolve, reject, timer });
          try {
            iframe.contentWindow.postMessage(envelope(secret, 'cmd', ANALYZER.ANALYZE, { samples: data, sampleRate }, { id }), origin, [data.buffer]);
          } catch (err) {
            pending.delete(id);
            timers.clearTimeout(timer);
            reject(codedError(`Could not reach the analyzer: ${err.message}`, 'ANALYSIS'));
          }
        }),
    );
  }

  return {
    ready,
    analyze(samples, sampleRate) {
      const job = chain.then(() => analyzeNow(samples, sampleRate));
      chain = job.catch(() => {});
      return job;
    },
    dispose() {
      disposed = true;
      win.removeEventListener('message', onMessage);
      for (const job of pending.values()) {
        timers.clearTimeout(job.timer);
        job.reject(codedError('analyzer disposed', 'ABORTED'));
      }
      pending.clear();
      iframe?.remove();
      iframe = null;
    },
  };
}
