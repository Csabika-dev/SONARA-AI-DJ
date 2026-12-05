// Run: node --test mobile/test/
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parsePairLink,
  buildDeepLink,
  buildLinkUrl,
  normalizePairHost,
  isPairCode,
  MAX_LINK_LENGTH,
} from '../src/pairLink.js';

const MOBILE = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('parsePairLink: the QR form http(s)://host:port/link#c=NNNNNN', () => {
  const ok = [
    ['http://192.168.1.20:4870/link#c=123456', '192.168.1.20:4870', '123456'],
    ['https://192.168.1.20:4870/link#c=000000', '192.168.1.20:4870', '000000'],
    ['http://10.0.0.5:5000/link#c=987654', '10.0.0.5:5000', '987654'],
    // No port in a web address: the scheme's default, not 4870.
    ['http://192.168.1.20/link#c=123456', '192.168.1.20:80', '123456'],
    ['http://1.2.3.4/link#c=123456', '1.2.3.4:80', '123456'],
    ['https://my-pc.local/link#c=123456', 'my-pc.local:443', '123456'],
    ['HTTP://My-PC.Local:4870/link#c=123456', 'my-pc.local:4870', '123456'],
    ['http://studio:4870/link/#c=123456', 'studio:4870', '123456'],
    ['http://192.168.1.20:4870/link?x=1#c=123456', '192.168.1.20:4870', '123456'],
    ['http://192.168.1.20:4870/link#c=123456&lang=hu', '192.168.1.20:4870', '123456'],
    ['  http://192.168.1.20:4870/link#c=123456\n', '192.168.1.20:4870', '123456'],
    ['http://255.255.255.255:65535/link#c=123456', '255.255.255.255:65535', '123456'],
    ['http://192.168.1.20:1/link#c=123456', '192.168.1.20:1', '123456'],
  ];
  for (const [input, host, code] of ok) {
    test(`accepts ${JSON.stringify(input)}`, () => {
      assert.deepEqual(parsePairLink(input), { host, code });
    });
  }
});

describe('parsePairLink: the deep link sonara://pair?h=..&c=..', () => {
  const ok = [
    ['sonara://pair?h=192.168.1.20:4870&c=123456', '192.168.1.20:4870', '123456'],
    ['sonara://pair?h=192.168.1.20%3A4870&c=123456', '192.168.1.20:4870', '123456'],
    ['sonara://pair?c=123456&h=192.168.1.20', '192.168.1.20:4870', '123456'],
    ['SONARA://PAIR?h=Studio.lan:4999&c=654321', 'studio.lan:4999', '654321'],
    ['sonara://pair/?h=10.0.0.2:4870&c=111111', '10.0.0.2:4870', '111111'],
    ['sonara://pair?h=10.0.0.2:4870&c=111111&v=1', '10.0.0.2:4870', '111111'],
  ];
  for (const [input, host, code] of ok) {
    test(`accepts ${JSON.stringify(input)}`, () => {
      assert.deepEqual(parsePairLink(input), { host, code });
    });
  }
});

