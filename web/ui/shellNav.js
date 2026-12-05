// App shell helpers: the view tabs (Moods / Live / Remix) with roving focus and directional view transitions, and
// the small header readouts (engine state dot, AI planner chip). Pure helpers are exported for tests
// (test/web-shell.test.js); app.js wires them to the real DOM.

import { t } from '../i18n/index.js';

const KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

/**
 * Where the arrow / Home / End keys move focus in a tablist. Hidden tabs are skipped; aria-disabled tabs can take
 * focus (so their reason is read out) but are never activated. -> index, or -1 when the key is not handled.
 */
export function rovingIndex(current, key, usable) {
  const n = usable.length;
  if (!KEYS.has(key) || !n || !usable.some(Boolean)) return -1;
  if (key === 'Home') return usable.indexOf(true);
  if (key === 'End') return usable.lastIndexOf(true);
  const step = key === 'ArrowRight' ? 1 : -1;
  let i = current;
  for (let k = 0; k < n; k += 1) {
    i = (i + step + n) % n;
    if (usable[i]) return i;
  }
  return -1;
}

/** 'fwd' when the new view sits to the right of the old one in the tab order, 'back' when to the left, else ''. */
export function enterDirection(order, from, to) {
  const a = order.indexOf(from);
  const b = order.indexOf(to);
  if (a < 0 || b < 0 || a === b) return '';
  return b > a ? 'fwd' : 'back';
}

/**
 * createViewTabs({ tablist, views: [{ name, tab, panel }], onSelect(name) })
 * Wires WAI-ARIA tabs: role=tabpanel + aria-labelledby on each panel, aria-controls on each tab, one tab in the
 * Tab order (roving tabindex), arrow keys move and activate, aria-disabled tabs explain themselves instead of
 * switching. -> { select(name), setDisabled(name, on), get current }
 */
export function createViewTabs({ tablist, views, onSelect = () => {} }) {
  const order = views.map((v) => v.name);
  const byName = new Map(views.map((v) => [v.name, v]));
  let current = null;

  for (const { name, tab, panel } of views) {
    if (!panel.id) panel.id = `view-${name}`;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tab.id);
    tab.setAttribute('aria-controls', panel.id);
    tab.addEventListener('click', () => { if (!isDisabled(tab) && !tab.hidden) select(name); });
  }

  tablist.addEventListener('keydown', (e) => {
    if (!KEYS.has(e.key)) return;
    const tabs = views.map((v) => v.tab);
    const doc = tablist.ownerDocument || globalThis.document;
    const from = Math.max(0, tabs.indexOf(doc?.activeElement));
    const to = rovingIndex(from, e.key, tabs.map((b) => !b.hidden));
    if (to < 0) return;
    e.preventDefault?.();
    tabs[to].focus();
    if (!isDisabled(tabs[to])) select(order[to]);
  });

  function isDisabled(tab) { return tab.getAttribute('aria-disabled') === 'true'; }

  function select(name) {
    if (!byName.has(name) || byName.get(name).tab.hidden) return; // a hidden tab (feature switched off) never opens
    const dir = enterDirection(order, current, name);
    const changed = name !== current;
    current = name;
    for (const v of views) {
      const on = v.name === name;
      v.tab.setAttribute('aria-selected', String(on));
      v.tab.setAttribute('tabindex', on ? '0' : '-1');
      if (on && changed) {
        if (dir) v.panel.dataset.enter = dir; else delete v.panel.dataset.enter;
      }
      v.panel.hidden = !on;
    }
    if (changed) onSelect(name);
  }

  function setDisabled(name, on) {
    const tab = byName.get(name)?.tab;
    if (!tab || isDisabled(tab) === Boolean(on)) return;
    // The "why disabled" hint is read only while the tab is disabled: keep its id to restore it.
    const hint = tab.getAttribute('aria-describedby');
    if (hint) tab.dataset.disabledHint = hint;
    if (on) {
      tab.setAttribute('aria-disabled', 'true');
      if (tab.dataset.disabledHint) tab.setAttribute('aria-describedby', tab.dataset.disabledHint);
    } else {
      tab.removeAttribute('aria-disabled');
      tab.removeAttribute('aria-describedby');
    }
  }

  return { select, setDisabled, get current() { return current; } };
}

/** The header's engine dot: 'live' while a track plays, 'wait' while a started set prepares its first track,
 * 'paused', or 'idle' when no set runs. */
export function engineTone(state) {
  if (!state?.running) return 'idle';
  if (state.paused) return 'paused';
  return state.track ? 'live' : 'wait';
}

/** The AI planner the server uses right now (from /api/health `ai`), as a short name for the header chip. */
export function aiPlannerName(ai) {
  if (!ai || typeof ai !== 'object') return '';
  if (ai.active === 'local') return typeof ai.model === 'string' && ai.model ? ai.model : t('app.ai.local');
  if (ai.active === 'claude') return 'Claude';
  return t('app.ai.builtin');
}

/** 'ok' when a real AI model plans (local or Claude), 'idle' for the built-in planner, '' when unknown. */
export function aiTone(ai) {
  if (!ai || typeof ai !== 'object') return '';
  return ai.active === 'local' || ai.active === 'claude' ? 'ok' : 'idle';
}
