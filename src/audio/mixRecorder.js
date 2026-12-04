// "Record this mix": records the master output (after the limiter and soft clipper: exactly what you hear) to a file
// the listener downloads when they stop. WebM/Opus through MediaRecorder from a MediaStreamAudioDestinationNode tap;
// 16-bit stereo WAV from the recorder worklet when MediaRecorder is missing. Plus a cue sheet (.txt tracklist with
// times from the start of the recording) built from the session's setlist. Nothing is ever uploaded: the blobs stay
// in the page until the browser saves them.
//
// The helpers are pure (Node-testable); createMixRecorder only touches what it is given (engine, MediaRecorder, Blob).

import { normalizeSetlist, formatStamp } from '../export/setlist.js';

export const MAX_MIX_SECONDS = 3 * 3600;          // auto-stop safety
export const MIX_BITRATE = 192000;                // Opus, stereo: transparent for a DJ mix, ~260 MB for 3 h
export const MIME_CANDIDATES = Object.freeze(['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']);
export const WAV_HEADER_BYTES = 44;
export const WAV_MAX_DATA_BYTES = 0xFFFFFFFF - 36; // RIFF sizes are 32-bit
const STOP_WAIT_MS = 5000;                        // MediaRecorder 'stop' never arriving must not hang the UI
const WAV_PARTS_PER_BLOB = 128;                   // fold PCM chunks into Blobs (the browser may page them to disk)

export const YOUTUBE_RECORD_REASON = 'YouTube (simple) plays inside YouTube\'s own player, so its sound never reaches '
  + 'SONARA\'s mixer. Switch to Your music or YouTube Music (full mixing) to record.';

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// ---------------------------------------------------------------------------
// Format, support, names
// ---------------------------------------------------------------------------

/**
 * The MediaRecorder format to use: { mimeType, ext } or null (no MediaRecorder / no usable type → WAV fallback).
 * Without isTypeSupported the browser picks its default container (assumed WebM).
 */
export function pickRecordingFormat(MediaRecorderImpl) {
  if (typeof MediaRecorderImpl !== 'function') return null;
  const supported = MediaRecorderImpl.isTypeSupported;
  if (typeof supported !== 'function') return { mimeType: '', ext: 'webm' };
  for (const mimeType of MIME_CANDIDATES) {
    let ok = false;
    try { ok = supported.call(MediaRecorderImpl, mimeType) === true; } catch { ok = false; }
    if (ok) return { mimeType, ext: mimeType.startsWith('audio/ogg') ? 'ogg' : 'webm' };
  }
  return null;
}

/**
 * Can the mix be recorded right now? → { ok, reason, permanent }
 * `permanent` marks reasons that starting a set will not fix (YouTube iframe source, no engine/recorder).
 */
export function recordingSupport({ provider, running, engine, MediaRecorderImpl } = {}) {
  if (provider === 'youtube') return { ok: false, reason: YOUTUBE_RECORD_REASON, permanent: true };
  const canStream = !!engine && typeof engine.masterRecordStream === 'function' && pickRecordingFormat(MediaRecorderImpl) !== null;
  const canPcm = !!engine && typeof engine.openMasterPcmTap === 'function';
  if (!engine) return { ok: false, reason: 'The audio engine is not available in this browser, so the mix cannot be recorded.', permanent: true };
  if (!canStream && !canPcm) return { ok: false, reason: 'This browser cannot record audio.', permanent: true };
  if (!running) return { ok: false, reason: 'Start a set to record it.', permanent: false };
  return { ok: true, reason: '', permanent: false };
}

const pad2 = (n) => String(n).padStart(2, '0');

/** Local date → "2026-12-04 21-30" (no colons: they are not allowed in Windows file names). */
export function fileDateStamp(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date(0);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}-${pad2(d.getMinutes())}`;
}

/** Local date → "2026-12-04 21:30" (for text, not file names). */
export function displayDateStamp(date) {
  return fileDateStamp(date).replace(/ (\d\d)-(\d\d)$/, ' $1:$2');
}

/** A mood label made safe for a file name on every OS ("Mix" when nothing usable is left). */
export function safeNamePart(text, max = 40) {
  const clean = String(text ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .replace(/[. ]+$/, ''); // Windows drops trailing dots/spaces
  return clean || 'Mix';
}

/** "SONARA <mood> <date>.<ext>", e.g. "SONARA Club 2026-12-04 21-30.webm". */
export function recordingFilename({ mood, date, ext = 'webm' } = {}) {
  return `SONARA ${safeNamePart(mood)} ${fileDateStamp(date)}.${ext}`;
}

/** The cue sheet sits next to the recording: same name, .txt. */
export function cueSheetFilename(recordingName) {
  const name = String(recordingName || 'SONARA Mix');
  return `${name.replace(/\.[a-z0-9]{2,5}$/i, '')}.txt`;
}

/** 1536 → "1.5 KB", 12_345_678 → "11.8 MB", 2.2e9 → "2.05 GB". */
export function formatBytes(bytes) {
  const b = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (b < 1024) return `${Math.round(b)} B`;
  if (b < 1024 ** 2) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  return `${(b / 1024 ** 3).toFixed(2)} GB`;
}

/** Seconds → "0:07", "12:34", "1:02:03". */
export function formatDuration(seconds) {
  const s = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad2(m)}:${pad2(s % 60)}` : `${m}:${pad2(s % 60)}`;
}

