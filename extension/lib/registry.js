// SONARA Capture: deck registry (deck → tab) and a pending-request table. Pure; used by the service worker
// (persisted in chrome.storage.session so it survives service-worker restarts) and by the Node tests.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && typeof module.exports === 'object') module.exports = api;
  else root.SonaraCapture = Object.assign(root.SonaraCapture || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DECKS = ['A', 'B'];

  function validTabId(v) {
    return Number.isInteger(v) && v >= 0;
  }

  function cleanEntry(e) {
    if (!e || typeof e !== 'object' || !validTabId(e.tabId)) return null;
    return {
      tabId: e.tabId,
      windowId: Number.isInteger(e.windowId) ? e.windowId : null,
      openedAt: Number.isFinite(e.openedAt) ? e.openedAt : 0,
      // When the user last invoked the extension on this tab (action click, shortcut, context menu).
      invokedAt: Number.isFinite(e.invokedAt) ? e.invokedAt : 0,
    };
  }

  /**
   * Deck registry. `snapshot` is a previous `toJSON()` (from chrome.storage.session); anything malformed is dropped.
   * One tab can hold at most one deck.
   */
  function createRegistry(snapshot) {
    const decks = { A: null, B: null };
    if (snapshot && typeof snapshot === 'object' && snapshot.decks && typeof snapshot.decks === 'object') {
      for (const d of DECKS) decks[d] = cleanEntry(snapshot.decks[d]);
      if (decks.A && decks.B && decks.A.tabId === decks.B.tabId) decks.B = null;
    }

    return {
      get(deck) {
        return decks[deck] ? { ...decks[deck] } : null;
      },
      /** Assign `tabId` to `deck` (removing it from the other deck if it was there). */
      set(deck, tabId, { windowId = null, now = 0 } = {}) {
        if (!DECKS.includes(deck)) throw new Error(`unknown deck ${deck}`);
        if (!validTabId(tabId)) throw new Error(`bad tab id ${tabId}`);
        for (const d of DECKS) if (d !== deck && decks[d] && decks[d].tabId === tabId) decks[d] = null;
        const prev = decks[deck];
        const same = prev && prev.tabId === tabId;
        decks[deck] = {
          tabId,
          windowId: Number.isInteger(windowId) ? windowId : same ? prev.windowId : null,
          openedAt: same ? prev.openedAt : now,
          invokedAt: same ? prev.invokedAt : 0,
        };
        return this.get(deck);
      },
      deckOfTab(tabId) {
        for (const d of DECKS) if (decks[d] && decks[d].tabId === tabId) return d;
        return null;
      },
      /** Forget a tab. Returns the deck it held, or null. */
      removeTab(tabId) {
        const d = this.deckOfTab(tabId);
        if (d) decks[d] = null;
        return d;
      },
      clear(deck) {
        decks[deck] = null;
      },
      markInvoked(deck, now) {
        if (decks[deck]) decks[deck].invokedAt = now;
      },
      /** Decks that have no tab. */
      missing() {
        return DECKS.filter((d) => !decks[d]);
      },
      /**
       * A deck tab that lost its registry entry (extension reload, SW state wiped) can reclaim its deck from the
       * hint the relay kept in the tab's sessionStorage, but only if that deck is free or its tab is gone.
       * Not used by the service worker any more: a tab-supplied hint is not trusted (the page can write it and
       * duplicated tabs copy it). Orphaned deck tabs are recovered in openDecks by their title instead.
       */
      canAdopt(deck, tabId, tabExists) {
        if (!DECKS.includes(deck) || !validTabId(tabId)) return false;
        if (this.deckOfTab(tabId)) return false;
        const cur = decks[deck];
        return !cur || !tabExists(cur.tabId);
      },
      toJSON() {
        return { decks: { A: decks.A && { ...decks.A }, B: decks.B && { ...decks.B } } };
      },
    };
  }

  /**
   * Table of requests waiting for an answer, with deadlines. Ids are generated here (`<instance>-s1`, …). The
   * random per-instance prefix keeps a late answer meant for a previous service-worker instance (a deck agent
   * finishing a load across a restart) from matching a new request that reused the same counter value.
   */
  function createPendingTable() {
    const items = new Map();
    const instance = Math.random().toString(36).slice(2, 8) || 'x';
    let seq = 0;
    return {
      add(meta, timeoutMs, now) {
        const id = `${instance}-s${++seq}`;
        items.set(id, { ...meta, id, deadline: now + timeoutMs });
        return id;
      },
      get(id) {
        return items.get(id) || null;
      },
      take(id) {
        const it = items.get(id);
        if (!it) return null;
        items.delete(id);
        return it;
      },
      /** Remove and return every item past its deadline. */
      expire(now) {
        const out = [];
        for (const [id, it] of items) {
          if (it.deadline <= now) {
            items.delete(id);
            out.push(it);
          }
        }
        return out;
      },
      /** Remove and return every item matching `pred`. */
      removeWhere(pred) {
        const out = [];
        for (const [id, it] of items) {
          if (pred(it)) {
            items.delete(id);
            out.push(it);
          }
        }
        return out;
      },
      list() {
        return [...items.values()];
      },
      get size() {
        return items.size;
      },
    };
  }

  return { createRegistry, createPendingTable };
});
