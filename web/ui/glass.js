// Liquid glass behaviour for the desktop page (the look itself is CSS: the --glass-* tokens in web/styles/tokens.css).
//  - Glass: Full / Lite / Off (Settings -> Appearance), remembered in sonara.glass, set as <html data-glass>.
//  - The lit capsule that glides between the view tabs (--glider-x / --glider-w on .tabs; transform only).
//  - A highlight that follows the mouse over the few floating glass controls (--glass-mx / --glass-my).
//  - On phones the floating tab bar shrinks while you scroll down and grows back on the way up (body.nav-compact).
//  - Real refraction (Chromium only, Full only): an SVG displacement filter whose map bends the edges of a capsule
//    and leaves its middle clear, used through --glass-filter-lens on the nav capsule and the Live transport.
// Everything is progressive: without this module the page is still glass, just without these touches.
// Pure helpers are exported for tests (test/web-glass.test.js).

import { h } from './dom.js';
import { L, onLanguageChange } from '../i18n/index.js';

export const GLASS_KEY = 'sonara.glass';
export const GLASS_MODES = Object.freeze(['full', 'lite', 'off']);
/** Floating glass controls the pointer light follows (keep it to a handful: each costs a rect read per frame). */
export const LIT_SELECTOR = '.tabs, .topbar-actions, .start-controls, .console';
/** Capsules that get real refraction in Chromium. */
export const LENS_SELECTOR = '.tabs, .console';
const COMPACT_QUERY = '(max-width: 600px)';

// ---------------------------------------------------------------- pure helpers

/** A stored value -> a known mode ('full' by default). */
export function glassMode(value) {
  return GLASS_MODES.includes(value) ? value : 'full';
}

/** Pointer position over a box as percentages for the highlight, clamped a little past the edges. */
export function pointerLight(rect, x, y) {
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
  const clamp = (v) => Math.min(120, Math.max(-20, v));
  return {
    mx: `${clamp(((x - rect.left) / rect.width) * 100).toFixed(1)}%`,
    my: `${clamp(((y - rect.top) / rect.height) * 100).toFixed(1)}%`,
  };
}

/** Where the selected-tab capsule goes inside the tab list: offset and width in px (rounded), or null if unseen. */
export function gliderBox(listRect, itemRect, borderLeft = 0) {
  if (!listRect || !itemRect || !(itemRect.width > 0)) return null;
  return { x: Math.round(itemRect.left - listRect.left - borderLeft), w: Math.round(itemRect.width) };
}

/**
 * Shrink-on-scroll for the phone tab bar: compact after scrolling down past the top, expanded again on any real
 * scroll up or near the top. Small jitters (< 4 px) keep the current state.
 */
export function nextCompact(compact, prevY, y) {
  if (y <= 8) return false;
  const dy = y - prevY;
  if (dy > 4) return true;
  if (dy < -4) return false;
  return compact;
}

/** Real refraction only where backdrop-filter: url() works: Chromium (not Firefox, not WebKit on iOS / Safari). */
export function supportsRefraction(ua = '') {
  return /Chrome\/\d+/.test(ua) && !/Firefox|FxiOS|CriOS|EdgiOS/.test(ua);
}

/**
 * Displacement map for a capsule lens, RGBA bytes (w x h): neutral grey (128) in the middle, and towards the rim
 * R / G point inwards (R = x, G = y), stronger the closer to the edge. feDisplacementMap then samples the page from
 * further inside near the rim, so the edges bend and the centre stays clear (the Apple look).
 *  - radius: corner radius in px (h / 2 for a capsule); band: width of the bending rim in px.
 */
