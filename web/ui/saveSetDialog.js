// "Save this set" (Live view, and the Start view after Stop): copy the played tracklist as text, download it as .txt / .m3u8 / .json, and open the
// YouTube tracks as a YouTube playlist. The tracklist comes from DJSession.getSetlist() (kept after Stop); the
// formats live in src/export/setlist.js. Local files get their real paths in the .m3u8 from the host-only
// POST /api/setlist/paths.

import { h, toast } from './dom.js';
import { formatTime } from './format.js';
import { L, getLanguage, locale, moodName, t } from '../i18n/index.js';
import {
  normalizeSetlist, toText, toM3u8, toJson, youtubeVideoIds, watchVideosLinks, setlistFilename, setTitle, shortDate,
} from '../../src/export/setlist.js';

const STYLE_ID = 'save-set-style';
const CSS = `
.save-set .save-set-summary { margin: 0 0 .8rem; color: var(--text-dim); }
.save-set .save-set-list { width: 100%; min-height: 12rem; max-height: 40vh; font-family: var(--mono); font-size: .82rem;
  line-height: 1.5; white-space: pre; overflow: auto; }
.save-set .button-row { margin-top: .8rem; }
.save-set .save-set-links { display: flex; flex-direction: column; gap: .4rem; margin-top: .4rem; }
.save-set .save-set-links a { color: var(--accent-light); font-weight: 600; }
.save-set-btn { margin-left: .4rem; }
.save-set-last-set { display: flex; align-items: center; gap: .4rem; margin: 0 0 1rem; }
.save-set-last-set[hidden] { display: none; }
`;

/** A set's date for the dialog, in the UI language ("4 Dec 2026"; Hungarian "2026. dec. 4."). */
function displayDate(ms) {
  if (!Number.isFinite(ms)) return '';
  if (getLanguage() === 'en') return shortDate(ms);
  try {
    return new Date(ms).toLocaleDateString(locale(), { year: 'numeric', month: 'short', day: 'numeric' });
  } catch {
    return shortDate(ms);
  }
}

/**
 * The set's title in the UI language, for the dialog only ("SONARA szett · Késő este · 2026. dec. 5."). The exported
 * files keep setTitle()'s English title. A title the set already carries is shown as it is.
 */
export function displaySetTitle(set) {
  if (set.title) return set.title;
  const mood = set.mood.id === 'custom'
    ? (set.mood.text || set.journey || t('mood.custom'))
    : (moodName(set.mood) || set.journey || '');
  return [t('save.setName'), String(mood).slice(0, 60), displayDate(set.startedAt)].filter(Boolean).join(' · ');
}

/**
 * Everything the dialog shows, from a raw setlist. Pure (Node-testable).
 * → { set, title, displayTitle, text, json, ids, links, localIds, summary, empty }
 */
export function buildExports(raw) {
  const set = normalizeSetlist(raw);
  const ids = youtubeVideoIds(set);
  const localIds = [...new Set(set.tracks.filter((t) => !t.videoId && t.id).map((t) => t.id))];
  const parts = [t('save.tracks', { count: set.tracks.length })];
  if (set.elapsed) parts.push(formatTime(set.elapsed));
  if (set.mood.label) parts.push(moodName(set.mood) || set.mood.label);
  return {
    set,
    title: setTitle(set),
    displayTitle: displaySetTitle(set),
    text: toText(set),
    json: `${JSON.stringify(toJson(set), null, 2)}\n`,
    ids,
    links: watchVideosLinks(ids),
    localIds,
    summary: parts.join(' · '),
    empty: set.tracks.length === 0,
  };
}

/**
 * Absolute file paths for local track ids, from the host-only POST /api/setlist/paths. The host token comes from
 * /api/host-token (answered only on this computer). → { id: path } ({} when there is nothing to ask).
 */
export async function fetchLocalPaths(ids, { fetchImpl = globalThis.fetch } = {}) {
  if (!Array.isArray(ids) || !ids.length) return {};
  const info = await fetchImpl('/api/host-token', { cache: 'no-store' });
  if (!info.ok) throw new Error(`/api/host-token answered ${info.status}`);
  const { token } = await info.json();
  const res = await fetchImpl('/api/setlist/paths', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ ids: ids.slice(0, 1000) }),
  });
  if (!res.ok) throw new Error(`/api/setlist/paths answered ${res.status}`);
  const body = await res.json();
  return body && typeof body.paths === 'object' && body.paths ? body.paths : {};
}

/** Label of one "Open as YouTube playlist" link. */
export function linkLabel(link, total) {
  return total > 1 ? t('save.ytPart', { part: Math.ceil(link.from / 50), from: link.from, to: link.to }) : t('save.yt');
}

function ensureStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  doc.head.append(style);
}

function download(doc, name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: name, hidden: true });
  doc.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function copyText(text, fallbackArea) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Older browsers / no permission: select the visible list and use the legacy copy command.
    try {
      fallbackArea.focus();
      fallbackArea.select();
      return document.execCommand('copy');
    } catch {
      return false;
    }
  }
}

/**
 * The "Save set" button for the Live view, and its dialog.
 * createSaveSetButton({ controller, getSetlist?, fetchPaths? }) → { el, open, dialog }
 */
