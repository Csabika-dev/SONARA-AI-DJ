// Sound tab: bass/mid/treble, bass boost, the six effects and volume. Applied identically to both decks.
// Disabled with a one-line reason when the decks run in safe mode (no Web Audio graph: eq:false).
// The footer holds the keyboard shortcuts and the language switch (EN / HU, remembered in the settings).

import { setText, setProp, setAttr, setClass, syncRange } from './h.js';
import { SHORTCUTS, PANEL_SHORTCUTS } from './format.js';
import { t, tr, getLang, LANGS } from '../i18n/index.js';

export const FX = [
  { name: 'reverb', label: 'Reverb', what: 'Adds space' },
  { name: 'delay', label: 'Delay', what: 'Echoes in time' },
  { name: 'width', label: 'Width', what: 'Wider stereo' },
  { name: 'compressor', label: 'Compressor', what: 'Evens out loud and quiet' },
  { name: 'loudness', label: 'Loudness', what: 'Keeps tracks at a similar level' },
  { name: 'filter', label: 'Filter', what: 'Darker or brighter' },
];

const dbText = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(Math.round(v))} dB`;
const pct = (v) => `${Math.round(v * 100)} %`;

export function createSoundTab(b, { dispatch, isFocused = () => false }) {
  const { h } = b;
  let sound = null;
  const controls = [];

  function slider(label, { min, max, step, fmt, onInput, bipolar = false }) {
    const val = h('span', { class: 'val' }, '');
    const input = h('input', {
      type: 'range', class: bipolar ? 'bipolar' : undefined, min: String(min), max: String(max), step: String(step), 'aria-label': label,
      onInput: () => { syncRange(input); setText(val, fmt(Number(input.value))); onInput(Number(input.value)); },
    });
    syncRange(input);
    const el = h('div', { class: 'slider' }, h('div', { class: 'row' }, h('span', null, label), val), input);
    return { el, input, val, fmt };
  }

  const eq = {};
  const sendEq = () => dispatch('setEq', { bass: Number(eq.bass.input.value), mid: Number(eq.mid.input.value), treble: Number(eq.treble.input.value) });
  for (const k of ['bass', 'mid', 'treble']) {
    eq[k] = slider(tr(`sound.${k}`), { min: -12, max: 12, step: 1, fmt: dbText, onInput: sendEq, bipolar: true });
    controls.push(eq[k].input);
  }

  const boostToggle = h('input', { type: 'checkbox', role: 'switch', 'aria-label': tr('sound.boost'), onChange: () => sendBoost() });
  const boost = slider(tr('sound.boostAmount'), { min: 0, max: 100, step: 1, fmt: (v) => pct(v / 100), onInput: () => sendBoost() });
  const sendBoost = () => dispatch('setBassBoost', { enabled: Boolean(boostToggle.checked), amount: Number(boost.input.value) / 100 });
  controls.push(boostToggle, boost.input);

  const fx = {};
  const fxRows = FX.map((f) => {
    const toggle = h('input', { type: 'checkbox', role: 'switch', 'aria-label': tr(`fx.${f.name}`), onChange: () => { syncFxRow(f.name); sendFx(f.name); } });
    const amount = h('input', {
      type: 'range', min: '0', max: '100', step: '1', 'aria-label': tr('sound.fxAmount', () => ({ fx: t(`fx.${f.name}`) })),
      onInput: () => { syncRange(amount); sendFx(f.name); },
    });
    syncRange(amount);
    const name = h('label', { class: 'switch-row', title: tr(`fxWhat.${f.name}`) }, h('span', { class: 'grow' }, tr(`fx.${f.name}`)), toggle);
    const row = h('div', { class: 'fx-row off', dataset: { fx: f.name } }, name, amount);
    fx[f.name] = { toggle, amount, row };
    controls.push(toggle, amount);
    return row;
  });
  /** Dims an effect's amount slider while the effect is off, so the list shows at a glance what is active. */
  const syncFxRow = (name) => setClass(fx[name].row, 'off', !fx[name].toggle.checked);
  const sendFx = (name) => dispatch('setFx', { name, enabled: Boolean(fx[name].toggle.checked), amount: Number(fx[name].amount.value) / 100 });

  const volume = slider(tr('sound.volume'), { min: 0, max: 100, step: 1, fmt: (v) => pct(v / 100), onInput: (v) => dispatch('setVolume', { value: v / 100 }) });

  const notice = h('div', { class: 'notice', hidden: true }, '');

  // Language switch: EN / HU. 'auto' (the default) follows the browser language until one is picked.
  const langButtons = {};
  for (const lang of LANGS) {
    langButtons[lang] = h('button', {
      class: 'seg', type: 'button', lang, 'aria-pressed': 'false', 'aria-label': t(`lang.${lang}`), title: t(`lang.${lang}`), dataset: { lang },
      onClick: () => dispatch('setLang', { lang }),
    }, lang.toUpperCase());
  }
  const langHint = h('div', { class: 'hint' }, '');

  const el = h('div', { class: 'view', dataset: { view: 'sound' }, hidden: true },
    notice,
    h('div', { class: 'section' }, h('div', { class: 'label' }, tr('sound.tone')), eq.bass.el, eq.mid.el, eq.treble.el),
    h('div', { class: 'section' }, h('div', { class: 'label' }, tr('sound.boost')),
      h('label', { class: 'switch-row boost-row' }, h('span', { class: 'grow' }, tr('sound.boostToggle')), boostToggle), boost.el),
    h('div', { class: 'section' }, h('div', { class: 'label' }, tr('sound.effects')), h('div', { class: 'fx' }, fxRows)),
    h('div', { class: 'section' }, h('div', { class: 'label' }, tr('sound.output')), volume.el,
      h('div', { class: 'hint' }, tr('sound.noClip'))),
    h('div', { class: 'section keys' }, h('div', { class: 'label' }, tr('keys.label')),
      SHORTCUTS.map((s) => h('div', { class: 'keyline' }, h('kbd', null, s.label), ' ', h('span', null, tr(`keys.global.${s.cmd}`)))),
      h('div', { class: 'keyline' }, h('kbd', null, 'Esc'), ' ', h('span', null, tr('keys.esc'))),
      h('div', { class: 'hint' }, tr('keys.focusHint')),
      PANEL_SHORTCUTS.map((s) => h('div', { class: 'keyline' }, h('kbd', null, s.label), ' ', h('span', null, tr(`keys.panel.${s.cmd}`))))),
    h('div', { class: 'section lang' }, h('div', { class: 'label' }, tr('lang.label')),
      h('div', { class: 'segmented compact', role: 'group', 'aria-label': tr('lang.label') }, LANGS.map((l) => langButtons[l])),
      langHint),
  );

  function setRange(input, value) {
    if (isFocused(input)) return;
    const v = String(value);
    if (input.value !== v) input.value = v;
    syncRange(input);
  }

  function renderLang(pref) {
    const current = getLang();
    for (const [lang, btn] of Object.entries(langButtons)) {
      setAttr(btn, 'aria-pressed', lang === current ? 'true' : 'false');
      setClass(btn, 'on', lang === current);
    }
    setText(langHint, pref === 'en' || pref === 'hu' ? t('lang.picked') : t('lang.auto'));
  }

  let lastPref = 'auto';
  function update(s) {
    lastPref = s.langPref || lastPref;
    renderLang(lastPref);
    sound = s.sound || sound;
    const caps = s.capabilities || {};
    const safe = caps.eq === false;
    notice.hidden = !safe;
    setText(notice, safe ? t('sound.safeMode') : '');
    for (const c of controls) setProp(c, 'disabled', safe);
    if (!sound) return;
    for (const k of ['bass', 'mid', 'treble']) {
      const v = Math.round(Number(sound.eq?.[k]) || 0);
      setRange(eq[k].input, v);
      setText(eq[k].val, dbText(v));
    }
    setProp(boostToggle, 'checked', Boolean(sound.bassBoost?.enabled));
    const ba = Math.round((Number(sound.bassBoost?.amount) || 0) * 100);
    setRange(boost.input, ba);
    setText(boost.val, pct(ba / 100));
    for (const f of FX) {
      const st = sound.fx?.[f.name] || {};
      setProp(fx[f.name].toggle, 'checked', Boolean(st.enabled));
      syncFxRow(f.name);
      setRange(fx[f.name].amount, Math.round((Number(st.amount) || 0) * 100));
    }
    const vol = Math.round((Number.isFinite(sound.volume) ? sound.volume : 0.8) * 100);
    setRange(volume.input, vol);
    setText(volume.val, pct(vol / 100));
  }

  function relocalize() { renderLang(lastPref); }

  return { el, update, relocalize, eq, boostToggle, boost, fx, volume, notice, langButtons, langHint };
}
