// Saving the taste profile (PUT /api/taste) from the host page, including while the page is being hidden or closed.
// Browsers cancel ordinary requests when a page unloads; `fetch(..., { keepalive: true })` outlives the page but its
// body is capped (64 KB per page in total). So: keepalive when the document fits, an ordinary PUT otherwise
// (explicit signals are saved within a fraction of a second anyway, see createTasteStore explicitDebounceMs).

import { utf8Length } from '../src/engine/taste.js';

/** Stay clearly below the browsers' 64 KB keepalive budget (shared with any other keepalive request). */
export const KEEPALIVE_MAX_BYTES = 60 * 1024;

/**
 * createTasteSaver({ api, fetch }) → save(doc, { keepalive }) for createTasteStore.
 * `api` is the page's API client (put, url, token); `fetch` defaults to the global one.
 */
export function createTasteSaver({ api, fetch: fetchImpl = globalThis.fetch?.bind(globalThis) } = {}) {
  return function saveTaste(doc, { keepalive = false } = {}) {
    if (keepalive && typeof fetchImpl === 'function') {
      const body = JSON.stringify(doc);
      if (utf8Length(body) <= KEEPALIVE_MAX_BYTES) {
        const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
        if (api.token) headers.Authorization = `Bearer ${api.token}`;
        return fetchImpl(api.url('/api/taste'), { method: 'PUT', keepalive: true, headers, body }).then((res) => {
          if (!res.ok) throw new Error(`PUT /api/taste failed: HTTP ${res.status}`);
          return null;
        });
      }
    }
    return api.put('/api/taste', doc);
  };
}