export function createSaveSetButton({ controller, getSetlist, fetchPaths = fetchLocalPaths } = {}) {
  const doc = document;
  ensureStyle(doc);
  const readSetlist = getSetlist || (() => controller?.session?.getSetlist?.() ?? null);

  const heading = h('h2#save-set-title', {}, L('save.title'));
  const summary = h('p.save-set-summary');
  const note = h('p.hint');
  const list = h('textarea.text-input.save-set-list', { readOnly: true, 'aria-label': L('save.tracklist'), spellcheck: 'false', rows: 12 });
  const copyBtn = h('button.btn-secondary', { type: 'button', onclick: copy }, L('save.copy'));
  const txtBtn = h('button.btn-secondary', { type: 'button', onclick: () => saveFile('txt') }, L('save.download', { ext: '.txt' }));
  const m3uBtn = h('button.btn-secondary', { type: 'button', onclick: () => saveFile('m3u8') }, L('save.download', { ext: '.m3u8' }));
  const jsonBtn = h('button.btn-secondary', { type: 'button', onclick: () => saveFile('json') }, L('save.download', { ext: '.json' }));
  const ytLinks = h('div.save-set-links');
  const ytHint = h('p.hint', {}, L('save.ytHint'));
  const ytBlock = h('div.settings-block', {}, h('span.eyebrow', {}, 'YouTube'), ytLinks, ytHint);
  const closeBtn = h('button.btn-icon', { type: 'button', 'aria-label': L('common.close'), onclick: () => dialog.close() }, '×');

  const dialog = h('dialog.settings.save-set', { 'aria-labelledby': 'save-set-title' },
    h('header.drawer-head', {}, heading, closeBtn),
    summary, note, list,
    h('div.button-row', {}, copyBtn, txtBtn, m3uBtn, jsonBtn),
    ytBlock);
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });

  let current = buildExports(null);

  function render() {
    let raw = null;
    try { raw = readSetlist(); } catch { raw = null; }
    current = buildExports(raw);
    summary.textContent = current.empty ? t('save.nothing') : `${current.displayTitle} · ${current.summary}`;
    note.textContent = raw?.running ? t('save.stillPlaying') : '';
    note.hidden = !raw?.running;
    list.value = current.empty ? '' : current.text;
    for (const b of [copyBtn, txtBtn, m3uBtn, jsonBtn]) b.disabled = current.empty;
    ytLinks.replaceChildren(...current.links.map((link) => h('a', {
      href: link.url, target: '_blank', rel: 'noopener noreferrer',
    }, linkLabel(link, current.links.length))));
    ytBlock.hidden = current.links.length === 0;
  }

  async function copy() {
    if (current.empty) return;
    const ok = await copyText(current.text, list);
    toast(ok ? t('save.copied') : t('save.copyFailed'), { error: !ok });
  }

  async function saveFile(ext) {
    if (current.empty) return;
    const name = setlistFilename(current.set, ext);
    if (ext === 'txt') return download(doc, name, current.text, 'text/plain;charset=utf-8');
    if (ext === 'json') return download(doc, name, current.json, 'application/json');
    let locations = {};
    try {
      locations = await fetchPaths(current.localIds);
    } catch {
      toast(t('save.lookupFailed'), { error: true });
    }
    const m3u = toM3u8(current.set, { locations });
    if (!m3u.count) { toast(t('save.noPlaylist'), { error: true }); return; }
    download(doc, name, m3u.text, 'audio/x-mpegurl;charset=utf-8');
    if (m3u.skipped) toast(t('save.skipped', { count: m3u.skipped }));
  }

  function open() {
    render();
    if (!dialog.open) {
      if (!dialog.isConnected) doc.body.append(dialog);
      dialog.showModal();
    }
  }

  const el = h('button.btn-ghost.save-set-btn', { type: 'button', title: L('save.buttonTitle'), onclick: open }, L('save.button'));
  return { el, open, dialog, render };
}

/** Whether the Start view offers the last set: it stopped and played at least one track. Pure. */
export function showLastSet(state, setlist) {
  return !state?.running && Array.isArray(setlist?.tracks) && setlist.tracks.length > 0;
}

/**
 * After Stop the app goes back to the Start view and the Live tab is disabled, so the Live view's button can't be
 * reached: this puts a "Your last set · N tracks · Save set" line at the top of the Start view while a stopped set
 * has a tracklist (until the next START clears it). Wired from web/app.js.
 * mountLastSetOnStart(startEl, { controller, getSetlist?, fetchPaths? }) → { el, button, update(state) }
 */
export function mountLastSetOnStart(startEl, { controller, getSetlist, fetchPaths } = {}) {
  const readSetlist = getSetlist || (() => controller?.session?.getSetlist?.() ?? null);
  const button = createSaveSetButton({ controller, getSetlist: readSetlist, ...(fetchPaths ? { fetchPaths } : {}) });
  const label = h('span.save-set-last');
  const el = h('p.hint.save-set-last-set', { role: 'status' }, label, button.el);
  el.hidden = true;
  const head = startEl?.querySelector?.('.start-head');
  if (head && head.parentNode === startEl && typeof startEl.insertBefore === 'function') startEl.insertBefore(el, head.nextSibling ?? null);
  else startEl?.append?.(el); // no header: at the end of the view

  function update(state) {
    let set = null;
    try { set = readSetlist(); } catch { set = null; }
    const show = showLastSet(state, set);
    if (el.hidden === show) el.hidden = !show;
    if (!show) return;
    const n = set.tracks.length;
    const text = t('save.lastSet', { count: n });
    if (label.textContent !== text) label.textContent = text;
  }
  return { el, button, update };
}
