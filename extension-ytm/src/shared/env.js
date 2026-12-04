// Extension environment helpers shared by the extension-context bundles (background, welcome page, ISOLATED-world
// bridge, analyzer frame). MAIN-world code (ytm-main, deck-agent) has no extension API and must not rely on `ext`.
//
// `ext` is `browser` in Firefox and `chrome` in Chrome. Both are promise-based for every API used here (MV3).
// Pages such as music.youtube.com expose a partial `window.chrome` object without `runtime.id`, so the lookup only
// accepts a namespace whose `runtime.id` is set.

export const YTM_ORIGIN = 'https://music.youtube.com';
export const YTM_URL = 'https://music.youtube.com/';
export const YTM_MATCH = 'https://music.youtube.com/*';

/** The extension API namespace in `g`, or null outside an extension context. */
export function getExt(g = globalThis) {
  for (const name of ['browser', 'chrome']) {
    const ns = g?.[name];
    if (ns && typeof ns === 'object' && ns.runtime && ns.runtime.id) return ns;
  }
  return null;
}

/** The extension API of this realm (null in pages, MAIN-world scripts and Node). */
export const ext = getExt();

/** 'firefox' | 'chrome' | 'unknown', from the extension base URL (most reliable) or the user agent. */
export function browserName(api = ext, g = globalThis) {
  try {
    const base = api?.runtime?.getURL?.('') || '';
    if (base.startsWith('moz-extension://')) return 'firefox';
    if (base.startsWith('chrome-extension://')) return 'chrome';
  } catch {
    // fall through to the user agent
  }
  const ua = String(g?.navigator?.userAgent || '');
  if (/Firefox\/\d+/.test(ua)) return 'firefox';
  if (/(Chrome|Chromium|Edg)\/\d+/.test(ua)) return 'chrome';
  return 'unknown';
}

/** True for any https://music.youtube.com/... URL. */
export function isYtmUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  try {
    return new URL(url).origin === YTM_ORIGIN;
  } catch {
    return false;
  }
}

/** The host permissions declared in the manifest (the set the welcome page asks for). */
export function hostPermissions(api = ext) {
  const list = api?.runtime?.getManifest?.()?.host_permissions;
  return Array.isArray(list) ? [...list] : [];
}

/** True when every declared host permission is granted. Never throws (false on error). */
export async function hasHostPermissions(api = ext) {
  const origins = hostPermissions(api);
  if (!origins.length) return true;
  try {
    return Boolean(await api.permissions.contains({ origins }));
  } catch {
    return false;
  }
}

/**
 * Focus an open YouTube Music tab (the active one first) or open a new one.
 * Used by the toolbar button and by the welcome page. Returns { action: 'focused'|'opened', tabId }.
 */
export async function focusOrOpenYtm(api = ext) {
  let tabs = [];
  try {
    tabs = (await api.tabs.query({ url: YTM_MATCH })) || [];
  } catch {
    tabs = [];
  }
  const tab = tabs.find((t) => t.active) || tabs[0];
  if (tab) {
    await api.tabs.update(tab.id, { active: true });
    if (api.windows?.update && tab.windowId != null) {
      try {
        await api.windows.update(tab.windowId, { focused: true });
      } catch {
        // focusing the window is best effort
      }
    }
    return { action: 'focused', tabId: tab.id };
  }
  const created = await api.tabs.create({ url: YTM_URL });
  return { action: 'opened', tabId: created?.id };
}

/** Absolute URL of a packaged file, e.g. extUrl('pages/welcome.html'). */
export function extUrl(path, api = ext) {
  return api.runtime.getURL(path);
}

/**
 * Feature checks for the web platform pieces SONARA relies on. Pure over `g` (a window or worker global), so it works
 * in any realm and in tests.
 */
export function features(g = globalThis) {
  const AC = g?.AudioContext || g?.webkitAudioContext;
  const acProto = AC && AC.prototype;
  const media = g?.HTMLMediaElement && g.HTMLMediaElement.prototype;
  return {
    webAudio: typeof AC === 'function',
    outputTimestamp: Boolean(acProto && typeof acProto.getOutputTimestamp === 'function'),
    scriptProcessor: Boolean(acProto && typeof acProto.createScriptProcessor === 'function'),
    mediaElementSource: Boolean(acProto && typeof acProto.createMediaElementSource === 'function'),
    preservesPitch: Boolean(media && ('preservesPitch' in media || 'mozPreservesPitch' in media)),
    worker: typeof g?.Worker === 'function',
    trustedTypes: Boolean(g?.trustedTypes && typeof g.trustedTypes.createPolicy === 'function'),
    subtleCrypto: Boolean(g?.crypto?.subtle && typeof g.crypto.subtle.digest === 'function'),
  };
}
