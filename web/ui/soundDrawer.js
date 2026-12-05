// Sound drawer: the audio configuration panel. A sticky master strip (output peak meter with a dB scale, clip LED,
// limiter gain-reduction meter), then profiles, tone, bass boost, 10-band graphic EQ, 2 parametric bands and effects.
// In YouTube mode the whole panel is disabled with a one-line explanation (the audio can't be processed there).
// It is a modal side panel: role=dialog + aria-modal while open, focus stays inside, Escape or the scrim closes it,
// and the opener ([aria-controls="sound-drawer"]) gets aria-expanded. Meters write styles only when a value changed.

import { h, prefersReducedMotion, run, setFlag, setSlider, setText, trackDragging, frameThrottle, toast } from './dom.js';
import { formatDb, formatHz, freqToSlider, sliderToFreq, meterFill } from './format.js';
import { FX_NAMES } from '../controller.js';
import { L, getLanguage, t } from '../i18n/index.js';

// Effect names and hints are dictionary keys: fx.<name> and fx.<name>.hint.

/** createSoundDrawer({ controller, bands: GRAPHIC_BANDS, onClose }) -> { el, update(state), open(), close(), isOpen() } */
export function createSoundDrawer({ controller, bands, onClose }) {
  const dispatch = (cmd, args) => run(controller, cmd, args);

  // ---- profiles
  const profileList = h('div.chips', { role: 'group', 'aria-label': L('sound.profiles') });
  const profileName = h('input.text-input', { type: 'text', maxlength: 40, placeholder: L('sound.profilePlaceholder'), 'aria-label': L('sound.profileName') });
  const saveForm = h('form.inline-form', {
    onsubmit: async (e) => {
      e.preventDefault();
      const res = await dispatch('saveProfile', { name: profileName.value });
      if (res.ok) { toast(t('sound.saved', { name: profileName.value.trim() })); profileName.value = ''; }
    },
  }, profileName, h('button.btn-secondary.small', { type: 'submit' }, L('sound.saveCurrent')));
  let profilesKey = '';

  // ---- tone
  const tone = Object.fromEntries(['bass', 'mid', 'treble'].map((k) => [k, dbSlider(L(`sound.${k}`), -12, 12, 0.5,
    (v) => dispatch('setEq', { [k]: v }))]));

  // ---- bass boost
  const boostToggle = switchInput(L('sound.bassBoost'), (on) => dispatch('setBassBoost', { enabled: on }), { hiddenLabel: true });
  const boostAmount = unitSlider(L('sound.boostAmount'), (v) => dispatch('setBassBoost', { amount: v }));

  // ---- graphic EQ (vertical sliders)
  const graphic = bands.map((hz, i) => {
    const out = h('output.band-value');
    const input = trackDragging(h('input.slider.vertical.bipolar', {
      type: 'range', min: -12, max: 12, step: 0.5, 'aria-label': `${formatHz(hz)} Hz`, 'aria-orientation': 'vertical',
    }));
    const send = frameThrottle(() => {
      const gains = controller.sound.graphic.slice();
      gains[i] = +input.value;
      dispatch('setGraphic', { gains });
    });
    input.addEventListener('input', () => { paintBand(input, out); send(); });
    return { input, out, el: h('div.band', {}, out, input, h('span.band-hz', {}, formatHz(hz))) };
  });
  const resetGraphic = h('button.btn-ghost.small', { type: 'button', onclick: () => dispatch('setGraphic', { gains: bands.map(() => 0) }) }, L('sound.flatten'));

  // ---- parametric bands
  const parametric = [0, 1].map((i) => {
    const freqOut = h('output.value');
    const gainOut = h('output.value');
    const qOut = h('output.value');
    const freq = trackDragging(h('input.slider', { type: 'range', min: 0, max: 1000, step: 1, 'aria-label': L('sound.bandFreq', { n: i + 1 }) }));
    const gain = trackDragging(h('input.slider.bipolar', { type: 'range', min: -12, max: 12, step: 0.5, 'aria-label': L('sound.bandGain', { n: i + 1 }) }));
    const q = trackDragging(h('input.slider', { type: 'range', min: 0.3, max: 10, step: 0.1, 'aria-label': L('sound.bandQ', { n: i + 1 }) }));
    const send = frameThrottle(() => {
      const bandsNow = controller.sound.parametric.map((b) => ({ ...b }));
      bandsNow[i] = { freq: sliderToFreq(freq.value), gain: +gain.value, q: +q.value };
      dispatch('setParametric', { bands: bandsNow });
    });
    for (const input of [freq, gain, q]) input.addEventListener('input', () => { paintParam(); send(); });
    function paintParam() {
      setText(freqOut, `${formatHz(sliderToFreq(freq.value))} Hz`);
      setText(gainOut, formatDb(+gain.value));
      setText(qOut, `Q ${(+q.value).toFixed(1)}`);
    }
    const el = h('div.param-band.panel', {},
      h('span.param-title', {}, L('sound.band', { n: i + 1 })),
      h('label.row', {}, h('span', {}, L('sound.freq')), freq, freqOut),
      h('label.row', {}, h('span', {}, L('sound.gain')), gain, gainOut),
      h('label.row', {}, h('span', {}, L('sound.width')), q, qOut));
    return { freq, gain, q, paintParam, el };
  });

  // ---- effects
  const fx = Object.fromEntries(FX_NAMES.map((name) => {
    const toggle = switchInput(L(`fx.${name}`), (on) => dispatch('setFx', { name, enabled: on }));
    const amount = unitSlider(L('sound.fxAmount', () => ({ fx: t(`fx.${name}`) })), (v) => dispatch('setFx', { name, amount: v }));
    const el = h('div.fx-row', {}, h('div.fx-text', {}, toggle.el, h('span.hint', {}, L(`fx.${name}.hint`))), amount.el);
    return [name, { toggle, amount, el, on: null }];
  }));

  // ---- master strip: output peak meter (-48…0 dB, the scale of meterFill) and limiter gain reduction (0…-12 dB)
  const meterFillEl = h('div.meter-fill');
  const peakOut = h('span.meter-value.num');
  const clipLed = h('span.led', { title: L('sound.clipping') }, 'CLIP');
  const limitOut = h('span.meter-value.num');
  const grFillEl = h('div.meter-fill.sound-gr-fill');
  const scale = h('div.sound-scale', { 'aria-hidden': 'true' },
    ...METER_TICKS.map((db) => h('span', { style: { left: `${meterFill(db) * 100}%` } }, db === 0 ? '0' : `\u2212${Math.abs(db)}`)));
  const master = h('div.sound-master.output-meter', { role: 'group', 'aria-label': L('sound.outputLevel') },
    h('div.sound-master-row', {},
      h('span.label', {}, L('sound.output')),
      h('div.sound-meter', {}, h('div.meter.sound-peak', {}, meterFillEl), scale),
      h('span.sound-readout', {}, peakOut, clipLed)),
    h('div.sound-master-row', {},
      h('span.label', {}, L('sound.limiterLabel')),
      h('div.sound-meter', {}, h('div.meter.sound-gr', { title: L('sound.limiterGr') }, grFillEl)),
      h('span.sound-readout', {}, limitOut)));
  let lastPeak = null;
  let lastGr = null;

  const note = h('p.drawer-note', { role: 'note' }, L('msg.youtubeSound'));
  const fieldset = h('fieldset.drawer-body', {},
    h('legend.visually-hidden', {}, L('sound.settings')),
    section(L('sound.profile'), null, profileList, saveForm),
    section(L('sound.tone'), null, h('div.stack', {}, tone.bass.el, tone.mid.el, tone.treble.el)),
    section(L('sound.bassBoost'), boostToggle.el, boostAmount.el),
    section(L('sound.graphicEq'), resetGraphic, h('div.graphic.panel', {}, graphic.map((b) => b.el))),
    section(L('sound.parametricEq'), null, h('div.param-grid', {}, parametric.map((p) => p.el))),
    section(L('sound.effects'), null, h('div.fx-list', {}, FX_NAMES.map((n) => fx[n].el))));

  const closeBtn = h('button.btn-icon', { type: 'button', 'aria-label': L('sound.close'), onclick: () => close() }, '×');
  const el = h('aside#sound-drawer.drawer.sound', { role: 'dialog', 'aria-labelledby': 'sound-title', hidden: true, tabindex: '-1' },
    h('header.drawer-head', {}, h('h2#sound-title', {}, L('sound.title')), closeBtn),
    master, note, fieldset);

  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); return; }
    if (e.key === 'Tab') trapFocus(e);
  });

  let opener = null;
  let scrim = null;
  let hideTimer = null;
  function open() {
    if (typeof document !== 'undefined') opener = document.activeElement;
    clearTimeout(hideTimer);
    el.hidden = false;
    el.setAttribute('aria-modal', 'true');
    setExpanded(true);
    showScrim(true);
    requestAnimationFrame(() => el.classList.add('open'));
    closeBtn.focus();
  }
  function close() {
    el.classList.remove('open');
    el.removeAttribute('aria-modal');
    setExpanded(false);
    showScrim(false);
    const later = prefersReducedMotion() ? 0 : 340;
    hideTimer = setTimeout(() => {
      if (el.classList.contains('open')) return;
      el.hidden = true;
      if (scrim) scrim.hidden = true;
    }, later);
    if (onClose) onClose();
    else opener?.focus?.();
    opener = null;
  }

  /** The dimmed area behind the panel; a click on it closes the panel. Made on first open, next to the panel. */
  function showScrim(on) {
    if (!scrim && on && el.parentNode && typeof el.parentNode.insertBefore === 'function') {
      scrim = h('div.drawer-scrim', { 'aria-hidden': 'true', hidden: true, onclick: () => close() });
      el.parentNode.insertBefore(scrim, el);
    }
    if (!scrim) return;
    if (on) { scrim.hidden = false; requestAnimationFrame(() => scrim.classList.add('open')); } else scrim.classList.remove('open');
  }

  function setExpanded(on) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    for (const b of document.querySelectorAll('[aria-controls="sound-drawer"]')) b.setAttribute('aria-expanded', String(on));
  }

  /** Keeps Tab / Shift+Tab inside the open panel. */
  function trapFocus(e) {
    const items = focusables(el);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (e.shiftKey && (active === first || active === el)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
  }

  function renderProfiles(state) {
    const key = `${getLanguage()}|${state.profile}|${state.profiles.map((p) => p.id).join(',')}`;
    if (key === profilesKey) return;
    profilesKey = key;
    profileList.replaceChildren(...state.profiles.map((p) => {
      const chip = h('button.chip-btn', { type: 'button', 'aria-pressed': String(p.id === state.profile), onclick: () => dispatch('setProfile', { id: p.id }) }, profileLabel(p));
      if (!p.custom) return chip;
      const del = h('button.chip-del', { type: 'button', 'aria-label': t('sound.deleteProfile', { name: p.name }), onclick: () => dispatch('deleteProfile', { id: p.id }) }, '×');
      return h('span.chip-group', {}, chip, del);
    }));
  }

  function update(state) {
    const enabled = state.capabilities.eq;
    fieldset.disabled = !enabled;
    setFlag(note, 'hidden', enabled);
    renderProfiles(state);
    for (const k of ['bass', 'mid', 'treble']) tone[k].set(state.eq[k]);
    boostToggle.set(state.bassBoost.enabled);
    boostAmount.set(state.bassBoost.amount);
    for (const name of FX_NAMES) {
      const f = fx[name];
      const on = Boolean(state.fx[name].enabled);
      f.toggle.set(on);
      f.amount.set(state.fx[name].amount);
      if (f.on !== on) { f.on = on; setFlag(f.el, '.is-off', !on); }
    }
    setFlag(boostAmount.el, '.is-off', !state.bassBoost.enabled);
    if (!el.hidden) renderDetail(state);
  }

  /** Graphic/parametric values and the meter only matter while the drawer is visible. */
  function renderDetail(state) {
    const sound = controller.sound;
    graphic.forEach((b, i) => { setSlider(b.input, sound.graphic[i]); paintBand(b.input, b.out); });
    parametric.forEach((p, i) => {
      const band = sound.parametric[i];
      setSlider(p.freq, freqToSlider(band.freq));
      setSlider(p.gain, band.gain);
      setSlider(p.q, band.q);
      p.paintParam();
    });
    const m = state.meters;
    const peak = Math.round(meterFill(m.peakDb) * 200) / 200;
    if (peak !== lastPeak) { lastPeak = peak; meterFillEl.style.transform = `scaleX(${peak})`; }
    const gr = grFill(m.limiterReductionDb);
    if (gr !== lastGr) { lastGr = gr; grFillEl.style.transform = `scaleX(${gr})`; }
    setText(peakOut, m.peakDb <= -95 ? t('sound.silent') : t('sound.peak', { db: formatDb(m.peakDb) }));
    setFlag(clipLed, '.on', m.clipping);
    setText(limitOut, m.limiterReductionDb < -0.1 ? t('sound.limiter', { db: formatDb(m.limiterReductionDb) }) : t('sound.limiterIdle'));
  }

  return { el, update, open, close, isOpen: () => !el.hidden };
}

