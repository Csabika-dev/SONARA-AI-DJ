// "On this phone" must not be able to lock the app in a crash loop: see src/launchGuard.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decideStartMode, describeError, normalizeGuard, MAX_PENDING } from '../src/launchGuard.js';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

test('launch guard: phone mode starts, and each unfinished start is counted', () => {
  assert.deepEqual(decideStartMode('phone', null), { mode: 'phone', fellBack: false, error: null, guard: { pending: 1, error: null } });
  assert.deepEqual(decideStartMode('phone', { pending: 1 }).guard, { pending: 2, error: null });
  assert.equal(decideStartMode('phone', { pending: MAX_PENDING - 1 }).mode, 'phone');
});

test('launch guard: a crash goes back to the remote and says why', () => {
  const js = decideStartMode('phone', { pending: 1, error: 'TypeError: x is undefined' });
  assert.deepEqual(js, { mode: 'remote', fellBack: true, error: 'TypeError: x is undefined', guard: { pending: 0, error: null } });
  const native = decideStartMode('phone', { pending: MAX_PENDING });
  assert.equal(native.mode, 'remote');
  assert.equal(native.fellBack, true, 'a native crash leaves no error, only unfinished starts');
  assert.equal(native.error, null);
});

test('launch guard: remote mode and first runs are left alone', () => {
  for (const stored of ['remote', null, 'bogus']) {
    assert.deepEqual(decideStartMode(stored, { pending: 5, error: 'old' }), { mode: 'remote', fellBack: false, error: null, guard: { pending: 0, error: null } });
  }
});

test('launch guard: stored junk is cleaned up', () => {
  assert.deepEqual(normalizeGuard('x'), { pending: 0, error: null });
  assert.deepEqual(normalizeGuard({ pending: -3, error: '  ' }), { pending: 0, error: null });
  assert.equal(normalizeGuard({ error: 'e'.repeat(2000) }).error.length, 600);
});

test('launch guard: errors read as one line with where they happened', () => {
  const err = new TypeError("Cannot read property 'foo' of undefined");
  err.stack = "TypeError: Cannot read property 'foo' of undefined\n    at start (index.bundle:1:2)\n    at run (index.bundle:3:4)\n    at x";
  assert.equal(describeError(err), "TypeError: Cannot read property 'foo' of undefined (at start (index.bundle:1:2) · at run (index.bundle:3:4))");
  assert.equal(describeError('boom'), 'Error: boom');
  assert.equal(describeError(null), 'Unknown error');
});

test('launch guard: App stores the guard before phone mode renders and records fatal errors', () => {
  const app = read('App.js');
  assert.match(app, /installCrashRecorder\(\);/);
  assert.match(app, /await saveLaunchGuard\(start\.guard\);[\s\S]*setMode\(start\.mode\)/);
  assert.match(app, /STABLE_MS/);
  assert.match(read('src/crashRecorder.js'), /setGlobalHandler/);
});
