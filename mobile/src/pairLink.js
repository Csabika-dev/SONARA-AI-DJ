// Pure parser for the QR / deep links that pair the phone with SONARA (see docs/QR-LINKING.md).
// Accepted forms (nothing else):
//   http(s)://<host[:port]>/link#c=<6 digits>   - what the computer shows as a QR code (no port: 80 / 443)
//   sonara://pair?h=<host[:port]>&c=<6 digits>   - the app deep link (the /link page opens it)
// The host is an IPv4 address or a DNS hostname with an optional port (default 4870). IPv6, user info,
// other schemes and anything malformed is rejected. No React Native imports: tested with node --test.
import { DEFAULT_PORT } from './client.js';

export const MAX_LINK_LENGTH = 512;

const CODE_RE = /^[0-9]{6}$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function validIpv4(s) {
  const m = IPV4_RE.exec(s);
  if (!m) return false;
  return m.slice(1).every((o) => (o.length === 1 || o[0] !== '0') && Number(o) <= 255);
}

function validHostname(s) {
  if (s.length > 253) return false;
  const labels = s.split('.');
  if (!labels.every((l) => LABEL_RE.test(l))) return false;
  // All-numeric dotted names that are not a valid IPv4 address (e.g. 999.1.1.1, 1.2.3) are typos, not hosts.
  if (labels.every((l) => /^\d+$/.test(l))) return false;
  return true;
}

/**
 * Validate and normalise "host" or "host:port" -> "host:port" (lower case, default port 4870), or null.
 */
export function normalizePairHost(input) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  // Printable ASCII only, checked before lower-casing (U+212A KELVIN SIGN lower-cases to "k").
  if (!/^[!-~]+$/.test(trimmed)) return null;
  const s = trimmed.toLowerCase();
  if (s.length > 260) return null;
  const m = /^([^:]+)(?::(\d{1,5}))?$/.exec(s);
  if (!m) return null;
  const name = m[1];
  if (!validIpv4(name) && !validHostname(name)) return null;
  let port = DEFAULT_PORT;
  if (m[2] !== undefined) {
    if (m[2].length > 1 && m[2][0] === '0') return null;
    port = Number(m[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  return `${name}:${port}`;
}

export function isPairCode(code) {
  return typeof code === 'string' && CODE_RE.test(code);
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return null;
  }
}

/** "a=1&b=2" -> Map; null when a key repeats or a value cannot be decoded. */
function parseParams(str) {
  const out = new Map();
  if (!str) return out;
  for (const part of str.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const key = safeDecode(eq >= 0 ? part.slice(0, eq) : part);
    const value = safeDecode(eq >= 0 ? part.slice(eq + 1) : '');
    if (key === null || value === null) return null;
    if (out.has(key)) return null;
    out.set(key, value);
  }
  return out;
}

function result(rawHost, rawCode) {
  if (typeof rawHost !== 'string' || typeof rawCode !== 'string') return null;
  // After percent-decoding: no whitespace, control or non-ASCII characters (e.g. %20, %0A, U+212A).
  if (/[^!-~]/.test(rawHost)) return null;
  const host = normalizePairHost(rawHost);
  if (!host || !isPairCode(rawCode)) return null;
  return { host, code: rawCode };
}

// sonara://pair?h=..&c=..  (also tolerates "sonara://pair/?...")
const DEEP_RE = /^sonara:\/\/pair\/?\?([^#]*)$/i;
// http(s)://authority/link[/][?query]#fragment
const HTTP_RE = /^https?:\/\/([^/?#]+)\/link\/?(?:\?[^#]*)?#(.*)$/i;

/**
 * Parse scanned QR text or an incoming deep link.
 * @param {unknown} text
 * @returns {{ host: string, code: string } | null}
 */
export function parsePairLink(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (!s || s.length > MAX_LINK_LENGTH) return null;
  // No whitespace or control characters anywhere inside a link.
  if (/[\s\u0000-\u001f\u007f]/.test(s)) return null;

  let m = DEEP_RE.exec(s);
  if (m) {
    const params = parseParams(m[1]);
    if (!params) return null;
    return result(params.get('h'), params.get('c'));
  }

  m = HTTP_RE.exec(s);
  if (m) {
    const authority = m[1];
    if (authority.includes('@')) return null; // no user info ("evil@host")
    const params = parseParams(m[2]);
    if (!params) return null;
    // No port in a web address means the scheme's default (80 / 443), not SONARA's 4870.
    const withPort = /:\d+$/.test(authority) ? authority : `${authority}:${/^https/i.test(s) ? 443 : 80}`;
    return result(withPort, params.get('c'));
  }

  return null;
}

/** sonara://pair?h=<host:port>&c=<code>. Throws TypeError on an invalid host or code. */
export function buildDeepLink(host, code) {
  const h = normalizePairHost(host);
  if (!h) throw new TypeError('invalid host');
  if (!isPairCode(code)) throw new TypeError('invalid code');
  return `sonara://pair?h=${h}&c=${code}`; // h is [a-z0-9.-]:port, no encoding needed
}

/** http://<host:port>/link#c=<code> - the QR form. Throws TypeError on an invalid host or code. */
export function buildLinkUrl(host, code) {
  const h = normalizePairHost(host);
  if (!h) throw new TypeError('invalid host');
  if (!isPairCode(code)) throw new TypeError('invalid code');
  return `http://${h}/link#c=${code}`;
}
