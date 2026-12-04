// SONARA for YouTube Music: background (Chrome MV3 service worker and Firefox MV3 event page).
// Uses no service-worker-only or page-only globals. Listeners are registered synchronously at load, which both
// browsers require so the background can be woken by the event.
//
// - Toolbar click on a music.youtube.com tab: toggle the SONARA panel (message to the ISOLATED bridge).
//   If the tab has no bridge (it was open before install or before an extension reload), reload it so the
//   content scripts are injected.
// - Toolbar click elsewhere: focus an open YouTube Music tab, or open a new one.
// - Host permissions missing (Firefox lets the user withhold them): open the welcome page with "Grant access".
// - Install/update: open the welcome page when permissions are missing.
// - Local AI ({ type: 'sonara-llm' } from the bridge): detect / plan with Ollama or LM Studio on this computer
//   (ai/llmService.js), or open the welcome page at its "Local AI" section.
import { ext, isYtmUrl, hasHostPermissions, focusOrOpenYtm } from './shared/env.js';
import { createLlmService } from './ai/llmService.js';
import { LOCAL_AI_ANCHOR } from './ai/messages.js';

export const WELCOME_PAGE = 'pages/welcome.html';
export const TOGGLE_MESSAGE = Object.freeze({ type: 'toggle-panel' });
const NO_RECEIVER = /receiving end does not exist|could not establish connection|no matching message handler/i;

/** True when a tabs.sendMessage failure means "no content script in this tab". */
export function isNoReceiverError(err) {
  return NO_RECEIVER.test(String(err?.message ?? err ?? ''));
}

/**
 * Registers the listeners on `api` and returns the handlers (for tests).
 * @param {object} api  the extension namespace (browser/chrome or a fake)
 * @param {{ log?: (...args: any[]) => void }} [opts]
 */
export function installBackground(api, { log = () => {}, fetchImpl, llm } = {}) {
  /** Opens (or focuses) the welcome page; `anchor` scrolls to a section, e.g. 'local-ai'. */
  async function openWelcome(anchor = '') {
    const url = api.runtime.getURL(WELCOME_PAGE);
    const target = anchor ? `${url}#${anchor}` : url;
    try {
      let open = await api.tabs.query({ url });
      if (!open?.length && anchor) {
        // Chrome ignores the fragment when matching; elsewhere a tab already at #section needs the wildcard.
        try { open = await api.tabs.query({ url: `${url}#*` }); } catch { open = []; }
      }
      if (open && open[0]) {
        await api.tabs.update(open[0].id, anchor ? { active: true, url: target } : { active: true });
        return { action: 'welcome', tabId: open[0].id, reused: true };
      }
    } catch {
      // querying by extension URL is not allowed everywhere: just open a new tab
    }
    const tab = await api.tabs.create({ url: target });
    return { action: 'welcome', tabId: tab?.id, reused: false };
  }

  // Tabs reloaded to inject the content scripts, kept in storage.session (survives the background being suspended,
  // cleared when the browser closes) so a tab is never reloaded twice for the same page load.
  const RELOADED_KEY = 'sonara.ytm.reloadedTabs';
  const reloadedMem = new Map(); // tabId -> url at reload time
  async function wasReloaded(tab) {
    let stored = {};
    try {
      stored = (await api.storage?.session?.get?.(RELOADED_KEY))?.[RELOADED_KEY] || {};
    } catch {
      stored = {};
    }
    const url = reloadedMem.get(tab.id) ?? stored[tab.id];
    return url !== undefined;
  }
  async function markReloaded(tab) {
    reloadedMem.set(tab.id, tab.url || '');
    try {
      const stored = (await api.storage?.session?.get?.(RELOADED_KEY))?.[RELOADED_KEY] || {};
      stored[tab.id] = tab.url || '';
      await api.storage?.session?.set?.({ [RELOADED_KEY]: stored });
    } catch {
      // storage.session is optional
    }
  }

  async function togglePanel(tab) {
    try {
      await api.tabs.sendMessage(tab.id, TOGGLE_MESSAGE);
      return { action: 'toggled', tabId: tab.id };
    } catch (err) {
      if (!isNoReceiverError(err)) {
        log('toggle-panel failed', err);
        return { action: 'error', tabId: tab.id, error: String(err?.message ?? err) };
      }
      // The tab predates the content scripts (fresh install or extension reload): reload it once to inject them.
      if (await wasReloaded(tab)) {
        log('still no SONARA bridge after a reload; not reloading again', tab.id);
        return { action: 'error', tabId: tab.id, error: 'no-bridge' };
      }
      log('no SONARA bridge in tab, reloading it', tab.id);
      await markReloaded(tab);
      await api.tabs.reload(tab.id);
      return { action: 'reloaded', tabId: tab.id };
    }
  }

  async function onActionClicked(tab) {
    if (!(await hasHostPermissions(api))) return openWelcome();
    if (tab && tab.id != null && isYtmUrl(tab.url)) return togglePanel(tab);
    return focusOrOpenYtm(api);
  }

  async function onInstalled(details = {}) {
    if (!(await hasHostPermissions(api))) return { ...(await openWelcome()), reason: details.reason };
    return { action: 'none', reason: details.reason };
  }

  const guard = (fn, name) => (...args) =>
    Promise.resolve()
      .then(() => fn(...args))
      .catch((err) => {
        log(`${name} failed`, err);
        return { action: 'error', error: String(err?.message ?? err) };
      });

  const llmService = createLlmService({
    api,
    log,
    openSetup: () => openWelcome(LOCAL_AI_ANCHOR),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(llm ? { llm } : {}),
  });

  const handlers = {
    onActionClicked: guard(onActionClicked, 'action click'),
    onInstalled: guard(onInstalled, 'install check'),
    onMessage: llmService.onMessage,
    openWelcome,
    togglePanel,
    llm: llmService,
  };

  api.action.onClicked.addListener((tab) => {
    handlers.onActionClicked(tab);
  });
  api.runtime.onInstalled.addListener((details) => {
    handlers.onInstalled(details);
  });
  api.runtime.onMessage?.addListener?.(llmService.onMessage);
  return handlers;
}

if (ext) installBackground(ext, { log: (...a) => console.debug('[SONARA]', ...a) });