/** Built-in profile names by id (profile.<id>); custom profiles keep the name the listener gave them. */
function profileLabel(p) {
  if (p.custom) return p.name;
  const key = `profile.${p.id}`;
  const text = t(key);
  return text === key ? p.name : text;
}

/** A graphic-EQ band readout: the number only ("+1.5", "0"); screen readers get the full value with the unit. */
function paintBand(input, out) {
  const full = formatDb(+input.value);
  setText(out, full.replace(/\s*dB$/, ''));
  if (input.getAttribute('aria-valuetext') !== full) input.setAttribute('aria-valuetext', full);
}

/** dB marks under the peak meter (its range is meterFill's: -48 … 0 dB). */
const METER_TICKS = [-36, -24, -12, -6, 0];
const GR_RANGE_DB = 12;

/** Limiter gain reduction (≤ 0 dB) as a 0…1 fill of a 12 dB scale, rounded so the meter only moves on real change. */
export function grFill(reductionDb) {
  if (!Number.isFinite(reductionDb) || reductionDb >= 0) return 0;
  return Math.round(Math.min(1, -reductionDb / GR_RANGE_DB) * 200) / 200;
}

/** Visible, enabled, tabbable descendants (for the focus trap). */
function focusables(root) {
  const sel = 'button, input, select, textarea, a[href], [tabindex]';
  return [...root.querySelectorAll(sel)].filter((n) => !n.disabled && n.getAttribute?.('tabindex') !== '-1'
    && !n.closest?.('[hidden], fieldset:disabled') && (n.offsetParent !== null || n.offsetParent === undefined));
}

