// "Record this mix": the Live view button's logic (createRecordFlow), DOM-free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRecordFlow } from '../web/ui/recordButton.js';
import { YOUTUBE_RECORD_REASON } from '../src/audio/mixRecorder.js';

class FakeMediaRecorder {
  static instances = [];
  static isTypeSupported(t) { return t === 'audio/webm;codecs=opus'; }
  constructor(stream, opts) { this.stream = stream; this.opts = opts; this.state = 'inactive'; this.mimeType = opts.mimeType; FakeMediaRecorder.instances.push(this); }
  start() { this.state = 'recording'; }
  emit(size) { this.ondataavailable?.({ data: new Blob([new Uint8Array(size)]) }); }
  stop() { this.state = 'inactive'; queueMicrotask(() => { this.emit(1); this.onstop?.(); }); }
}

function fakeEngine() {
  return { released: 0, masterRecordStream() { return { stream: {}, release: () => { this.released += 1; } }; } };
}

function setup({ provider = 'local', engine = fakeEngine() } = {}) {
  const c = { t: Date.UTC(2026, 11, 4, 20, 0) };
  const downloads = [];
  const notes = [];
  let setlist = { elapsed: 0, tracks: [] };
  const controller = { session: { getSetlist: () => setlist } };
  const timers = { setTimeout: () => 0, clearTimeout: () => {} };
  const flow = createRecordFlow({
    controller, getEngine: () => engine, MediaRecorderImpl: FakeMediaRecorder, now: () => c.t, timers,
    download: (blob, name) => downloads.push({ blob, name }), notify: (m, o) => notes.push({ m, error: !!o?.error }),
  });
  const state = (over = {}) => ({ running: true, paused: false, provider, mood: { id: 'club', label: 'Club' }, ...over });
  return {
    flow, downloads, notes, engine, state,
    advance(s) { c.t += s * 1000; },
    setSetlist(s) { setlist = s; },
  };
}

test('plain YouTube: disabled with a clear, permanent reason; Start does nothing', async () => {
  const t = setup({ provider: 'youtube' });
  t.flow.update(t.state());
  const v = t.flow.view();
  assert.equal(v.disabled, true);
  assert.equal(v.permanent, true);
  assert.equal(v.reason, YOUTUBE_RECORD_REASON);
  assert.equal(await t.flow.start(), false);
  assert.equal(t.notes.at(-1).error, true);
  assert.equal(FakeMediaRecorder.instances.length, 0);
});

test('not running: disabled, but not a permanent reason; capture mode can record', () => {
  const t = setup({ provider: 'youtube-capture' });
  t.flow.update(t.state({ running: false }));
  assert.equal(t.flow.view().disabled, true);
  assert.equal(t.flow.view().permanent, false);
  t.flow.update(t.state());
  assert.equal(t.flow.view().disabled, false);
  assert.equal(t.flow.view().label, 'Record');
});

test('record → elapsed/size display → stop downloads the WebM and a cue sheet with times from the recording start', async () => {
  const t = setup();
  t.setSetlist({ elapsed: 100, tracks: [{ title: 'Opener', artist: 'A', at: 0 }] });
  t.flow.update(t.state());
  assert.equal(await t.flow.toggle(), true);
  assert.equal(t.flow.recording(), true);
  assert.match(t.notes.at(-1).m, /Recording the mix/);
  const mr = FakeMediaRecorder.instances.at(-1);
  mr.emit(2 * 1024 * 1024);
  t.advance(125);
  t.setSetlist({ elapsed: 225, tracks: [{ title: 'Opener', artist: 'A', at: 0 }, { title: 'Next One', artist: 'B', at: 160, transition: 'blend' }] });
  t.flow.update(t.state());
  const v = t.flow.view();
  assert.equal(v.recording, true);
  assert.equal(v.label, 'Stop recording');
  assert.equal(v.status, '2:05 · 2.0 MB');

  const res = await t.flow.toggle();
  assert.equal(t.flow.recording(), false);
  assert.equal(t.downloads.length, 1, 'only the audio downloads on its own');
  assert.match(t.flow.view().cueSheet, /\.txt$/);
  assert.equal(t.flow.saveCueSheet(), true, 'the cue sheet waits for a click');
  assert.equal(t.downloads.length, 2);
  const [audio, cue] = t.downloads;
  assert.match(audio.name, /^SONARA Club \d{4}-\d\d-\d\d \d\d-\d\d\.webm$/);
  assert.equal(audio.blob.type, 'audio/webm;codecs=opus');
  assert.equal(cue.name, audio.name.replace(/\.webm$/, '.txt'));
  const text = await cue.blob.text();
  assert.match(text, /\n00:00 {2}A - Opener\n/);
  assert.match(text, /\n01:00 {2}B - Next One/);
  assert.match(text, /Length: 2:05/);
  assert.equal(res.cueSheet, text);
  assert.equal(t.engine.released, 1);
  assert.match(t.notes.at(-1).m, /^Saved SONARA Club .*\.webm \(2\.0 MB\)\. Press "Save tracklist" for its cue sheet\.$/);
  assert.equal(t.flow.view().label, 'Record');
  // a new recording withdraws the old offer
  await t.flow.start();
  assert.equal(t.flow.view().cueSheet, null);
  assert.equal(t.flow.saveCueSheet(), false);
  await t.flow.stop();
});

