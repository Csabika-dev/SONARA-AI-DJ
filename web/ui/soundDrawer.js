// Sound drawer: profiles, tone, bass boost, 10-band graphic EQ, 2 parametric bands, effects and the output meter.
// In YouTube mode the whole panel is disabled with a one-line explanation (the audio can't be processed there).

import { h, run, setFlag, setSlider, setText, trackDragging, frameThrottle, toast } from './dom.js';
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
  }, profileName, h('button.btn-secondary', { type: 'submit' }, L('sound.saveCurrent')));
  let profilesKey = '';

  // ---- tone
  const tone = Object.fromEntries(['bass', 'mid', 'treble'].map((k) => [k, dbSlider(L(`sound.${k}`), -12, 12, 0.5,
    (v) => dispatch('setEq', { [k]: v }))]));

  // ---- bass boost
  const boostToggle = switchInput(L('sound.bassBoost'), (on) => dispatch('setBassBoost', { enabled: on }));
  const boostAmount = unitSlider(L('sound.boostAmount'), (v) => dispatch('setBassBoost', { amount: v }));

  // ---- graphic EQ (vertical sliders)
  const graphic = bands.map((hz, i) => {
    const out = h('output.band-value');
    const input = trackDragging(h('input.slider.vertical', {
      type: 'range', min: -12, max: 12, step: 0.5, 'aria-label': `${formatHz(hz)} Hz`, 'aria-orientation': 'vertical',
    }));
    const send = frameThrottle(() => {
      const gains = controller.sound.graphic.slice();
      gains[i] = +input.value;
      dispatch('setGraphic', { gains });
    });
    input.addEventListener('input', () => { setText(out, formatDb(+input.value)); send(); });
    return { input, out, el: h('div.band', {}, out, input, h('span.band-hz', {}, formatHz(hz))) };
  });
  const resetGraphic = h('button.btn-ghost.small', { type: 'button', onclick: () => dispatch('setGraphic', { gains: bands.map(() => 0) }) }, L('sound.flatten'));

  // ---- parametric bands
  const parametric = [0, 1].map((i) => {
    const freqOut = h('output.value');
    const gainOut = h('output.value');
    const qOut = h('output.value');
    const freq = trackDragging(h('input.slider', { type: 'range', min: 0, max: 1000, step: 1, 'aria-label': L('sound.bandFreq', { n: i + 1 }) }));
    const gain = trackDragging(h('input.slider', { type: 'range', min: -12, max: 12, step: 0.5, 'aria-label': L('sound.bandGain', { n: i + 1 }) }));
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
    const el = h('div.param-band', {},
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
    return [name, { toggle, amount, el }];
  }));

  // ---- output meter
  const meterFillEl = h('div.meter-fill');
  const peakOut = h('span.meter-value');
  const clipLed = h('span.led', { title: L('sound.clipping') }, 'CLIP');
  const limitOut = h('span.meter-value');

  const note = h('p.drawer-note', { role: 'note' }, L('msg.youtubeSound'));
  const fieldset = h('fieldset.drawer-body', {},
    h('legend.visually-hidden', {}, L('sound.settings')),
    section(L('sound.profile'), profileList, saveForm),
    section(L('sound.tone'), h('div.stack', {}, tone.bass.el, tone.mid.el, tone.treble.el)),
    section(L('sound.bassBoost'), boostToggle.el, boostAmount.el),
    section(L('sound.graphicEq'), h('div.graphic', {}, graphic.map((b) => b.el)), resetGraphic),
    section(L('sound.parametricEq'), h('div.param-grid', {}, parametric.map((p) => p.el))),
    section(L('sound.effects'), h('div.fx-list', {}, FX_NAMES.map((n) => fx[n].el))));

  const closeBtn = h('button.btn-icon', { type: 'button', 'aria-label': L('sound.close'), onclick: () => close() }, '×');
  const el = h('aside#sound-drawer.drawer', { 'aria-labelledby': 'sound-title', hidden: true, tabindex: '-1' },
    h('header.drawer-head', {}, h('h2#sound-title', {}, L('sound.title')), closeBtn),
    h('div.output-meter', { 'aria-label': L('sound.outputLevel') },
      h('div.meter', {}, meterFillEl), h('div.meter-readouts', {}, peakOut, clipLed, limitOut)),
    note, fieldset);

  el.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });

  function open() { el.hidden = false; requestAnimationFrame(() => el.classList.add('open')); closeBtn.focus(); }
  function close() {
    el.classList.remove('open');
    setTimeout(() => { if (!el.classList.contains('open')) el.hidden = true; }, 250);
    onClose?.();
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
    for (const name of FX_NAMES) { fx[name].toggle.set(state.fx[name].enabled); fx[name].amount.set(state.fx[name].amount); }
    if (!el.hidden) renderDetail(state);
  }

  /** Graphic/parametric values and the meter only matter while the drawer is visible. */
  function renderDetail(state) {
    const sound = controller.sound;
    graphic.forEach((b, i) => { setSlider(b.input, sound.graphic[i]); setText(b.out, formatDb(sound.graphic[i])); });
    parametric.forEach((p, i) => {
      const band = sound.parametric[i];
      setSlider(p.freq, freqToSlider(band.freq));
      setSlider(p.gain, band.gain);
      setSlider(p.q, band.q);
      p.paintParam();
    });
    const m = state.meters;
    meterFillEl.style.transform = `scaleX(${meterFill(m.peakDb)})`;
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

function section(title, ...children) {
  return h('section.drawer-section', {}, h('h3.section-title', {}, title), ...children);
}

function dbSlider(label, min, max, step, onChange) {
  const out = h('output.value');
  const send = frameThrottle(onChange);
  const input = trackDragging(h('input.slider', { type: 'range', min, max, step, 'aria-label': label }));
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

function switchInput(label, onChange) {
  const input = h('input.switch', { type: 'checkbox', role: 'switch', onchange: () => onChange(input.checked) });
  return {
    el: h('label.switch-row', {}, input, h('span', {}, label)),
    set(on) { if (input.checked !== on) input.checked = on; },
  };
}
