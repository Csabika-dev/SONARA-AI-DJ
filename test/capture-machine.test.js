import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createDeckMachine, shapeState, reportKey, reportDue, PLAYER } = require('../extension/lib/deckMachine.js');

const VID = 'dQw4w9WgXcQ';
const OTHER = 'aaaaaaaaaaa';

/** Observation builder: a playing deck on VID by default. */
function obs(over = {}) {
  return {
    now: 0,
    videoId: VID,
    title: 'Song',
    artist: 'Artist',
    playerState: PLAYER.PLAYING,
    position: 1,
    duration: 200,
    paused: false,
    ad: false,
    error: null,
    errorVideoId: null,
    rate: 1,
    preservesPitch: true,
    readyState: 4,
    muted: false,
    volume: 100,
    ...over,
  };
}

const types = (actions) => actions.map((a) => a.type);
const events = (actions) => actions.filter((a) => a.type === 'event').map((a) => a.code);

function loaded(m, { startSeconds = 0 } = {}) {
  m.load({ videoId: VID, startSeconds, timeoutMs: 20000 }, 0);
  const out = m.observe(obs({ now: 100, position: startSeconds + 0.2 }));
  assert.ok(types(out).includes('resolveLoad'));
  return m;
}

test('load: issues loadVideo and resolves only when the requested video plays near the start', () => {
  const m = createDeckMachine();
  assert.deepEqual(m.load({ videoId: VID, startSeconds: 30, timeoutMs: 20000 }, 0), [{ type: 'loadVideo', videoId: VID, startSeconds: 30 }]);
  assert.equal(m.loading, true);
  // the previous video is still reported: keep waiting
  assert.deepEqual(m.observe(obs({ now: 100, videoId: OTHER, position: 150 })), []);
  // right video, still buffering
  assert.deepEqual(m.observe(obs({ now: 200, playerState: PLAYER.BUFFERING, paused: false, readyState: 1, position: 30 })), []);
  const out = m.observe(obs({ now: 300, position: 30.1 }));
  assert.deepEqual(types(out), ['applyRate', 'resolveLoad'], 'rate re-applied before resolving');
  assert.equal(m.loading, false);
});

test('load with autoplay=false pauses once the video is really playing', () => {
  const m = createDeckMachine();
  m.load({ videoId: VID, autoplay: false }, 0);
  const out = m.observe(obs({ now: 100 }));
  assert.deepEqual(types(out), ['applyRate', 'pauseVideo', 'resolveLoad']);
  assert.equal(m.snapshot().wantPlaying, false);
  // paused afterwards: no auto-resume
  assert.deepEqual(m.observe(obs({ now: 5000, paused: true, playerState: PLAYER.PAUSED })), []);
});

test('load: seeks once when YouTube starts somewhere else, then accepts', () => {
  const m = createDeckMachine();
  m.load({ videoId: VID, startSeconds: 0 }, 0);
  assert.deepEqual(m.observe(obs({ now: 100, position: 95 })), [{ type: 'seek', seconds: 0 }]);
  assert.deepEqual(m.observe(obs({ now: 200, position: 95.1 })), [], 'waits for the seek to settle');
  assert.ok(types(m.observe(obs({ now: 300, position: 0.1 }))).includes('resolveLoad'));
});

test('load: an ad extends the deadline (bounded), and is reported', () => {
  const m = createDeckMachine();
  m.load({ videoId: VID, timeoutMs: 5000 }, 0);
  const a = m.observe(obs({ now: 1000, ad: true, videoId: 'adadadadada' }));
  assert.deepEqual(events(a), ['ad_started']);
  assert.equal(m.snapshot().loading.deadline, 16000);
  // ad keeps going: deadline follows but never past timeout + adExtraMaxMs
  m.observe(obs({ now: 100000, ad: true }));
  assert.equal(m.snapshot().loading.deadline, 115000);
  m.observe(obs({ now: 124000, ad: true }));
  assert.equal(m.snapshot().loading.deadline, 125000);
  const end = m.observe(obs({ now: 125000, ad: true }));
  assert.deepEqual(types(end), ['rejectLoad', 'event']);
  assert.equal(end[0].code, 'LOAD_TIMEOUT');
});

test('load: after the ad, the content video resolves the load', () => {
  const m = createDeckMachine();
  m.load({ videoId: VID }, 0);
  m.observe(obs({ now: 100, ad: true }));
  const out = m.observe(obs({ now: 9000, ad: false, position: 0.3 }));
  assert.deepEqual(events(out), ['ad_ended']);
  assert.ok(types(out).includes('resolveLoad'));
});

