// Panel shell: closed shadow root on <div id="sonara-ytm-root"> appended to <html> (outside YouTube Music's app
// tree), the launcher, the 440 px panel with Mix · Music · Sound tabs, the plain-language status line, and the deck
// dock. The dock is ONE element that never moves in the DOM (re-parenting an iframe reloads it): CSS places it inside
// the panel when the panel is open, or floats it as a mini dock above the launcher while a mix runs.

import { createBuilder, setText, setAttr, setClass } from './h.js';
import { css } from './styles.js';
import { createLauncher, waveGlyph } from './launcher.js';
import { createMixTab } from './mixTab.js';
import { createMusicTab } from './musicTab.js';
import { createSoundTab } from './soundTab.js';
import { deckCaption, matchShortcut, isTypingTarget } from './format.js';
import { TABS } from '../app/settings.js';
import { tr, t, getLang, setLang, localizeStatus } from '../i18n/index.js';

import { ROOT_ID, TYPING_ATTR } from './keyGuard.js';

export { ROOT_ID };

/** Where the dock goes: 'in-panel' | 'floating' | 'hidden'. Pure. */
export function dockMode({ panelOpen = false, running = false, starting = false, hasDecks = false } = {}) {
  if (!hasDecks) return 'hidden';
  if (panelOpen) return 'in-panel';
  return running || starting ? 'floating' : 'hidden';
}

