// Trusted-Types-safe DOM builder. YouTube Music enforces `require-trusted-types-for 'script'`, so the UI is built
// only with createElement/createElementNS, textContent, setAttribute, properties and listeners. Never innerHTML.

import { isTr, renderTr } from '../i18n/index.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PROPS = new Set(['value', 'checked', 'disabled', 'selected', 'type', 'min', 'max', 'step', 'placeholder', 'tabIndex', 'title', 'id', 'name', 'hidden', 'src', 'alt', 'href', 'htmlFor']);
// Attribute names that could carry script: refused outright (defence in depth).
const FORBIDDEN = /^(on|srcdoc$|formaction$)/i;

// Translatable children/props (i18n tr() markers) are rendered now and recorded in `reg` so relocalize() can render
// them again after a language switch.
function appendChildren(doc, el, children, reg) {
  for (const c of children) {
    if (c === null || c === undefined || c === false || c === true) continue;
    if (Array.isArray(c)) { appendChildren(doc, el, c, reg); continue; }
    if (isTr(c)) {
      const node = doc.createTextNode(renderTr(c));
      reg?.push({ node, m: c });
      el.appendChild(node);
      continue;
    }
    if (typeof c === 'object' && c.nodeType) { el.appendChild(c); continue; }
    el.appendChild(doc.createTextNode(String(c)));
  }
}

function setOne(el, k, v, isSvg) {
  if (k === 'text') { el.textContent = String(v); return; }
  if (!isSvg && PROPS.has(k)) { el[k] = v; return; }
  el.setAttribute(k, v === true ? '' : String(v));
}

function applyProps(el, props, isSvg, reg) {
  for (const [k, raw] of Object.entries(props || {})) {
    let v = raw;
    if (isTr(raw)) {
      if (FORBIDDEN.test(k)) throw new Error(`h(): refusing attribute "${k}"`);
      reg?.push({ el, k, m: raw, isSvg });
      v = renderTr(raw);
    }
    if (v === undefined || v === null || v === false && k !== 'checked' && k !== 'disabled' && k !== 'selected' && k !== 'value') continue;
    if (k === 'ref') { if (typeof v === 'function') v(el); continue; }
    if (k === 'class' || k === 'className') {
      if (isSvg) el.setAttribute('class', String(v)); else el.className = String(v);
      continue;
    }
    if (k === 'style') {
      if (typeof v === 'object') for (const [p, val] of Object.entries(v)) el.style.setProperty(p, String(val));
      continue;
    }
    if (k === 'dataset') { for (const [dk, dv] of Object.entries(v)) el.setAttribute(`data-${dk}`, String(dv)); continue; }
    if (k === 'text') { el.textContent = String(v); continue; }
    if (k.startsWith('on') && typeof v === 'function') { el.addEventListener(k.slice(2).toLowerCase(), v); continue; }
    if (FORBIDDEN.test(k)) throw new Error(`h(): refusing attribute "${k}"`);
    if (!isSvg && PROPS.has(k)) { el[k] = v; continue; }
    el.setAttribute(k, v === true ? '' : String(v));
  }
}

/** A builder bound to a document (tests pass a fake document). */
export function createBuilder(doc) {
  if (!doc || typeof doc.createElement !== 'function') throw new Error('createBuilder needs a document');
  const reg = [];
  function h(tag, props, ...children) {
    const el = doc.createElement(tag);
    applyProps(el, props, false, reg);
    appendChildren(doc, el, children, reg);
    return el;
  }
  function svg(tag, props, ...children) {
    const el = doc.createElementNS(SVG_NS, tag);
    applyProps(el, props, true, reg);
    appendChildren(doc, el, children, reg);
    return el;
  }
  /** Render every tr() text and property again (after a language switch). */
  function relocalize() {
    for (const r of reg) {
      const text = renderTr(r.m);
      if (r.node) { if (r.node.textContent !== text) r.node.textContent = text; continue; }
      setOne(r.el, r.k, text, r.isSvg);
    }
  }
  return { h, svg, doc, relocalize };
}

/** Set textContent only when it changed (avoids layout churn at 10 Hz). */
export function setText(el, text) {
  const t = text === null || text === undefined ? '' : String(text);
  if (el && el.textContent !== t) el.textContent = t;
}

export function setAttr(el, name, value) {
  if (!el) return;
  if (value === null || value === undefined || value === false) {
    if (el.hasAttribute?.(name)) el.removeAttribute(name);
    return;
  }
  const v = value === true ? '' : String(value);
  if (el.getAttribute?.(name) !== v) el.setAttribute(name, v);
}

export function setClass(el, name, on) {
  if (el && el.classList.contains(name) !== Boolean(on)) el.classList.toggle(name, Boolean(on));
}

export function setProp(el, name, value) {
  if (el && el[name] !== value) el[name] = value;
}

export function clear(el) {
  while (el && el.firstChild) el.removeChild(el.firstChild);
}

/** Keep a range input's filled track (CSS `--fill`, 0-100 %) in step with its value. Writes only when it changed. */
export function syncRange(input) {
  if (!input?.style?.setProperty) return;
  const min = Number(input.min) || 0;
  const max = Number(input.max);
  const v = Number(input.value);
  const span = Number.isFinite(max) && max > min ? max - min : 100;
  const pct = Number.isFinite(v) ? Math.max(0, Math.min(100, ((v - min) / span) * 100)) : 0;
  const text = `${Math.round(pct * 10) / 10}%`;
  if (input.style.getPropertyValue?.('--fill') !== text) input.style.setProperty('--fill', text);
}
