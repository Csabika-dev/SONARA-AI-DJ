// Sound tab: bass/mid/treble, bass boost, the six effects and volume. Applied identically to both decks.
// Disabled with a one-line reason when the decks run in safe mode (no Web Audio graph: eq:false).

import { setText, setProp } from './h.js';
import { SHORTCUTS, PANEL_SHORTCUTS } from './format.js';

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

  function slider(label, { min, max, step, fmt, onInput }) {
    const val = h('span', { class: 'val' }, '');
    const input = h('input', {
      type: 'range', min: String(min), max: String(max), step: String(step), 'aria-label': label,
      onInput: () => { setText(val, fmt(Number(input.value))); onInput(Number(input.value)); },
    });
    const el = h('div', { class: 'slider' }, h('div', { class: 'row' }, h('span', null, label), val), input);
    return { el, input, val, fmt };
  }

  const eq = {};
  const sendEq = () => dispatch('setEq', { bass: Number(eq.bass.input.value), mid: Number(eq.mid.input.value), treble: Number(eq.treble.input.value) });
  for (const [k, label] of [['bass', 'Bass'], ['mid', 'Mid'], ['treble', 'Treble']]) {
    eq[k] = slider(label, { min: -12, max: 12, step: 1, fmt: dbText, onInput: sendEq });
    controls.push(eq[k].input);
  }

  const boostToggle = h('input', { type: 'checkbox', 'aria-label': 'Bass boost', onChange: () => sendBoost() });
  const boost = slider('Bass boost amount', { min: 0, max: 100, step: 1, fmt: (v) => pct(v / 100), onInput: () => sendBoost() });
  const sendBoost = () => dispatch('setBassBoost', { enabled: Boolean(boostToggle.checked), amount: Number(boost.input.value) / 100 });
  controls.push(boostToggle, boost.input);

  const fx = {};
  const fxRows = FX.map((f) => {
    const toggle = h('input', { type: 'checkbox', 'aria-label': f.label, onChange: () => sendFx(f.name) });
    const amount = h('input', {
      type: 'range', min: '0', max: '100', step: '1', 'aria-label': `${f.label} amount`, onInput: () => sendFx(f.name),
    });
    fx[f.name] = { toggle, amount };
    controls.push(toggle, amount);
    return [h('label', { class: 'row', title: f.what }, toggle, h('span', null, f.label)), amount];
  });
  const sendFx = (name) => dispatch('setFx', { name, enabled: Boolean(fx[name].toggle.checked), amount: Number(fx[name].amount.value) / 100 });

  const volume = slider('Volume', { min: 0, max: 100, step: 1, fmt: (v) => pct(v / 100), onInput: (v) => dispatch('setVolume', { value: v / 100 }) });

  const notice = h('div', { class: 'notice', hidden: true }, '');

  const el = h('div', { class: 'view', dataset: { view: 'sound' }, hidden: true },
    notice,
    h('div', { class: 'section' }, h('div', { class: 'label' }, 'Tone'), eq.bass.el, eq.mid.el, eq.treble.el),
    h('div', { class: 'section' }, h('div', { class: 'label' }, 'Bass boost'),
      h('label', { class: 'row', style: { 'margin-bottom': '8px' } }, boostToggle, h('span', null, 'Boost the low end')), boost.el),
    h('div', { class: 'section' }, h('div', { class: 'label' }, 'Effects'), h('div', { class: 'fx' }, fxRows)),
    h('div', { class: 'section' }, h('div', { class: 'label' }, 'Output'), volume.el,
      h('div', { class: 'hint' }, 'Each deck is limited below full scale, so the mix never clips.')),
    h('div', { class: 'section keys' }, h('div', { class: 'label' }, 'Keyboard'),
      SHORTCUTS.map((s) => h('div', null, h('kbd', null, s.label), ` ${s.what}`)),
      h('div', null, h('kbd', null, 'Esc'), ' Close the panel'),
      h('div', { class: 'hint' }, 'While the panel has focus (click in it first):'),
      PANEL_SHORTCUTS.map((s) => h('div', null, h('kbd', null, s.label), ` ${s.what}`))),
  );

  function setRange(input, value) {
    if (isFocused(input)) return;
    const v = String(value);
    if (input.value !== v) input.value = v;
  }

  function update(s) {
    sound = s.sound || sound;
    const caps = s.capabilities || {};
    const safe = caps.eq === false;
    notice.hidden = !safe;
    setText(notice, safe ? 'Tone and effects are off: this browser would not let SONARA process the deck audio, so it mixes with volume only. Volume still works.' : '');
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
      setRange(fx[f.name].amount, Math.round((Number(st.amount) || 0) * 100));
    }
    const vol = Math.round((Number.isFinite(sound.volume) ? sound.volume : 0.8) * 100);
    setRange(volume.input, vol);
    setText(volume.val, pct(vol / 100));
  }

  return { el, update, eq, boostToggle, boost, fx, volume, notice };
}
