// The phone's engine page (mobile/scripts/build-standalone.mjs) and the planner's shared copy
// (mobile/scripts/build-ai-shared.mjs): both bundle desktop code with the root esbuild.
// Run: node --test mobile/test/
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { buildStandalone, OUT_HTML, OUT_MODULE } from '../scripts/build-standalone.mjs';
import { buildShared, OUT as SHARED_OUT } from '../scripts/build-ai-shared.mjs';

// esbuild is a devDependency of the repo root only. The Android CI job installs mobile/ alone, so there the bundle
// tests are skipped and only the committed outputs are checked; `npm test` at the root runs them all.
const esbuild = await import('esbuild').then(
  () => true,
  () => false
);
const needsEsbuild = esbuild ? {} : { skip: 'esbuild is not installed (repo root devDependency)' };

describe('engine page bundle', () => {
  let built = null;
  const build = async () => (built ??= await buildStandalone());

  test('builds one self-contained page with the desktop mixer, the bridge and the analysis worker', needsEsbuild, async () => {
    const { html, module, sizes } = await build();
    assert.match(html, /^<!DOCTYPE html>\n/);
    assert.match(html, /Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' https:\/\/www\.youtube\.com/);
    assert.match(html, /connect-src file: blob: data:;/);
    assert.match(html, /frame-src https:\/\/www\.youtube\.com /);
    assert.match(html, /<div id="yt-players"/);
    // Exactly one inline script, never cut short by a "</script" inside the code.
    assert.equal(html.match(/<script>/g).length, 1);
    assert.equal(html.match(/<\/script>/gi).length, 1);
    assert.ok(html.includes('__sonaraReceive'), 'bridge entry point');
    assert.ok(html.includes('library.analyse'), 'page request handlers');
    assert.ok(!html.includes('import.meta'), 'no ES module leftovers in the classic script');
    assert.ok(!html.includes('\r'), 'LF line endings');
    assert.ok(sizes.worker > 1000 && sizes.main > sizes.worker);
    assert.ok(module.startsWith('// GENERATED'));
    assert.equal(new Function(`${module.replace('export default', 'return')}`)(), html); // eslint-disable-line no-new-func
  });

  test('the built page and its module are in the app', () => {
    assert.ok(existsSync(OUT_HTML), 'run node mobile/scripts/build-standalone.mjs');
    assert.ok(existsSync(OUT_MODULE), 'run node mobile/scripts/build-standalone.mjs');
    assert.match(readFileSync(OUT_MODULE, 'utf8'), /^\/\/ GENERATED/);
  });

  test('the page in the app is up to date with src/ and mobile/standalone/', needsEsbuild, async () => {
    const { html, module } = await build();
    const stale = 'mobile/assets/standalone is out of date: run node mobile/scripts/build-standalone.mjs';
    assert.ok(readFileSync(OUT_HTML, 'utf8') === html, stale);
    assert.ok(readFileSync(OUT_MODULE, 'utf8') === module, stale);
  });
});

describe('planner shared copy', () => {
  test('mobile/src/ai/shared/journeySpec.js matches src/ai/journeySpec.js', needsEsbuild, async () => {
    assert.equal(readFileSync(SHARED_OUT, 'utf8'), await buildShared(), 'run node mobile/scripts/build-ai-shared.mjs');
  });
});