/** A drawer section: heading row (with an optional action on the right), then its controls. */
function section(title, action, ...children) {
  return h('section.drawer-section', {},
    h('div.drawer-section-head', {}, h('h3.section-title', {}, title), action),
    ...children);
}

function dbSlider(label, min, max, step, onChange) {
  const out = h('output.value');
  const send = frameThrottle(onChange);
  const input = trackDragging(h('input.slider.bipolar', { type: 'range', min, max, step, 'aria-label': label }));
  input.addEventListener('input', () => { setText(out, formatDb(+input.value)); send(+input.value); });
  return {
    el: h('label.row', {}, h('span', {}, label), input, out),
    set(v) { setSlider(input, v); setText(out, formatDb(+input.value)); },
  };
}

function unitSlider(label, onChange) {
  const out = h('output.value');
  const send = frameThrottle(onChange);
  const input = trackDragging(h('input.slider', { type: 'range', min: 0, max: 1, step: 0.01, 'aria-label': label }));
  input.addEventListener('input', () => { setText(out, `${Math.round(+input.value * 100)}%`); send(+input.value); });
  return {
    el: h('div.row.unit-row', {}, input, out),
    set(v) { setSlider(input, v); setText(out, `${Math.round(+input.value * 100)}%`); },
  };
}

function switchInput(label, onChange, { hiddenLabel = false } = {}) {
  const input = h('input.switch', { type: 'checkbox', role: 'switch', onchange: () => onChange(input.checked) });
  return {
    el: h('label.switch-row', {}, input, h(hiddenLabel ? 'span.visually-hidden' : 'span', {}, label)),
    set(on) { if (input.checked !== on) input.checked = on; },
  };
}
