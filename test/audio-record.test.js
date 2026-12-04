// "Record this mix": pure helpers (formats, names, WAV, cue sheet) and the recorder state machine with fakes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pickRecordingFormat, recordingSupport, recordingFilename, cueSheetFilename, safeNamePart, fileDateStamp,
  formatBytes, formatDuration, wavHeader, interleaveInt16, createCueTracker, recordingTime, cueEntries, buildCueSheet,
  createMixRecorder, MAX_MIX_SECONDS, YOUTUBE_RECORD_REASON, WAV_HEADER_BYTES,
} from '../src/audio/mixRecorder.js';
import { createStereoChunker } from '../src/audio/recorder.js';

// ---------------------------------------------------------------- fakes

export class FakeMediaRecorder {
  static supported = ['audio/webm;codecs=opus', 'audio/webm'];
  static instances = [];
  static isTypeSupported(t) { return FakeMediaRecorder.supported.includes(t); }
  constructor(stream, opts = {}) {
    this.stream = stream;
    this.opts = opts;
    this.state = 'inactive';
    this.mimeType = opts.mimeType || 'audio/webm';
    FakeMediaRecorder.instances.push(this);
  }
  start(timeslice) { this.state = 'recording'; this.timeslice = timeslice; }
  emit(size) { this.ondataavailable?.({ data: new Blob([new Uint8Array(size)]) }); }
  stop() {
    this.state = 'inactive';
    queueMicrotask(() => { this.emit(10); this.onstop?.(); });
  }
}

function fakeTimers() {
  const pending = new Map();
  let id = 0;
  return {
    pending,
    setTimeout(fn, ms) { id += 1; pending.set(id, { fn, ms }); return id; },
    clearTimeout(i) { pending.delete(i); },
    fire(ms) { for (const [i, t] of [...pending]) if (t.ms === ms) { pending.delete(i); t.fn(); } },
  };
}

function fakeEngine({ stream = true, pcm = true, sampleRate = 8000 } = {}) {
  const e = { released: 0, closed: 0, pcmCallback: null };
  if (stream) e.masterRecordStream = () => ({ stream: { id: 'master' }, release() { e.released += 1; } });
  if (pcm) {
    e.openMasterPcmTap = async (cb) => {
      e.pcmCallback = cb;
      return { path: 'worklet', sampleRate, close: async () => { e.closed += 1; } };
    };
  }
  return e;
}

const clock = (start = 1_000_000) => {
  const c = { t: start, now: () => c.t, advance(s) { c.t += s * 1000; } };
  return c;
};

// ---------------------------------------------------------------- helpers

test('pickRecordingFormat prefers WebM/Opus and falls back to null (WAV) without a usable type', () => {
  assert.deepEqual(pickRecordingFormat(FakeMediaRecorder), { mimeType: 'audio/webm;codecs=opus', ext: 'webm' });
  class OggOnly { static isTypeSupported(t) { return t === 'audio/ogg;codecs=opus'; } }
  assert.deepEqual(pickRecordingFormat(OggOnly), { mimeType: 'audio/ogg;codecs=opus', ext: 'ogg' });
  class NoCheck {}
  assert.deepEqual(pickRecordingFormat(NoCheck), { mimeType: '', ext: 'webm' });
  class Nothing { static isTypeSupported() { return false; } }
  assert.equal(pickRecordingFormat(Nothing), null);
  class Throws { static isTypeSupported() { throw new Error('x'); } }
  assert.equal(pickRecordingFormat(Throws), null);
  assert.equal(pickRecordingFormat(undefined), null);
});

test('recordingSupport: YouTube iframe is disabled with a reason, Web Audio sources need a running set', () => {
  const engine = fakeEngine();
  const yt = recordingSupport({ provider: 'youtube', running: true, engine, MediaRecorderImpl: FakeMediaRecorder });
  assert.equal(yt.ok, false);
  assert.equal(yt.permanent, true);
  assert.equal(yt.reason, YOUTUBE_RECORD_REASON);
  assert.match(yt.reason, /Your music|full mixing/);
  for (const provider of ['local', 'youtube-capture']) {
    assert.equal(recordingSupport({ provider, running: true, engine, MediaRecorderImpl: FakeMediaRecorder }).ok, true, provider);
    const idle = recordingSupport({ provider, running: false, engine, MediaRecorderImpl: FakeMediaRecorder });
    assert.equal(idle.ok, false);
    assert.equal(idle.permanent, false);
  }
  assert.equal(recordingSupport({ provider: 'local', running: true, engine: null }).permanent, true);
  // WAV-only (no MediaRecorder) still works
  assert.equal(recordingSupport({ provider: 'local', running: true, engine: fakeEngine({ stream: false }) }).ok, true);
  assert.equal(recordingSupport({ provider: 'local', running: true, engine: {} }).ok, false);
});

