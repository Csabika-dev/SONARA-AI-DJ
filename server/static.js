// Static file serving for the web app: `/` → web/index.html, `/web/*`, `/src/*`.
// Paths are decoded, resolved and then checked (including after symlink resolution) to stay
// inside the allowed folder; hidden files and directories are never served.

import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

const MOUNTS = ['web', 'src'];

/**
 * Maps a URL pathname to an absolute file path inside `rootDir`, or null if it isn't a
 * servable static path. Pure apart from path math; the caller still checks the filesystem.
 */
export function resolveStaticPath(rootDir, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  if (decoded === '/' || decoded === '/index.html') decoded = '/web/index.html';
  const segments = decoded.split('/').filter(Boolean);
  if (segments.length < 2 || !MOUNTS.includes(segments[0])) return null;
  // Refuse '.', '..', hidden names and Windows drive/stream syntax outright.
  if (segments.some((s) => s.startsWith('.') || s.includes(':'))) return null;
  const base = path.resolve(rootDir, segments[0]);
  const target = path.resolve(base, ...segments.slice(1));
  return isInside(base, target) ? target : null;
}

function isInside(base, target) {
  const rel = path.relative(base, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Serves a static file. Returns true when it answered the request (with the file or a 404),
 * false when the path isn't a static path at all.
 */
export async function serveStatic(req, res, rootDir, pathname) {
  const target = resolveStaticPath(rootDir, pathname);
  if (!target) return false;
  const mount = path.resolve(rootDir, path.relative(rootDir, target).split(path.sep)[0]);
  let info;
  let real;
  try {
    real = await realpath(target);
    const realMount = await realpath(mount);
    if (!isInside(realMount, real)) throw new Error('outside');
    info = await stat(real);
    if (!info.isFile()) throw new Error('not a file');
  } catch {
    notFound(res);
    return true;
  }
  const type = MIME_TYPES[path.extname(real).toLowerCase()] || 'application/octet-stream';
  const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-cache',
    ETag: etag,
  };
  if (type.startsWith('text/html')) {
    headers['X-Frame-Options'] = 'DENY';
    headers['Referrer-Policy'] = 'strict-origin-when-cross-origin'; // YouTube embeds need a referrer
  }
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  res.writeHead(200, { ...headers, 'Content-Length': info.size });
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  createReadStream(real).on('error', () => res.destroy()).pipe(res);
  return true;
}

// ---- /link: the page a phone opens by scanning the pairing QR (docs/QR-LINKING.md)

export const LINK_PATHS = Object.freeze(['/link', '/link/']);

/** Strict headers for /link: own scripts/styles only, no framing, no referrer, never cached. */
export const LINK_PAGE_HEADERS = Object.freeze({
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; "
    + "connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
});

/**
 * Serves web/link/index.html at /link, unauthenticated. The file is static: the pairing code travels only in the
 * URL fragment, which browsers never send, so nothing secret is (or could be) put in this answer.
 */
export async function serveLinkPage(req, res, rootDir) {
  let body;
  try {
    body = await readFile(path.join(rootDir, 'web', 'link', 'index.html'));
  } catch {
    notFound(res);
    return;
  }
  res.writeHead(200, { ...LINK_PAGE_HEADERS, 'Content-Length': body.length });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function notFound(res) {
  const body = JSON.stringify({ error: 'Not found' });
  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}
