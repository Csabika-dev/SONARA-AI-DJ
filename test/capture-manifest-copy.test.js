// The deck relay loads its own copy of the protocol (lib/protocol-isolated.js): Chrome injects a file named in two
// content_scripts entries only once per frame, so a shared file would leave the isolated relay without it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../extension/${p}`, import.meta.url), 'utf8');

test('protocol-isolated.js is an exact copy of protocol.js', () => {
  assert.equal(read('lib/protocol-isolated.js'), read('lib/protocol.js'), 'run: cp extension/lib/protocol.js extension/lib/protocol-isolated.js');
});

test('no file is listed in two content_scripts entries', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const seen = new Map();
  manifest.content_scripts.forEach((entry, i) => {
    for (const file of entry.js) {
      for (const m of entry.matches) {
        const key = `${m}|${file}`;
        assert.ok(!seen.has(key), `${file} is injected twice into ${m} (entries ${seen.get(key)} and ${i})`);
        seen.set(key, i);
      }
    }
  });
});
