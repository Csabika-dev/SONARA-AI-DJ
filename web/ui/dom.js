// Tiny DOM helpers for the views. No framework: views build their DOM once and update text/attributes in place.

import { bindLabel, isLabel, lm, t } from '../i18n/index.js';

/**
 * h('button#go.btn.primary', { onclick, type: 'button' }, 'Start') -> element.
 * Children and string props may be label markers (L(key) from web/i18n): they show the current language and
 * follow every language change.
 */
export function h(tag, props = {}, ...children) {
  const [head, ...classes] = tag.split('.');
  const [name, id] = head.split('#');
  const el = document.createElement(name || 'div');
  if (id) el.id = id;
  if (classes.length) el.className = classes.join(' ');
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (isLabel(v)) {
      bindLabel(el, v, (node, text) => {
        if (k in node && k !== 'for') { if (node[k] !== text) node[k] = text; } else node.setAttribute(k, text);
      });
      continue;
    }
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') {
      for (const [prop, val] of Object.entries(v)) {
        if (prop.startsWith('--')) el.style.setProperty(prop, val);
        else el.style[prop] = val;
      }
    }
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  if (name === 'input' && el.type === 'range') { // filled slider track (web/styles/components.css .slider uses --fill)
    syncSliderFill(el);
    el.addEventListener('input', () => syncSliderFill(el));
  }
  return el;
}

