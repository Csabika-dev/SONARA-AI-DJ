// "Save this set" (Live view, and the Start view after Stop): copy the played tracklist as text, download it as .txt / .m3u8 / .json, and open the
// YouTube tracks as a YouTube playlist. The tracklist comes from DJSession.getSetlist() (kept after Stop); the
// formats live in src/export/setlist.js. Local files get their real paths in the .m3u8 from the host-only
// POST /api/setlist/paths.

import { h, toast } from './dom.js';
import { formatTime } from './format.js';
import {
  normalizeSetlist, toText, toM3u8, toJson, youtubeVideoIds, watchVideosLinks, setlistFilename, setTitle,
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

/**
 * Everything the dialog shows, from a raw setlist. Pure (Node-testable).
 * → { set, title, text, json, ids, links, localIds, summary, empty }
 */
export function buildExports(raw) {
  const set = normalizeSetlist(raw);
  const ids = youtubeVideoIds(set);
  const localIds = [...new Set(set.tracks.filter((t) => !t.videoId && t.id).map((t) => t.id))];
  const parts = [`${set.tracks.length} track${set.tracks.length === 1 ? '' : 's'}`];
  if (set.elapsed) parts.push(formatTime(set.elapsed));
  if (set.mood.label) parts.push(set.mood.label);
  return {
    set,
    title: setTitle(set),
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
  return total > 1 ? `Open as YouTube playlist, part ${Math.ceil(link.from / 50)} (videos ${link.from}–${link.to})` : 'Open as YouTube playlist';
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

  const heading = h('h2#save-set-title', {}, 'Save this set');
  const summary = h('p.save-set-summary');
  const note = h('p.hint');
  const list = h('textarea.text-input.save-set-list', { readOnly: true, 'aria-label': 'Tracklist', spellcheck: 'false', rows: 12 });
  const copyBtn = h('button.btn-secondary', { type: 'button', onclick: copy }, 'Copy as text');
  const txtBtn = h('button.btn-secondary', { type: 'button', onclick: () => saveFile('txt') }, 'Download .txt');
  const m3uBtn = h('button.btn-secondary', { type: 'button', onclick: () => saveFile('m3u8') }, 'Download .m3u8');
  const jsonBtn = h('button.btn-secondary', { type: 'button', onclick: () => saveFile('json') }, 'Download .json');
  const ytLinks = h('div.save-set-links');
  const ytHint = h('p.hint', {}, 'Opens the YouTube tracks as a temporary playlist on YouTube (50 videos per link). '
    + 'To keep it, save it to your library from YouTube.');
  const ytBlock = h('div.settings-block', {}, h('span.eyebrow', {}, 'YouTube'), ytLinks, ytHint);
  const closeBtn = h('button.btn-icon', { type: 'button', 'aria-label': 'Close', onclick: () => dialog.close() }, '×');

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
    summary.textContent = current.empty ? 'Nothing has played yet.' : `${current.title} · ${current.summary}`;
    note.textContent = raw?.running ? 'The set is still playing: this is the tracklist so far.' : '';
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
    toast(ok ? 'Tracklist copied' : 'Couldn’t copy: select the list and copy it by hand', { error: !ok });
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
      toast('Couldn’t look up the music files: the .m3u8 lists only what it can', { error: true });
    }
    const m3u = toM3u8(current.set, { locations });
    if (!m3u.count) { toast('None of these tracks has a file or link to put in a playlist', { error: true }); return; }
    download(doc, name, m3u.text, 'audio/x-mpegurl;charset=utf-8');
    if (m3u.skipped) toast(`${m3u.skipped} track${m3u.skipped === 1 ? '' : 's'} left out (no file found)`);
  }

  function open() {
    render();
    if (!dialog.open) {
      if (!dialog.isConnected) doc.body.append(dialog);
      dialog.showModal();
    }
  }

  const el = h('button.btn-ghost.save-set-btn', { type: 'button', title: 'Copy or download the tracklist of this set', onclick: open }, 'Save set');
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
    const text = `Your last set: ${n} track${n === 1 ? '' : 's'}`;
    if (label.textContent !== text) label.textContent = text;
  }
  return { el, button, update };
}
