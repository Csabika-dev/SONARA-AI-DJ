// web/ui/qr.js: the QR encoder behind the phone pairing QR (docs/QR-LINKING.md).
// Known vectors (ISO/IEC 18004 tables, the Thonky "HELLO WORLD" 1-M example) plus a full-matrix comparison with an
// independent encoder: qrcode-terminal's vendored QRCode (Apache-2.0, ships inside npm), used here only as a test
// oracle. When no copy is found on this machine, that one comparison is skipped; everything else still runs.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  blockLengths, byteCapacity, chooseVersion, countBits, dataCapacity, dataCodewords, encodeQr, formatBits, interleave,
  penalty, qrDataUrl, qrToSvg, rsEncode, rsGenerator, versionBits, MAX_VERSION,
} from '../web/ui/qr.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** The vendored QRCode of a qrcode-terminal copy: in this repo, the mobile app, or the npm next to node. */
function findOracle() {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(ROOT, 'mobile', 'node_modules', 'qrcode-terminal'),
    path.join(ROOT, 'node_modules', 'qrcode-terminal'),
    path.join(nodeDir, 'node_modules', 'npm', 'node_modules', 'qrcode-terminal'), // Windows installs
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'node_modules', 'qrcode-terminal'), // Linux / macOS
  ];
  for (const dir of candidates) {
    const file = path.join(dir, 'vendor', 'QRCode', 'index.js');
    if (existsSync(file)) {
      const require = createRequire(file);
      return { QRCode: require(file), M: require(path.join(dir, 'vendor', 'QRCode', 'QRErrorCorrectLevel.js')).M };
    }
  }
  return null;
}

const oracle = findOracle();

function oracleMatrix(text, version, mask) {
  const q = new oracle.QRCode(version, oracle.M);
  q.addData(text);
  q.makeImpl(false, mask);
  const n = q.getModuleCount();
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => q.isDark(r, c)));
}

const INPUTS = [
  'A',
  'http://192.168.1.20:4870/link#c=123456',
  'http://10.0.0.2:4870/link#c=000000',
  'sonara://pair?h=192.168.100.200:4870&c=987654',
  'x'.repeat(14), 'x'.repeat(15), // version 1 / 2 boundary
  'The quick brown fox jumps over the lazy dog. 0123456789'.repeat(2),
  'http://172.16.254.199:65535/link#c=314159'.padEnd(130, '/'),
  'z'.repeat(180), // version 9
  'Q'.repeat(213), // version 10, the largest
];