test('file names: "SONARA <mood> <date>.webm", safe on every OS, cue sheet next to it', () => {
  const d = new Date(2026, 11, 4, 21, 5);
  assert.equal(fileDateStamp(d), '2026-12-04 21-05');
  assert.equal(recordingFilename({ mood: 'Club', date: d, ext: 'webm' }), 'SONARA Club 2026-12-04 21-05.webm');
  assert.equal(recordingFilename({ mood: 'Late: night / "vibes"?', date: d, ext: 'wav' }), 'SONARA Late night vibes 2026-12-04 21-05.wav');
  assert.equal(safeNamePart(''), 'Mix');
  assert.equal(safeNamePart('***'), 'Mix');
  assert.equal(safeNamePart('dots...'), 'dots');
  assert.ok(safeNamePart('x'.repeat(200)).length <= 40);
  assert.equal(cueSheetFilename('SONARA Club 2026-12-04 21-05.webm'), 'SONARA Club 2026-12-04 21-05.txt');
});

test('formatBytes and formatDuration', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(12_345_678), '11.8 MB');
  assert.equal(formatBytes(2.2e9), '2.05 GB');
  assert.equal(formatDuration(7), '0:07');
  assert.equal(formatDuration(754), '12:34');
  assert.equal(formatDuration(3723), '1:02:03');
  assert.equal(formatDuration(-1), '0:00');
});

test('wavHeader writes a valid 16-bit stereo PCM header; interleaveInt16 clamps', () => {
  const v = new DataView(wavHeader(4000, 48000, 2));
  const tag = (o) => String.fromCharCode(...[0, 1, 2, 3].map((i) => v.getUint8(o + i)));
  assert.equal(tag(0), 'RIFF');
  assert.equal(v.getUint32(4, true), 4036);
  assert.equal(tag(8), 'WAVE');
  assert.equal(tag(12), 'fmt ');
  assert.equal(v.getUint16(20, true), 1);
  assert.equal(v.getUint16(22, true), 2);
  assert.equal(v.getUint32(24, true), 48000);
  assert.equal(v.getUint32(28, true), 192000);
  assert.equal(v.getUint16(32, true), 4);
  assert.equal(v.getUint16(34, true), 16);
  assert.equal(tag(36), 'data');
  assert.equal(v.getUint32(40, true), 4000);
  const pcm = interleaveInt16(Float32Array.of(0, 1, -1, 2), Float32Array.of(0.5, -2, 0, NaN));
  assert.deepEqual([...pcm], [0, 16384, 32767, -32768, -32768, 0, 32767, 0]);
});

test('stereo chunker: fixed chunks, mono copied to both sides, silence for no input, flush emits the tail', () => {
  const out = [];
  const c = createStereoChunker({ chunkFrames: 256, emit: (l, r) => out.push([l, r]) });
  const ramp = (n, s) => Float32Array.from({ length: n }, (_, i) => s + i);
  c.process([ramp(128, 0), ramp(128, 1000)], 128);
  c.process([ramp(128, 128)], 128); // mono
  assert.equal(out.length, 1);
  assert.equal(out[0][0][0], 0);
  assert.equal(out[0][1][0], 1000);
  assert.equal(out[0][1][200], 200, 'mono block copied to the right side');
  c.process([], 128);
  assert.equal(c.flush(), true);
  assert.equal(out[1][0].length, 128);
  assert.ok(out[1][0].every((x) => x === 0));
  assert.equal(c.flush(), false, 'nothing buffered');
  assert.equal(c.frames, 384);
  assert.throws(() => createStereoChunker({}), TypeError);
});

// ---------------------------------------------------------------- cue sheet

