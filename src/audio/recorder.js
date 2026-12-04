// Pure recorder helpers shared by the AudioWorklet (recorder-worklet.js), the ScriptProcessor fallback in engine.js
// and the tests. No globals are touched, so this module also loads inside an AudioWorkletGlobalScope.

export const RECORDER_PROCESSOR = 'sonara-recorder';
export const DEFAULT_CHUNK_FRAMES = 4096;
export const RENDER_QUANTUM = 128;
export const MAX_RECORD_SECONDS = 900; // 15 min mono float32 at 48 kHz ≈ 173 MB: enough for any full pre-listen pass

/** Number of frames for a recording of `seconds` at `sampleRate`. Throws RangeError for invalid input. */
export function recordFrameCount(seconds, sampleRate) {
  if (!Number.isFinite(seconds) || seconds <= 0) throw new RangeError('record: seconds must be a positive number');
  if (seconds > MAX_RECORD_SECONDS) throw new RangeError(`record: at most ${MAX_RECORD_SECONDS} s per recording`);
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new RangeError('record: invalid sample rate');
  return Math.max(1, Math.round(seconds * sampleRate));
}

/**
 * Average `channels` (array of Float32Array) into `target[offset .. offset+count)`, reading from `start` in the
 * channels. Missing/empty channel lists write silence. Returns the number of frames written.
 */
export function downmixInto(target, offset, channels, start, count) {
  const list = Array.isArray(channels) ? channels.filter((c) => c && c.length) : [];
  const n = Math.max(0, Math.min(count, target.length - offset));
  if (!list.length) {
    target.fill(0, offset, offset + n);
    return n;
  }
  if (list.length === 1) {
    const c = list[0];
    for (let i = 0; i < n; i++) target[offset + i] = c[start + i] || 0;
    return n;
  }
  const k = 1 / list.length;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (const c of list) sum += c[start + i] || 0;
    target[offset + i] = sum * k;
  }
  return n;
}

/**
 * Real-time recording core: feed it each rendered block (`channels`, `blockLength`); it downmixes to mono and emits
 * `emit(chunk: Float32Array, done: boolean)` every `chunkFrames` frames, and a final (possibly short) chunk once
 * `frames` have been seen. `process` returns false once done (the worklet then lets the node be collected).
 * An empty input (nothing connected / source ended) counts as silence so timing stays real-time.
 */
export function createRecorderCore({ frames, chunkFrames = DEFAULT_CHUNK_FRAMES, emit }) {
  if (!Number.isInteger(frames) || frames <= 0) throw new RangeError('recorder: frames must be a positive integer');
  if (typeof emit !== 'function') throw new TypeError('recorder: emit must be a function');
  const size = Math.max(RENDER_QUANTUM, Math.floor(chunkFrames) || DEFAULT_CHUNK_FRAMES);
  let remaining = frames;
  let chunk = new Float32Array(Math.min(size, remaining));
  let fill = 0;

  function flush() {
    const out = fill === chunk.length ? chunk : chunk.slice(0, fill);
    const done = remaining === 0;
    fill = 0;
    if (!done) chunk = new Float32Array(Math.min(size, remaining));
    emit(out, done);
  }

  return {
    get remaining() { return remaining; },
    get done() { return remaining === 0; },
    process(channels, blockLength) {
      if (remaining === 0) return false;
      const len = Number.isInteger(blockLength) && blockLength > 0
        ? blockLength
        : (channels && channels[0] && channels[0].length) || RENDER_QUANTUM;
      let read = 0;
      while (read < len && remaining > 0) {
        const n = Math.min(len - read, chunk.length - fill, remaining);
        downmixInto(chunk, fill, channels, read, n);
        fill += n;
        read += n;
        remaining -= n;
        if (fill === chunk.length || remaining === 0) flush();
      }
      return remaining > 0;
    },
  };
}

/**
 * Collects emitted chunks into one Float32Array of exactly `frames` samples (extra input is ignored).
 * `partial()` returns what has arrived so far (used when a recording is aborted).
 */
export function createChunkAssembler(frames) {
  if (!Number.isInteger(frames) || frames <= 0) throw new RangeError('assembler: frames must be a positive integer');
  const buffer = new Float32Array(frames);
  let filled = 0;
  return {
    get filled() { return filled; },
    get done() { return filled >= frames; },
    push(chunk) {
      if (!chunk || !chunk.length || filled >= frames) return filled;
      const n = Math.min(chunk.length, frames - filled);
      buffer.set(n === chunk.length ? chunk : chunk.subarray(0, n), filled);
      filled += n;
      return filled;
    },
    result() { return filled >= frames ? buffer : buffer.slice(0, filled); },
    partial() { return buffer.slice(0, filled); },
  };
}

/** Default watchdog for a recording: real time plus 50 % and 5 s of slack (suspended context, throttled tab). */
export function recordTimeoutMs(seconds) {
  return Math.round(seconds * 1500 + 5000);
}
