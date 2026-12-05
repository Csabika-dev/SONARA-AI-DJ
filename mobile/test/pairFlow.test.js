// Run: node --test mobile/test/
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyScan,
  decideLinkAction,
  pairErrorInfo,
  sameHost,
  scanErrorKind,
  splitPastedAddress,
} from '../src/pairFlow.js';
import { parsePairLink } from '../src/pairLink.js';

const MOBILE = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(MOBILE, p), 'utf8');

const LINK = { host: '192.168.1.20:4870', code: '123456' };
const paired = (host, token = 'tok') => ({ host, token });

describe('sameHost', () => {
  test('ignores case and the default port', () => {
    assert.equal(sameHost('192.168.1.20', '192.168.1.20:4870'), true);
    assert.equal(sameHost('My-PC.local:4870', 'my-pc.local'), true);
    assert.equal(sameHost('192.168.1.20:4870', '192.168.1.20:5000'), false);
    assert.equal(sameHost('192.168.1.20:4870', '192.168.1.21:4870'), false);
  });
  test('anything that is not a valid host never matches', () => {
    assert.equal(sameHost(undefined, '192.168.1.20'), false);
    assert.equal(sameHost('', ''), false);
    assert.equal(sameHost('[::1]:4870', '[::1]:4870'), false);
  });
});

describe('decideLinkAction', () => {
  test('no link (not a SONARA code) -> invalid', () => {
    assert.deepEqual(decideLinkAction({ link: null, pairing: null, status: 'idle' }), { action: 'invalid' });
    assert.deepEqual(decideLinkAction({ link: { host: 1 }, pairing: null, status: 'idle' }), { action: 'invalid' });
  });

  test('not paired yet -> pair, not replacing', () => {
    assert.deepEqual(decideLinkAction({ link: LINK, pairing: null, status: 'idle' }), {
      action: 'pair',
      host: LINK.host,
      code: LINK.code,
      replacing: false,
    });
    // Only an address remembered (after Forget): still a first pairing.
    assert.equal(decideLinkAction({ link: LINK, pairing: { host: LINK.host }, status: 'idle' }).action, 'pair');
  });

  test('already connected to the same computer -> ignore', () => {
    const d = decideLinkAction({ link: LINK, pairing: paired('192.168.1.20'), status: 'connected' });
    assert.deepEqual(d, { action: 'ignore', host: LINK.host });
  });

  test('same computer, still connecting or reconnecting -> wait (the token may have been revoked)', () => {
    for (const status of ['connecting', 'reconnecting']) {
      const d = decideLinkAction({ link: LINK, pairing: paired('192.168.1.20'), status });
      assert.deepEqual(d, { action: 'wait', host: LINK.host, code: LINK.code }, status);
    }
  });

  test('same computer but the token was rejected -> pair again', () => {
    const d = decideLinkAction({ link: LINK, pairing: paired(LINK.host), status: 'unauthorized' });
    assert.equal(d.action, 'pair');
    assert.equal(d.replacing, false);
  });

  test('paired with another computer -> re-pair to the new one', () => {
    const d = decideLinkAction({ link: LINK, pairing: paired('10.0.0.5:4870'), status: 'connected' });
    assert.deepEqual(d, { action: 'pair', host: LINK.host, code: LINK.code, replacing: true });
    // Same address, different port: a different SONARA.
    const p = decideLinkAction({ link: LINK, pairing: paired('192.168.1.20:5000'), status: 'reconnecting' });
    assert.equal(p.replacing, true);
  });

  test('a link pairing already running -> busy', () => {
    assert.deepEqual(decideLinkAction({ link: LINK, pairing: null, status: 'idle', inFlight: LINK }), { action: 'busy' });
  });

  test('works end to end with parsePairLink output', () => {
    const link = parsePairLink('http://192.168.1.20:4870/link#c=654321');
    assert.equal(decideLinkAction({ link, pairing: paired('192.168.1.20:4870'), status: 'connected' }).action, 'ignore');
    const deep = parsePairLink('sonara://pair?h=10.0.0.9:4870&c=654321');
    assert.deepEqual(decideLinkAction({ link: deep, pairing: paired('192.168.1.20:4870'), status: 'connected' }), {
      action: 'pair',
      host: '10.0.0.9:4870',
      code: '654321',
      replacing: true,
    });
  });
});