test('load: unavailable video rejects with UNAVAILABLE (only for our video id)', () => {
  const m = createDeckMachine();
  m.load({ videoId: VID }, 0);
  // an error about some other video (stale player response) is ignored
  assert.deepEqual(m.observe(obs({ now: 50, videoId: OTHER, error: 'ERROR: old', errorVideoId: OTHER })), []);
  const out = m.observe(obs({ now: 100, paused: true, playerState: PLAYER.UNSTARTED, error: 'UNPLAYABLE: Video unavailable', errorVideoId: VID }));
  assert.deepEqual(types(out), ['rejectLoad', 'event']);
  assert.equal(out[0].code, 'UNAVAILABLE');
  assert.match(out[0].message, /Video unavailable/);
  assert.equal(out[1].fatal, true);
  assert.equal(m.loading, false);
});

test('load: times out when the video never starts; nudges play while it sits paused', () => {
  const m = createDeckMachine();
  m.load({ videoId: VID, timeoutMs: 6000 }, 0);
  const paused = (now) => obs({ now, paused: true, playerState: PLAYER.PAUSED, position: 0 });
  assert.deepEqual(m.observe(paused(1000)), []);
  assert.deepEqual(types(m.observe(paused(2100))), ['playVideo']);
  assert.deepEqual(m.observe(paused(3000)), []);
  const out = m.observe(paused(6000));
  assert.equal(out.find((a) => a.type === 'rejectLoad').code, 'LOAD_TIMEOUT');
  assert.deepEqual(events(out), ['load_timeout']);
});

test('autoplay blocked: rejects the load and reports it', () => {
  const m = createDeckMachine();
  m.load({ videoId: VID }, 0);
  const out = m.autoplayBlocked();
  assert.equal(out[0].type, 'rejectLoad');
  assert.equal(out[0].code, 'AUTOPLAY_BLOCKED');
  assert.deepEqual(events(out), ['autoplay_blocked']);
});

test('end of track: pauses just before the end so YouTube Music never advances its queue', () => {
  const m = loaded(createDeckMachine());
  assert.deepEqual(m.observe(obs({ now: 1000, position: 199.5 })), []);
  assert.deepEqual(m.observe(obs({ now: 1100, position: 199.8 })), [{ type: 'pauseVideo' }]);
  assert.equal(m.snapshot().ended, true);
  // if it keeps playing, pause again; no auto-resume while ended
  assert.deepEqual(m.observe(obs({ now: 1200, position: 199.9 })), [{ type: 'pauseVideo' }]);
  assert.deepEqual(m.observe(obs({ now: 5000, position: 199.9, paused: true, playerState: PLAYER.PAUSED })), []);
  // ENDED state also counts
  const m2 = loaded(createDeckMachine());
  assert.equal(m2.observe(obs({ now: 500, playerState: PLAYER.ENDED, paused: true, position: 0 })).length, 0);
  assert.equal(m2.snapshot().ended, true);
  // play() after the end clears it
  m2.play();
  assert.equal(m2.snapshot().ended, false);
});

test('unexpected video (queue autoplay / user click): pause and report once', () => {
  const m = loaded(createDeckMachine());
  const out = m.observe(obs({ now: 1000, videoId: OTHER }));
  assert.deepEqual(types(out), ['event', 'pauseVideo']);
  assert.deepEqual(events(out), ['unexpected_video']);
  assert.deepEqual(m.observe(obs({ now: 1100, videoId: OTHER, paused: true })), [], 'reported only once');
  assert.equal(m.snapshot().ended, true);
});

test('ads during playback: reported, and no rate fights or end checks while the ad shows', () => {
  const m = loaded(createDeckMachine());
  m.setRate(1.04);
  const a = m.observe(obs({ now: 1000, ad: true, rate: 1, position: 15, duration: 15 }));
  assert.deepEqual(a, [{ type: 'event', code: 'ad_started', message: 'An ad is playing in this deck', fatal: false }]);
  assert.equal(m.snapshot().ended, false);
  const b = m.observe(obs({ now: 2000, ad: false, rate: 1 }));
  assert.deepEqual(events(b), ['ad_ended']);
  assert.ok(types(b).includes('applyRate'), 'rate restored after the ad');
});

test('rate: re-applied when YouTube resets it, with a loop guard', () => {
  const m = loaded(createDeckMachine({ maxRateFixes: 3, rateWindowMs: 2000 }));
  assert.deepEqual(m.setRate(2, false), [{ type: 'applyRate', rate: 2, preservesPitch: false }]);
  assert.deepEqual(m.observe(obs({ now: 1000, rate: 2, preservesPitch: false })), []);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(m.observe(obs({ now: 1100 + i, rate: 1, preservesPitch: false })), [{ type: 'applyRate', rate: 2, preservesPitch: false }]);
  }
  assert.deepEqual(events(m.observe(obs({ now: 1200, rate: 1, preservesPitch: false }))), ['rate_reset']);
  assert.deepEqual(m.observe(obs({ now: 1300, rate: 1, preservesPitch: false })), [], 'reported once');
  // window passes: tries again
  assert.deepEqual(types(m.observe(obs({ now: 4000, rate: 1, preservesPitch: false }))), ['applyRate']);
  // preservesPitch drift alone also triggers a fix
  const m2 = loaded(createDeckMachine());
  m2.setRate(1.02, true);
  assert.deepEqual(types(m2.observe(obs({ now: 1000, rate: 1.02, preservesPitch: false }))), ['applyRate']);
});