function append(el, children) {
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    if (isLabel(c)) {
      const node = document.createTextNode('');
      bindLabel(node, c, (n, text) => { if (n.textContent !== text) n.textContent = text; });
      el.append(node);
      continue;
    }
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

/** Sets textContent only when it changed (avoids layout work at 4 Hz). */
export function setText(el, text) {
  const t = String(text ?? '');
  if (el.textContent !== t) el.textContent = t;
}

/** Toggles a boolean attribute/class only when needed. */
export function setFlag(el, attr, on) {
  if (attr.startsWith('.')) el.classList.toggle(attr.slice(1), on);
  else if (on !== el.hasAttribute(attr)) el.toggleAttribute(attr, on);
}

/** Sets a slider's value unless the user is dragging it right now. */
export function setSlider(input, value) {
  if (document.activeElement === input && input.dataset.dragging === '1') return;
  const v = String(value);
  if (input.value !== v) input.value = v;
  syncSliderFill(input);
}

/**
 * Writes a range input's position as --fill (0-100%), which the .slider track paints as its filled part in
 * Chromium/WebKit (Firefox fills natively). Writes only when the value changed; a no-op without a real style.
 */
export function syncSliderFill(input) {
  const style = input?.style;
  if (!style || typeof style.setProperty !== 'function') return;
  const min = Number(input.min || 0);
  const max = Number(input.max === undefined || input.max === '' ? 100 : input.max);
  const v = Number(input.value);
  const pct = max > min && Number.isFinite(v) ? Math.min(100, Math.max(0, ((v - min) / (max - min)) * 100)) : 0;
  const fill = `${Math.round(pct * 10) / 10}%`;
  if (typeof style.getPropertyValue === 'function' && style.getPropertyValue('--fill') === fill) return;
  style.setProperty('--fill', fill);
}

/** True when the user asked the OS for reduced motion (skip non-essential animation; keep state changes instant). */
export function prefersReducedMotion() {
  try {
    return Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  } catch {
    return false;
  }
}

/** Marks sliders while dragged so incoming state doesn't fight the user's hand. */
export function trackDragging(input) {
  input.addEventListener('pointerdown', () => { input.dataset.dragging = '1'; });
  const end = () => { input.dataset.dragging = '0'; };
  input.addEventListener('pointerup', end);
  input.addEventListener('pointercancel', end);
  input.addEventListener('blur', end);
  return input;
}

/** Throttles slider input to one dispatch per animation frame, always sending the last value. */
export function frameThrottle(fn) {
  let queued = null;
  return (...args) => {
    const first = queued === null;
    queued = args;
    if (first) requestAnimationFrame(() => { const a = queued; queued = null; fn(...a); });
  };
}

/** The open modal <dialog>, if any (everything outside it is inert and drawn under its backdrop). */
function openModalDialog(doc) {
  for (const d of doc.querySelectorAll?.('dialog[open]') ?? []) {
    try {
      if (d.matches(':modal')) return d;
    } catch {
      return d; // no :modal support: an open dialog is the best guess
    }
  }
  return null;
}

/**
 * Where a toast goes: the page's #toasts region, or, while a modal dialog is open (Save this set, Settings), a
 * region inside that dialog. A toast outside the modal would sit blurred under its backdrop, inert and hidden from
 * screen readers, so "Tracklist copied" and download errors would never be seen.
 */
export function toastRegion(doc = document) {
  const page = doc.getElementById('toasts');
  const modal = openModalDialog(doc);
  if (!modal) return page;
  let region = [...modal.children].find((c) => c.classList?.contains('dialog-toasts'));
  if (!region) {
    region = doc.createElement('div');
    region.className = 'toasts dialog-toasts';
    region.setAttribute('aria-live', 'polite');
    modal.append(region);
  }
  return region;
}

/** Shows a short message in the toast region (also announced to screen readers). */
export function toast(message, { error = false, action = null } = {}) {
  const region = toastRegion(document);
  if (!region || !message) return;
  // Messages from the engine, providers or the server arrive in English: known ones are shown in the UI language.
  const el = h(`div.toast${error ? '.error' : ''}`, { role: error ? 'alert' : 'status' }, lm(message));
  const leave = () => { el.classList.add('leaving'); setTimeout(() => el.remove(), 300); };
  // Optional action button (e.g. "Undo"): the toast stays longer and goes away once the action is used.
  if (action && typeof action.onClick === 'function') {
    el.classList.add('has-action');
    el.append(h('button.toast-action', {
      type: 'button',
      onclick: () => { leave(); try { action.onClick(); } catch { /* the action reports its own errors */ } },
    }, action.label || t('common.undo')));
  }
  region.append(el);
  setTimeout(leave, action ? 8000 : error ? 5000 : 2800);
}

/** Runs a controller command and surfaces a failed ack as a toast. Returns the result. */
export async function run(controller, cmd, args) {
  const result = await controller.dispatch(cmd, args);
  if (!result.ok) toast(result.error, { error: true });
  return result;
}

/** CSS custom property value from :root. */
export function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/**
 * Segmented radio groups (.segmented, role=radiogroup > .seg role=radio), shared by every view so they all behave the
 * same for the keyboard: checkRadios() sets which radio is checked, and only the checked one is a tab stop (roving
 * tabindex); radioKeys() makes the arrow keys / Home / End pick and focus the next usable radio.
 * `buttons` is { id: button }.
 */
export function checkRadios(buttons, selected) {
  for (const [id, btn] of Object.entries(buttons)) {
    const on = id === selected;
    if (btn.getAttribute('aria-checked') !== String(on)) btn.setAttribute('aria-checked', String(on));
    const tab = on ? '0' : '-1';
    if (btn.getAttribute('tabindex') !== tab) btn.setAttribute('tabindex', tab);
  }
}

export function radioKeys(group, buttons, pick) {
  group.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step && e.key !== 'Home' && e.key !== 'End') return;
    const ids = Object.keys(buttons).filter((id) => !buttons[id].disabled && !buttons[id].hidden);
    if (!ids.length) return;
    e.preventDefault();
    const at = ids.findIndex((id) => buttons[id].getAttribute('aria-checked') === 'true');
    const id = e.key === 'Home' ? ids[0] : e.key === 'End' ? ids.at(-1) : ids[(Math.max(0, at) + step + ids.length) % ids.length];
    pick(id);
    buttons[id].focus?.();
  });
}