test('the recording stops and is saved when the set ends', async () => {
  const t = setup();
  t.setSetlist({ elapsed: 5, tracks: [{ title: 'Only', artist: 'Z', at: 0 }] });
  t.flow.update(t.state());
  await t.flow.start();
  t.advance(30);
  t.flow.update(t.state({ running: false }));
  assert.equal(t.flow.view().saving, true);
  assert.equal(t.flow.view().label, 'Saving…');
  await t.flow.stop();
  // wait for the save started by update()
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(t.downloads.length, 1);
  assert.match(t.notes.at(-1).m, /The set ended/);
  assert.equal(t.flow.saveCueSheet(), true);
  assert.equal(t.downloads.length, 2);
});

test('the 3-hour safety stop saves the file (checkLimit on update)', async () => {
  const t = setup();
  t.flow.update(t.state());
  await t.flow.start();
  t.advance(3 * 3600);
  t.flow.update(t.state());
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(t.downloads.length, 1);
  assert.match(t.notes.at(-1).m, /3-hour limit/);
  t.flow.saveCueSheet();
  assert.equal(t.downloads.length, 2);
  assert.match(await t.downloads[1].blob.text(), /no tracks were logged/);
});

test('WAV: the set ending while the worklet loads closes the tap instead of orphaning the recorder', async () => {
  let release = null;
  const engine = {
    closed: 0,
    openMasterPcmTap() {
      return new Promise((resolve) => { release = () => resolve({ sampleRate: 8000, close: async () => { engine.closed += 1; } }); });
    },
  };
  const c = { t: Date.UTC(2026, 11, 4, 20, 0) };
  const downloads = [];
  const notes = [];
  const pending = [];
  const timers = { setTimeout: (fn, ms) => { pending.push(ms); return pending.length; }, clearTimeout: (id) => { pending[id - 1] = null; } };
  const flow = createRecordFlow({
    controller: { session: { getSetlist: () => null } }, getEngine: () => engine, MediaRecorderImpl: undefined,
    now: () => c.t, timers, download: (b, n) => downloads.push(n), notify: (m, o) => notes.push({ m, error: !!o?.error }),
  });
  flow.update({ running: true, provider: 'local', mood: { label: 'Club' } });
  const starting = flow.start();
  await Promise.resolve();
  flow.update({ running: false, provider: 'local', mood: { label: 'Club' } });
  assert.equal(notes.some((n) => n.error), false, 'no "Not recording" error');
  release();
  assert.equal(await starting, false);
  assert.equal(engine.closed, 1, 'the master PCM tap was closed');
  assert.equal(pending.filter((x) => x !== null).length, 0, 'no 3-hour timer left behind');
  assert.equal(flow.recording(), false);
  assert.equal(downloads.length, 0);
  assert.match(notes.at(-1).m, /set ended before the recording started/);
});

test('a failing start is reported and leaves the button usable', async () => {
  const t = setup({ engine: { masterRecordStream() { throw Object.assign(new Error('no tap'), { code: 'UNSUPPORTED' }); } } });
  t.flow.update(t.state());
  assert.equal(await t.flow.start(), false);
  assert.match(t.notes.at(-1).m, /Couldn't start recording: no tap/);
  assert.equal(t.flow.recording(), false);
  assert.equal(t.flow.view().disabled, false);
});