const SETLIST = {
  elapsed: 900,
  mood: { id: 'club', label: 'Club' },
  tracks: [
    { title: 'Opening', artist: 'A', at: 0 },
    { title: 'Second', artist: 'B', at: 240, transition: 'blend' },
    { title: 'Third', artist: 'C', at: 500, transition: 'bassSwap' },
    { title: 'Fourth', artist: 'D', at: 800, transition: 'cut' },
  ],
};

test('cue tracker maps setlist time to recording time, pauses included', () => {
  const t = createCueTracker();
  // Record pressed 300 s after the first track (during "Second").
  t.observe({ setlist: { ...SETLIST, elapsed: 300 }, paused: false, recSeconds: 0 });
  t.observe({ setlist: { ...SETLIST, elapsed: 400 }, paused: false, recSeconds: 100 });
  // Paused at active 450 for 60 s of recording time.
  t.observe({ setlist: { ...SETLIST, elapsed: 450 }, paused: true, recSeconds: 150 });
  t.observe({ setlist: { ...SETLIST, elapsed: 450 }, paused: true, recSeconds: 200 });
  t.observe({ setlist: { ...SETLIST, elapsed: 450 }, paused: false, recSeconds: 210 });
  t.finish(700);
  const m = t.mapping();
  assert.equal(m.offset, -300);
  assert.deepEqual(m.pauses, [{ activeAt: 450, seconds: 60 }]);
  assert.equal(recordingTime(300, m), 0);
  assert.equal(recordingTime(440, m), 140);
  assert.equal(recordingTime(500, m), 260, 'after the pause: +60 s');

  const entries = cueEntries({ setlist: SETLIST, ...m, seconds: 700 });
  assert.deepEqual(entries.map((e) => [e.time, e.title]), [[0, 'Second'], [260, 'Third'], [560, 'Fourth']]);
  assert.equal(entries[0].transition, null, 'the first entry has no transition');
  assert.equal(entries[1].transition, 'bassSwap');
});

test('cue tracker waits for the first track before taking the offset', () => {
  const t = createCueTracker();
  t.observe({ setlist: { elapsed: 20, tracks: [] }, recSeconds: 0 }); // still loading: elapsed counts from start()
  assert.equal(t.mapping().offset, null);
  t.observe({ setlist: { elapsed: 3, tracks: [{ title: 'First', artist: 'X', at: 0 }] }, recSeconds: 25 });
  assert.equal(t.mapping().offset, 22);
  const e = cueEntries({ setlist: { elapsed: 3, tracks: [{ title: 'First', artist: 'X', at: 0 }] }, ...t.mapping(), seconds: 60 });
  assert.deepEqual(e.map((x) => x.time), [22]);
  assert.deepEqual(cueEntries({ setlist: SETLIST, offset: null, seconds: 10 }), []);
});

test('cue entries drop tracks that started after the recording stopped', () => {
  const e = cueEntries({ setlist: SETLIST, offset: 0, pauses: [], seconds: 600 });
  assert.deepEqual(e.map((x) => x.title), ['Opening', 'Second', 'Third']);
});

test('buildCueSheet renders a readable tracklist with stamps from the recording start', () => {
  const text = buildCueSheet({
    setlist: SETLIST, offset: -300, pauses: [], seconds: 3723, filename: 'SONARA Club 2026-12-04 21-05.webm',
    mood: 'Club', date: new Date(2026, 11, 4, 21, 5),
  });
  assert.match(text, /^SONARA - recorded mix\n/);
  assert.match(text, /Mood: Club/);
  assert.match(text, /Recorded: 2026-12-04 21:05/);
  assert.match(text, /File: SONARA Club 2026-12-04 21-05\.webm/);
  assert.match(text, /Length: 1:02:03/);
  assert.match(text, /Tracks: 3/);
  assert.match(text, /\n00:00 {2}B - Second\n/);
  assert.match(text, /\n03:20 {2}C - Third {2}\[Bass swap\]\n/);
  assert.match(text, /\n08:20 {2}D - Fourth {2}\[Cut\]\n/);
  assert.match(text, /Times are from the start of the recording/);
  const empty = buildCueSheet({ setlist: { tracks: [] }, offset: null, seconds: 5, mood: '', date: new Date(0) });
  assert.match(empty, /no tracks were logged/);
});

// ---------------------------------------------------------------- recorder

