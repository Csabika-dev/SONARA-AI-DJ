// Start view: pick a mood (or describe one), pick the source, set intensity, press START.

import { checkRadios, h, prefersReducedMotion, radioKeys, run, setFlag, setSlider, setText, trackDragging, frameThrottle } from './dom.js';
import { hexToRgbTriplet } from './format.js';
import { L, Lx, lm, moodDescription, moodName, t } from '../i18n/index.js';

export const SOURCE_LABELS = Object.freeze({
  local: 'Your music',
  youtube: 'YouTube Music',
  'youtube-capture': 'YouTube Music (full mixing)',
});
/** Dictionary keys of the source names (SOURCE_LABELS keeps the English text for callers that need it). */
export const SOURCE_LABEL_KEYS = Object.freeze({ local: 'source.local', youtube: 'source.youtube', 'youtube-capture': 'source.capture' });

/**
 * A mood's colour pulled into the violet family (the brief allows one accent hue: no pink, red or orange glows).
 * The hue is compressed into 236-280 deg (indigo to violet), keeping each mood's place on the colour wheel, so tiles
 * still differ a little; saturation and lightness are fixed. Invalid input -> the accent violet.
 */
export function moodTint(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex ?? ''));
  if (!m) return '#8b5cf6';
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let hue = 0;
  if (d > 0) {
    if (max === r) hue = ((g - b) / d) % 6;
    else if (max === g) hue = (b - r) / d + 2;
    else hue = (r - g) / d + 4;
    hue = (hue * 60 + 360) % 360;
  }
  // Start the wheel at 200 deg (sky blue) so the blues land at the indigo end and warm colours at the violet end.
  const out = 236 + 44 * (((hue - 200 + 360) % 360) / 360);
  const sat = d > 0.15 ? 0.78 : 0.42; // greys (Focus, Melancholic) stay calm
  return hslToHex(out, sat, 0.66);
}

function hslToHex(hue, s, l) {
  const k = (x) => (x + hue / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (x) => l - a * Math.max(-1, Math.min(k(x) - 3, 9 - k(x), 1));
  const hex = (v) => Math.round(v * 255).toString(16).padStart(2, '0');
  return `#${hex(f(0))}${hex(f(8))}${hex(f(4))}`;
}

/** The planned energy of a journey sampled at `n` even points (0..1), for the small energy bars on a mood tile. */
export function energyProfile(journey, n = 12) {
  const segs = Array.isArray(journey?.segments) ? journey.segments : [];
  if (!segs.length) return [];
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const p = (i + 0.5) / n;
    const seg = segs.find((s) => p >= s.from && p < s.to) || segs[segs.length - 1];
    const span = seg.to - seg.from;
    const local = span > 0 ? Math.min(1, Math.max(0, (p - seg.from) / span)) : 1;
    const [a, b] = Array.isArray(seg.energy) ? seg.energy : [0.5, 0.5];
    out.push(Math.round((a + (b - a) * local) * 1000) / 1000);
  }
  return out;
}

/**
 * The mood selected after the "Describe a vibe" text changes: any text means custom; clearing the text goes back to
 * the tile the user picked last (or Club when they never picked one).
 */
export function moodAfterVibeInput({ text, selected, lastTileId }) {
  if (typeof text === 'string' && text.trim()) return 'custom';
  if (selected !== 'custom') return selected;
  return lastTileId || 'club';
}

/**
 * createStartView({ controller, moods, getSource, setSource, capturePanel, getStartBlock })
 *  - moods: MOODS from src/engine/moods.js (custom is reached through the text box, not a tile)
 *  - getSource() -> 'local'|'youtube'|'youtube-capture'; setSource(source) -> Promise (rebuilds the session; refused while running)
 *  - capturePanel: { el, show(), hide() } shown while "YouTube Music (full mixing)" is the source (optional)
 *  - getStartBlock() -> string|null: why START can't run yet (e.g. capture decks not connected)
 *  - journeyOf(moodId) -> Journey|null (optional): the planned journey, drawn as energy bars on each tile
 *  - onShowLive() (optional): "Back to Live" while a set runs
 *  - radioPanel: { el, update(state) } "Radio from a song" (web/ui/radioPanel.js), shown under the controls (optional)
 */