export function mountUi({ doc = globalThis.document, win = globalThis.window, dispatch, parseSourceUrl, clipboard = win?.navigator?.clipboard ?? null } = {}) {
  if (typeof dispatch !== 'function') throw new Error('mountUi needs dispatch');
  const old = doc.getElementById?.(ROOT_ID);
  if (old) old.remove?.();

  const host = doc.createElement('div');
  host.id = ROOT_ID;
  const shadow = host.attachShadow({ mode: 'closed' });
  const b = createBuilder(doc);
  const { h } = b;
  const isFocused = (el) => Boolean(el) && shadow.activeElement === el;
  const safeDispatch = (cmd, args) => {
    try {
      const r = dispatch(cmd, args);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch { /* the controller reports errors through state */ }
  };

  const style = doc.createElement('style');
  style.textContent = css();

  const launcher = createLauncher(b, { onClick: () => safeDispatch('togglePanel', {}) });

  // Commands whose answer the UI needs (Save set): resolves the result, never rejects.
  const request = async (cmd, args) => {
    try {
      return (await dispatch(cmd, args)) || { ok: false, error: t('common.noAnswer') };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  };
  const mix = createMixTab(b, { dispatch: safeDispatch, isFocused, request, clipboard });
  const music = createMusicTab(b, { dispatch: safeDispatch, parseSourceUrl, isFocused });
  const sound = createSoundTab(b, { dispatch: safeDispatch, isFocused });
  const views = { mix: mix.el, music: music.el, sound: sound.el };

  const tabButtons = {};
  const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'SONARA' }, TABS.map((t) => {
    const btn = h('button', {
      class: 'tab', type: 'button', role: 'tab', 'aria-selected': t === 'mix' ? 'true' : 'false', dataset: { tab: t },
      onClick: () => safeDispatch('setTab', { tab: t }),
    }, tr(`tab.${t}`));
    tabButtons[t] = btn;
    return btn;
  }));

  const dot = h('span', { class: 'dot', 'aria-hidden': 'true' });
  const status = h('div', { class: 'statusline', role: 'status', 'aria-live': 'polite' }, tr('status.ready'));
  const dockspace = h('div', { class: 'dockspace', 'aria-hidden': 'true', hidden: true });
  const panel = h('aside', { class: 'panel', role: 'dialog', 'aria-label': 'SONARA DJ', 'aria-hidden': 'true' },
    h('div', { class: 'head' },
      h('span', { class: 'brand' }, h('span', { class: 'logo', 'aria-hidden': 'true' }), h('span', { class: 'wordmark' }, 'SONARA')),
      h('span', { class: 'badge accent' }, tr('panel.tagline')),
      h('span', { class: 'spacer' }), dot,
      h('button', { class: 'iconbtn', type: 'button', 'aria-label': tr('panel.close'), title: tr('panel.closeTitle'), onClick: () => safeDispatch('closePanel', {}) },
        b.svg('svg', { viewBox: '0 0 16 16', width: '16', height: '16', 'aria-hidden': 'true', focusable: 'false' },
          b.svg('path', { d: 'M4 4l8 8M12 4l-8 8', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' })))),
    tabs,
    h('div', { class: 'body' }, mix.el, music.el, sound.el),
    dockspace,
    status);

  const captions = {};
  const capRow = h('div', { class: 'captions' }, ['A', 'B'].map((d) => {
    const role = h('div', { class: 'role' }, `${d} · IDLE`);
    const t = h('div', { class: 't' }, '');
    const detail = h('div', { class: 'd' }, '');
    captions[d] = { role, t, detail };
    return h('div', { class: 'cap' }, role, t, detail);
  }));
  const decksMount = h('div', { class: 'decks', 'aria-label': tr('panel.decks') });
  const dock = h('div', { class: 'dock hidden', dataset: { mode: 'hidden' } }, capRow, decksMount);
  const hiddenMount = h('div', { class: 'hiddenmount', 'aria-hidden': 'true' });

  const rootEl = h('div', { class: 'root' }, launcher.el, panel, dock, hiddenMount);
  shadow.appendChild(style);
  shadow.appendChild(rootEl);
  (doc.documentElement || doc.body).appendChild(host);

  let open = false;
  let tab = 'mix';
  let hasDecks = false;
  let lastState = null;

  function setOpen(v) {
    open = Boolean(v);
    setClass(panel, 'open', open);
    setAttr(panel, 'aria-hidden', open ? 'false' : 'true');
    launcher.update({ running: Boolean(lastState?.running), open });
    placeDock();
  }

  function setTab(t) {
    if (!TABS.includes(t)) return;
    tab = t;
    for (const [name, btn] of Object.entries(tabButtons)) setAttr(btn, 'aria-selected', name === t ? 'true' : 'false');
    for (const [name, view] of Object.entries(views)) view.hidden = name !== t;
  }

  function showDock(v) {
    hasDecks = Boolean(v);
    placeDock();
  }

  function placeDock() {
    const mode = dockMode({ panelOpen: open, running: Boolean(lastState?.running), starting: Boolean(lastState?.starting), hasDecks });
    for (const m of ['in-panel', 'floating', 'hidden']) setClass(dock, m, m === mode);
    setAttr(dock, 'data-mode', mode);
    dockspace.hidden = !(open && hasDecks);
  }

  // The language the static texts were rendered in; the controller puts the chosen language in the state.
  let renderedLang = getLang();
  function relocalize() {
    if (renderedLang === getLang()) return;
    renderedLang = getLang();
    b.relocalize();
    launcher.update({ running: Boolean(lastState?.running), open });
    for (const part of [mix, music, sound]) part.relocalize?.();
  }

  function update(s) {
    lastState = s;
    if (s.lang && s.lang !== getLang()) setLang(s.lang);
    relocalize();
    if (Boolean(s.panelOpen) !== open) setOpen(s.panelOpen);
    if (s.tab && s.tab !== tab) setTab(s.tab);
    if (s.engine && s.engine !== 'idle' && !hasDecks) hasDecks = true;
    launcher.update({ running: Boolean(s.running), open });
    placeDock();
    setClass(dot, 'on', Boolean(s.running) && !s.paused);
    setClass(dot, 'warn', s.statusLevel === 'error');
    setText(status, localizeStatus(s.status || ''));
    setClass(status, 'error', s.statusLevel === 'error');
    for (const d of ['A', 'B']) {
      const ds = s.decks?.[d] || {};
      const cap = deckCaption(ds);
      const c = captions[d];
      setText(c.role, `${d} · ${cap.role}`);
      setClass(c.role, 'live', cap.kind === 'live');
      setClass(c.role, 'next', cap.kind === 'next');
      setClass(c.role, 'busy', Boolean(ds.analysing));
      setClass(c.role, 'warn', Boolean(ds.ad || ds.blocked));
      setText(c.t, cap.title);
      setText(c.detail, cap.detail);
      const frame = decksMount.children?.[d === 'A' ? 0 : 1];
      if (frame && String(frame.tagName).toUpperCase() === 'IFRAME') setClass(frame, 'live', Boolean(ds.live));
    }
    // Only the visible tab is re-rendered at full rate; the others refresh when shown.
    if (tab === 'mix') mix.update(s);
    else if (tab === 'music') music.update(s);
    else sound.update(s);
  }

  /** True when `el` is the panel or inside it (walks parentNode; the panel lives in the shadow root). */
  function inPanel(el) {
    for (let n = el; n; n = n.parentNode) if (n === panel) return true;
    return false;
  }

  // Keyboard shortcuts: Alt+Shift+<key> anywhere on the page, Escape to close, and single keys (L / D / X / N) while
  // the panel has focus. Never while typing in a field.
  function onKey(e) {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    let target = path[0] || e.target;
    // The shadow root is closed: a listener on the document sees the host, so ask the shadow root what has focus.
    const focused = target === host || !target ? shadow.activeElement || null : null;
    if (focused) target = focused;
    const cmd = matchShortcut(e, { typing: isTypingTarget(target), panelOpen: open, panelFocused: Boolean(focused) && inPanel(focused) });
    if (!cmd) return;
    e.preventDefault?.();
    e.stopPropagation?.();
    safeDispatch(cmd, {});
  }
  doc.addEventListener('keydown', onKey, true);

  // Tell the page-level key guard (keyGuard.js, installed at document_start) when one of our text fields has focus,
  // so YouTube Music's shortcuts don't fire while typing in "Describe a vibe" and the other fields.
  const syncTyping = () => {
    const typing = isTypingTarget(shadow.activeElement || null);
    if (typing) host.setAttribute?.(TYPING_ATTR, '1');
    else host.removeAttribute?.(TYPING_ATTR);
  };
  const onFocusOut = () => { (win?.queueMicrotask || queueMicrotask)(syncTyping); };
  shadow.addEventListener?.('focusin', syncTyping);
  shadow.addEventListener?.('focusout', onFocusOut);
  // Second line of defence for page listeners that run after ours: keys typed in a field stop at the shadow root.
  const stopTypingKeys = (e) => {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (isTypingTarget(path[0] || e.target) && !['Enter', 'Escape', 'Tab'].includes(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey) e.stopPropagation?.();
  };
  for (const type of ['keydown', 'keypress', 'keyup']) shadow.addEventListener?.(type, stopTypingKeys);

  setTab('mix');
  setOpen(false);

  return {
    host,
    shadow,
    update,
    relocalize,
    setOpen,
    isOpen: () => open,
    setTab,
    showDock,
    deckMount: () => decksMount,
    hiddenMount: () => hiddenMount,
    parts: { launcher, panel, dock, dockspace, status, mix, music, sound, tabButtons, captions, glyph: waveGlyph },
    destroy() {
      doc.removeEventListener('keydown', onKey, true);
      shadow.removeEventListener?.('focusin', syncTyping);
      shadow.removeEventListener?.('focusout', onFocusOut);
      for (const type of ['keydown', 'keypress', 'keyup']) shadow.removeEventListener?.(type, stopTypingKeys);
      host.remove?.();
    },
  };
}
