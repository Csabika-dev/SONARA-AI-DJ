import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createServer } from '../server/index.js';
import { resolveStaticPath } from '../server/static.js';

const quiet = () => {};

/** Sends a raw request line so the path reaches the server exactly as written. */
function rawGet(port, target) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    socket.on('data', (d) => { data += d; });
    socket.on('end', () => {
      const status = Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1]);
      resolve({ status, body: data.slice(data.indexOf('\r\n\r\n') + 4), head: data.slice(0, data.indexOf('\r\n\r\n')) });
    });
    socket.on('error', reject);
  });
}

describe('static file serving', () => {
  let app;
  let root;
  let symlinkMade = false;

  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'sonara-static-'));
    await mkdir(path.join(root, 'web', 'ui'), { recursive: true });
    await mkdir(path.join(root, 'src', 'engine'), { recursive: true });
    await mkdir(path.join(root, 'data'), { recursive: true });
    await writeFile(path.join(root, 'web', 'index.html'), '<!doctype html><title>SONARA</title>');
    await writeFile(path.join(root, 'web', 'ui', 'live.js'), 'export const live = 1;');
    await writeFile(path.join(root, 'web', 'styles.css'), 'body{}');
    await writeFile(path.join(root, 'web', '.env'), 'SECRET=1');
    await writeFile(path.join(root, 'src', 'engine', 'tempo.js'), 'export const t = 1;');
    await writeFile(path.join(root, 'secret.txt'), 'TOP SECRET');
    await writeFile(path.join(root, 'data', 'tokens.json'), '{"tokens":[]}');
    // A directory link pointing outside the served folder ('junction' needs no privilege on Windows).
    await mkdir(path.join(root, 'outside'), { recursive: true });
    await writeFile(path.join(root, 'outside', 'secret.txt'), 'TOP SECRET');
    try {
      await symlink(path.join(root, 'outside'), path.join(root, 'web', 'linked'), 'junction');
      symlinkMade = true;
    } catch {
      symlinkMade = false;
    }
    app = await createServer({ port: 0, host: '127.0.0.1', rootDir: root, dataDir: path.join(root, 'data'), musicDir: path.join(root, 'web'), log: quiet });
    await app.ready;
  });

  after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  test('serves the app with correct MIME types', async () => {
    const index = await fetch(`${app.url}/`);
    assert.equal(index.status, 200);
    assert.equal(index.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
    assert.match(await index.text(), /SONARA/);

    const js = await fetch(`${app.url}/web/ui/live.js`);
    assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8');
    const css = await fetch(`${app.url}/web/styles.css`);
    assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
    const src = await fetch(`${app.url}/src/engine/tempo.js`);
    assert.equal(src.status, 200);
    assert.equal(await src.text(), 'export const t = 1;');
  });

  test('supports conditional requests', async () => {
    const first = await fetch(`${app.url}/web/styles.css`);
    const etag = first.headers.get('etag');
    const second = await fetch(`${app.url}/web/styles.css`, { headers: { 'If-None-Match': etag } });
    assert.equal(second.status, 304);
  });

  test('refuses every traversal attempt', async () => {
    const attempts = [
      '/web/../secret.txt',
      '/web/%2e%2e/secret.txt',
      '/web/%2E%2E%2Fsecret.txt',
      '/web/..%2fsecret.txt',
      '/web/..%5csecret.txt',
      '/web/%5c..%5csecret.txt',
      '/src/../../secret.txt',
      '/%2e%2e/secret.txt',
      '/web/....//secret.txt',
      '/web/.env',
      '/web/%2eenv',
      '/web/%00index.html',
      '/data/tokens.json',
      '/secret.txt',
      '/web/C:%5cWindows%5cwin.ini',
      '/web/%252e%252e/secret.txt',
      '/web/ui/',
      '/web',
    ];
    for (const target of attempts) {
      const res = await rawGet(app.port, target);
      assert.ok(res.status === 404 || res.status === 400, `${target} â†’ ${res.status}`);
      assert.ok(!res.body.includes('TOP SECRET') && !res.body.includes('SECRET=1') && !res.body.includes('tokens'), target);
    }
  });

  test('does not follow links out of the served folder', async (t) => {
    if (!symlinkMade) {
      t.skip('links not permitted on this system');
      return;
    }
    const res = await rawGet(app.port, '/web/linked/secret.txt');
    assert.equal(res.status, 404);
    assert.ok(!res.body.includes('TOP SECRET'));
  });

  test('resolveStaticPath only maps into /web and /src', () => {
    const r = path.resolve('/app');
    assert.equal(resolveStaticPath(r, '/'), path.join(r, 'web', 'index.html'));
    assert.equal(resolveStaticPath(r, '/web/app.js'), path.join(r, 'web', 'app.js'));
    assert.equal(resolveStaticPath(r, '/src/audio/engine.js'), path.join(r, 'src', 'audio', 'engine.js'));
    for (const bad of ['/server/index.js', '/web/../server/ws.js', '/web/%2e%2e/x', '/web/a%5c..%5c..%5cx', '/web/%ZZ', '/web', '/node_modules/zod/index.js', '/web/.git/config']) {
      assert.equal(resolveStaticPath(r, bad), null, bad);
    }
  });

  test('unknown API routes and methods answer JSON errors', async () => {
    const missing = await fetch(`${app.url}/api/nope`);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'Not found' });
    const wrongMethod = await fetch(`${app.url}/api/health`, { method: 'DELETE' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'GET');
  });
});