test('MediaRecorder path: WebM/Opus from the master stream, size grows, stop builds the Blob and releases the tap', async () => {
  FakeMediaRecorder.instances = [];
  const engine = fakeEngine();
  const c = clock();
  const timers = fakeTimers();
  const r = createMixRecorder({ engine, MediaRecorderImpl: FakeMediaRecorder, now: c.now, timers });
  assert.equal(r.status().state, 'idle');
  const started = await r.start();
  assert.deepEqual(started, { format: 'webm', mimeType: 'audio/webm;codecs=opus' });
  const mr = FakeMediaRecorder.instances[0];
  assert.deepEqual(mr.stream, { id: 'master' });
  assert.equal(mr.opts.mimeType, 'audio/webm;codecs=opus');
  assert.ok(mr.opts.audioBitsPerSecond >= 128000);
  assert.equal(mr.timeslice, 1000);
  await assert.rejects(r.start(), { code: 'BUSY' });

  mr.emit(1000);
  mr.emit(500);
  mr.emit(0);
  c.advance(65);
  assert.deepEqual({ ...r.status(), maxSeconds: undefined }, { state: 'recording', format: 'webm', seconds: 65, bytes: 1500, maxSeconds: undefined });

  const p = r.stop();
  assert.equal(r.stop(), p, 'second stop returns the same promise');
  assert.equal(r.status().state, 'stopping');
  const res = await p;
  assert.equal(res.blob.size, 1510);
  assert.equal(res.blob.type, 'audio/webm;codecs=opus');
  assert.equal(res.ext, 'webm');
  assert.equal(res.seconds, 65);
  assert.equal(res.bytes, 1510);
  assert.equal(res.reason, 'user');
  assert.equal(engine.released, 1);
  assert.equal(r.status().state, 'idle');
  assert.equal(timers.pending.size, 0, 'limit and stop-wait timers cleared');
  await assert.rejects(r.stop(), { code: 'NOT_RECORDING' });
});

test('auto-stop at 3 hours by default (timer) and via checkLimit', async () => {
  const engine = fakeEngine();
  const c = clock();
  const timers = fakeTimers();
  const auto = [];
  const r = createMixRecorder({ engine, MediaRecorderImpl: FakeMediaRecorder, now: c.now, timers, onAutoStop: (p, why) => auto.push([p, why]) });
  await r.start();
  assert.equal(r.status().maxSeconds, MAX_MIX_SECONDS);
  assert.ok([...timers.pending.values()].some((t) => t.ms === MAX_MIX_SECONDS * 1000));
  c.advance(MAX_MIX_SECONDS);
  timers.fire(MAX_MIX_SECONDS * 1000);
  assert.equal(auto.length, 1);
  assert.equal(auto[0][1], 'limit');
  const res = await auto[0][0];
  assert.equal(res.reason, 'limit');

  // checkLimit catches a throttled timer
  const r2 = createMixRecorder({ engine, MediaRecorderImpl: FakeMediaRecorder, now: c.now, timers: fakeTimers(), maxSeconds: 10, onAutoStop: (p, why) => auto.push([p, why]) });
  await r2.start();
  c.advance(5);
  r2.checkLimit();
  assert.equal(auto.length, 1);
  c.advance(6);
  r2.checkLimit();
  assert.equal(auto.length, 2);
  assert.equal((await auto[1][0]).reason, 'limit');
});

test('a MediaRecorder error stops and keeps what was recorded', async () => {
  const engine = fakeEngine();
  const auto = [];
  const r = createMixRecorder({ engine, MediaRecorderImpl: FakeMediaRecorder, now: clock().now, timers: fakeTimers(), onAutoStop: (p, why) => auto.push([p, why]) });
  FakeMediaRecorder.instances = [];
  await r.start();
  const mr = FakeMediaRecorder.instances[0];
  mr.emit(42);
  mr.onerror({ error: new Error('encoder died') });
  const res = await auto[0][0];
  assert.equal(res.reason, 'error');
  assert.equal(res.error.message, 'encoder died');
  assert.equal(res.blob.size, 52);
});

