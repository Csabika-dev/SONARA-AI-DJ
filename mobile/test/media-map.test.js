// Run: node --test mobile/test/
// Pure mapping between SONARA's DJ state and the phone media session (src/mediaMap.js).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  MEDIA_VOLUME_STEPS,
  VOLUME_HOLD_MS,
  DEFAULT_MEDIA_SETTINGS,
  stepsToValue,
  valueToSteps,
  metadataFromState,
  transportToCommand,
  shouldApplyServerVolume,
  shouldRunSession,
  normalizeMediaSettings,
  isLiveLink,
} from '../src/mediaMap.js';

describe('constants', () => {
  test('20 steps (5 % per key press), 800 ms hold, both settings on by default', () => {
    assert.equal(MEDIA_VOLUME_STEPS, 20);
    assert.equal(VOLUME_HOLD_MS, 800);
    assert.equal(DEFAULT_MEDIA_SETTINGS.volumeKeys, true);
    assert.equal(DEFAULT_MEDIA_SETTINGS.lockScreen, true);
    assert.ok(Object.isFrozen(DEFAULT_MEDIA_SETTINGS));
  });
});

describe('stepsToValue / valueToSteps', () => {
  test('maps steps to 0..1 with 2 decimals', () => {
    assert.equal(stepsToValue(0), 0);
    assert.equal(stepsToValue(20), 1);
    assert.equal(stepsToValue(10), 0.5);
    assert.equal(stepsToValue(1), 0.05);
    assert.equal(stepsToValue(1, 3), 0.33);
    assert.equal(stepsToValue(7, 15), 0.47);
  });

  test('clamps out-of-range steps and survives bad input', () => {
    assert.equal(stepsToValue(-3), 0);
    assert.equal(stepsToValue(25), 1);
    assert.equal(stepsToValue(NaN), 0);
    assert.equal(stepsToValue(undefined), 0);
    assert.equal(stepsToValue('4'), 0.2);
    assert.equal(stepsToValue(5, 0), 0.25, 'a bad max falls back to 20');
    assert.equal(stepsToValue(5, NaN), 0.25);
  });

  test('maps values to whole steps, clamped', () => {
    assert.equal(valueToSteps(0), 0);
    assert.equal(valueToSteps(1), 20);
    assert.equal(valueToSteps(0.5), 10);
    assert.equal(valueToSteps(0.53), 11);
    assert.equal(valueToSteps(0.52), 10);
    assert.equal(valueToSteps(-1), 0);
    assert.equal(valueToSteps(4), 20);
    assert.equal(valueToSteps(NaN), 0);
    assert.equal(valueToSteps(0.5, 10), 5);
  });

  test('round trip keeps every step', () => {
    for (let s = 0; s <= MEDIA_VOLUME_STEPS; s++) assert.equal(valueToSteps(stepsToValue(s)), s);
  });
});