export function lensMap(w, h, { radius = h / 2, band = Math.min(w, h) * 0.32 } = {}) {
  const width = Math.max(1, Math.round(w));
  const height = Math.max(1, Math.round(h));
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  const out = new Uint8ClampedArray(width * height * 4);
  const left = r;
  const right = width - r;
  const top = r;
  const bottom = height - r;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      // Nearest point of the inner rectangle (the rounded rect shrunk by r) -> outward normal and distance to the rim.
      const cx = Math.min(right, Math.max(left, px));
      const cy = Math.min(bottom, Math.max(top, py));
      let nx = px - cx;
      let ny = py - cy;
      let edge; // distance from the pixel to the rim, inside
      const len = Math.hypot(nx, ny);
      if (len > 0) {
        edge = r - len;
        nx /= len; ny /= len;
      } else {
        // Inside the inner rectangle: the nearest straight side decides.
        const dl = px; const dr = width - px; const dt = py; const db = height - py;
        const m = Math.min(dl, dr, dt, db);
        edge = m;
        if (m === dl) { nx = -1; ny = 0; } else if (m === dr) { nx = 1; ny = 0; } else if (m === dt) { nx = 0; ny = -1; } else { nx = 0; ny = 1; }
      }
      const k = edge >= band || edge < 0 ? 0 : (1 - edge / band) ** 2;
      const i = (y * width + x) * 4;
      out[i] = 128 - nx * k * 127;
      out[i + 1] = 128 - ny * k * 127;
      out[i + 2] = 128;
      out[i + 3] = 255;
    }
  }
  return out;
}

// ---------------------------------------------------------------- the page

/**
 * initGlass({ doc, win, storage }) -> { mode(), setMode(mode), suggest(mode), onChange(fn), dispose() }
 * Reads the remembered mode, wires the glider, pointer light, compact tab bar and (Chromium) refraction.
 */
