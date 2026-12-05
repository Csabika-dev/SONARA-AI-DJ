// Pure formatting helpers for the SONARA panel: plain-language strings, tempo %, clock times, captions,
// mood tile tints and keyboard shortcut matching. No DOM.

import { t, hasKey, errorText, localizeTransition } from '../i18n/index.js';

const MINUS = '−';

const finite = (x) => typeof x === 'number' && Number.isFinite(x);

/** 1.024 → "+2.4 %", 0.97 → "−3.0 %", 1 → "0.0 %". Unknown → "". */
export function tempoPct(rate) {
  if (!finite(rate) || rate <= 0) return '';
  const pct = Math.round((rate - 1) * 1000) / 10;
  if (pct === 0) return '0.0 %';
  return `${pct > 0 ? '+' : MINUS}${Math.abs(pct).toFixed(1)} %`;
}

/** 187 → "3:07", 3723 → "1:02:03". Invalid or negative → "0:00". */
export function clock(sec) {
  if (!finite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

/** "124 BPM", "~124 BPM" when estimated, "" when unknown. */
export function bpmText(bpm, estimated = false) {
  if (!finite(bpm) || bpm <= 0) return '';
  return `${estimated ? '~' : ''}${Math.round(bpm)} BPM`;
}

export function keyText(key) {
  return typeof key === 'string' && key.trim() ? key.trim() : '';
}

/** 0.623 → "62 %". */
export function pctText(fraction) {
  if (!finite(fraction)) return '0 %';
  return `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)} %`;
}

const STYLES = new Set(['blend', 'bassSwap', 'filter', 'echoOut', 'cut', 'crossfade']);

/**
 * The "Up next" sentence: "Smooth blend into Strobe in 0:42". `transition` is DJState.transition
 * ({ inSeconds, style, label }); `nextTrack` is the first upcoming track (for the title when there is no label).
 */
export function transitionLine(transition, nextTrack, { running = true } = {}) {
  if (!transition) {
    if (!running) return '';
    return nextTrack?.title ? t('transition.next', { title: nextTrack.title }) : t('transition.choosing');
  }
  const title = nextTrack?.title || t('transition.theNext');
  const style = t(`transition.style.${STYLES.has(transition.style) ? transition.style : 'mix'}`);
  const label = transition.label ? localizeTransition(transition.label) : t('transition.into', { style, title });
  const secs = transition.inSeconds;
  if (!finite(secs)) return label;
  if (secs <= 0.5) return t('transition.now', { label });
  return t('transition.in', { label, time: clock(Math.ceil(secs)) });
}

/**
 * Caption for a deck in the dock. deckState = AppState.decks.X:
 * { title, artist, bpm, key, rate, estimated, playing, live, next, ad, analysing, progress, blocked }.
 * Returns { role, title, detail } with plain strings.
 */
export function deckCaption(d = {}) {
  // `kind` is language-independent (CSS classes key on it); `role` is the visible, translated text.
  let kind = 'idle';
  if (d.blocked) kind = 'connect';
  else if (d.ad) kind = 'ad';
  else if (d.analysing) kind = 'analysing';
  else if (d.live) kind = 'live';
  else if (d.next) kind = 'next';
  const role = t(`deck.role.${kind}`);
  const title = d.title ? (d.artist ? `${d.title} · ${d.artist}` : d.title) : kind === 'idle' ? t('deck.empty') : '';
  let detail;
  if (d.analysing) {
    detail = t('deck.listening', { pct: pctText(d.progress || 0) });
  } else {
    const parts = [bpmText(d.bpm, d.estimated), keyText(d.key)];
    if (d.title && finite(d.rate) && d.rate > 0) parts.push(tempoPct(d.rate));
    detail = parts.filter(Boolean).join(' · ');
  }
  return { role, kind, title, detail };
}

const KINDS = new Set(['mood', 'playlist', 'liked', 'link', 'artists']);

// The catalog's generic English titles (src/catalog/catalog.js): never shown as names, the kind is translated instead.
const GENERIC_TITLES = new Set(['Mood search', 'Liked songs', 'Artists I like', 'Playlist', 'Song radio']);

/** The source's display name: a translated titleKey, a real name (playlist, artists), or the translated kind. */
function sourceName(info) {
  if (typeof info.titleKey === 'string' && hasKey(info.titleKey, 'en')) return t(info.titleKey, info.titleVars || undefined);
  if (typeof info.title === 'string' && info.title && !GENERIC_TITLES.has(info.title)) return info.title;
  return KINDS.has(info.kind) ? t(`source.kind.${info.kind}`) : t('source.yours');
}

/** "Running Mix, 87 songs, 31 analysed". info = catalog.sourceInfo() (+ optional analysed). */
export function sourceSummary(info) {
  if (!info) return t('source.none');
  const name = sourceName(info);
  if (info.error) {
    const error = typeof info.error === 'string'
      ? errorText({ message: info.error, i18nKey: info.errorKey, code: info.errorCode })
      : errorText(info.error);
    return t('source.error', { name, error });
  }
  if (info.loading) return t('source.loading', { name });
  if (info.kind === 'mood' && !finite(info.count)) return t('source.moodLive', { name });
  const parts = [name];
  if (finite(info.count)) parts.push(t('source.songs', { count: info.count }));
  if (finite(info.analysed)) parts.push(t('source.analysed', { count: info.analysed }));
  return parts.join(', ');
}

/** "3 liked · 1 disliked · 2 never play" from AppState.taste.counts; "Nothing yet" when empty. */
export function learnedText(counts) {
  const c = counts || {};
  const parts = [];
  if (c.liked > 0) parts.push(t('learned.liked', { count: c.liked }));
  if (c.disliked > 0) parts.push(t('learned.disliked', { count: c.disliked }));
  if (c.banned > 0) parts.push(t('learned.banned', { count: c.banned }));
  return parts.length ? parts.join(' · ') : t('learned.none');
}

/** Slider value 0..1 → plain word. */
export function intensityLabel(v) {
  if (!finite(v)) return t('intensity.planned');
  if (v < 0.2) return t('intensity.chill');
  if (v < 0.4) return t('intensity.relaxed');
  if (v <= 0.6) return t('intensity.planned');
  if (v <= 0.8) return t('intensity.lifted');
  return t('intensity.peak');
}

function parseHex(hex) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}

const toHex = (rgb) => `#${rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`;

/** HSL (deg, 0-1, 0-1) → [r, g, b] 0-255. */
function hslToRgb(hue, s, l) {
  const k = (n) => (n + hue / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  return [0, 8, 4].map((n) => 255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))));
}