describe('metadataFromState', () => {
  const state = {
    running: true,
    paused: false,
    volume: 0.42,
    mood: { id: 'techno', label: 'Techno' },
    track: { title: 'Song', artist: 'Artist', artwork: '/api/artwork/1', duration: 215.4, position: 12.25 },
  };

  test('maps a playing state', () => {
    const calls = [];
    const info = metadataFromState(state, {
      host: '192.168.1.5:4000',
      token: 'tok',
      hostConnected: true,
      resolveArtwork: (url, host, token) => {
        calls.push([url, host, token]);
        return `http://${host}${url}?token=${token}`;
      },
    });
    assert.deepEqual(info, {
      title: 'Song',
      artist: 'Artist',
      album: 'Techno',
      artworkUrl: 'http://192.168.1.5:4000/api/artwork/1?token=tok',
      durationMs: 215400,
      positionMs: 12250,
      playing: true,
      running: true,
      canSkip: true,
      volume: 0.42,
      connected: true,
    });
    assert.deepEqual(calls, [['/api/artwork/1', '192.168.1.5:4000', 'tok']]);
  });

  test('only plain values come out', () => {
    const info = metadataFromState(state, { resolveArtwork: () => 'https://x/y.jpg' });
    for (const [k, v] of Object.entries(info)) {
      assert.ok(['string', 'number', 'boolean'].includes(typeof v), `${k} is ${typeof v}`);
    }
  });

  test('paused and stopped states', () => {
    const paused = metadataFromState({ ...state, paused: true });
    assert.equal(paused.playing, false);
    assert.equal(paused.running, true);
    assert.equal(paused.canSkip, true);
    const stopped = metadataFromState({ ...state, running: false, paused: false });
    assert.equal(stopped.playing, false);
    assert.equal(stopped.canSkip, false);
  });

  test('a null state gives empty, safe values', () => {
    for (const s of [null, undefined, 42, 'x']) {
      assert.deepEqual(metadataFromState(s), {
        title: '',
        artist: '',
        album: '',
        artworkUrl: '',
        durationMs: 0,
        positionMs: 0,
        playing: false,
        running: false,
        canSkip: false,
        volume: 0,
        connected: false,
      });
    }
  });

  test('bad numbers, missing fields and odd artwork are handled', () => {
    const info = metadataFromState(
      { running: true, volume: NaN, track: { title: null, duration: Infinity, position: NaN, artwork: 'x' } },
      { resolveArtwork: () => 'data:image/png;base64,AAAA', hostConnected: null }
    );
    assert.equal(info.title, '');
    assert.equal(info.artist, '');
    assert.equal(info.durationMs, 0);
    assert.equal(info.positionMs, 0);
    assert.equal(info.volume, 0);
    assert.equal(info.artworkUrl, '', 'only http(s) artwork goes to the native side');
    assert.equal(info.connected, false, 'unknown host connection counts as not connected');
    const throwing = metadataFromState(state, {
      resolveArtwork: () => {
        throw new Error('boom');
      },
    });
    assert.equal(throwing.artworkUrl, '');
    assert.equal(metadataFromState({ volume: 3 }).volume, 1);
    assert.equal(metadataFromState({ volume: -1 }).volume, 0);
  });

  test('no artwork resolver or no artwork gives an empty URL', () => {
    assert.equal(metadataFromState(state).artworkUrl, '');
    assert.equal(metadataFromState({ track: { title: 'a' } }, { resolveArtwork: () => 'http://x' }).artworkUrl, '');
  });

  test('album uses the injected mood label, then the raw label', () => {
    assert.equal(metadataFromState(state, { moodLabel: () => 'Techno HU' }).album, 'Techno HU');
    assert.equal(metadataFromState(state, { moodLabel: () => null }).album, 'Techno');
    assert.equal(metadataFromState({ mood: { id: 'x' } }).album, '');
    assert.equal(metadataFromState({}).album, '');
  });
});

describe('transportToCommand', () => {
  const playing = { running: true, paused: false };
  const paused = { running: true, paused: true };
  const idle = { running: false, paused: false };

  test('play resumes only a paused session (starting needs a mood)', () => {
    assert.deepEqual(transportToCommand('play', paused), { cmd: 'resume', args: undefined });
    assert.equal(transportToCommand('play', playing), null);
    assert.equal(transportToCommand('play', idle), null);
  });

  test('pause only while playing', () => {
    assert.deepEqual(transportToCommand('pause', playing), { cmd: 'pause', args: undefined });
    assert.equal(transportToCommand('pause', paused), null);
    assert.equal(transportToCommand('pause', idle), null);
  });

  test('next and stop need a running session', () => {
    assert.deepEqual(transportToCommand('next', playing), { cmd: 'skip', args: undefined });
    assert.deepEqual(transportToCommand('next', paused), { cmd: 'skip', args: undefined });
    assert.equal(transportToCommand('next', idle), null);
    assert.deepEqual(transportToCommand('stop', paused), { cmd: 'stop', args: undefined });
    assert.equal(transportToCommand('stop', idle), null);
  });

  test('unknown actions and a missing state give null', () => {
    assert.equal(transportToCommand('previous', playing), null);
    assert.equal(transportToCommand('mute', playing), null);
    assert.equal(transportToCommand(undefined, playing), null);
    assert.equal(transportToCommand('next', null), null);
  });
});