// ---------------------------------------------------------------------------
// WAV
// ---------------------------------------------------------------------------

/** 44-byte RIFF/WAVE header for 16-bit PCM. */
export function wavHeader(dataBytes, sampleRate, channels = 2) {
  const buf = new ArrayBuffer(WAV_HEADER_BYTES);
  const v = new DataView(buf);
  const ascii = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  const data = Math.max(0, Math.min(WAV_MAX_DATA_BYTES, Math.floor(dataBytes) || 0));
  const rate = Math.round(sampleRate);
  ascii(0, 'RIFF');
  v.setUint32(4, 36 + data, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  v.setUint32(16, 16, true);              // fmt chunk size
  v.setUint16(20, 1, true);               // PCM
  v.setUint16(22, channels, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * channels * 2, true);
  v.setUint16(32, channels * 2, true);
  v.setUint16(34, 16, true);
  ascii(36, 'data');
  v.setUint32(40, data, true);
  return buf;
}

/** Float32 L/R → interleaved Int16 (clamped to ±1). */
export function interleaveInt16(left, right) {
  const n = Math.min(left.length, right ? right.length : left.length);
  const r = right || left;
  const out = new Int16Array(n * 2);
  const conv = (x) => {
    const s = x > 1 ? 1 : x < -1 ? -1 : (x || 0);
    return s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  };
  for (let i = 0; i < n; i++) {
    out[2 * i] = conv(left[i]);
    out[2 * i + 1] = conv(r[i]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cue sheet
// ---------------------------------------------------------------------------

/**
 * Maps setlist time (DJSession.getSetlist(): `at`/`elapsed` = active, unpaused seconds from the first track) to
 * recording time (wall-clock seconds since Record was pressed; the recording keeps running through a pause).
 * Feed it every state update with observe(); read the mapping with mapping().
 */
export function createCueTracker() {
  let offset = null;     // recording time − active time (with the pauses so far taken out)
  let pausedTotal = 0;   // recording seconds spent paused so far (closed pauses)
  let openPause = null;  // { activeAt, startRec }
  const pauses = [];     // [{ activeAt, seconds }]

  function closePause(recSeconds) {
    if (!openPause) return;
    const seconds = Math.max(0, recSeconds - openPause.startRec);
    pauses.push({ activeAt: openPause.activeAt, seconds });
    pausedTotal += seconds;
    openPause = null;
  }

  return {
    /** setlist: raw getSetlist() result (or null); paused: DJState.paused; recSeconds: recording time now. */
    observe({ setlist, paused = false, recSeconds = 0 } = {}) {
      const active = setlist && Number.isFinite(setlist.elapsed) ? setlist.elapsed : null;
      const hasTracks = !!(setlist && Array.isArray(setlist.tracks) && setlist.tracks.length);
      if (paused && !openPause) openPause = { activeAt: active ?? 0, startRec: recSeconds };
      else if (!paused && openPause) closePause(recSeconds);
      // Take the offset once a track is logged (before that, `elapsed` counts from start(), not from the first track),
      // and only while playing (during a pause active time stands still).
      if (offset === null && hasTracks && !paused && active !== null) offset = recSeconds - pausedTotal - active;
    },
    finish(recSeconds) { closePause(recSeconds); },
    mapping() { return { offset, pauses: pauses.map((p) => ({ ...p })) }; },
  };
}

/** Setlist time → recording time (may be negative: the track started before Record was pressed). */
export function recordingTime(at, { offset, pauses = [] }) {
  let t = at + offset;
  for (const p of pauses) if (p.activeAt <= at) t += p.seconds;
  return t;
}

/**
 * Tracks heard in the recording with their times from the start of the recording:
 * [{ time, title, artist, transition }]. The track already playing when Record was pressed starts at 0.
 */
export function cueEntries({ setlist, offset, pauses = [], seconds }) {
  if (offset === null || offset === undefined || !Number.isFinite(offset)) return [];
  const set = normalizeSetlist(setlist);
  const total = Number.isFinite(seconds) && seconds > 0 ? seconds : Infinity;
  const raw = set.tracks.map((t) => ({ t, start: recordingTime(t.at, { offset, pauses }) }));
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const { t, start } = raw[i];
    const end = i + 1 < raw.length ? raw[i + 1].start : total;
    if (end <= 0 || start >= total) continue; // finished before the recording, or started after it
    out.push({ time: Math.max(0, start), title: t.title, artist: t.artist, transition: out.length ? t.transition : null });
  }
  return out;
}

const STYLE_LABELS = {
  blend: 'Blend', bassSwap: 'Bass swap', filter: 'Filter sweep', echoOut: 'Echo out', cut: 'Cut', crossfade: 'Crossfade', restart: 'Fresh start',
};

/** The .txt cue sheet. */
export function buildCueSheet({ setlist, offset, pauses, seconds, filename, mood, date }) {
  const entries = cueEntries({ setlist, offset, pauses, seconds });
  const lines = [
    'SONARA - recorded mix',
    `Mood: ${String(mood || 'Mix').replace(/[\r\n]+/g, ' ')}`,
    `Recorded: ${displayDateStamp(date)}`,
  ];
  if (filename) lines.push(`File: ${filename}`);
  lines.push(`Length: ${formatDuration(seconds)}`, `Tracks: ${entries.length}`, '');
  if (!entries.length) lines.push('(no tracks were logged while recording)');
  for (const e of entries) {
    const style = e.transition ? `  [${STYLE_LABELS[e.transition] || e.transition}]` : '';
    lines.push(`${formatStamp(e.time)}  ${e.artist} - ${e.title}${style}`);
  }
  lines.push('', 'Times are from the start of the recording.', '');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Recorder
// ---------------------------------------------------------------------------

/**
 * createMixRecorder({ engine, MediaRecorderImpl?, BlobImpl?, now?, timers?, maxSeconds?, bitrate?, onAutoStop? })
 *  - start() → Promise<{ format: 'webm'|'ogg'|'wav', mimeType }>; rejects code 'BUSY' | 'UNSUPPORTED' | 'RECORDER_UNAVAILABLE'
 *  - stop(reason = 'user') → Promise<{ blob, format, ext, mimeType, seconds, bytes, reason, error? }> (same promise if
 *    already stopping)
 *  - status() → { state: 'idle'|'recording'|'stopping', format, seconds, bytes, maxSeconds }
 * At maxSeconds (default 3 h; WAV also at the 4 GB RIFF limit) it stops itself and calls onAutoStop(resultPromise).
 */
export function createMixRecorder({
  engine, MediaRecorderImpl = globalThis.MediaRecorder, BlobImpl = globalThis.Blob,
  now = () => Date.now(),
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
  maxSeconds = MAX_MIX_SECONDS, bitrate = MIX_BITRATE, onAutoStop = null,
} = {}) {
  if (!engine) throw new TypeError('createMixRecorder needs the audio engine');
  if (typeof BlobImpl !== 'function') throw new TypeError('createMixRecorder needs Blob');

  let state = 'idle';
  let session = null; // { format, ext, mimeType, startedAt, bytes, stop(): Promise<result-ish>, limitTimer }
  let stopping = null;

  const elapsed = () => (session ? Math.max(0, (now() - session.startedAt) / 1000) : 0);

  function autoStop(reason) {
    if (state !== 'recording') return;
    const p = stop(reason);
    try { onAutoStop?.(p, reason); } catch { /* the UI handles its own failures */ }
  }

  function startStream(fmt) {
    const tap = engine.masterRecordStream();
    let rec;
    try {
      rec = new MediaRecorderImpl(tap.stream, { ...(fmt.mimeType ? { mimeType: fmt.mimeType } : {}), audioBitsPerSecond: bitrate });
    } catch (err) {
      tap.release();
      throw err;
    }
    const chunks = [];
    const s = {
      format: fmt.ext, ext: fmt.ext, mimeType: fmt.mimeType || rec.mimeType || 'audio/webm', bytes: 0, error: null,
    };
    let stopped = null;
    const stoppedPromise = new Promise((resolve) => { stopped = resolve; });
    rec.ondataavailable = (e) => {
      if (e && e.data && e.data.size > 0) { chunks.push(e.data); s.bytes += e.data.size; }
    };
    rec.onstop = () => stopped();
    rec.onerror = (e) => {
      s.error = e?.error || new Error('recorder error');
      autoStop('error');
    };
    rec.start(1000); // a chunk per second keeps the size display live and memory in Blobs
    s.stop = async () => {
      if (rec.state !== 'inactive') {
        try { rec.stop(); } catch { stopped(); }
      } else stopped();
      let timer = null;
      await Promise.race([stoppedPromise, new Promise((r) => { timer = timers.setTimeout(r, STOP_WAIT_MS); })]);
      timers.clearTimeout(timer);
      tap.release();
      const type = rec.mimeType || fmt.mimeType || 'audio/webm';
      return { blob: new BlobImpl(chunks, { type }), mimeType: type };
    };
    return s;
  }

  async function startPcm() {
    const blobs = [];
    let pending = [];
    let frames = 0;
    let sampleRate = 48000;
    const maxFrames = Math.floor(WAV_MAX_DATA_BYTES / 4);
    const s = { format: 'wav', ext: 'wav', mimeType: 'audio/wav', bytes: WAV_HEADER_BYTES, error: null };
    // Local gate (not the shared `state`): chunks are kept from the moment the tap opens until tap.close() has
    // resolved, so the worklet's buffered tail (sent on 'stop', while state is already 'stopping') is not lost.
    let accepting = true;
    const tap = await engine.openMasterPcmTap((left, right) => {
      if (!accepting || frames >= maxFrames) return;
      let l = left;
      let r = right;
      if (frames + l.length > maxFrames) { l = l.subarray(0, maxFrames - frames); r = r.subarray(0, l.length); }
      pending.push(interleaveInt16(l, r));
      frames += l.length;
      s.bytes = WAV_HEADER_BYTES + frames * 4;
      if (pending.length >= WAV_PARTS_PER_BLOB) { blobs.push(new BlobImpl(pending)); pending = []; }
      if (frames >= maxFrames) autoStop('size-limit');
    });
    sampleRate = tap.sampleRate || sampleRate;
    s.stop = async () => {
      try { await tap.close(); } finally { accepting = false; }
      const header = wavHeader(frames * 4, sampleRate, 2);
      const blob = new BlobImpl([header, ...blobs, ...pending], { type: 'audio/wav' });
      return { blob, mimeType: 'audio/wav', seconds: frames / sampleRate };
    };
    return s;
  }

  async function start() {
    if (state !== 'idle') throw codedError('BUSY', 'Already recording');
    state = 'starting';
    try {
      const fmt = typeof engine.masterRecordStream === 'function' ? pickRecordingFormat(MediaRecorderImpl) : null;
      let s = null;
      if (fmt) {
        try {
          s = startStream(fmt);
        } catch (err) {
          if (typeof engine.openMasterPcmTap !== 'function') throw err;
          console.warn('[sonara] MediaRecorder failed, recording WAV instead', err);
        }
      }
      if (!s) {
        if (typeof engine.openMasterPcmTap !== 'function') throw codedError('UNSUPPORTED', 'This browser cannot record audio');
        // Stays 'starting' (status() reports 'idle', stop() rejects) until the session exists: the PCM callback has
        // its own gate, so nothing is lost while the worklet module loads.
        s = await startPcm();
      }
      s.startedAt = now();
      s.limitTimer = timers.setTimeout(() => autoStop('limit'), Math.max(1, maxSeconds) * 1000);
      session = s;
      state = 'recording';
      stopping = null;
      return { format: s.format, mimeType: s.mimeType };
    } catch (err) {
      state = 'idle';
      session = null;
      throw err;
    }
  }

  function stop(reason = 'user') {
    if (stopping) return stopping;
    if (state !== 'recording' || !session) return Promise.reject(codedError('NOT_RECORDING', 'Not recording'));
    const s = session;
    state = 'stopping';
    timers.clearTimeout(s.limitTimer);
    const seconds = elapsed();
    stopping = (async () => {
      try {
        const out = await s.stop();
        const secs = Number.isFinite(out.seconds) ? out.seconds : seconds;
        return {
          blob: out.blob, format: s.format, ext: s.ext, mimeType: out.mimeType || s.mimeType,
          seconds: secs, bytes: out.blob?.size ?? s.bytes, reason, ...(s.error ? { error: s.error } : {}),
        };
      } finally {
        state = 'idle';
        session = null;
        stopping = null;
      }
    })();
    return stopping;
  }

  return {
    start,
    stop,
    status() {
      return {
        state: state === 'starting' ? 'idle' : state,
        format: session?.format ?? null,
        seconds: elapsed(),
        bytes: session?.bytes ?? 0,
        maxSeconds,
      };
    },
    /** Belt and braces for a throttled timer: call on every UI tick. */
    checkLimit() {
      if (state === 'recording' && elapsed() >= maxSeconds) autoStop('limit');
    },
  };
}