export function createStartView({
  controller, moods, getSource, setSource, capturePanel = null, getStartBlock = () => null, journeyOf = null, onShowLive = null,
  radioPanel = null,
}) {
  const prefs = controller.prefs;
  let selected = prefs.moodId;
  let lastTileId = prefs.moodId === 'custom' ? null : prefs.moodId; // the tile the user picked last
  let text = prefs.moodId === 'custom' ? prefs.text : '';
  let lastState = null;
  let busy = false; // a start/setMood command is in flight

  const tiles = new Map();
  const grid = h('div.mood-grid', { role: 'group', 'aria-label': L('start.moods') });
  for (const mood of moods.filter((m) => m.id !== 'custom')) {
    const tint = moodTint(mood.color);
    let profile = [];
    try { profile = journeyOf ? energyProfile(journeyOf(mood.id)) : []; } catch { profile = []; }
    const bars = profile.length
      ? h('span.mood-energy', { 'aria-hidden': 'true' },
        ...profile.map((v) => h('span.mood-energy-bar', { style: { transform: `scaleY(${Math.max(0.08, v).toFixed(3)})` } })))
      : null;
    const bpm = Array.isArray(mood.bpm) && mood.bpm.length === 2 ? L('start.bpm', { lo: mood.bpm[0], hi: mood.bpm[1] }) : null;
    const tile = h('button.mood-tile', {
      type: 'button', 'aria-pressed': 'false', title: Lx(() => moodDescription(mood) || moodName(mood)),
      style: { '--mood': tint, '--mood-rgb': hexToRgbTriplet(tint) },
      onclick: () => { lastTileId = mood.id; select(mood.id); },
    },
    h('span.mood-top', {}, bars, bpm ? h('span.mood-bpm.num', {}, bpm) : null),
    h('span.mood-name', {}, Lx(() => moodName(mood))),
    h('span.mood-desc', {}, Lx(() => moodDescription(mood))));
    tiles.set(mood.id, tile);
    grid.append(tile);
  }

  const vibe = h('textarea.vibe-input', {
    id: 'vibe', rows: 2, maxlength: 500, spellcheck: true,
    placeholder: L('start.vibePlaceholder'),
    oninput: () => { text = vibe.value; select(moodAfterVibeInput({ text, selected, lastTileId })); },
  });
  vibe.value = text;

  const sourceButtons = Object.fromEntries(Object.entries(SOURCE_LABELS).map(([id, label]) => [id,
    h('button.seg', { type: 'button', role: 'radio', onclick: () => changeSource(id) }, SOURCE_LABEL_KEYS[id] ? L(SOURCE_LABEL_KEYS[id]) : label)]));
  const sourceHint = h('p.hint');
  const sourceSwitch = h('div.segmented.segmented-wrap', { role: 'radiogroup', 'aria-label': L('start.source') }, ...Object.values(sourceButtons));
  radioKeys(sourceSwitch, sourceButtons, (id) => { sourceButtons[id].focus?.(); changeSource(id); });
  // Only the reason is a live region; the Show setup button sits next to it, outside the status (no control inside
  // a role=status region).
  const startBlockText = h('span', { role: 'status' });
  const showSetupBtn = h('button.btn-ghost.btn-sm.start-show-setup', { type: 'button', hidden: true, onclick: revealSetup }, L('start.showSetup'));
  const startBlock = h('div.hint.start-block', { hidden: true }, startBlockText, showSetupBtn);

  const intensityValue = h('output.value', { for: 'intensity' });
  const sendIntensity = frameThrottle((v) => run(controller, 'setIntensity', { value: v }));
  const intensity = trackDragging(h('input.slider', {
    id: 'intensity', type: 'range', min: 0, max: 1, step: 0.01, value: prefs.intensity,
    oninput: () => { setText(intensityValue, intensityLabel(+intensity.value)); sendIntensity(+intensity.value); },
  }));

  const startBtn = h('button.btn-start', { type: 'button', onclick: go }, t('start.go'));

  // While a set runs: what is on air, and the way back to the Live screen.
  const onAirText = h('span.start-onair-text');
  const onAir = h('div.start-onair', { hidden: true },
    h('span.dot', { dataset: { tone: 'live' }, 'aria-hidden': 'true' }),
    onAirText,
    onShowLive ? h('button.btn-secondary.btn-sm', { type: 'button', onclick: () => onShowLive() }, L('start.backToLive')) : null);

  const el = h('section.view.view-start', { 'aria-labelledby': 'start-title' },
    h('header.start-head', {},
      h('div.start-head-text', {},
        h('h1#start-title.display', {}, L('start.title')),
        h('p.lede', {}, L('start.lede'))),
      onAir),
    grid,
    h('div.start-controls', {},
      h('div.field.field-vibe', {}, h('label', { for: 'vibe' }, L('start.vibeLabel')), vibe),
      h('div.field.field-source', {}, h('span.label', { id: 'source-label' }, L('start.sourceLabel')), sourceSwitch, sourceHint),
      h('div.field.field-intensity', {}, h('label', { for: 'intensity' }, L('start.intensity'), ' ', intensityValue), intensity),
      h('div.start-cell', {}, startBtn, startBlock)),
    radioPanel?.el,
    capturePanel?.el);

  /** START is blocked by the YouTube Music (full mixing) setup: bring its checklist into view. */
  function revealSetup() {
    const panel = capturePanel?.el;
    if (!panel) return;
    panel.scrollIntoView?.({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    // The first control that can take focus (hidden and disabled ones are skipped), else the panel itself.
    const first = [...(panel.querySelectorAll?.('button, a[href], input, select') || [])]
      .find((c) => !c.disabled && !c.closest?.('[hidden]') && c.getClientRects?.().length !== 0);
    if (first) first.focus?.({ preventScroll: true });
    else { panel.setAttribute('tabindex', '-1'); panel.focus?.({ preventScroll: true }); }
  }

  function intensityLabel(v) {
    if (v < 0.2) return t('intensity.gentle');
    if (v < 0.4) return t('intensity.relaxed');
    if (v <= 0.6) return t('intensity.planned');
    if (v <= 0.8) return t('intensity.driving');
    return t('intensity.allOut');
  }

  function select(id) {
    selected = id;
    for (const [moodId, tile] of tiles) tile.setAttribute('aria-pressed', String(moodId === id));
    renderStartLabel();
  }

  let sourcePending = false;
  async function changeSource(source) {
    if (sourcePending || source === getSource()) return;
    sourcePending = true;
    // The chosen radio stays enabled so it keeps keyboard focus (arrow keys focus it before this runs).
    for (const [id, b] of Object.entries(sourceButtons)) b.disabled = id !== source;
    try { await setSource(source); } finally { sourcePending = false; renderSource(lastState); }
  }

  async function go() {
    const args = selected === 'custom' ? { mood: 'custom', text: text.trim() } : { mood: selected };
    startBtn.disabled = true;
    busy = true;
    try {
      await run(controller, lastState?.running ? 'setMood' : 'start', args);
    } finally { busy = false; renderStartLabel(); }
  }

  function renderStartLabel() {
    const running = Boolean(lastState?.running);
    setText(startBtn, running ? t('start.changeMood') : t('start.go'));
    const block = running ? null : getStartBlock();
    if (!busy) startBtn.disabled = Boolean(block);
    startBlock.hidden = !block;
    setText(startBlockText, lm(block || ''));
    showSetupBtn.hidden = !block || !capturePanel || getSource() !== 'youtube-capture';
  }

  function renderSource(state) {
    const source = getSource();
    const running = Boolean(state?.running);
    checkRadios(sourceButtons, source); // one Tab stop for the switch, like every .segmented group (roving tabindex)
    for (const b of Object.values(sourceButtons)) b.disabled = running;
    setText(sourceHint, running ? t('start.hint.running')
      : source === 'youtube' ? t('start.hint.youtube')
        : source === 'youtube-capture' ? t('start.hint.capture')
          : t('start.hint.local'));
    if (capturePanel) {
      if (source === 'youtube-capture' && !running) capturePanel.show(); else capturePanel.hide();
    }
  }

  function update(state) {
    lastState = state;
    renderSource(state);
    renderStartLabel();
    setSlider(intensity, state.intensity);
    setText(intensityValue, intensityLabel(state.intensity));
    setFlag(el, '.is-running', state.running);
    if (onAir.hidden !== !state.running) onAir.hidden = !state.running;
    if (state.running) setText(onAirText, t('start.onAir', { mood: moodName(state.mood) || moodName({ id: selected }) }));
    radioPanel?.update(state);
  }

  select(selected);
  setText(intensityValue, intensityLabel(prefs.intensity));
  /** Re-evaluates the source panel and START (call when the capture setup changes). */
  function refresh() { renderSource(lastState); renderStartLabel(); }

  return { el, update, refresh, focus: () => (tiles.get(selected) || startBtn).focus() };
}