describe('parsePairLink: rejects everything else', () => {
  const bad = [
    // not a string / empty
    undefined,
    null,
    42,
    {},
    '',
    '   ',
    // plain address or code (not a QR form)
    '192.168.1.20:4870',
    '123456',
    '192.168.1.20:4870 123456',
    // other schemes and tricks
    'javascript:alert(1)//link#c=123456',
    'JavaScript://192.168.1.20:4870/link#c=123456',
    'ftp://192.168.1.20:4870/link#c=123456',
    'file:///link#c=123456',
    'intent://pair?h=192.168.1.20:4870&c=123456#Intent;scheme=sonara;end',
    'data:text/html,<a href="sonara://pair?h=1.2.3.4&c=123456">',
    'sonara://evil?h=192.168.1.20:4870&c=123456',
    'sonara:pair?h=192.168.1.20:4870&c=123456',
    'sonara:///pair?h=192.168.1.20:4870&c=123456',
    'xsonara://pair?h=192.168.1.20:4870&c=123456',
    // wrong path
    'http://192.168.1.20:4870/#c=123456',
    'http://192.168.1.20:4870/links#c=123456',
    'http://192.168.1.20:4870/api/link#c=123456',
    'http://192.168.1.20:4870/link/extra#c=123456',
    // code in the query instead of the fragment
    'http://192.168.1.20:4870/link?c=123456',
    // missing parts
    'http://192.168.1.20:4870/link',
    'http://192.168.1.20:4870/link#',
    'http://192.168.1.20:4870/link#c=',
    'http:///link#c=123456',
    'sonara://pair',
    'sonara://pair?',
    'sonara://pair?h=192.168.1.20:4870',
    'sonara://pair?c=123456',
    'sonara://pair?h=&c=123456',
    // bad codes
    'http://192.168.1.20:4870/link#c=12345',
    'http://192.168.1.20:4870/link#c=1234567',
    'http://192.168.1.20:4870/link#c=12345a',
    'http://192.168.1.20:4870/link#c=%EF%BC%91%EF%BC%92%EF%BC%93%EF%BC%94%EF%BC%95%EF%BC%96', // full-width digits
    'http://192.168.1.20:4870/link#c=-12345',
    'sonara://pair?h=192.168.1.20&c=12%203456',
    'sonara://pair?h=192.168.1.20&c=123456&c=654321', // duplicate key
    // bad hosts
    'http://user@192.168.1.20:4870/link#c=123456',
    'http://evil.example@192.168.1.20/link#c=123456',
    'http://[::1]:4870/link#c=123456',
    'http://256.1.1.1:4870/link#c=123456',
    'http://192.168.1:4870/link#c=123456',
    'http://192.168.01.20:4870/link#c=123456',
    'http://192.168.1.20:0/link#c=123456',
    'http://192.168.1.20:65536/link#c=123456',
    'http://192.168.1.20:04870/link#c=123456',
    'http://192.168.1.20:/link#c=123456',
    'http://192.168.1.20:48a0/link#c=123456',
    'http://-bad-.lan:4870/link#c=123456',
    'http://bad_host:4870/link#c=123456',
    'http://a..b:4870/link#c=123456',
    'sonara://pair?h=192.168.1.20:4870/x&c=123456',
    'sonara://pair?h=http://192.168.1.20&c=123456',
    'sonara://pair?h=192.168.1.20%00&c=123456',
    'sonara://pair?h=%20192.168.1.20&c=123456', // encoded whitespace
    'sonara://pair?h=192.168.1.20%0A&c=123456', // encoded newline
    'http://Kitchen:4870/link#c=123456', // KELVIN SIGN lower-cases to "k"
    'sonara://pair?h=%E2%84%AAitchen&c=123456',
    'sonara://pair?h=%E0%A4%A&c=123456', // broken percent-encoding
    `sonara://pair?h=${'a'.repeat(64)}.lan&c=123456`, // label over 63 chars
    // whitespace / control characters inside
    'http://192.168.1.20:4870/link#c=123 456',
    'http://192.168.1.20:4870/li\nnk#c=123456',
    'sonara://pair?h=192.168.1.20\t&c=123456',
    // over-long
    `http://192.168.1.20:4870/link#c=123456&pad=${'x'.repeat(MAX_LINK_LENGTH)}`,
  ];
  for (const input of bad) {
    test(`rejects ${JSON.stringify(input) ?? String(input)}`, () => {
      assert.equal(parsePairLink(input), null);
    });
  }
});

