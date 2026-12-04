// Shared wall clock: epoch milliseconds (performance.timeOrigin + performance.now()), the same in every
// frame, and the mapping between it and each frame's own AudioContext time. Transition plans are scheduled
// in epoch ms, so the two deck AudioContexts (one per iframe) line up to the millisecond.

/** High-resolution epoch milliseconds. */
export function epochNow(perf = globalThis.performance) {
  if (perf && Number.isFinite(perf.timeOrigin) && typeof perf.now === 'function') return perf.timeOrigin + perf.now();
  return Date.now();
}

/**
 * Output latency of a context in seconds (baseLatency + outputLatency, where the browser reports them):
 * the time between a sample being rendered and it being heard.
 */
export function outputLatencySec(ctx) {
  const b = Number(ctx?.baseLatency);
  const o = Number(ctx?.outputLatency);
  const l = (Number.isFinite(b) && b > 0 ? b : 0) + (Number.isFinite(o) && o > 0 ? o : 0);
  return Math.min(0.5, l);
}

/**
 * AudioContext time (s) at which the graph RENDERS the audio that the media element feeds it at `epochMs`.
 * Plan epochs are derived from video.currentTime, which with a MediaElementSource is the position going INTO
 * the graph (render time), not the one heard; automation must therefore be scheduled in render time, or every
 * fader/EQ event lands one output latency early against the music. getOutputTimestamp() (the context time
 * being heard, with its performance.now() time) gives a jitter-free mapping; the output latency is added back
 * to turn "heard" into "rendered". Otherwise currentTime. With `clamp` (default) never before currentTime.
 */
export function ctxTimeForEpoch(ctx, epochMs, { perf = globalThis.performance, clamp = true } = {}) {
  const now = Number(ctx?.currentTime) || 0;
  let t;
  const ts = typeof ctx?.getOutputTimestamp === 'function' ? safeTimestamp(ctx) : null;
  if (ts && ts.performanceTime > 0 && Number.isFinite(ts.contextTime) && ts.contextTime > 0 && perf && Number.isFinite(perf.timeOrigin)) {
    t = ts.contextTime + (epochMs - (perf.timeOrigin + ts.performanceTime)) / 1000 + outputLatencySec(ctx);
  } else {
    t = now + (epochMs - epochNow(perf)) / 1000;
  }
  if (!Number.isFinite(t)) return now;
  return clamp ? Math.max(now, t) : t;
}

/** Inverse of ctxTimeForEpoch (unclamped). */
export function epochForCtxTime(ctx, ctxTime, { perf = globalThis.performance } = {}) {
  const ts = typeof ctx?.getOutputTimestamp === 'function' ? safeTimestamp(ctx) : null;
  if (ts && ts.performanceTime > 0 && Number.isFinite(ts.contextTime) && ts.contextTime > 0 && perf && Number.isFinite(perf.timeOrigin)) {
    return perf.timeOrigin + ts.performanceTime + (ctxTime - outputLatencySec(ctx) - ts.contextTime) * 1000;
  }
  return epochNow(perf) + (ctxTime - (Number(ctx?.currentTime) || 0)) * 1000;
}

function safeTimestamp(ctx) {
  try {
    return ctx.getOutputTimestamp();
  } catch {
    return null;
  }
}