describe('QR encoder: known vectors', () => {
  test('format information bits (level M) match the ISO table for every mask', () => {
    const table = ['101010000010010', '101000100100101', '101111001111100', '101101101001011',
      '100010111111001', '100000011001110', '100111110010111', '100101010100000'];
    table.forEach((bits, mask) => assert.equal(formatBits(mask).toString(2).padStart(15, '0'), bits, `mask ${mask}`));
  });

  test('version information bits match the ISO table (7-10)', () => {
    assert.equal(versionBits(7).toString(2).padStart(18, '0'), '000111110010010100');
    assert.equal(versionBits(8).toString(2).padStart(18, '0'), '001000010110111100');
    assert.equal(versionBits(9).toString(2).padStart(18, '0'), '001001101010011001');
    assert.equal(versionBits(10).toString(2).padStart(18, '0'), '001010010011010011');
  });

  test('Reed-Solomon: the HELLO WORLD 1-M data codewords give the published EC codewords', () => {
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    assert.deepEqual(rsEncode(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
    // The 1-Q variant of the same example (13 data, 13 EC codewords).
    assert.deepEqual(rsEncode(data.slice(0, 13), 13), [168, 72, 22, 82, 217, 54, 156, 0, 46, 15, 180, 122, 16]);
    // Generator for 7 EC codewords, in exponent form: a^0, a^87, a^229, a^146, a^149, a^238, a^102, a^21.
    assert.deepEqual(rsGenerator(7), [1, 127, 122, 154, 164, 11, 68, 117]);
  });

  test('byte-mode data codewords: mode, count, data, terminator and 0xEC/0x11 padding', () => {
    const cw = dataCodewords([...Buffer.from('HELLO WORLD')], 1);
    assert.equal(cw.length, 16);
    // 0100 | 00001011 | 'H'=01001000 ... : first byte 0100 0000, second 1011 0100.
    assert.deepEqual(cw.slice(0, 3), [0x40, 0xb4, 0x84]);
    assert.deepEqual(cw.slice(12), [0x40, 0xec, 0x11, 0xec], "'D' low nibble 0100 + terminator 0000, then pad bytes");
  });

  test('block structure and capacities (level M, byte mode)', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(dataCapacity), [16, 28, 44, 64, 86, 108, 124, 154, 182, 216]);
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(byteCapacity), [14, 26, 42, 62, 84, 106, 122, 152, 180, 213]);
    assert.deepEqual(blockLengths(8), [38, 38, 39, 39]);
    assert.deepEqual(blockLengths(10), [43, 43, 43, 43, 44]);
    assert.equal(countBits(9), 8);
    assert.equal(countBits(10), 16);
    const v10 = interleave(dataCodewords(new Array(100).fill(7), 10), 10);
    assert.equal(v10.length, 346);
  });

  test('version selection picks the smallest version that fits and refuses too much data', () => {
    assert.equal(chooseVersion(0), 1);
    assert.equal(chooseVersion(14), 1);
    assert.equal(chooseVersion(15), 2);
    assert.equal(chooseVersion(42), 3);
    assert.equal(chooseVersion(43), 4);
    assert.equal(chooseVersion(152), 8);
    assert.equal(chooseVersion(213), 10);
    assert.throws(() => chooseVersion(214), RangeError);
    assert.throws(() => encodeQr('x'.repeat(214)), RangeError);
    assert.equal(encodeQr('http://192.168.1.20:4870/link#c=123456').version, 3);
    assert.equal(encodeQr('é'.repeat(7)).version, 1, 'UTF-8: 14 bytes');
    assert.equal(encodeQr('é'.repeat(8)).version, 2);
    assert.equal(MAX_VERSION, 10);
  });

  test('matrix shape: size, finder patterns, timing and the dark module', () => {
    for (const v of [1, 7, 10]) {
      const qr = encodeQr('x', { version: v });
      const n = v * 4 + 17;
      assert.equal(qr.size, n);
      assert.equal(qr.modules.length, n);
      for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
        const ring = [0, 6].flatMap((i) => [0, 1, 2, 3, 4, 5, 6].flatMap((j) => [[i, j], [j, i]]));
        for (const [dr, dc] of ring) assert.equal(qr.modules[r0 + dr][c0 + dc], true);
        assert.equal(qr.modules[r0 + 1][c0 + 1], false);
        assert.equal(qr.modules[r0 + 3][c0 + 3], true);
      }
      for (let i = 8; i < n - 8; i++) {
        assert.equal(qr.modules[6][i], i % 2 === 0);
        assert.equal(qr.modules[i][6], i % 2 === 0);
      }
      assert.equal(qr.modules[n - 8][8], true);
    }
  });

  test('the chosen mask is the lowest-penalty one, and forcing a mask is honoured', () => {
    for (const text of INPUTS.slice(0, 4)) {
      const best = encodeQr(text);
      const scores = [0, 1, 2, 3, 4, 5, 6, 7].map((m) => penalty(encodeQr(text, { mask: m }).modules));
      assert.equal(best.mask, scores.indexOf(Math.min(...scores)));
      assert.deepEqual(best.modules, encodeQr(text, { mask: best.mask }).modules);
    }
    assert.throws(() => encodeQr('x', { mask: 8 }), RangeError);
  });

  test('SVG: quiet zone of 4 modules, one path, escaped title, data: URL', () => {
    const qr = encodeQr('A');
    const svg = qrToSvg(qr, { title: 'Pair <phone> & "go"' });
    assert.match(svg, /viewBox="0 0 29 29"/);
    assert.match(svg, /<title>Pair &lt;phone&gt; &amp; &quot;go&quot;<\/title>/);
    assert.equal((svg.match(/<path /g) || []).length, 1);
    const darks = qr.modules.flat().filter(Boolean).length;
    assert.equal((svg.match(/h1v1h-1z/g) || []).length, darks);
    assert.match(svg, /M4 4h1v1h-1z/, 'the top-left finder starts after the 4-module quiet zone');
    assert.ok(qrDataUrl(qr).startsWith('data:image/svg+xml;charset=utf-8,%3Csvg'));
  });
});

describe('QR encoder: identical to an independent encoder (oracle)', { skip: oracle ? false : 'no qrcode-terminal copy found' }, () => {
  test('full matrices match for every input, at every mask', () => {
    for (const text of INPUTS) {
      const version = encodeQr(text).version;
      for (let mask = 0; mask < 8; mask++) {
        const mine = encodeQr(text, { mask }).modules;
        assert.deepEqual(mine, oracleMatrix(text, version, mask), `${JSON.stringify(text.slice(0, 30))} v${version} mask ${mask}`);
      }
    }
  });

  test('every version 1-10 matches (forced version, all masks)', () => {
    for (let v = 1; v <= 10; v++) {
      const text = 'SONARA-'.repeat(20).slice(0, byteCapacity(v));
      for (let mask = 0; mask < 8; mask++) {
        assert.deepEqual(encodeQr(text, { version: v, mask }).modules, oracleMatrix(text, v, mask), `v${v} mask ${mask}`);
      }
    }
  });
});