describe('normalizePairHost / isPairCode', () => {
  test('default port and lower case', () => {
    assert.equal(normalizePairHost('192.168.1.20'), '192.168.1.20:4870');
    assert.equal(normalizePairHost('My-PC'), 'my-pc:4870');
    assert.equal(normalizePairHost('my-pc.local:5000'), 'my-pc.local:5000');
  });
  test('rejects junk', () => {
    for (const h of ['', ' ', ':4870', 'a b', '1.2.3', '[::1]', 'x:99999', 'Kitchen', 'café', null, 5]) {
      assert.equal(normalizePairHost(h), null, String(h));
    }
  });
  test('isPairCode: exactly six ASCII digits', () => {
    assert.equal(isPairCode('012345'), true);
    for (const c of ['12345', '1234567', 'abcdef', '12 345', 123456, null]) assert.equal(isPairCode(c), false, String(c));
  });
});

describe('buildDeepLink / buildLinkUrl', () => {
  test('deep link round-trips through the parser', () => {
    const link = buildDeepLink('192.168.1.20:4870', '123456');
    assert.equal(link, 'sonara://pair?h=192.168.1.20:4870&c=123456');
    assert.deepEqual(parsePairLink(link), { host: '192.168.1.20:4870', code: '123456' });
  });
  test('default port is filled in', () => {
    assert.equal(buildDeepLink('studio.lan', '000001'), 'sonara://pair?h=studio.lan:4870&c=000001');
  });
  test('QR url round-trips through the parser', () => {
    const url = buildLinkUrl('10.0.0.7:4870', '654321');
    assert.equal(url, 'http://10.0.0.7:4870/link#c=654321');
    assert.deepEqual(parsePairLink(url), { host: '10.0.0.7:4870', code: '654321' });
  });
  test('throw on invalid input', () => {
    assert.throws(() => buildDeepLink('bad host', '123456'), TypeError);
    assert.throws(() => buildDeepLink('1.2.3.4', '12345'), TypeError);
    assert.throws(() => buildLinkUrl('[::1]', '123456'), TypeError);
    assert.throws(() => buildLinkUrl('1.2.3.4', 'abcdef'), TypeError);
  });
});

describe('sonara-scan native module (static checks)', () => {
  const dir = join(MOBILE, 'modules', 'sonara-scan');
  const read = (f) => readFileSync(join(dir, f), 'utf8');

  test('expo-module.config.json registers the Android module class', () => {
    const cfg = JSON.parse(read('expo-module.config.json'));
    assert.deepEqual(cfg.platforms, ['android']);
    assert.deepEqual(cfg.android.modules, ['expo.modules.sonarascan.SonaraScanModule']);
    const kt = join(dir, 'android/src/main/java/expo/modules/sonarascan/SonaraScanModule.kt');
    assert.ok(existsSync(kt), 'Kotlin module file exists where the class name says');
  });

  test('build.gradle uses the Expo module plugin and the code scanner', () => {
    const g = read('android/build.gradle');
    assert.match(g, /id 'com\.android\.library'/);
    assert.match(g, /id 'expo-module-gradle-plugin'/);
    assert.match(g, /namespace "expo\.modules\.sonarascan"/);
    assert.match(g, /com\.google\.android\.gms:play-services-code-scanner:\d+\.\d+\.\d+/);
  });

  test('Kotlin module: name, async scan, QR only, no camera permission', () => {
    const kt = read('android/src/main/java/expo/modules/sonarascan/SonaraScanModule.kt');
    assert.match(kt, /^package expo\.modules\.sonarascan$/m);
    assert.match(kt, /Name\("SonaraScan"\)/);
    assert.match(kt, /AsyncFunction\("scan"\)/);
    assert.match(kt, /Barcode\.FORMAT_QR_CODE/);
    assert.doesNotMatch(kt, /CAMERA/);
    const manifest = read('android/src/main/AndroidManifest.xml');
    assert.doesNotMatch(manifest, /uses-permission/);
  });

  test('JS wrapper loads the module optionally', () => {
    const js = read('index.js');
    assert.match(js, /requireOptionalNativeModule\('SonaraScan'\)/);
    assert.match(js, /export function isAvailable/);
    assert.match(js, /export async function scan/);
  });
});
