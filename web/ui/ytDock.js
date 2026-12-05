// YouTube player dock. In plain YouTube mode the two official IFrame players ARE the decks: the music plays from
// them, so they must stay on screen while a set plays. YouTube's API terms ask for a visible, unobscured player of
// at least 200x200 px, so the dock never hides, fades or shrinks them below that. Instead it keeps them out of the
// way: the page reserves a strip at the bottom for the dock (nothing scrolls under it, drawers, dialogs and toasts
// stop above it), the listener can minimise both players to 200x200 and move the dock to the other bottom corner.
// On narrow screens the dock sits in the page flow under the views instead of floating.
//
// Moving or resizing only changes attributes and CSS custom properties on existing elements. The iframes are never
// recreated, re-parented or reloaded, so the music keeps playing.
//
// The pure helpers (prefs, toggles, sizes, labels) are Node-testable; createYouTubeDock wires them to the DOM.

import { h } from './dom.js';
import { onLanguageChange, t } from '../i18n/index.js';

export const YT_DOCK_KEY = 'sonara.ytDock';
export const DOCK_SIZES = Object.freeze(['full', 'mini']);
export const DOCK_CORNERS = Object.freeze(['left', 'right']);
export const DEFAULT_DOCK = Object.freeze({ size: 'full', corner: 'left' });

/** YouTube's minimum embedded player size (both sides, CSS px). */
export const YT_MIN_PLAYER_PX = 200;

/** Player size per dock size. Never below YT_MIN_PLAYER_PX on either side. */
export const DOCK_PLAYER_PX = Object.freeze({
  full: Object.freeze({ width: 384, height: 216 }), // 16:9
  mini: Object.freeze({ width: YT_MIN_PLAYER_PX, height: YT_MIN_PLAYER_PX }),
});

/** Dock chrome around the players (padding + border, top and bottom) and its distance from the window edge. */
export const DOCK_CHROME_PX = 18;
export const DOCK_EDGE_PX = 16;
/** Gap between the reserved strip and the page content above it. */
export const DOCK_GAP_PX = 12;

/** Dictionary keys the dock uses (kept here so tests can check en/hu stay in step). */
export const DOCK_I18N_KEYS = Object.freeze([
  'ytDock.label', 'ytDock.controls', 'ytDock.minimise', 'ytDock.expand', 'ytDock.moveLeft', 'ytDock.moveRight', 'ytDock.why',
]);

/** Any value -> a valid { size, corner } (unknown fields fall back to the default). */
export function normalizeDock(value) {
  const v = value && typeof value === 'object' ? value : {};
  return {
    size: DOCK_SIZES.includes(v.size) ? v.size : DEFAULT_DOCK.size,
    corner: DOCK_CORNERS.includes(v.corner) ? v.corner : DEFAULT_DOCK.corner,
  };
}

/** Reads the saved choice from a Web Storage (getItem/setItem). Missing, broken or blocked storage -> default. */
export function loadDockPrefs(storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem?.(YT_DOCK_KEY);
    return normalizeDock(raw ? JSON.parse(raw) : null);
  } catch {
    return normalizeDock(null);
  }
}

export function saveDockPrefs(prefs, storage = globalThis.localStorage) {
  try { storage?.setItem?.(YT_DOCK_KEY, JSON.stringify(normalizeDock(prefs))); } catch { /* private mode or quota: in memory only */ }
}

export const toggleDockSize = (prefs) => ({ ...normalizeDock(prefs), size: normalizeDock(prefs).size === 'full' ? 'mini' : 'full' });
export const toggleDockCorner = (prefs) => ({ ...normalizeDock(prefs), corner: normalizeDock(prefs).corner === 'left' ? 'right' : 'left' });

/** The dock shows only while a plain-YouTube set runs and the players exist. */
export function dockVisible({ provider, running, players = 0 } = {}) {
  return provider === 'youtube' && Boolean(running) && players > 0;
}

/** Size of each player for a dock size (clamped to the YouTube minimum). */
export function dockPlayerSize(prefs) {
  const { width, height } = DOCK_PLAYER_PX[normalizeDock(prefs).size];
  return { width: Math.max(width, YT_MIN_PLAYER_PX), height: Math.max(height, YT_MIN_PLAYER_PX) };
}

/** Height of the bottom strip the page keeps free for the floating dock. */
export function dockReservePx(prefs) {
  return dockPlayerSize(prefs).height + DOCK_CHROME_PX + DOCK_EDGE_PX + DOCK_GAP_PX;
}

/** Dictionary keys for the two buttons: each names what a press will do. */
export function dockButtonKeys(prefs) {
  const p = normalizeDock(prefs);
  return {
    size: p.size === 'full' ? 'ytDock.minimise' : 'ytDock.expand',
    corner: p.corner === 'left' ? 'ytDock.moveRight' : 'ytDock.moveLeft',
  };
}

/** Layouts where the dock sits in the page flow instead of floating (phones, short windows). Kept in step with the
 *  media query in web/styles/shell.css. */
export const DOCK_IN_PAGE_QUERY = '(max-width: 600px), (max-height: 600px)';

/**
 * In-page dock + a full-screen drawer or dialog opening: how far to scroll (px, negative = up) so the dock is out of
 * the window instead of under the overlay. 0 when the dock is not in view.
 */
export function dockClearScroll({ top, bottom }, viewportHeight) {
  if (!(bottom > 0) || !(top < viewportHeight)) return 0;
  return Math.min(0, top - viewportHeight);
}

// ---------------------------------------------------------------------------------------------------------------------

