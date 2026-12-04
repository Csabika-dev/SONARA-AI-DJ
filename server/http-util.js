// Small HTTP helpers shared by the route handlers (no framework).

/** An error that carries an HTTP status; its message is safe to show to clients. */
export class HttpError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

export function sendJson(res, status, body, headers = {}) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    ...BASE_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    ...headers,
  });
  res.end(res.req?.method === 'HEAD' ? undefined : data);
}

export function sendError(res, err) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const status = err instanceof HttpError ? err.status : 500;
  const message = err instanceof HttpError ? err.message : 'Internal server error';
  sendJson(res, status, { error: message }, err.headers || {});
}

/**
 * Reads the request body into a Buffer, refusing anything larger than `limit` bytes.
 * Checks Content-Length up front and the streamed size as it arrives.
 */
export function readBody(req, limit) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    return Promise.reject(new HttpError(413, `Body larger than ${limit} bytes`));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        req.removeAllListeners('data');
        req.resume();
        reject(new HttpError(413, `Body larger than ${limit} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Reads and parses a JSON object body; anything else is a 400. */
export async function readJson(req, limit = 16 * 1024) {
  const buf = await readBody(req, limit);
  let value;
  try {
    value = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Body must be valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'Body must be a JSON object');
  }
  return value;
}

/** True when the TCP peer is this machine. */
export function isLoopbackAddress(address) {
  if (!address) return false;
  return address === '::1' || address === '127.0.0.1' || address.startsWith('127.') || address === '::ffff:127.0.0.1'
    || /^::ffff:127\./.test(address);
}

/**
 * True when the Host header names this machine. Checked together with the peer address so a
 * DNS-rebinding page (evil.example resolving to 127.0.0.1) can't read loopback-only answers.
 */
export function isLoopbackHost(hostHeader) {
  if (!hostHeader) return false;
  const host = hostHeader.startsWith('[')
    ? hostHeader.slice(1, hostHeader.indexOf(']'))
    : hostHeader.split(':')[0];
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host) || host.endsWith('.localhost');
}

export function isLocalRequest(req) {
  return isLoopbackAddress(req.socket.remoteAddress) && isLoopbackHost(req.headers.host);
}

/** Bearer token from the Authorization header, or null. */
export function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m ? m[1] : null;
}

/** Client IP for rate limiting (the direct peer; proxies are not supported). */
export function clientIp(req) {
  const addr = req.socket.remoteAddress || 'unknown';
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr;
}
