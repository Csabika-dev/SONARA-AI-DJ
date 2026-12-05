// Keeps YouTube Music's keyboard shortcuts (space, j/k/l, /, f, …) away from SONARA's text fields.
//
// The panel lives in a closed shadow root, so for the page every key typed into "Describe a vibe" (or any other
// SONARA field) looks like a key pressed on a plain <div>: YouTube Music then treats it as a shortcut. The panel marks
// its host element with TYPING_ATTR while one of its text fields has focus, and installKeyGuard() — registered on the
// window in the capture phase at document_start, before YouTube Music's own listeners — stops those key events from
// reaching the page. Stopping propagation does not cancel the browser's default action, so the text still appears in
// the field. Enter, Escape and Tab, and keys with Ctrl / Alt / Meta, pass through so forms, closing the panel,
// focus moves and SONARA's Alt+Shift shortcuts keep working.

/** Id of SONARA's shadow host on music.youtube.com (panel.js re-exports it as ROOT_ID). */
export const ROOT_ID = 'sonara-ytm-root';
export const TYPING_ATTR = 'data-sonara-typing';
export const GUARD_EVENTS = Object.freeze(['keydown', 'keypress', 'keyup']);
const PASS_KEYS = new Set(['Enter', 'Escape', 'Tab']);

/** The element the event came from, as the page sees it (the shadow host for keys typed inside the panel). */
function sourceOf(e) {
  const path = typeof e?.composedPath === 'function' ? e.composedPath() : null;
  return (path && path[0]) || e?.target || null;
}

/** True when `e` was typed into one of SONARA's text fields and must not reach YouTube Music. */
export function shouldShield(e, rootId = ROOT_ID) {
  if (!e || e.ctrlKey || e.altKey || e.metaKey) return false;
  if (PASS_KEYS.has(e.key)) return false;
  const el = sourceOf(e);
  if (!el || el.id !== rootId || typeof el.getAttribute !== 'function') return false;
  return el.getAttribute(TYPING_ATTR) === '1';
}

/** Installs the guard on `win` (capture phase). Returns a function that removes it. */
export function installKeyGuard({ win = globalThis.window, rootId = ROOT_ID } = {}) {
  if (!win || typeof win.addEventListener !== 'function' || !rootId) return () => {};
  const onKey = (e) => {
    if (shouldShield(e, rootId)) e.stopImmediatePropagation?.();
  };
  for (const type of GUARD_EVENTS) win.addEventListener(type, onKey, true);
  return () => { for (const type of GUARD_EVENTS) win.removeEventListener(type, onKey, true); };
}
