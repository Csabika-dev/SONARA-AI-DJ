// MAIN-world entry on music.youtube.com (bundled by build.mjs to content/ytm-main.js, document_idle).
// Wires the real factories from every module into createApp() and starts it. Nothing is exposed on window.

import { createApp } from './controller.js';
import { mountUi } from '../ui/panel.js';
import { createStorageClient } from '../storage/client.js';
import { makeSecret } from '../shared/protocol.js';
import { createInnertube } from '../ytm/innertube.js';
import { createYtmApi } from '../ytm/api.js';
import { parseSourceUrl } from '../ytm/urls.js';
import { createTasteStore } from '../taste/taste.js';
import { createAnalysisCache } from '../catalog/analysisCache.js';
import { createYtmCatalog } from '../catalog/catalog.js';
import { createPrelistener } from '../performer/prelisten.js';
import { createDeckController } from '../performer/deckController.js';
import { createYtmPerformer } from '../performer/performer.js';
import { createHostGuard } from '../performer/hostPlayer.js';
import { createAnalyzerClient } from '../analyzer/client.js';

const FLAG = Symbol.for('sonara.ytm.app');

export function boot(win = window, doc = document) {
  // Top frame of music.youtube.com only, and only once (the SPA never reloads the script, but be safe).
  if (win.top !== win || win[FLAG] || win.location?.hostname !== 'music.youtube.com') return null;
  Object.defineProperty(win, FLAG, { value: true, configurable: false, enumerable: false });
  const app = createApp({
    win,
    doc,
    deps: {
      mountUi, createStorageClient, makeSecret, createInnertube, createYtmApi, parseSourceUrl, createTasteStore,
      createAnalysisCache, createYtmCatalog, createPrelistener, createDeckController, createYtmPerformer,
      createHostGuard, createAnalyzerClient,
    },
  });
  app.init().catch((e) => console.error('[SONARA] failed to start:', e));
  return app;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') boot(window, document);