export function initGlass({ doc = globalThis.document, win = globalThis.window, storage = null } = {}) {
  const root = doc.documentElement;
  const listeners = new Set();
  const cleanups = [];
  let mode = glassMode(storage?.get?.(GLASS_KEY));
  const media = (q) => { try { return win.matchMedia?.(q) ?? null; } catch { return null; } };
  const reducedMotion = media('(prefers-reduced-motion: reduce)');
  const reducedTransparency = media('(prefers-reduced-transparency: reduce)');
  const listen = (target, type, fn, opts) => {
    target?.addEventListener?.(type, fn, opts);
    cleanups.push(() => target?.removeEventListener?.(type, fn, opts));
  };
  const raf = (fn) => (win.requestAnimationFrame ? win.requestAnimationFrame(fn) : setTimeout(fn, 16));

  function apply() {
    root.dataset.glass = mode;
    syncLens();
  }

  // ---- the gliding selected-tab capsule
  const tablist = doc.querySelector('.tabs');
  function placeGlider() {
    if (!tablist) return;
    const tab = tablist.querySelector('[role="tab"][aria-selected="true"]:not([hidden])');
    // Layout boxes, not getBoundingClientRect(): those include transforms, so a tab pressed (:active scale) or the
    // phone bar shrunk (nav-compact scale) would size the capsule wrong, and no observer fires when a transform ends.
    // .tabs is position: relative, so it is the tab's offsetParent and offsetLeft is from its padding edge.
    const box = !tab ? null
      : tab.offsetParent === tablist ? (tab.offsetWidth > 0 ? { x: tab.offsetLeft, w: tab.offsetWidth } : null)
        : gliderBox(tablist.getBoundingClientRect(), tab.getBoundingClientRect(), tablist.clientLeft || 0);
    if (!box) { tablist.removeAttribute('data-glider'); return; }
    tablist.style.setProperty('--glider-x', `${box.x}px`);
    tablist.style.setProperty('--glider-w', `${box.w}px`);
    if (!tablist.hasAttribute('data-glider')) raf(() => tablist.setAttribute('data-glider', ''));
  }
  if (tablist) {
    const Mo = win.MutationObserver;
    if (Mo) {
      const mo = new Mo(() => { placeGlider(); raf(syncLens); }); // a newly shown view may bring a lens capsule
      mo.observe(tablist, { subtree: true, attributes: true, attributeFilter: ['aria-selected', 'hidden'] });
      cleanups.push(() => mo.disconnect());
    }
    const Ro = win.ResizeObserver;
    if (Ro) {
      const ro = new Ro(() => placeGlider());
      ro.observe(tablist);
      for (const tab of tablist.querySelectorAll('[role="tab"]')) ro.observe(tab);
      cleanups.push(() => ro.disconnect());
    }
    listen(win, 'resize', placeGlider);
    cleanups.push(onLanguageChange(() => raf(placeGlider)));
    placeGlider();
  }

  // ---- pointer light (mouse only, Full only, not with reduced motion)
  let pointer = null;
  let lightQueued = false;
  function paintLight() {
    lightQueued = false;
    if (!pointer) return;
    // All reads first, then all writes: interleaving them forces a style + layout pass per element.
    const lit = [...doc.querySelectorAll(LIT_SELECTOR)].map((el) => [el, pointerLight(el.getBoundingClientRect(), pointer.x, pointer.y)]);
    for (const [el, pos] of lit) {
      if (!pos) continue;
      el.style.setProperty('--glass-mx', pos.mx);
      el.style.setProperty('--glass-my', pos.my);
    }
  }
  listen(doc, 'pointermove', (e) => {
    if (e.pointerType && e.pointerType !== 'mouse') return;
    if (mode !== 'full' || reducedMotion?.matches) return;
    pointer = { x: e.clientX, y: e.clientY };
    if (!lightQueued) { lightQueued = true; raf(paintLight); }
  }, { passive: true });

  // ---- the moving background light holds still while the window is in the background (html.glass-still, base.css)
  function syncStill() {
    const away = doc.visibilityState === 'hidden' || (typeof doc.hasFocus === 'function' && !doc.hasFocus());
    root.classList?.toggle?.('glass-still', away);
  }
  listen(doc, 'visibilitychange', syncStill);
  listen(win, 'blur', syncStill);
  listen(win, 'focus', syncStill);
  syncStill();

  // ---- phone tab bar: compact while scrolling down
  const narrow = media(COMPACT_QUERY);
  let compact = false;
  let lastY = 0;
  listen(doc, 'scroll', (e) => {
    if (!narrow?.matches) { if (compact) { compact = false; doc.body?.classList.remove('nav-compact'); } return; }
    const t = e.target;
    const y = t === doc || t === doc.documentElement ? (win.scrollY || 0) : t?.classList?.contains('app') ? t.scrollTop : null;
    if (y === null) return;
    const next = nextCompact(compact, lastY, y);
    lastY = y;
    if (next !== compact) { compact = next; doc.body?.classList.toggle('nav-compact', compact); }
  }, { passive: true, capture: true });

  // ---- real refraction (Chromium, Full): one SVG filter per lens capsule, sized to it
  const canRefract = supportsRefraction(win.navigator?.userAgent || '') && Boolean(win.CSS?.supports?.('backdrop-filter', 'blur(1px)'));
  const lenses = new Map(); // element -> { id, w, h }
  let svg = null;
  let lensSeq = 0;
  let lensRo = null;
  function wantLens() { return canRefract && mode === 'full' && !reducedTransparency?.matches; }
  function syncLens() {
    if (!canRefract) return;
    if (!wantLens()) {
      for (const el of lenses.keys()) el.style.removeProperty('--glass-filter-lens');
      root.classList.remove('lg-refract');
      return;
    }
    root.classList.add('lg-refract');
    for (const el of doc.querySelectorAll(LENS_SELECTOR)) {
      if (!lenses.has(el)) { lenses.set(el, { id: `lg-refract-${++lensSeq}`, w: 0, h: 0, value: '' }); lensRo?.observe(el); }
      const entry = lenses.get(el);
      if (entry.value) el.style.setProperty('--glass-filter-lens', entry.value);
      buildLens(el);
    }
  }
  async function buildLens(el) {
    const entry = lenses.get(el);
    const rect = el.getBoundingClientRect();
    if (!entry || !(rect.width > 8) || !(rect.height > 8)) return;
    if (Math.abs(rect.width - entry.w) < 2 && Math.abs(rect.height - entry.h) < 2) return;
    entry.w = rect.width; entry.h = rect.height;
    const url = lensDataUrl(rect.width, rect.height, Number.parseFloat(win.getComputedStyle?.(el)?.borderTopLeftRadius) || rect.height / 2);
    if (!url) return;
    try { const img = new win.Image(); img.src = url; await img.decode(); } catch { return; } // no transparent flash
    if (!wantLens() || entry.w !== rect.width) return;
    if (!svg) {
      svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('width', '0'); svg.setAttribute('height', '0'); svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('focusable', 'false');
      svg.style.position = 'absolute'; svg.style.pointerEvents = 'none';
      doc.body.append(svg);
    }
    let filter = svg.querySelector(`#${entry.id}`);
    if (!filter) {
      filter = doc.createElementNS('http://www.w3.org/2000/svg', 'filter');
      filter.id = entry.id;
      filter.setAttribute('x', '0'); filter.setAttribute('y', '0'); filter.setAttribute('width', '100%'); filter.setAttribute('height', '100%');
      filter.setAttribute('color-interpolation-filters', 'sRGB');
      const image = doc.createElementNS('http://www.w3.org/2000/svg', 'feImage');
      image.setAttribute('result', 'map'); image.setAttribute('preserveAspectRatio', 'none');
      const disp = doc.createElementNS('http://www.w3.org/2000/svg', 'feDisplacementMap');
      disp.setAttribute('in', 'SourceGraphic'); disp.setAttribute('in2', 'map');
      disp.setAttribute('xChannelSelector', 'R'); disp.setAttribute('yChannelSelector', 'G');
      filter.append(image, disp);
      svg.append(filter);
    }
    const image = filter.querySelector('feImage');
    image.setAttribute('href', url);
    image.setAttribute('x', '0'); image.setAttribute('y', '0');
    image.setAttribute('width', String(Math.round(rect.width))); image.setAttribute('height', String(Math.round(rect.height)));
    filter.querySelector('feDisplacementMap').setAttribute('scale', String(Math.round(Math.min(48, rect.height * 0.7))));
    entry.value = `url(#${entry.id}) blur(10px) saturate(190%) brightness(1.08)`;
    el.style.setProperty('--glass-filter-lens', entry.value); // the map is decoded and the filter is in the DOM: no flash
  }
  function lensDataUrl(w, hgt, radius) {
    const canvas = doc.createElement('canvas');
    const scale = Math.min(1, 512 / w); // a smaller map stretches fine and keeps this cheap
    const cw = Math.max(8, Math.round(w * scale));
    const ch = Math.max(8, Math.round(hgt * scale));
    canvas.width = cw; canvas.height = ch;
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return null;
    const data = lensMap(cw, ch, { radius: radius * scale, band: Math.min(cw, ch) * 0.42 });
    ctx.putImageData(new win.ImageData(data, cw, ch), 0, 0);
    return canvas.toDataURL('image/png');
  }
  if (canRefract && win.ResizeObserver) {
    lensRo = new win.ResizeObserver((entries) => { if (wantLens()) for (const e of entries) buildLens(e.target); });
    cleanups.push(() => lensRo.disconnect());
  }
  if (reducedTransparency?.addEventListener) {
    const onRt = () => syncLens();
    reducedTransparency.addEventListener('change', onRt);
    cleanups.push(() => reducedTransparency.removeEventListener('change', onRt));
  }
  // The Live transport exists only once the views are built: app.js calls refresh() then. A view hidden at that point
  // is still registered, and lensRo builds its lens the moment it gets a size.

  apply();

  return {
    mode: () => mode,
    setMode(next) {
      const m = glassMode(next);
      if (m === mode) return;
      mode = m;
      storage?.set?.(GLASS_KEY, m);
      apply();
      for (const fn of listeners) fn(m);
    },
    /** The hardware tier's default (web/ui/performance.js): applied only while the user never picked one, not saved. */
    suggest(next) {
      if (storage?.get?.(GLASS_KEY) != null) return;
      const m = glassMode(next);
      if (m === mode) return;
      mode = m;
      apply();
      for (const fn of listeners) fn(m);
    },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    refresh() { placeGlider(); syncLens(); },
    dispose() { for (const c of cleanups.splice(0)) c(); listeners.clear(); },
  };
}

/** Settings -> Appearance: Full | Lite | Off, as a segmented radio group (like the language switch). */
export function createGlassSwitch(glass) {
  const buttons = GLASS_MODES.map((m) => h('button.seg.glass-btn', {
    type: 'button', role: 'radio', dataset: { glass: m }, onclick: () => glass.setMode(m),
  }, L(`glass.${m}`)));
  const el = h('div.segmented.glass-switch', { role: 'radiogroup', 'aria-label': L('glass.label') }, ...buttons);
  function sync() {
    const cur = glass.mode();
    for (const b of buttons) b.setAttribute('aria-checked', String(b.dataset.glass === cur));
  }
  glass.onChange(sync);
  sync();
  return { el, sync };
}