test('resume guard: an unexpected pause is resumed a few times, then reported', () => {
  const m = loaded(createDeckMachine({ resumeAfterMs: 1000, maxResumes: 2 }));
  const p = (now) => obs({ now, paused: true, playerState: PLAYER.PAUSED, position: 50 });
  assert.deepEqual(m.observe(p(1000)), []);
  assert.deepEqual(m.observe(p(2000)), [{ type: 'playVideo' }]);
  assert.deepEqual(m.observe(p(2500)), []);
  assert.deepEqual(m.observe(p(3000)), [{ type: 'playVideo' }]);
  assert.deepEqual(events(m.observe(p(4000))), ['paused_externally']);
  assert.equal(m.snapshot().wantPlaying, false);
  assert.deepEqual(m.observe(p(9000)), []);
  // buffering is not a pause
  const m2 = loaded(createDeckMachine({ resumeAfterMs: 1000 }));
  assert.deepEqual(m2.observe(obs({ now: 5000, paused: true, playerState: PLAYER.BUFFERING })), []);
  // an explicit pause is respected
  const m3 = loaded(createDeckMachine({ resumeAfterMs: 1000 }));
  assert.deepEqual(m3.pause(), [{ type: 'pauseVideo' }]);
  assert.deepEqual(m3.observe(p(10000)), []);
});

test('playback error after load is reported once', () => {
  const m = loaded(createDeckMachine());
  const out = m.observe(obs({ now: 1000, error: 'ERROR: network', paused: true, playerState: PLAYER.PAUSED }));
  assert.deepEqual(events(out), ['playback_error']);
  assert.deepEqual(m.observe(obs({ now: 1100, error: 'ERROR: network', paused: true, playerState: PLAYER.PAUSED })), []);
});

test('mute: maps to player mute/unmute', () => {
  const m = createDeckMachine();
  assert.deepEqual(m.setMuted(true), [{ type: 'mute' }]);
  assert.equal(m.snapshot().muted, true);
  assert.deepEqual(m.setMuted(false), [{ type: 'unmute' }]);
});

test('shapeState: report shape, rounding and junk values', () => {
  const m = loaded(createDeckMachine());
  const st = shapeState('A', obs({ now: 1234, position: 12.34567, duration: 200.0004, rate: 1.0412345 }), m.snapshot(), 7);
  assert.deepEqual(st, {
    type: 'deckState',
    deck: 'A',
    videoId: VID,
    title: 'Song',
    artist: 'Artist',
    position: 12.346,
    duration: 200,
    playing: true,
    buffering: false,
    ad: false,
    ended: false,
    loading: false,
    rate: 1.0412,
    preservesPitch: true,
    muted: false,
    volume: 100,
    at: 1234,
    seq: 7,
  });
  for (const k of ['deck', 'videoId', 'position', 'duration', 'playing', 'ad', 'rate']) assert.ok(k in st, `contract field ${k}`);
  const junk = shapeState('B', obs({ position: NaN, duration: Infinity, rate: undefined, volume: 250 }), createDeckMachine().snapshot());
  assert.equal(junk.position, 0);
  assert.equal(junk.duration, 0);
  assert.equal(junk.rate, 1);
  assert.equal(junk.volume, 100);
});

test('shapeState: during an ad, report the track (not the ad) position and id', () => {
  const m = loaded(createDeckMachine());
  m.observe(obs({ now: 500, position: 42, duration: 180 }));
  m.observe(obs({ now: 600, ad: true, videoId: 'adadadadada', position: 3, duration: 15 }));
  const st = shapeState('A', obs({ now: 600, ad: true, videoId: 'adadadadada', position: 3, duration: 15 }), m.snapshot());
  assert.equal(st.videoId, VID);
  assert.equal(st.position, 42);
  assert.equal(st.duration, 180);
  assert.equal(st.playing, false, 'track position does not advance during an ad');
  assert.equal(st.ad, true);
});

test('report pacing: immediate on state changes, otherwise every ~100 ms', () => {
  const m = loaded(createDeckMachine());
  const a = shapeState('A', obs({ now: 0 }), m.snapshot());
  const b = shapeState('A', obs({ now: 30, position: 1.03 }), m.snapshot());
  const c = shapeState('A', obs({ now: 30, paused: true, playerState: PLAYER.PAUSED }), m.snapshot());
  assert.equal(reportKey(a), reportKey(b));
  assert.equal(reportDue(reportKey(a), reportKey(b), 0, 30), false);
  assert.equal(reportDue(reportKey(a), reportKey(b), 0, 100), true);
  assert.equal(reportDue(reportKey(a), reportKey(c), 0, 30), true);
});
