// JSON snapshots for the Remix Studio plan builders (test/fixtures/remix/<name>.json). A changed snapshot means the
// render of an existing recipe changed: bump the matching *_VERSION in src/remix/ (so assets get new ids) and
// regenerate with `UPDATE_REMIX_SNAPSHOTS=1 npm test`.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'remix');

export function matchSnapshot(name, value) {
  const file = path.join(DIR, `${name}.json`);
  const json = `${JSON.stringify(value, null, 1)}\n`;
  if (process.env.UPDATE_REMIX_SNAPSHOTS === '1') {
    writeFileSync(file, json);
    return;
  }
  assert.ok(existsSync(file), `missing snapshot ${name}.json: run UPDATE_REMIX_SNAPSHOTS=1 npm test`);
  assert.deepEqual(JSON.parse(json), JSON.parse(readFileSync(file, 'utf8')), `snapshot ${name} changed`);
}
