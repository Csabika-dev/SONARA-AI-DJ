// Casting the live mix: encodes SONARA's master output (the same post-limiter tap "Record this mix" uses) to live
// WebM/Opus with MediaRecorder and hands the bytes on, in order, a few times a second. Where they go is the caller's
// business: the computer uploads them to its server (server/cast.js), the phone passes them to its native relay.
// Pure apart from what it is given (engine, MediaRecorder): Node-testable with fakes.

export const CAST_BITRATE = 128000;   // Opus stereo: clean over Wi-Fi, ~1 MB a minute
export const CAST_SLICE_MS = 250;     // chunk cadence: short, so a Chromecast starts quickly
export const CAST_MIME = 'audio/webm;codecs=opus';

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Why the mix can't be cast right now ('youtube' | 'no-engine' | 'no-recorder' | 'not-running'), or null. */
export function castBlocker({ provider, running, engine, MediaRecorderImpl } = {}) {
  if (provider === 'youtube') return 'youtube';
  if (!engine || typeof engine.masterRecordStream !== 'function') return 'no-engine';
  if (typeof MediaRecorderImpl !== 'function') return 'no-recorder';
  const ok = typeof MediaRecorderImpl.isTypeSupported !== 'function' || MediaRecorderImpl.isTypeSupported(CAST_MIME);
  if (!ok) return 'no-recorder';
  if (!running) return 'not-running';
  return null;
}

/**
 * createCastEncoder({ engine, MediaRecorderImpl, onChunk(bytes: Uint8Array) → Promise|void, onError(err), sliceMs, bitrate })
 * → { start(), stop(), active() }. onChunk calls never overlap: the next waits for the previous promise.
 */
export function createCastEncoder({
  engine, MediaRecorderImpl = globalThis.MediaRecorder, onChunk, onError = () => {},
  sliceMs = CAST_SLICE_MS, bitrate = CAST_BITRATE,
}) {
  let tap = null;
  let recorder = null;
  let chain = Promise.resolve();
  let failed = false;

  function fail(err) {
    if (failed) return;
    failed = true;
    stop();
    onError(err);
  }

  function start() {
    if (recorder) return;
    if (typeof MediaRecorderImpl !== 'function') throw codedError('UNSUPPORTED', 'This browser cannot encode audio');
    failed = false;
    tap = engine.masterRecordStream();
    try {
      recorder = new MediaRecorderImpl(tap.stream, { mimeType: CAST_MIME, audioBitsPerSecond: bitrate });
    } catch (err) {
      tap.release();
      tap = null;
      throw err;
    }
    recorder.ondataavailable = (e) => {
      const blob = e?.data;
      if (!blob || !blob.size) return;
      chain = chain
        .then(() => blob.arrayBuffer())
        .then((buf) => (failed ? null : onChunk(new Uint8Array(buf))))
        .catch((err) => fail(err));
    };
    recorder.onerror = (e) => fail(e?.error || new Error('the encoder stopped'));
    recorder.start(sliceMs);
  }

  function stop() {
    const r = recorder;
    recorder = null;
    if (r) {
      r.ondataavailable = null;
      r.onerror = null;
      try { if (r.state !== 'inactive') r.stop(); } catch { /* already stopped */ }
    }
    tap?.release();
    tap = null;
  }

  return { start, stop, active: () => !!recorder };
}

/** Base64 of the bytes (for the phone's WebView bridge, which carries text only). */
export function bytesToBase64(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return globalThis.btoa(text);
}