/**
 * Dark, purple-leaning tint of a mood colour (same idea as the web app's moodTint in web/ui/startView.js): the mood
 * hue is mapped onto the indigo → violet arc (236°-272°, never pink or magenta), so moods still differ a little while
 * the one accent stays violet. Blues land at the indigo end, warm colours at the violet end and greens in between.
 * Greys (Focus, Melancholic, Custom: low HSV saturation) stay calm.
 * Returns { bg, edge } dark surface colours and `accent`, a brighter tint for small marks (the tile's corner wash).
 */
export function moodTint(color) {
  const [r, g, b] = (parseHex(color) || [139, 92, 246]).map((c) => c / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let hue = 0;
  if (d > 0) {
    if (max === r) hue = ((g - b) / d) % 6;
    else if (max === g) hue = (b - r) / d + 2;
    else hue = (r - g) / d + 4;
    hue = (hue * 60 + 360) % 360;
  }
  // Distance from blue (220°) on the colour wheel, smoothed: 0 at blue, 1 at orange (40°), greens about halfway.
  const away = (1 - Math.cos(((hue - 220) * Math.PI) / 180)) / 2;
  const out = 236 + 36 * away;
  const vivid = max > 0 && d / max > 0.4;
  const sat = vivid ? 0.42 : 0.16;
  const bg = hslToRgb(out, sat, 0.12);
  const edge = hslToRgb(out, sat, 0.24);
  const accent = hslToRgb(out, vivid ? 0.7 : 0.25, 0.62);
  return { bg: toHex(bg), edge: toHex(edge), accent: toHex(accent) };
}

/** Keyboard shortcuts (Alt+Shift so they never clash with YouTube Music's own single-key shortcuts). */
export const SHORTCUTS = [
  { key: 'd', cmd: 'togglePanel', label: 'Alt+Shift+D', what: 'Open or close SONARA' },
  { key: 's', cmd: 'startStop', label: 'Alt+Shift+S', what: 'Start or stop the mix' },
  { key: 'p', cmd: 'pauseResume', label: 'Alt+Shift+P', what: 'Pause or resume' },
  { key: 'n', cmd: 'skip', label: 'Alt+Shift+N', what: 'Skip to the next track' },
  { key: 'l', cmd: 'like', label: 'Alt+Shift+L', what: 'Like this track' },
];

/**
 * Single-key shortcuts that work only while the SONARA panel has focus (click anywhere in the panel first), so they
 * never clash with YouTube Music's own keys. Never while typing in a field.
 */
export const PANEL_SHORTCUTS = [
  { key: 'l', cmd: 'like', label: 'L', what: 'Like: more like this' },
  { key: 'd', cmd: 'dislike', label: 'D', what: 'Dislike: skip it, less like this' },
  { key: 'x', cmd: 'ban', label: 'X', what: 'Never play this track again' },
  { key: 'n', cmd: 'skip', label: 'N', what: 'Skip' },
];

const letterOf = (e) => (typeof e.code === 'string' && /^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : String(e.key || '').toLowerCase());

/**
 * Map a keydown-like event to a shortcut command, or null. Ignores key repeats and events while typing in a
 * field (`typing` = the focused element is an input/textarea/select/contenteditable). Escape closes the
 * panel only when it is open and nothing is being typed. `panelFocused`: focus is inside the open panel, which
 * enables the single-key PANEL_SHORTCUTS.
 */
export function matchShortcut(e, { typing = false, panelOpen = false, panelFocused = false } = {}) {
  if (!e || e.repeat || typing) return null;
  if (e.key === 'Escape' && panelOpen && !e.altKey && !e.ctrlKey && !e.metaKey) return 'closePanel';
  if (panelFocused && panelOpen && !e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
    const hit = PANEL_SHORTCUTS.find((s) => s.key === letterOf(e));
    return hit ? hit.cmd : null;
  }
  if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return null;
  // With Alt held, some layouts produce other characters in e.key; e.code ('KeyD') is layout-stable.
  const hit = SHORTCUTS.find((s) => s.key === letterOf(e));
  return hit ? hit.cmd : null;
}

/**
 * The "Listening ahead" line for AppState.ahead → { text, fraction (0..1, or null = no bar), busy }.
 * e.g. "Listening ahead to "Opus" · 42 %", "Ready: 126 BPM · 8A", "Estimated: ~126 BPM · 8A".
 */
export function aheadText(a) {
  const phase = a?.phase;
  const f = finite(a?.fraction) ? Math.min(1, Math.max(0, a.fraction)) : 0;
  const title = a?.title || '';
  const facts = (estimated) => [bpmText(a?.bpm, estimated), keyText(a?.key)].filter(Boolean).join(' · ');
  switch (phase) {
    case 'listening':
      return { text: t(title ? 'ahead.listeningTo' : 'ahead.listening', { title, pct: pctText(f) }), fraction: f, busy: true };
    case 'analysing': return { text: t(title ? 'ahead.analysingTo' : 'ahead.analysing', { title }), fraction: 1, busy: true };
    case 'ready': {
      const s = facts(false);
      return { text: s ? t(a.partial ? 'ahead.readyPartial' : 'ahead.ready', { facts: s }) : t('ahead.readyBare'), fraction: 1, busy: false };
    }
    case 'estimated': {
      const s = facts(true);
      return { text: s ? t('ahead.estimated', { facts: s }) : t('ahead.estimatedBare'), fraction: null, busy: false };
    }
    case 'live': return { text: t('ahead.live', { pct: pctText(f) }), fraction: f, busy: true };
    case 'choosing': return { text: t('ahead.choosing'), fraction: null, busy: true };
    default: return { text: '', fraction: null, busy: false };
  }
}

/** True when the element (the event's composedPath()[0]) is a text field. */
export function isTypingTarget(el) {
  if (!el || typeof el !== 'object') return false;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = String(el.type || 'text').toLowerCase();
    return !['range', 'checkbox', 'radio', 'button', 'submit'].includes(type);
  }
  return el.isContentEditable === true;
}