describe('classifyScan', () => {
  test('cancel, not SONARA, SONARA', () => {
    assert.deepEqual(classifyScan(null), { kind: 'cancel' });
    assert.deepEqual(classifyScan(''), { kind: 'cancel' });
    assert.deepEqual(classifyScan('https://example.com/menu'), { kind: 'invalid' });
    assert.deepEqual(classifyScan('WIFI:S:home;T:WPA;P:secret;;'), { kind: 'invalid' });
    assert.deepEqual(classifyScan('http://192.168.1.20:4870/link#c=123456'), { kind: 'link', link: LINK });
    assert.deepEqual(classifyScan('sonara://pair?h=192.168.1.20&c=123456'), { kind: 'link', link: LINK });
  });
});

describe('scanErrorKind', () => {
  test('maps the native module error codes', () => {
    assert.equal(scanErrorKind({ code: 'ERR_SCAN_IN_PROGRESS' }), 'ignore');
    assert.equal(scanErrorKind({ code: 'ERR_SCAN_UNAVAILABLE' }), 'unavailable');
    assert.equal(scanErrorKind({ code: 'ERR_SCAN_FAILED' }), 'failed');
    assert.equal(scanErrorKind({ code: 'ERR_SCAN_NO_ACTIVITY' }), 'failed');
    assert.equal(scanErrorKind(new Error('boom')), 'failed');
    assert.equal(scanErrorKind(undefined), 'failed');
  });
});

describe('splitPastedAddress', () => {
  test('a full link fills address and code; a plain address does not', () => {
    assert.deepEqual(splitPastedAddress('http://192.168.1.20:4870/link#c=123456'), LINK);
    assert.deepEqual(splitPastedAddress(' sonara://pair?h=192.168.1.20:4870&c=123456 '), LINK);
    assert.equal(splitPastedAddress('192.168.1.20:4870'), null);
    assert.equal(splitPastedAddress('http://192.168.1.20:4870'), null);
    assert.equal(splitPastedAddress(''), null);
  });
});

describe('pairErrorInfo', () => {
  test('keeps the i18n key, else the message, else a generic key', () => {
    assert.deepEqual(pairErrorInfo({ key: 'pair.unreachable', vars: { host: 'h' }, message: 'x' }), {
      key: 'pair.unreachable',
      vars: { host: 'h' },
    });
    assert.deepEqual(pairErrorInfo(new Error('nope')), { text: 'nope' });
    assert.deepEqual(pairErrorInfo(null), { key: 'connect.failed' });
  });
});

describe('wiring (source checks)', () => {
  test('remote.js handles the launch URL and later url events with the pure helpers', () => {
    const src = read('src/remote.js');
    assert.match(src, /Linking\.getInitialURL\(\)/);
    assert.match(src, /Linking\.addEventListener\('url'/);
    assert.match(src, /parsePairLink\(/);
    assert.match(src, /decideLinkAction\(/);
    assert.doesNotMatch(src, /expo-linking/);
  });

  test('ConnectScreen offers the scanner only when the native module is there, and keeps manual entry', () => {
    const src = read('src/screens/ConnectScreen.js');
    assert.match(src, /Scan\.isAvailable\(\)/);
    assert.match(src, /canScan \?/);
    assert.match(src, /classifyScan\(/);
    assert.match(src, /splitPastedAddress\(/);
    assert.match(src, /t\('connect\.address'\)/);
    assert.match(src, /t\('connect\.code'\)/);
  });

  test('the strings exist in English and Hungarian', async () => {
    const en = (await import('../src/i18n/en.js')).default;
    const hu = (await import('../src/i18n/hu.js')).default;
    for (const k of ['scan.button', 'scan.hint', 'scan.or', 'scan.unavailable', 'scan.failed', 'link.notSonara', 'link.alreadyPaired', 'link.switching', 'link.switched']) {
      assert.ok(en[k] && hu[k], k);
    }
  });
});
