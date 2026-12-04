// Start view: pick a mood (or describe one), pick the source, set intensity, press START.

import { h, run, setFlag, setSlider, setText, trackDragging, frameThrottle } from './dom.js';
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
 */
export function createStartView({ controller, moods, getSource, setSource, capturePanel = null, getStartBlock = () => null }) {
  const prefs = controller.prefs;
  let selected = prefs.moodId;
  let lastTileId = prefs.moodId === 'custom' ? null : prefs.moodId; // the tile the user picked last
  let text = prefs.moodId === 'custom' ? prefs.text : '';
  let lastState = null;
  let busy = false; // a start/setMood command is in flight

  const tiles = new Map();
  const grid = h('div.mood-grid', { role: 'group', 'aria-label': L('start.moods') });
  for (const mood of moods.filter((m) => m.id !== 'custom')) {
    const tile = h('button.mood-tile', {
      type: 'button', 'aria-pressed': 'false', title: Lx(() => moodDescription(mood) || moodName(mood)),
      style: { '--mood': mood.color || '#8b5cf6', '--mood-rgb': hexToRgbTriplet(mood.color) },
      onclick: () => { lastTileId = mood.id; select(mood.id); },
    }, h('span.mood-name', {}, Lx(() => moodName(mood))), h('span.mood-desc', {}, Lx(() => moodDescription(mood))));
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
  const startBlock = h('p.hint.start-block', { role: 'status', hidden: true });

  const intensityValue = h('output.value', { for: 'intensity' });
  const sendIntensity = frameThrottle((v) => run(controller, 'setIntensity', { value: v }));
  const intensity = trackDragging(h('input.slider', {
    id: 'intensity', type: 'range', min: 0, max: 1, step: 0.01, value: prefs.intensity,
    oninput: () => { setText(intensityValue, intensityLabel(+intensity.value)); sendIntensity(+intensity.value); },
  }));

  const startBtn = h('button.btn-start', { type: 'button', onclick: go }, t('start.go'));

  const el = h('section.view.view-start', { 'aria-labelledby': 'start-title' },
    h('header.start-head', {},
      h('h1#start-title.display', {}, L('start.title')),
      h('p.lede', {}, L('start.lede'))),
    grid,
    h('div.start-controls', {},
      h('div.field.field-vibe', {}, h('label', { for: 'vibe' }, L('start.vibeLabel')), vibe),
      h('div.field', {}, h('span.label', { id: 'source-label' }, L('start.sourceLabel')), sourceSwitch, sourceHint),
      h('div.field', {}, h('label', { for: 'intensity' }, L('start.intensity'), ' ', intensityValue), intensity),
      h('div.start-cell', {}, startBtn, startBlock)),
    capturePanel?.el);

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

  async function changeSource(source) {
    if (source === getSource()) return;
    for (const b of Object.values(sourceButtons)) b.disabled = true;
    try { await setSource(source); } finally { renderSource(lastState); }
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
    setText(startBlock, lm(block || ''));
  }

  function renderSource(state) {
    const source = getSource();
    const running = Boolean(state?.running);
    for (const [id, b] of Object.entries(sourceButtons)) {
      b.setAttribute('aria-checked', String(id === source));
      b.disabled = running;
    }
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
  }

  select(selected);
  setText(intensityValue, intensityLabel(prefs.intensity));
  /** Re-evaluates the source panel and START (call when the capture setup changes). */
  function refresh() { renderSource(lastState); renderStartLabel(); }

  return { el, update, refresh, focus: () => (tiles.get(selected) || startBtn).focus() };
}
