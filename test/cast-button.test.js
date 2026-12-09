// The desktop Cast button's flow with a fake Google Cast SDK: device picked → stream started on the server → encoder
// running → media loaded as a LIVE audio/webm stream → this computer's speakers muted; and every way back.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CAST_MIME } from '../src/cast/castEncoder.js';
import { buildLoadRequest, createCastFlow } from '../web/ui/castButton.js';

class FakeRecorder {
  static isTypeSupported(t) { return t === CAST_MIME; }
  constructor(stream) { this.stream = stream; this.state = 'inactive'; FakeRecorder.last = this; }
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; }
}

function fakeChrome() {
  class MediaInfo { constructor(url, type) { this.contentId = url; this.contentType = type; } }
  class MusicTrackMediaMetadata {}
  class LoadRequest { constructor(media) { this.media = media; } }
  return {
    cast: {
      AutoJoinPolicy: { ORIGIN_SCOPED: 'origin_scoped' },
      media: { DEFAULT_MEDIA_RECEIVER_APP_ID: 'CC1AD845', StreamType: { LIVE: 'LIVE' }, MediaInfo, MusicTrackMediaMetadata, LoadRequest },
    },
  };
}

function setup({ requestSession, provider = 'local' } = {}) {
  const calls = [];
  const notes = [];
  const listeners = [];
  const loaded = [];
  const session = {
    loadMedia: async (r) => { loaded.push(r); },
    getCastDevice: () => ({ friendlyName: 'Living Room TV' }),
  };
  let current = null;
  const context = {
    setOptions: (o) => calls.push(['options', o]),
    addEventListener: (type, fn) => listeners.push([type, fn]),
    requestSession: requestSession || (async () => { current = session; }),
    getCurrentSession: () => current,
    endCurrentSession: (stopApp) => { calls.push(['end', stopApp]); current = null; },
  };
  const sdk = {
    chrome: fakeChrome(),
    cast: {
      framework: {
        CastContext: { getInstance: () => context },
        CastContextEventType: { SESSION_STATE_CHANGED: 'sessionstatechanged' },
        SessionState: { SESSION_ENDED: 'SESSION_ENDED' },
      },
    },
  };
  const engine = {
    muted: false, released: 0,
    masterRecordStream: () => ({ stream: 'MIX', release: () => { engine.released += 1; } }),
    setLocalMute: (on) => { engine.muted = on; },
  };
  const api = {
    post: async (p) => { calls.push(['post', p]); return p === '/api/cast/start' ? { url: 'http://192.168.1.5:4870/api/cast/live.webm?t=abc' } : { ok: true }; },
    raw: async (p, o) => { calls.push(['raw', p, o.body.length]); return { text: async () => '' }; },
  };
  const flow = createCastFlow({
    api, getEngine: () => engine, loadSdk: async () => sdk, MediaRecorderImpl: FakeRecorder,
    notify: (m, o) => notes.push([m, !!o?.error]),
  });
  flow.update({ running: true, provider, mood: { label: 'Sunset' } });
  return { flow, calls, notes, listeners, loaded, engine, context };
}

test('cast: Chromecast plays the live stream, this computer goes quiet, chunks upload in order', async () => {
  const t = setup();
  assert.equal(await t.flow.toggle(), true);
  assert.equal(t.flow.casting(), true);
  assert.deepEqual(t.calls[0], ['options', { receiverApplicationId: 'CC1AD845', autoJoinPolicy: 'origin_scoped' }]);
  assert.ok(t.calls.some((c) => c[0] === 'post' && c[1] === '/api/cast/start'));
  const req = t.loaded[0];
  assert.equal(req.media.contentId, 'http://192.168.1.5:4870/api/cast/live.webm?t=abc');
  assert.equal(req.media.contentType, 'audio/webm');
  assert.equal(req.media.streamType, 'LIVE');
  assert.equal(req.media.metadata.title, 'SONARA');
  assert.equal(req.media.metadata.artist, 'Sunset');
  assert.equal(req.autoplay, true);
  assert.equal(t.engine.muted, true, 'local speakers muted while casting');
  assert.equal(FakeRecorder.last.stream, 'MIX');
  FakeRecorder.last.ondataavailable({ data: { size: 3, arrayBuffer: async () => new ArrayBuffer(3) } });
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(t.calls.some((c) => c[0] === 'raw' && c[1] === '/api/cast/chunk' && c[2] === 3));
  assert.equal(t.flow.view().device, 'Living Room TV');

  assert.equal(await t.flow.toggle(), true, 'second press stops');
  assert.equal(t.flow.casting(), false);
  assert.equal(t.engine.muted, false, 'the speakers come back');
  assert.equal(t.engine.released, 1);
  assert.ok(t.calls.some((c) => c[0] === 'post' && c[1] === '/api/cast/stop'));
  assert.ok(t.calls.some((c) => c[0] === 'end' && c[1] === true));
});

test('closing Chrome\'s device dialog is not an error and changes nothing', async () => {
  const t = setup({ requestSession: async () => { throw 'cancel'; } }); // the SDK rejects with the error code string
  assert.equal(await t.flow.start(), false);
  assert.equal(t.flow.view().phase, 'idle');
  assert.deepEqual(t.notes, []);
  assert.equal(t.engine.muted, false);
  assert.ok(!t.calls.some((c) => c[1] === '/api/cast/start'));
});

test('the device ending the session brings the speakers back without ending it again', async () => {
  const t = setup();
  await t.flow.start();
  const [, onState] = t.listeners.find(([type]) => type === 'sessionstatechanged');
  onState({ sessionState: 'SESSION_ENDED' });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(t.flow.casting(), false);
  assert.equal(t.engine.muted, false);
  assert.ok(!t.calls.some((c) => c[0] === 'end'));
  assert.equal(t.notes.at(-1)[1], false);
});

test('the set ending stops the cast', async () => {
  const t = setup();
  await t.flow.start();
  t.flow.update({ running: false, provider: 'local' });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(t.flow.casting(), false);
  assert.equal(t.engine.muted, false);
});

test('YouTube (simple) and a stopped set are refused with a reason; no SDK is loaded', async () => {
  const yt = setup({ provider: 'youtube' });
  assert.equal(yt.flow.view().disabled, true);
  assert.equal(yt.flow.view().permanent, true);
  assert.equal(await yt.flow.start(), false);
  assert.equal(yt.notes[0][1], true);
  assert.equal(yt.calls.length, 0);
  const idle = setup();
  idle.flow.update({ running: false, provider: 'local' });
  assert.equal(idle.flow.view().disabled, true);
  assert.equal(idle.flow.view().permanent, false);
});

test('a failed load tears everything down and says why', async () => {
  const t = setup();
  t.context.requestSession = async () => {};
  assert.equal(await t.flow.start(), false, 'no session after the dialog');
  assert.equal(t.notes.at(-1)[1], true);
  assert.equal(t.engine.muted, false);
  assert.equal(t.flow.view().phase, 'idle');
});

test('buildLoadRequest leaves out an empty subtitle', () => {
  const r = buildLoadRequest(fakeChrome(), { url: 'u', title: 'SONARA', subtitle: '' });
  assert.equal(r.media.metadata.artist, undefined);
});
