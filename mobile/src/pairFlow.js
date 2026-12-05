// Pure decisions for QR / deep-link pairing (see docs/QR-LINKING.md, "Phone side"). No React Native imports:
// remote.js (deep links) and ConnectScreen (scanner, pasted links) call these, test/pairFlow.test.js tests them.
import { normalizePairHost, parsePairLink } from './pairLink.js';

/** Compare two "host[:port]" strings the way pairLink normalises them (case, default port). */
export function sameHost(a, b) {
  const na = typeof a === 'string' ? normalizePairHost(a) : null;
  const nb = typeof b === 'string' ? normalizePairHost(b) : null;
  return !!na && na === nb;
}

/**
 * What to do with a link that arrived (deep link, scanned QR).
 * @param {{ link: {host, code}|null, pairing: {host, token?}|null, status: string, inFlight?: {host, code}|null }} s
 *   status is the client snapshot status ('idle' | 'connecting' | 'connected' | 'reconnecting' | 'unauthorized').
 * @returns {{ action: 'invalid' } | { action: 'busy' } | { action: 'ignore', host } | { action: 'wait', host, code } |
 *           { action: 'pair', host, code, replacing: boolean }}
 *   - invalid: not a SONARA pairing link.
 *   - busy: a pairing is already running; the new link is dropped.
 *   - ignore: this phone is connected to that computer with its saved token; re-pairing would only mint another
 *     token for the same computer.
 *   - wait: this phone holds a token for that computer and is still (re)connecting with it. A link that cold-starts
 *     the app arrives in this state, often because the saved token was revoked: the caller keeps the link and pairs
 *     with it if the computer then rejects the token ('unauthorized'), or drops it once 'connected'.
 *   - pair: pair with the link's host and code. replacing is true when another computer's pairing is in use
 *     (it stays saved until the new pairing succeeds).
 */
export function decideLinkAction({ link, pairing, status, inFlight = null }) {
  if (!link || typeof link.host !== 'string' || typeof link.code !== 'string') return { action: 'invalid' };
  if (inFlight) return { action: 'busy' };
  const hasToken = !!(pairing && pairing.token);
  const usable = hasToken && status !== 'unauthorized' && status !== 'idle';
  if (usable && sameHost(pairing.host, link.host)) {
    if (status === 'connected') return { action: 'ignore', host: link.host };
    return { action: 'wait', host: link.host, code: link.code };
  }
  const replacing = usable && !sameHost(pairing.host, link.host);
  return { action: 'pair', host: link.host, code: link.code, replacing };
}

/** Result of the in-app scanner -> { kind: 'cancel' } | { kind: 'invalid' } | { kind: 'link', link }. */
export function classifyScan(text) {
  if (text == null || text === '') return { kind: 'cancel' };
  const link = parsePairLink(text);
  return link ? { kind: 'link', link } : { kind: 'invalid' };
}

/**
 * A scanner rejection -> 'ignore' (a scan is already open) | 'unavailable' (not in this build) | 'failed'
 * (no Google Play services, the scanner module could not be downloaded, ...).
 */
export function scanErrorKind(err) {
  const code = err && err.code;
  if (code === 'ERR_SCAN_IN_PROGRESS') return 'ignore';
  if (code === 'ERR_SCAN_UNAVAILABLE') return 'unavailable';
  return 'failed';
}

/** Text typed or pasted into the address field: a full SONARA link fills both fields. */
export function splitPastedAddress(text) {
  const link = parsePairLink(text);
  return link ? { host: link.host, code: link.code } : null;
}

/** A pairing rejection -> what ConnectScreen shows: { key, vars } (follows a language switch) | { text }. */
export function pairErrorInfo(err) {
  if (err && err.key) return { key: err.key, vars: err.vars };
  if (err && err.message) return { text: err.message };
  return { key: 'connect.failed' };
}
