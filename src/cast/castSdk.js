// Google's Cast Web Sender SDK, loaded on first use (only when the listener presses Cast). It exists only in Chrome
// and Chromium-based browsers (Edge too); elsewhere it never reports available and the caller explains that.
// The SDK picks the device (Chrome's own device dialog) and tells the Chromecast what to play; the audio itself comes
// from SONARA's server on the local network (server/cast.js).

export const CAST_SDK_URL = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
const LOAD_TIMEOUT_MS = 15000;

let loading = null;

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** True when this browser can run the Cast sender at all (Chrome/Chromium; Firefox and Safari can't). */
export function browserCanCast(win = globalThis.window) {
  const ua = String(win?.navigator?.userAgent || '');
  return /\bChrom(e|ium)\//.test(ua) && !/\bFirefox\//.test(ua);
}

/**
 * loadCastSdk({ window, document, timers }) → Promise<{ cast, chrome }> with the framework ready.
 * Rejects code 'CAST_UNSUPPORTED' (not Chrome / SDK says unavailable) or 'CAST_SDK_FAILED' (blocked, offline).
 */
export function loadCastSdk({ window: win = globalThis.window, document: doc = globalThis.document, timers = globalThis } = {}) {
  if (win?.cast?.framework && win?.chrome?.cast) return Promise.resolve({ cast: win.cast, chrome: win.chrome });
  if (loading) return loading;
  if (!browserCanCast(win)) return Promise.reject(codedError('CAST_UNSUPPORTED', 'Casting needs Chrome or Edge'));
  loading = new Promise((resolve, reject) => {
    const timer = timers.setTimeout(() => {
      loading = null;
      reject(codedError('CAST_SDK_FAILED', 'Google Cast did not load. Check the internet connection or content blockers.'));
    }, LOAD_TIMEOUT_MS);
    win.__onGCastApiAvailable = (available) => {
      timers.clearTimeout(timer);
      if (!available || !win.cast?.framework) {
        loading = null;
        reject(codedError('CAST_UNSUPPORTED', 'Google Cast is not available in this browser'));
        return;
      }
      resolve({ cast: win.cast, chrome: win.chrome });
    };
    const script = doc.createElement('script');
    script.src = CAST_SDK_URL;
    script.async = true;
    script.onerror = () => {
      timers.clearTimeout(timer);
      loading = null;
      reject(codedError('CAST_SDK_FAILED', 'Google Cast did not load. Check the internet connection or content blockers.'));
    };
    doc.head.append(script);
  });
  return loading;
}

/** Test hook: forget a finished or failed load. */
export function resetCastSdk() {
  loading = null;
}
