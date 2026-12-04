// Run: node --test mobile/test/
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { providerLabel, capabilitiesOf, soundNote } from '../src/provider.js';

describe('providerLabel', () => {
  test('names each documented provider in plain words', () => {
    assert.equal(providerLabel('local'), 'Your music');
    assert.equal(providerLabel('youtube'), 'YouTube Music');
    assert.equal(providerLabel('youtube-capture'), 'YouTube Music · full mixing');
  });

  test('unknown or missing provider shows nothing', () => {
    assert.equal(providerLabel(undefined), null);
    assert.equal(providerLabel(''), null);
    assert.equal(providerLabel('spotify'), null);
    assert.equal(providerLabel(42), null);
  });
});

describe('capabilitiesOf', () => {
  test('youtube-capture capabilities come from state, not from the provider id', () => {
    const full = { provider: 'youtube-capture', capabilities: { tempo: true, eq: true, fx: true } };
    assert.deepEqual(capabilitiesOf(full), { eq: true, fx: true, tempo: true });
    // Host says decks are not connected yet -> the phone follows the host, no hard-coding.
    const partial = { provider: 'youtube-capture', capabilities: { tempo: false, eq: false, fx: false } };
    assert.deepEqual(capabilitiesOf(partial), { eq: false, fx: false, tempo: false });
  });

  test('youtube and missing capabilities are off; only literal true counts', () => {
    assert.deepEqual(capabilitiesOf({ provider: 'youtube', capabilities: { eq: false, fx: false, tempo: false } }), {
      eq: false,
      fx: false,
      tempo: false,
    });
    assert.deepEqual(capabilitiesOf(null), { eq: false, fx: false, tempo: false });
    assert.deepEqual(capabilitiesOf({ capabilities: null }), { eq: false, fx: false, tempo: false });
    assert.deepEqual(capabilitiesOf({ capabilities: { eq: 'yes', fx: 1 } }), { eq: false, fx: false, tempo: false });
  });

  test('unknown DJState keys such as output are ignored', () => {
    const s = {
      provider: 'local',
      capabilities: { eq: true, fx: true, tempo: true, extra: true },
      output: { deviceId: 'abc', label: 'Speakers' },
    };
    assert.deepEqual(capabilitiesOf(s), { eq: true, fx: true, tempo: true });
    assert.equal(providerLabel(s.provider), 'Your music');
  });
});

describe('soundNote', () => {
  test('null when the control works', () => {
    const s = { provider: 'youtube-capture', capabilities: { eq: true, fx: true, tempo: true } };
    assert.equal(soundNote(s, 'eq'), null);
    assert.equal(soundNote(s, 'fx'), null);
    assert.equal(soundNote(s, 'any'), null);
    assert.equal(soundNote({ capabilities: { eq: false, fx: true } }, 'any'), null);
    assert.equal(soundNote({ capabilities: { eq: false, fx: true } }, 'fx'), null);
  });

  test('explains per provider when a control is off', () => {
    assert.match(soundNote({ provider: 'youtube', capabilities: { eq: false, fx: false } }, 'eq'), /full mixing/);
    assert.match(soundNote({ provider: 'youtube-capture', capabilities: { eq: false, fx: false } }, 'fx'), /deck/);
    assert.match(soundNote({ provider: 'local', capabilities: {} }, 'eq'), /not available/);
    assert.match(soundNote(null), /not available/);
  });
});