test('WAV fallback without MediaRecorder: stereo 16-bit PCM from the master tap', async () => {
  const engine = fakeEngine({ sampleRate: 8000 });
  const c = clock();
  const r = createMixRecorder({ engine, MediaRecorderImpl: undefined, now: c.now, timers: fakeTimers() });
  const started = await r.start();
  assert.deepEqual(started, { format: 'wav', mimeType: 'audio/wav' });
  engine.pcmCallback(new Float32Array(4000).fill(0.5), new Float32Array(4000).fill(-0.5));
  engine.pcmCallback(new Float32Array(4000), new Float32Array(4000));
  assert.equal(r.status().bytes, WAV_HEADER_BYTES + 8000 * 4);
  c.advance(1);
  const res = await r.stop();
  assert.equal(engine.closed, 1);
  assert.equal(res.ext, 'wav');
  assert.equal(res.blob.type, 'audio/wav');
  assert.equal(res.blob.size, WAV_HEADER_BYTES + 8000 * 4);
  assert.equal(res.seconds, 1, 'from the frame count');
  const buf = new DataView(await res.blob.arrayBuffer());
  assert.equal(buf.getUint32(40, true), 32000);
  assert.equal(buf.getInt16(44, true), 16384);
  assert.equal(buf.getInt16(46, true), -16384);
  // chunks after stop are ignored
  engine.pcmCallback(new Float32Array(10), new Float32Array(10));
});

test('falls back to WAV when the MediaRecorder constructor throws; UNSUPPORTED when nothing works', async () => {
  class Broken { static isTypeSupported() { return true; } constructor() { throw new Error('NotSupportedError'); } }
  const engine = fakeEngine();
  const r = createMixRecorder({ engine, MediaRecorderImpl: Broken, now: clock().now, timers: fakeTimers() });
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal((await r.start()).format, 'wav');
  } finally { console.warn = origWarn; }
  assert.equal(engine.released, 1, 'the stream tap is released when MediaRecorder fails');
  await r.stop();

  const none = createMixRecorder({ engine: {}, MediaRecorderImpl: undefined, now: clock().now, timers: fakeTimers() });
  await assert.rejects(none.start(), { code: 'UNSUPPORTED' });
  assert.equal(none.status().state, 'idle');
  assert.throws(() => createMixRecorder({}), TypeError);
});

test('WAV: the worklet tail sent during close() is kept (header, seconds and file include it)', async () => {
  const engine = fakeEngine({ sampleRate: 8000 });
  let cb = null;
  engine.openMasterPcmTap = async (fn) => {
    cb = fn;
    return { path: 'worklet', sampleRate: 8000, close: async () => { await Promise.resolve(); fn(new Float32Array(1000).fill(0.25), new Float32Array(1000)); } };
  };
  const r = createMixRecorder({ engine, MediaRecorderImpl: undefined, now: clock().now, timers: fakeTimers() });
  await r.start();
  cb(new Float32Array(4096), new Float32Array(4096));
  const res = await r.stop();
  assert.equal(res.blob.size, WAV_HEADER_BYTES + 5096 * 4);
  const buf = new DataView(await res.blob.arrayBuffer());
  assert.equal(buf.getUint32(40, true), 5096 * 4);
  assert.equal(res.seconds, 5096 / 8000);
  cb(new Float32Array(50), new Float32Array(50)); // after close() resolved: ignored
  assert.equal(r.status().bytes, 0);
});

test('WAV: stays idle (not stoppable, not "recording") until the tap is open, and keeps early chunks', async () => {
  const engine = fakeEngine({ sampleRate: 8000 });
  let release = null;
  let cb = null;
  engine.openMasterPcmTap = (fn) => {
    cb = fn;
    return new Promise((resolve) => { release = () => resolve({ path: 'worklet', sampleRate: 8000, close: async () => {} }); });
  };
  const r = createMixRecorder({ engine, MediaRecorderImpl: undefined, now: clock().now, timers: fakeTimers() });
  const starting = r.start();
  await Promise.resolve();
  assert.equal(r.status().state, 'idle');
  await assert.rejects(r.stop('set-ended'), { code: 'NOT_RECORDING' });
  await assert.rejects(r.start(), { code: 'BUSY' });
  cb(new Float32Array(100), new Float32Array(100));
  release();
  await starting;
  assert.equal(r.status().state, 'recording');
  const res = await r.stop();
  assert.equal(res.blob.size, WAV_HEADER_BYTES + 100 * 4);
});
