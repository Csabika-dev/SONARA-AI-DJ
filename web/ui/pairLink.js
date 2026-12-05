// The phone pairing link (docs/QR-LINKING.md): what the pairing QR holds and what the /link page opens.
//   QR:        http://<pc-lan-ip>:<port>/link#c=<6 digits>   (the code rides in the fragment: never sent to a server)
//   App:       sonara://pair?h=<host:port>&c=<6 digits>
//   Android:   intent://pair?h=…&c=…#Intent;scheme=sonara;package=com.sonara.remote;S.browser_fallback_url=<APK>;end
// Pure helpers, shared by the Settings / welcome-guide QR (web/ui/pairQr.js) and the /link page (web/link/link.js).

export const APP_PACKAGE = 'com.sonara.remote';
export const APK_URL = 'https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest/download/sonara-remote.apk';

const CODE_RE = /^\d{6}$/;
// a host name or IPv4 address with an optional port (no IPv6: the phone parser rejects it); nothing that could break out of a URL or an intent string.
const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)(?::\d{1,5})?$/;

export const isPairCode = (code) => CODE_RE.test(String(code ?? ''));
export const isPairHost = (host) => typeof host === 'string' && host.length <= 270 && HOST_RE.test(host);

/** "http://192.168.1.20:4870" (a /api/host-token lanUrls entry) + "123456" -> the QR text; null when either is unusable. */
export function pairLinkUrl(baseUrl, code) {
  if (!isPairCode(code)) return null;
  let url;
  try { url = new URL(String(baseUrl)); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  // Write the port even when it is the scheme's default (URL.host drops :80 / :443): the app assumes 4870 otherwise.
  const host = `${url.hostname}:${url.port || (url.protocol === 'https:' ? 443 : 80)}`;
  if (!isPairHost(host)) return null;
  return `${url.protocol}//${host}/link#c=${code}`;
}

/** The 6-digit code from a /link page fragment ("#c=123456"), or null. */
export function parseLinkFragment(hash) {
  const raw = String(hash ?? '').replace(/^#/, '');
  const code = new URLSearchParams(raw).get('c');
  return isPairCode(code) ? code : null;
}

/** sonara://pair?h=<host:port>&c=<code>, or null. */
export function appDeepLink(host, code) {
  if (!isPairHost(host) || !isPairCode(code)) return null;
  return `sonara://pair?h=${host}&c=${code}`;
}

/** The Android intent: opens SONARA Remote, or the APK download when the app is not installed. */
export function androidIntentUrl(host, code) {
  if (!isPairHost(host) || !isPairCode(code)) return null;
  return `intent://pair?h=${host}&c=${code}#Intent;scheme=sonara;package=${APP_PACKAGE};`
    + `S.browser_fallback_url=${encodeURIComponent(APK_URL)};end`;
}

/** "http://192.168.1.20:4870" -> "192.168.1.20:4870" (what a person types in the app). */
export function hostOf(baseUrl) {
  try { return new URL(String(baseUrl)).host; } catch { return ''; }
}