const ICONS = {
  // minimise: two arrows pointing in; expand: two arrows pointing out
  mini: 'M9.5 2.5v4h4M6.5 13.5v-4h-4M9.5 6.5l4.5-4.5M6.5 9.5L2 14',
  full: 'M10 2h4v4M6 14H2v-4M14 2L9 7M2 14l5-5',
  // move: an arrow towards the other corner
  right: 'M2 8h11M9 4l4 4-4 4',
  left: 'M14 8H3M7 4L3 8l4 4',
};

function icon(d) {
  const svg = document.createElementNS?.('http://www.w3.org/2000/svg', 'svg') ?? document.createElement('svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS?.('http://www.w3.org/2000/svg', 'path') ?? document.createElement('path');
  path.setAttribute('d', d);
  svg.append(path);
  return { svg, path };
}

/**
 * createYouTubeDock({ dock, players, doc?, storage? }) -> { update(state), prefs(), setPrefs(p), toggleSize(), toggleCorner() }
 * `dock` is the #yt-dock element, `players` the #yt-players container the YouTube performer fills.
 */
export function createYouTubeDock({ dock, players, doc = globalThis.document, storage = globalThis.localStorage } = {}) {
  if (!dock || !players) throw new Error('createYouTubeDock: dock and players elements required');
  let prefs = loadDockPrefs(storage);
  let last = { provider: null, running: false };

  const sizeIcon = icon(ICONS.mini);
  const cornerIcon = icon(ICONS.right);
  const sizeBtn = h('button.yt-dock-btn.yt-dock-size.tip', { type: 'button', onclick: () => toggleSize() }, sizeIcon.svg);
  const cornerBtn = h('button.yt-dock-btn.yt-dock-move.tip', { type: 'button', onclick: () => toggleCorner() }, cornerIcon.svg);
  // A plain labelled group: each button is its own Tab stop (a toolbar role would promise arrow-key navigation).
  const rail = h('div.yt-dock-rail', { role: 'group' }, sizeBtn, cornerBtn);
  dock.insertBefore(rail, players);

  function syncLabels() {
    const keys = dockButtonKeys(prefs);
    for (const [btn, key] of [[sizeBtn, keys.size], [cornerBtn, keys.corner]]) {
      const text = t(key);
      if (btn.getAttribute('aria-label') !== text) btn.setAttribute('aria-label', text);
      if (btn.dataset.tip !== text) btn.dataset.tip = text;
    }
    rail.setAttribute('aria-label', t('ytDock.controls'));
    dock.setAttribute('aria-description', t('ytDock.why'));
  }

  function apply() {
    const { width, height } = dockPlayerSize(prefs);
    dock.dataset.size = prefs.size;
    dock.dataset.corner = prefs.corner;
    // No aria-pressed: the label already says what a press does ("Minimise" / "Expand"), a pressed state on top of a
    // changing label would read as a contradiction.
    sizeIcon.path.setAttribute('d', prefs.size === 'full' ? ICONS.mini : ICONS.full);
    cornerIcon.path.setAttribute('d', prefs.corner === 'left' ? ICONS.right : ICONS.left);
    const root = doc.documentElement;
    root?.style?.setProperty?.('--yt-player-w', `${width}px`);
    root?.style?.setProperty?.('--yt-player-h', `${height}px`);
    root?.style?.setProperty?.('--yt-dock-reserve', `${dockReservePx(prefs)}px`);
    syncLabels();
  }

  function sync() {
    const on = dockVisible({ ...last, players: players.children?.length ?? 0 });
    doc.body?.classList?.toggle('yt-dock-on', on);
    dock.toggleAttribute?.('data-on', on);
    // The set stopped while a dock button had focus: the dock goes back off screen, so hand focus to the views.
    const active = doc.activeElement;
    if (!on && active && dock.contains?.(active)) doc.getElementById?.('views')?.focus?.({ preventScroll: true });
  }

  // Phones and short windows: the dock sits at the end of the page, and the Sound drawer and dialogs fill the
  // window. When one opens while the dock is in view, scroll the dock out of the window rather than cover it.
  const inPage = globalThis.matchMedia?.(DOCK_IN_PAGE_QUERY);
  function clearForOverlay() {
    if (!dock.hasAttribute?.('data-on') || !inPage?.matches || typeof dock.getBoundingClientRect !== 'function') return;
    const dy = dockClearScroll(dock.getBoundingClientRect(), globalThis.innerHeight ?? 0);
    if (dy) globalThis.scrollBy?.({ top: dy, behavior: 'instant' });
  }
  const isOverlay = (el) => (el?.tagName === 'DIALOG' && el.hasAttribute('open')) || el?.classList?.contains?.('drawer') && el.classList.contains('open');

  function setPrefs(next) {
    prefs = normalizeDock(next);
    saveDockPrefs(prefs, storage);
    apply();
  }
  const toggleSize = () => setPrefs(toggleDockSize(prefs));
  const toggleCorner = () => setPrefs(toggleDockCorner(prefs));

  // The performer adds its players asynchronously (after the IFrame API loads): follow the container.
  const Observer = globalThis.MutationObserver;
  if (typeof Observer === 'function') {
    new Observer(sync).observe(players, { childList: true });
    if (doc.body) {
      new Observer((records) => { if (records.some((r) => isOverlay(r.target))) clearForOverlay(); })
        .observe(doc.body, { subtree: true, attributes: true, attributeFilter: ['open', 'class'] });
    }
  }
  onLanguageChange(syncLabels);
  apply();
  sync();

  return {
    update(state) {
      const next = { provider: state?.provider ?? null, running: Boolean(state?.running) };
      if (next.provider === last.provider && next.running === last.running) return;
      last = next;
      sync();
    },
    prefs: () => ({ ...prefs }),
    setPrefs,
    toggleSize,
    toggleCorner,
  };
}