describe('shouldApplyServerVolume', () => {
  test('holds server echoes for 800 ms after a key press', () => {
    assert.equal(shouldApplyServerVolume(1000, 1000), false);
    assert.equal(shouldApplyServerVolume(1000, 1799), false);
    assert.equal(shouldApplyServerVolume(1000, 1800), true);
    assert.equal(shouldApplyServerVolume(1000, 5000), true);
    assert.equal(shouldApplyServerVolume(1000, 1100, 50), true);
  });

  test('no key press yet means the server value applies', () => {
    assert.equal(shouldApplyServerVolume(-Infinity, 0), true);
    assert.equal(shouldApplyServerVolume(undefined, 100), true);
    assert.equal(shouldApplyServerVolume(NaN, 100), true);
  });
});

describe('shouldRunSession', () => {
  test('needs pairing, a connected host and one setting on', () => {
    const on = { volumeKeys: true, lockScreen: true };
    assert.equal(shouldRunSession({ settings: on, paired: true, connected: true }), true);
    assert.equal(shouldRunSession({ settings: on, paired: false, connected: true }), false);
    assert.equal(shouldRunSession({ settings: on, paired: true, connected: false }), false);
    assert.equal(shouldRunSession({ settings: { volumeKeys: false, lockScreen: true }, paired: true, connected: true }), true);
    assert.equal(shouldRunSession({ settings: { volumeKeys: true, lockScreen: false }, paired: true, connected: true }), true);
    assert.equal(shouldRunSession({ settings: { volumeKeys: false, lockScreen: false }, paired: true, connected: true }), false);
  });

  test('missing settings use the defaults; no arguments is false', () => {
    assert.equal(shouldRunSession({ paired: true, connected: true }), true);
    assert.equal(shouldRunSession(), false);
  });
});

describe('isLiveLink', () => {
  test('live only when connected to the relay and the computer is online', () => {
    assert.equal(isLiveLink({ status: 'connected', hostConnected: true }), true);
    assert.equal(isLiveLink({ status: 'connected', hostConnected: false }), false);
    assert.equal(isLiveLink({ status: 'connected', hostConnected: null }), false);
    assert.equal(isLiveLink({ status: 'reconnecting', hostConnected: true }), false);
    assert.equal(isLiveLink({ status: 'offline', hostConnected: true }), false);
    assert.equal(isLiveLink(null), false);
    assert.equal(isLiveLink(undefined), false);
  });
});

describe('normalizeMediaSettings', () => {
  test('merges with the defaults and keeps only booleans', () => {
    assert.deepEqual(normalizeMediaSettings({ volumeKeys: false }), { ...DEFAULT_MEDIA_SETTINGS, volumeKeys: false });
    assert.deepEqual(normalizeMediaSettings({ volumeKeys: 'no', lockScreen: 0, extra: true }), { ...DEFAULT_MEDIA_SETTINGS });
    assert.deepEqual(normalizeMediaSettings({ notifAsked: true }), { ...DEFAULT_MEDIA_SETTINGS, notifAsked: true });
  });

  test('JSON text, bad JSON and junk', () => {
    assert.deepEqual(normalizeMediaSettings('{"lockScreen":false}'), { ...DEFAULT_MEDIA_SETTINGS, lockScreen: false });
    for (const bad of ['{not json', null, undefined, 5, [], 'null', '[1]']) {
      assert.deepEqual(normalizeMediaSettings(bad), { ...DEFAULT_MEDIA_SETTINGS }, String(bad));
    }
  });

  test('returns a fresh object, never the frozen defaults', () => {
    const s = normalizeMediaSettings(null);
    assert.notEqual(s, DEFAULT_MEDIA_SETTINGS);
    s.volumeKeys = false;
    assert.equal(DEFAULT_MEDIA_SETTINGS.volumeKeys, true);
  });
});
