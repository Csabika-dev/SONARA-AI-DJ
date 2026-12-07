// SONARA on the phone: how the engine page is loaded into the WebView (pure JavaScript, tested with node:test).
//
// The page is an HTML string (mobile/assets/standalone/engineHtml.js) loaded with a base URL, and the base URL is
// the page's origin:
//   - your own music: the app's cache folder (file://). The decks and the analyzer read the cached track copies
//     from there, which only a file:// page may do (WebView file access is switched on for this mode only).
//   - YouTube Music: https://localhost/. The YouTube IFrame player refuses pages without an http(s) origin and
//     referrer (player error 152/153); localhost is an origin YouTube accepts for embeds, and no request ever goes
//     to it (the page itself comes from the app). File access is off in this mode.

export const YOUTUBE_BASE_URL = 'https://localhost/';

export function engineBaseUrl(source, cacheDir) {
  if (source === 'youtube') return YOUTUBE_BASE_URL;
  const dir = String(cacheDir || '');
  if (!/^file:\/\//.test(dir)) throw new Error('The engine needs the app cache folder as a file:// uri');
  return dir.endsWith('/') ? dir : `${dir}/`;
}

/** The page with its boot settings (window.SONARA_BOOT) in a first inline script. */
export function engineDocument(html, { source }) {
  const boot = JSON.stringify({ source: source === 'youtube' ? 'youtube' : 'local' }).replace(/</g, '\\u003c');
  const tag = `<script>window.SONARA_BOOT=${boot};</script>`;
  const text = String(html);
  const at = text.indexOf('<head>');
  if (at < 0) throw new Error('The engine page has no <head>');
  return `${text.slice(0, at + 6)}\n${tag}${text.slice(at + 6)}`;
}

/**
 * May the engine WebView load this request? -> 'allow' | 'external' (open in the browser) | 'block'.
 * The engine page is loaded once from a string; any later top-frame navigation (a tap on the YouTube player's title
 * or logo, a link in a tag) would replace the mixer and hand the page bridge to someone else's page. Inner frames
 * (the YouTube players) load freely; Android only asks for the top frame anyway.
 */
export function engineNavigation(request, baseUrl) {
  const req = request && typeof request === 'object' ? request : {};
  const url = String(req.url || '');
  if (req.isTopFrame === false) return 'allow';
  if (url === 'about:blank' || url === 'about:srcdoc' || (baseUrl && url === baseUrl)) return 'allow';
  if (/^https?:\/\//i.test(url)) return 'external';
  return 'block';
}

/**
 * Did a bridge message come from the engine page itself? `url` is the WebView's nativeEvent.url (the sending
 * frame's origin on Android, e.g. "https://localhost" or "file://"). Messages from any other origin (a YouTube
 * frame, a page that got loaded somehow) are dropped. An empty url (no origin reported) is accepted.
 */
export function isEngineMessage(url, baseUrl) {
  const u = String(url || '');
  if (!u) return true;
  const base = String(baseUrl || '');
  // A file:// page has an opaque origin: reported as "file://" (or "null" on some WebView versions).
  if (/^file:/i.test(base)) return /^file:/i.test(u) || u === 'null';
  const origin = base.replace(/^(https?:\/\/[^/?#]+).*$/i, '$1').toLowerCase();
  const low = u.toLowerCase();
  return low === origin || low.startsWith(`${origin}/`);
}
