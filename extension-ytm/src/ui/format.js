// Pure formatting helpers for the SONARA panel: plain-language strings, tempo %, clock times, captions,
// mood tile tints and keyboard shortcut matching. No DOM.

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

const STYLE_LABELS = {
  blend: 'Smooth blend', bassSwap: 'Bass swap', filter: 'Filter sweep', echoOut: 'Echo out', cut: 'Cut', crossfade: 'Crossfade',
};

/**
 * The "Up next" sentence: "Smooth blend into Strobe in 0:42". `transition` is DJState.transition
 * ({ inSeconds, style, label }); `nextTrack` is the first upcoming track (for the title when there is no label).
 */
export function transitionLine(transition, nextTrack, { running = true } = {}) {
  if (!transition) {
    if (!running) return '';
    return nextTrack?.title ? `Next: ${nextTrack.title}` : 'Choosing the next track';
  }
  const title = nextTrack?.title || 'the next track';
  const label = transition.label || `${STYLE_LABELS[transition.style] || 'Mix'} into ${title}`;
  const secs = transition.inSeconds;
  if (!finite(secs)) return label;
  if (secs <= 0.5) return `${label} now`;
  return `${label} in ${clock(Math.ceil(secs))}`;
}

/**
 * Caption for a deck in the dock. deckState = AppState.decks.X:
 * { title, artist, bpm, key, rate, estimated, playing, live, next, ad, analysing, progress, blocked }.
 * Returns { role, title, detail } with plain strings.
 */
export function deckCaption(d = {}) {
  let role = 'IDLE';
  if (d.blocked) role = 'TAP TO CONNECT';
  else if (d.ad) role = 'AD';
  else if (d.analysing) role = 'Analysing ×2';
  else if (d.live) role = 'LIVE';
  else if (d.next) role = 'NEXT';
  const title = d.title ? (d.artist ? `${d.title} · ${d.artist}` : d.title) : role === 'IDLE' ? 'Empty' : '';
  let detail;
  if (d.analysing) {
    detail = `Listening at double speed, ${pctText(d.progress || 0)}`;
  } else {
    const parts = [bpmText(d.bpm, d.estimated), keyText(d.key)];
    if (d.title && finite(d.rate) && d.rate > 0) parts.push(tempoPct(d.rate));
    detail = parts.filter(Boolean).join(' · ');
  }
  return { role, title, detail };
}

const KIND_NAMES = {
  mood: 'Mood search', playlist: 'Your playlist', liked: 'Liked songs', link: 'Pasted playlist', artists: 'Artists you like',
};

/** "Running Mix, 87 songs, 31 analysed". info = catalog.sourceInfo() (+ optional analysed). */
export function sourceSummary(info) {
  if (!info) return 'No source chosen yet';
  const name = info.title || KIND_NAMES[info.kind] || 'Your source';
  if (info.error) return `Couldn't load ${name}: ${typeof info.error === 'string' ? info.error : info.error.message || 'unknown error'}`;
  if (info.loading) return `Loading ${name}…`;
  if (info.kind === 'mood' && !finite(info.count)) return `${name}: songs are found for the mood as the mix goes`;
  const parts = [name];
  if (finite(info.count)) parts.push(`${info.count} ${info.count === 1 ? 'song' : 'songs'}`);
  if (finite(info.analysed)) parts.push(`${info.analysed} analysed`);
  return parts.join(', ');
}

/** "3 liked · 1 disliked · 2 never play" from AppState.taste.counts; "Nothing yet" when empty. */
export function learnedText(counts) {
  const c = counts || {};
  const parts = [];
  if (c.liked > 0) parts.push(`${c.liked} liked`);
  if (c.disliked > 0) parts.push(`${c.disliked} disliked`);
  if (c.banned > 0) parts.push(`${c.banned} never play`);
  return parts.length ? parts.join(' · ') : 'Nothing yet: use Like, Dislike and Never play in the Mix tab.';
}

/** Slider value 0..1 → plain word. */
export function intensityLabel(v) {
  if (!finite(v)) return 'As planned';
  if (v < 0.2) return 'Chill';
  if (v < 0.4) return 'Relaxed';
  if (v <= 0.6) return 'As planned';
  if (v <= 0.8) return 'Lifted';
  return 'Peak';
}

function parseHex(hex) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}

const toHex = (rgb) => `#${rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`;

/**
 * Dark, purple-leaning tint of a mood colour (CONTRACTS §7): the hue is mixed 50 % toward #8b5cf6 and the result
 * scaled down to a dark surface, so even bright pinks/oranges render as deep violet-ish tiles.
 * Returns { bg, edge } hex colours.
 */
export function moodTint(color) {
  const base = parseHex(color) || [139, 92, 246];
  const purple = [139, 92, 246];
  const mixed = base.map((c, i) => c * 0.5 + purple[i] * 0.5);
  // Blue stays the strongest channel: red above blue reads pink/magenta, green above blue reads grey-green.
  if (mixed[0] > mixed[2]) mixed[0] = mixed[2] * 0.9;
  if (mixed[1] > mixed[2] * 0.8) mixed[1] = mixed[2] * 0.8;
  const bg = mixed.map((c) => c * 0.22 + 10);
  const edge = mixed.map((c) => c * 0.55 + 20);
  return { bg: toHex(bg), edge: toHex(edge) };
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
  const name = a?.title ? ` to "${a.title}"` : '';
  const facts = (estimated) => [bpmText(a?.bpm, estimated), keyText(a?.key)].filter(Boolean).join(' · ');
  switch (phase) {
    case 'listening': return { text: `Listening ahead${name} · ${pctText(f)}`, fraction: f, busy: true };
    case 'analysing': return { text: `Listening ahead${name} · working out the beat and key`, fraction: 1, busy: true };
    case 'ready': {
      const s = facts(false);
      return { text: s ? `Ready: ${s}${a.partial ? ' (partly listened)' : ''}` : 'Ready', fraction: 1, busy: false };
    }
    case 'estimated': {
      const s = facts(true);
      return { text: s ? `Estimated: ${s}` : 'Estimated (not listened ahead)', fraction: null, busy: false };
    }
    case 'live': return { text: `Listening to the end of this track · ${pctText(f)}`, fraction: f, busy: true };
    case 'choosing': return { text: 'Choosing the next track', fraction: null, busy: true };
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
