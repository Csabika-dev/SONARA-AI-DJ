// Every JavaScript file the phone app bundles must parse. Most tests here import plain modules only, so a
// syntax error in a JSX screen (a name declared twice, say) used to surface first in the Android build, 16 minutes
// in. @babel/parser reports the same errors Metro does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const MOBILE = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(join(MOBILE, 'package.json'));

let parser = null;
try {
  parser = require('@babel/parser');
} catch {
  /* mobile/node_modules isn't installed: skipped below */
}

function sources(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'android' || name === 'ios' || name.startsWith('.')) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (/\.(js|jsx)$/.test(name)) out.push(path);
  }
  return out;
}

const FILES = [join(MOBILE, 'App.js'), join(MOBILE, 'index.js'), ...sources(join(MOBILE, 'src')), ...sources(join(MOBILE, 'modules'))];

test('every phone app source file parses', { skip: parser ? false : 'mobile/node_modules is not installed' }, () => {
  assert.ok(FILES.length > 10, 'found the source files');
  const broken = [];
  for (const file of FILES) {
    try {
      parser.parse(readFileSync(file, 'utf8'), { sourceType: 'module', plugins: ['jsx'] });
    } catch (err) {
      broken.push(`${relative(MOBILE, file)}: ${err.message}`);
    }
  }
  assert.deepEqual(broken, []);
});
