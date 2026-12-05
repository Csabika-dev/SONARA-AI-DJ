// Remix Studio tab (docs/REMIX.md): set up the remix engine, pick one of your own tracks and either a stem edit
// (instrumental, acapella, rebalance, extended intro) or a vocal remix (a style, sliders for intensity, vocal level,
// beat, effects, energy and length, and per-step bypass switches for the mix chain under Advanced), follow the job,
// preview the result on the page's own <audio> element (never decks A/B; off while a set plays) and add it to the
// running set. The server owns jobs and the setup; this view only starts, follows and cancels them, and re-attaches
// after a reload. Mashup mode pairs the vocals of one track with the music of another (ranked suggestions with a
// compatibility meter and plain-language reasons, or a manual pair scored live); Automatic mode sets remix.auto and lists
// what the set prepared (DJ state `remix`). Finished remixes get an Original / Remix A/B toggle and, when they have
// arrangement data, a coloured arrangement strip.

import { checkRadios, h, radioKeys, setText, toast } from './dom.js';
import { L, Lx, t } from '../i18n/index.js';
import {
  DEFAULT_REBALANCE, DRUM_MODES, GAIN_MAX_DB, GAIN_MIN_DB, INTRO_BARS, LENGTH_IDS, MIX_BLOCKS, QUALITIES, REMIX_MODES, STEMS,
  STEM_EDIT_PRESETS, VOCAL_LEVEL_DB, VOCAL_REMIX_DEFAULTS, anyActive, buildRemixRequest, buildVocalRemixRequest, filterSources,
  gainLabel, jobView, percentLabel, remixLabel, remixSources, runtimeView, serverError, styleChoices, tempoHint,
  AUTO_LEVELS, DEFAULT_AUTO, arrangementBlocks, assetDetails, autoLevelOf, autoRows, buildMashupRequest, engineDeviceLine,
  formatSize, mashupView, originalOf, sideLabel, jobStages, sourceFacts,
} from '../remixStudio.js';

export const REMIX_POLL_MS = 1000;
const MAX_OPTIONS = 400;

/**
 * createRemixView({ controller, services, pollMs }) → { el, update(state), attach(), stop() }
 * services: runtime(), setup(), cancelSetup(), jobs(), create(body), cancelJob(id), runNow(id), assets(),
 *           deleteAsset(id), library(), trackUrl(id), addToSet(id) → Promise<ack>, onReady(),
 *           mashupCandidates({ vocal, inst, limit }), mashupScore(vocal, inst), createMashup(body), getSettings(), saveSettings(patch)
 *           (the last five are optional: without them the Mashup / Automatic modes say they are unavailable)
 */
export function createRemixView({ controller, services, pollMs = REMIX_POLL_MS }) {
  let runtime = null;
  let jobs = [];
  let assets = [];
  let sources = [];
  let state = controller?.getState?.() || {};
  let timer = null;
  let attached = false;
  let preset = 'instrumental';
  let quality = 'fast';
  let introBars = 32;
  const gains = { ...DEFAULT_REBALANCE };
  let mode = 'edit';
  const vocal = { ...VOCAL_REMIX_DEFAULTS }; // style, intensity, vocalLevel, beatIntensity, effects, energy, length, drums
  const bypass = Object.fromEntries(MIX_BLOCKS.map((b) => [b, true])); // block → on
  let styleKey = ''; // the source + language the style options were built for
  let previewId = null;
  let previewSide = 'remix'; // the A/B toggle: 'remix' | 'original'
  const mashup = { vocalLevel: 0, effects: 0.3 };
  let autoLevel = DEFAULT_AUTO;
  let settingsLoaded = false;
  let usageBytes = null;
  let scoreToken = 0;
  const knownDone = new Set();
  let primed = false; // the first poll only learns which jobs were already done

  // ---- engine card: a compact status (device + measured speed) once installed; the setup and its download otherwise
  const engineBtn = h('button.btn-primary', { type: 'button', onclick: () => setup() }, L('remix.engine.button'));
  const engineCancel = h('button.btn-secondary.small', { type: 'button', hidden: true, onclick: () => cancelSetup() }, L('remix.engine.cancel'));
  const engineBar = h('div.progress-fill');
  const engineProgress = h('div.progress.remix-engine-progress', { role: 'progressbar', 'aria-label': L('remix.engine.progress'), 'aria-valuemin': 0, 'aria-valuemax': 100, hidden: true }, engineBar);
  const engineStage = h('p.hint.remix-engine-stage', { role: 'status', 'aria-live': 'polite' });
  const engineResult = h('p.remix-engine-result', { role: 'status', 'aria-live': 'polite' });
  const engineNotice = h('p.hint.remix-notice');
  const cpuNote = h('p.hint.remix-cpu', { hidden: true }, L('remix.engine.cpuNote'));
  const engineDevice = h('p.remix-device', { hidden: true });
  const engineBadge = h('span.badge.badge-success', { hidden: true }, L('remix.engine.readyBadge'));
  const engineAbout = h('details.remix-about', {},
    h('summary', {}, L('remix.engine.aboutToggle')),
    h('p.hint', {}, L('remix.engine.about')),
    h('p.hint', {}, L('remix.engine.license'), ' ', h('a', { href: 'https://github.com/adefossez/demucs', target: '_blank', rel: 'noopener noreferrer' }, 'github.com/adefossez/demucs')));
  const engineActions = h('div.button-row.remix-engine-actions', {}, engineBtn, engineCancel);
  const engineCard = h('section.card.remix-engine', { 'aria-labelledby': 'remix-engine-title', dataset: { state: 'setup' } },
    h('div.remix-card-head', {}, h('h2#remix-engine-title.remix-card-title', {}, L('remix.engine')), engineBadge),
    engineDevice, engineNotice, engineProgress, engineStage, engineResult, engineActions, cpuNote, engineAbout);
  let engineWasInstalled = null;

  // ---- create form
  const search = h('input.text-input', { type: 'search', id: 'remix-search', placeholder: L('remix.search'), 'aria-label': L('remix.search'), oninput: () => fillSources() });
  const select = h('select.select-input', { id: 'remix-source', onchange: () => renderForm() });
  const noSources = h('p.hint', { hidden: true }, L('remix.noSources'));
  const sourceCount = h('span.remix-count');
  const sourceFactsEl = h('div.remix-facts');
  let factsKey = '';
  const presetButtons = Object.fromEntries(STEM_EDIT_PRESETS.map((id) => [id,
    h('button.seg', { type: 'button', role: 'radio', onclick: () => pickPreset(id) }, L(`remix.preset.${id}`))]));
  const pickPreset = (id) => { preset = id; renderForm(); };
  const presetHint = h('p.hint');
  const gainRows = STEMS.map((stem) => {
    const out = h('output.value', { for: `remix-gain-${stem}` });
    const input = h('input.slider', {
      id: `remix-gain-${stem}`, type: 'range', min: GAIN_MIN_DB, max: GAIN_MAX_DB, step: 0.5, value: gains[stem],
      oninput: () => { gains[stem] = +input.value; setText(out, gainLabel(gains[stem])); },
    });
    setText(out, gainLabel(gains[stem]));
    return h('div.field.remix-gain', {}, h('label', { for: `remix-gain-${stem}` }, h('span', {}, L(`remix.stem.${stem}`)), out), input);
  });
  const gainBox = h('div.remix-gains.remix-panel', { hidden: true }, ...gainRows);
  const barsSelect = h('select.select-input', { id: 'remix-bars', onchange: () => { introBars = Number(barsSelect.value); } },
    ...INTRO_BARS.map((n) => h('option', { value: String(n) }, Lx(() => t('remix.bars', { n })))));
  barsSelect.value = String(introBars);
  const barsBox = h('div.field.remix-narrow', { hidden: true }, h('label', { for: 'remix-bars' }, L('remix.introBars')), barsSelect);
  const qualitySelect = h('select.select-input', { id: 'remix-quality', onchange: () => { quality = qualitySelect.value; } },
    ...QUALITIES.map((q) => h('option', { value: q }, L(`remix.quality.${q}`))));
  const createBtn = h('button.btn-start.remix-create', { type: 'button', onclick: () => create() }, L('remix.createButton'));
  const createHint = h('p.hint.remix-go-hint', { role: 'status' });
  // The mode switch is the page's main choice: its own larger tab style (remix.css .remix-modes), not a minor segmented control.
  const modeButtons = Object.fromEntries(REMIX_MODES.map((id) => [id,
    h('button.remix-mode', { type: 'button', role: 'radio', onclick: () => setMode(id) }, L(`remix.mode.${id}`))]));
  function setMode(id) {
    mode = id;
    if (id === 'auto' && !settingsLoaded) loadSettings();
    renderForm();
  }
  const modeHint = h('p.hint.remix-mode-hint');
  const presetGroup = h('div.segmented.remix-seg-grid', { role: 'radiogroup', 'aria-label': L('remix.preset') }, ...Object.values(presetButtons));
  const editBox = h('div.remix-edit', {},
    h('div.field', {}, h('span.label', {}, L('remix.preset')), presetGroup, presetHint),
    gainBox, barsBox);

  // ---- vocal remix
  const styleSelect = h('select.select-input', { id: 'remix-style', onchange: () => { vocal.style = styleSelect.value; renderForm(); } });
  const styleHint = h('p.hint');
  const slider = (id, label, { min, max, step, key, format, target = vocal }) => {
    const out = h('output.value', { for: id });
    const input = h('input.slider', {
      id, type: 'range', min, max, step, value: target[key],
      oninput: () => { target[key] = +input.value; setText(out, format(target[key])); },
    });
    setText(out, format(target[key]));
    return h('div.field.remix-gain', {}, h('label', { for: id }, h('span', {}, L(label)), out), input);
  };
  const lengthButtons = Object.fromEntries(LENGTH_IDS.map((id) => [id,
    h('button.seg', { type: 'button', role: 'radio', onclick: () => pickLength(id) }, L(`remix.length.${id}`))]));
  const pickLength = (id) => { vocal.length = id; renderForm(); };
  const lengthHint = h('p.hint');
  const lengthGroup = h('div.segmented', { role: 'radiogroup', 'aria-label': L('remix.length') }, ...Object.values(lengthButtons));
  const drumsSelect = h('select.select-input', { id: 'remix-drums', onchange: () => { vocal.drums = drumsSelect.value; } },
    ...DRUM_MODES.map((d) => h('option', { value: d }, L(`remix.drums.${d}`))));
  drumsSelect.value = vocal.drums;
  const blockSwitches = MIX_BLOCKS.map((block) => {
    const input = h('input.switch', { type: 'checkbox', role: 'switch', checked: true, onchange: () => { bypass[block] = input.checked; } });
    return h('label.switch-row.remix-block', {}, input, h('span', {}, L(`remix.block.${block}`)));
  });
  const vocalBox = h('div.remix-vocal', { hidden: true },
    h('div.field.remix-style', {}, h('label', { for: 'remix-style' }, L('remix.style')), styleSelect, styleHint),
    h('div.remix-group', { role: 'group', 'aria-labelledby': 'remix-sound-title' },
      h('h3#remix-sound-title.remix-group-title', {}, L('remix.group.sound')),
      h('div.remix-gains', {},
        slider('remix-intensity', 'remix.intensity', { min: 0, max: 1, step: 0.05, key: 'intensity', format: percentLabel }),
        slider('remix-vocal-level', 'remix.vocalLevel', { min: VOCAL_LEVEL_DB[0], max: VOCAL_LEVEL_DB[1], step: 0.5, key: 'vocalLevel', format: gainLabel }),
        slider('remix-beat', 'remix.beatIntensity', { min: 0, max: 1, step: 0.05, key: 'beatIntensity', format: percentLabel }),
        slider('remix-effects', 'remix.effects', { min: 0, max: 1, step: 0.05, key: 'effects', format: percentLabel }),
        slider('remix-energy', 'remix.energy', { min: 0, max: 1, step: 0.05, key: 'energy', format: percentLabel }))),
    h('div.field', {}, h('span.label', {}, L('remix.length')), lengthGroup, lengthHint),
    h('details.remix-advanced', {},
      h('summary', {}, L('remix.advanced')),
      h('div.field.remix-narrow', {}, h('label', { for: 'remix-drums' }, L('remix.drums')), drumsSelect, h('p.hint', {}, L('remix.drumsHint'))),
      h('div.field', {}, h('span.label', {}, L('remix.mixBlocks')), h('div.remix-blocks', {}, ...blockSwitches))));

  // ---- mashup: two pickers ('' = any track), live score for a manual pair, ranked suggestions
  const picker = (id, labelKey, searchKey) => {
    const q = h('input.text-input', { type: 'search', id: `${id}-search`, placeholder: L(searchKey), 'aria-label': L(searchKey), oninput: () => fillPicker(p) });
    const sel = h('select.select-input', { id, onchange: () => { renderForm(); scoreManual(); } });
    const p = { q, sel, field: h('div.field', {}, h('label', { for: id }, L(labelKey)), h('div.remix-picker', {}, q, sel)) };
    return p;
  };
  const vocalPick = picker('remix-mashup-vocal', 'remix.mashup.vocal', 'remix.mashup.searchVocal');
  const instPick = picker('remix-mashup-inst', 'remix.mashup.inst', 'remix.mashup.searchInst');
  const scoreView = createPairView();
  const scoreBox = h('div.remix-score', { hidden: true, role: 'status', 'aria-live': 'polite' }, scoreView.el);
  const suggestBtn = h('button.btn-secondary', { type: 'button', onclick: () => suggest() }, L('remix.mashup.suggest'));
  const suggestStatus = h('p.hint', { role: 'status', 'aria-live': 'polite' });
  const pairList = h('ul.remix-pairs', { 'aria-label': L('remix.mashup.pairs') });
  const mashupBox = h('div.remix-mashup', { hidden: true },
    h('div.remix-pickers', {}, vocalPick.field, h('span.remix-pickers-x', { 'aria-hidden': 'true' }, '×'), instPick.field),
    scoreBox,
    h('div.remix-group', { role: 'group', 'aria-labelledby': 'remix-mashup-sound-title' },
      h('h3#remix-mashup-sound-title.remix-group-title', {}, L('remix.group.sound')),
      h('div.remix-gains', {},
        slider('remix-mashup-level', 'remix.vocalLevel', { min: -12, max: 6, step: 0.5, key: 'vocalLevel', format: gainLabel, target: mashup }),
        slider('remix-mashup-effects', 'remix.effects', { min: 0, max: 1, step: 0.05, key: 'effects', format: percentLabel, target: mashup }))),
    h('div.button-row.remix-suggest', {}, suggestBtn, suggestStatus),
    pairList,
    h('p.hint', {}, L('remix.mashup.honest')));

  // ---- automatic mode: remix.auto level and what the set prepared
  const autoButtons = Object.fromEntries(AUTO_LEVELS.map((id) => [id,
    h('button.seg', { type: 'button', role: 'radio', onclick: () => saveAuto(id) }, L(`remix.auto.level.${id}`))]));
  const autoHint = h('p.hint');
  const autoStatus = h('p.hint', { role: 'status', 'aria-live': 'polite' });
  const autoList = h('ul.deck-list.remix-auto-list');
  const autoRowsCache = new Map();
  const autoEmpty = h('p.hint', {}, L('remix.auto.empty'));
  const autoGroup = h('div.segmented', { role: 'radiogroup', 'aria-label': L('remix.auto.level') }, ...Object.values(autoButtons));
  const autoBox = h('div.remix-auto', { hidden: true },
    h('div.field', {}, h('span.label', {}, L('remix.auto.level')), autoGroup, autoHint, autoStatus),
    h('p.hint', {}, L('remix.auto.about')),
    h('h3.remix-group-title.remix-sub', {}, L('remix.auto.list')), autoList, autoEmpty);

  const sourceField = h('div.field.remix-source', {},
    h('div.label', {}, h('label', { for: 'remix-source' }, L('remix.source')), sourceCount),
    h('div.remix-picker', {}, search, select), noSources, sourceFactsEl);
  const qualityField = h('div.field.remix-quality', {}, h('label', { for: 'remix-quality' }, L('remix.quality')), qualitySelect);
  const modeGroup = h('div.remix-modes', { role: 'radiogroup', 'aria-label': L('remix.mode') }, ...Object.values(modeButtons));
  const footer = h('div.remix-footer', {}, qualityField, h('div.remix-go', {}, createHint, createBtn));

  const formCard = h('section.card.remix-form', { 'aria-labelledby': 'remix-form-title' },
    h('div.remix-card-head', {}, h('h2#remix-form-title.remix-card-title', {}, L('remix.create'))),
    modeGroup, modeHint,
    h('div.remix-body', {}, sourceField, editBox, vocalBox, mashupBox, autoBox),
    footer);

  // Arrow keys move the choice inside each radio group (one tab stop per group, docs/DESIGN.md §8).
  radioKeys(modeGroup, modeButtons, setMode);
  radioKeys(presetGroup, presetButtons, pickPreset);
  radioKeys(lengthGroup, lengthButtons, pickLength);
  radioKeys(autoGroup, autoButtons, (id) => saveAuto(id));

  // ---- jobs and remixes
  // The lists are patched in place (keyed by id), never rebuilt: a focused button keeps its focus across polls.
  // Screen readers hear only state changes (done, failed, cancelled), from one status line.
  const jobList = h('ul.deck-list.remix-jobs');
  const jobAnnounce = h('p.visually-hidden', { role: 'status', 'aria-live': 'polite' });
  const jobRows = new Map(); // job id → row
  const assetRows = new Map(); // asset id → row
  const lastStates = new Map(); // job id → state, for the announcements
  const jobsEmpty = h('p.hint.remix-idle', {}, L('remix.jobsIdle'));
  const assetList = h('ul.deck-list.remix-assets');
  const assetsEmpty = h('div.empty-state', {}, h('p.empty-state-title', {}, L('remix.libraryEmpty')), h('p.empty-state-text', {}, L('remix.libraryEmptyText')));
  const usageLine = h('span.remix-usage', { hidden: true });
  const audio = h('audio', { preload: 'none', hidden: true, onended: () => { previewId = null; renderAssets(); } });
  const queueCard = h('section.card.remix-queue', { 'aria-labelledby': 'remix-jobs-title' },
    h('div.remix-card-head', {}, h('h2#remix-jobs-title.remix-card-title', {}, L('remix.jobs'))),
    jobList, jobsEmpty, jobAnnounce);
  const libraryCard = h('section.card.remix-library', { 'aria-labelledby': 'remix-library-title' },
    h('div.remix-card-head', {}, h('h2#remix-library-title.remix-card-title', {}, L('remix.library')), usageLine),
    assetList, assetsEmpty, audio,
    h('p.hint.remix-legal', {}, L('remix.legal')));

  const el = h('section.view.view-remix', { 'aria-labelledby': 'remix-title', hidden: true },
    h('header.remix-head', {}, h('h1#remix-title.remix-title', {}, L('remix.title')), h('p.remix-lede', {}, L('remix.lede'))),
    h('div.remix-grid', {}, formCard, h('div.remix-side', {}, engineCard, queueCard, libraryCard)));

  // ---- rendering
  function renderEngine() {
    const v = runtimeView(runtime);
    const device = engineDeviceLine(runtime);
    const ready = v.installed && !v.busy;
    engineCard.dataset.state = ready ? 'ready' : 'setup';
    engineBadge.hidden = !(ready && v.kind === 'ok');
    engineBtn.hidden = v.button === 'hidden';
    setText(engineBtn, v.button === 'continue' ? t('remix.engine.continue') : t('remix.engine.button'));
    engineCancel.hidden = !v.showCancel;
    engineActions.hidden = engineBtn.hidden && engineCancel.hidden;
    engineProgress.hidden = !v.busy;
    const pct = v.percent ?? 0;
    engineBar.style.transform = `scaleX(${pct / 100})`;
    engineProgress.setAttribute('aria-valuenow', String(Math.round(pct)));
    setText(engineStage, v.busy ? `${v.stage} ${Math.floor(pct)}%` : '');
    engineStage.hidden = !v.busy;
    // Ready: the badge and the device line say it (no second "ready … × real time" line); otherwise the result explains.
    const result = v.kind === 'ok' && device ? '' : v.result;
    setText(engineResult, result);
    engineResult.hidden = !result;
    if (engineResult.dataset.kind !== v.kind) engineResult.dataset.kind = v.kind;
    setText(engineNotice, v.installed ? '' : v.notice);
    engineNotice.hidden = v.installed || !v.notice;
    cpuNote.hidden = !v.cpu;
    setText(engineDevice, device);
    engineDevice.hidden = !device;
    // The about text (what gets downloaded, the model's licence) is open while the user decides on the setup, folded after.
    if (engineWasInstalled !== v.installed) { engineWasInstalled = v.installed; engineAbout.open = !v.installed; }
  }

  function fillPicker(p) {
    const keep = p.sel.value;
    const list = filterSources(sources.filter((x) => x.analysed), p.q.value).slice(0, MAX_OPTIONS);
    p.sel.replaceChildren(h('option', { value: '' }, t('remix.mashup.any')), ...list.map((x) => h('option', { value: x.id }, x.label)));
    p.sel.value = list.some((x) => x.id === keep) ? keep : '';
  }

  /** The meter + key + tempo + reasons block of one pair (a suggestion row or the manual score). */
  function createPairView() {
    const fill = h('div.remix-meter-fill');
    const meter = h('div.remix-meter', { role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': L('remix.mashup.compatLabel') }, fill);
    const label = h('span.remix-meter-label');
    const key = h('span.remix-chip');
    const tempo = h('span.remix-chip');
    const refuse = h('p.remix-refuse', { hidden: true });
    const reasons = h('ul.remix-reasons');
    const el = h('div.remix-pairview', {}, h('div.remix-meter-row', {}, meter, label), h('div.remix-chips', {}, key, tempo), refuse, reasons);
    let reasonKey = '';
    function patch(c) {
      const v = mashupView(c);
      fill.style.transform = `scaleX(${v.percent / 100})`;
      meter.setAttribute('aria-valuenow', String(v.percent));
      meter.dataset.tone = !v.ok ? 'bad' : v.percent >= 75 ? 'good' : 'mid';
      setText(label, v.meterLabel);
      setText(key, v.key);
      setText(tempo, v.tempo);
      key.hidden = !v.ok;
      tempo.hidden = !v.ok;
      setText(refuse, v.refuse ? t('remix.mashup.refused', { reason: v.refuse }) : '');
      refuse.hidden = !v.refuse;
      const k = v.reasons.map((r) => `${r.tone}:${r.text}`).join('|');
      if (k !== reasonKey) {
        reasonKey = k;
        reasons.replaceChildren(...v.reasons.map((r) => h('li', { dataset: { tone: r.tone } }, r.text)));
      }
    }
    return { el, patch };
  }

  function fillSources() {
    const keep = select.value;
    const list = filterSources(sources, search.value).slice(0, MAX_OPTIONS);
    select.replaceChildren(...list.map((s) => h('option', { value: s.id }, s.label)));
    select.value = list.some((s) => s.id === keep) ? keep : (list[0]?.id ?? ''); // the first match when the choice is filtered out
    noSources.hidden = sources.length > 0;
    setText(sourceCount, sources.length ? t('remix.src.count', { count: list.length }) : '');
    renderForm();
  }

  function renderFacts(source) {
    const facts = sourceFacts(source);
    const key = facts.map((f) => `${f.tone}:${f.text}`).join('|');
    if (key === factsKey) return;
    factsKey = key;
    sourceFactsEl.replaceChildren(...facts.map((f) => h('span.chip.remix-fact', { dataset: { tone: f.tone } }, f.text)));
  }

  function renderStyles(source) {
    const choices = styleChoices(source);
    const key = `${source?.id ?? ''}|${source?.bpm ?? ''}|${choices.map((c) => c.label).join(',')}`;
    if (key !== styleKey) {
      styleKey = key;
      styleSelect.replaceChildren(...choices.map((c) => h('option', { value: c.id, disabled: c.disabled }, c.label)));
      // a style that does not fit this track's tempo: the first one that does
      if (choices.find((c) => c.id === vocal.style)?.disabled) vocal.style = choices.find((c) => !c.disabled)?.id ?? vocal.style;
    }
    styleSelect.value = vocal.style;
    setText(styleHint, tempoHint(source, vocal.style));
    return choices.find((c) => c.id === vocal.style);
  }

  function renderForm() {
    checkRadios(modeButtons, mode);
    setText(modeHint, t(`remix.modeHint.${mode}`));
    editBox.hidden = mode !== 'edit';
    vocalBox.hidden = mode !== 'vocal';
    mashupBox.hidden = mode !== 'mashup';
    autoBox.hidden = mode !== 'auto';
    sourceField.hidden = mode === 'mashup' || mode === 'auto';
    qualityField.hidden = mode === 'auto';
    createBtn.hidden = mode === 'auto';
    createHint.hidden = mode === 'auto';
    footer.hidden = mode === 'auto'; // automatic mode has no Quality or Create: no empty command bar
    setText(createBtn, mode === 'mashup' ? t('remix.mashup.createButton') : t('remix.createButton'));
    if (mode === 'auto') { renderAuto(); return; }
    if (mode === 'mashup') { renderMashupForm(); return; }
    checkRadios(presetButtons, preset);
    setText(presetHint, t(`remix.presetHint.${preset}`));
    gainBox.hidden = preset !== 'rebalance';
    barsBox.hidden = preset !== 'extended-intro';
    checkRadios(lengthButtons, vocal.length);
    setText(lengthHint, t(`remix.lengthHint.${vocal.length}`));
    const source = sources.find((s) => s.id === select.value);
    renderFacts(source);
    const style = renderStyles(source);
    const needsGrid = mode === 'vocal' || preset === 'extended-intro';
    let hint = '';
    if (!runtime?.installed) hint = t('remix.needsEngine');
    else if (needsGrid && source && !source.analysed) hint = mode === 'vocal' ? t('remix.needsAnalysisVocal') : t('remix.needsAnalysis');
    setText(createHint, hint);
    createBtn.disabled = !runtime?.installed || !source || (needsGrid && !source.analysed) || (mode === 'vocal' && Boolean(style?.disabled));
  }

  function renderMashupForm() {
    const v = vocalPick.sel.value;
    const i = instPick.sel.value;
    const can = typeof services.createMashup === 'function' || typeof services.create === 'function';
    let hint = '';
    if (!runtime?.installed) hint = t('remix.needsEngine');
    else if (!v || !i) hint = t('remix.mashup.pickBoth');
    setText(createHint, hint);
    createBtn.disabled = !can || !runtime?.installed || !v || !i || v === i || scoreBox.dataset.refused === 'true';
    suggestBtn.disabled = typeof services.mashupCandidates !== 'function' || (Boolean(v) && Boolean(i));
  }

  /** The live score of a manual pair (both pickers set); stale answers are dropped. */
  async function scoreManual() {
    const v = vocalPick.sel.value;
    const i = instPick.sel.value;
    const token = ++scoreToken;
    if (!v || !i || typeof services.mashupScore !== 'function') {
      scoreBox.hidden = true;
      scoreBox.dataset.refused = 'false';
      renderForm();
      return;
    }
    if (v === i) {
      scoreView.patch({ ok: false, refuse: 'same-track', reasons: [] });
      scoreBox.hidden = false;
      scoreBox.dataset.refused = 'true';
      renderForm();
      return;
    }
    scoreBox.dataset.refused = 'false';
    let r;
    try {
      r = await services.mashupScore(v, i);
    } catch (err) {
      if (token !== scoreToken) return;
      r = { ok: false, refuse: '', error: serverError(err), reasons: [] };
    }
    if (token !== scoreToken) return;
    scoreView.patch(r);
    scoreBox.hidden = false;
    scoreBox.dataset.refused = String(r?.ok === false || Boolean(r?.refuse));
    renderForm();
  }

  async function suggest() {
    if (typeof services.mashupCandidates !== 'function') { setText(suggestStatus, t('remix.mashup.unavailable')); return; }
    suggestBtn.disabled = true;
    setText(suggestStatus, t('remix.mashup.suggesting'));
    let list = [];
    try {
      const r = await services.mashupCandidates({ vocal: vocalPick.sel.value || undefined, inst: instPick.sel.value || undefined, limit: 8 });
      list = Array.isArray(r?.candidates) ? r.candidates.filter((c) => c?.vocal?.id && c?.inst?.id) : [];
      setText(suggestStatus, list.length ? '' : t('remix.mashup.noPairs'));
    } catch (err) {
      setText(suggestStatus, `${t('remix.mashup.unavailable')} ${serverError(err)}`);
    }
    pairList.replaceChildren(...list.map(pairRow));
    renderForm();
  }

  function pairRow(c) {
    const pv = createPairView();
    pv.patch(c);
    const title = t('remix.mashup.over', { vocal: sideLabel(c.vocal), inst: sideLabel(c.inst) });
    const use = h('button.btn-ghost.small', { type: 'button', onclick: () => usePair(c) }, t('remix.mashup.use'));
    const make = h('button.btn-secondary.small', { type: 'button', onclick: () => createMashup(c.vocal.id, c.inst.id), disabled: !runtime?.installed }, t('remix.mashup.createPair'));
    use.setAttribute('aria-label', `${t('remix.mashup.use')}: ${title}`);
    make.setAttribute('aria-label', `${t('remix.mashup.createPair')}: ${title}`);
    return h('li.remix-pair', {}, h('p.remix-pair-title', {}, title), pv.el, h('div.remix-actions', {}, use, make));
  }

  function selectIn(p, id) {
    if (![...p.sel.children].some((o) => o.value === id)) { p.q.value = ''; fillPicker(p); }
    p.sel.value = id;
  }

  function usePair(c) {
    selectIn(vocalPick, c.vocal.id);
    selectIn(instPick, c.inst.id);
    scoreManual();
    vocalPick.sel.focus?.();
  }

  async function createMashup(vocalTrackId, instTrackId) {
    const req = buildMashupRequest({ vocalTrackId, instTrackId, quality, ...mashup });
    if (!req.ok) { toast(req.error, { error: true }); return; }
    const send = services.createMashup || services.create;
    try {
      const r = await send(req.body);
      if (r?.job) toast(t('remix.created', { title: r.job.title || '' }));
    } catch (err) {
      toast(serverError(err), { error: true });
    }
    await poll();
    follow();
  }

  // ---- automatic mode
  const titleOf = (id) => assets.find((a) => a.id === id)?.title || sources.find((x) => x.id === id)?.label || id;

  function renderAuto() {
    checkRadios(autoButtons, autoLevel);
    for (const btn of Object.values(autoButtons)) btn.disabled = typeof services.saveSettings !== 'function';
    setText(autoHint, t(`remix.auto.hint.${autoLevel}`));
    const rows = autoRows(state?.remix, titleOf);
    syncList(autoList, autoRowsCache, rows, () => row('wait'), (r, item) => {
      r.li.dataset.tone = item.ready ? 'ok' : 'wait';
      setText(r.name, item.title);
      setText(r.status, item.status);
    });
    autoEmpty.hidden = rows.length > 0;
  }

  async function loadSettings() {
    if (typeof services.getSettings !== 'function') return;
    try {
      autoLevel = autoLevelOf(await services.getSettings());
      settingsLoaded = true;
    } catch { /* keeps the default; retried when the mode opens again */ }
    if (mode === 'auto') renderAuto();
  }

  async function saveAuto(level) {
    if (!AUTO_LEVELS.includes(level) || typeof services.saveSettings !== 'function') return;
    const was = autoLevel;
    autoLevel = level;
    renderAuto();
    try {
      const r = await services.saveSettings({ auto: level });
      if (r && (r.auto || r.settings?.auto)) autoLevel = autoLevelOf(r);
      setText(autoStatus, t('remix.auto.saved'));
    } catch (err) {
      autoLevel = was;
      setText(autoStatus, '');
      toast(serverError(err), { error: true });
    }
    renderAuto();
  }

  function row(tone, kind = 'auto') {
    const name = h('span.deck-name');
    const status = h('span.deck-status');
    const actions = h('span.remix-actions');
    const li = h(`li.deck-row.remix-row.remix-${kind}-row`, { dataset: { tone } }, h('span.deck-dot', { 'aria-hidden': 'true' }), name, status, actions);
    return { li, name, status, actions };
  }

  /** Puts the rows in order, moving only the ones out of place (an untouched row keeps its focus). */
  function syncList(list, cache, items, make, patch) {
    const want = new Set(items.map((x) => x.id));
    for (const [id, r] of cache) {
      if (!want.has(id)) { r.li.remove(); cache.delete(id); }
    }
    items.forEach((item, i) => {
      let r = cache.get(item.id);
      if (!r) { r = make(item); cache.set(item.id, r); }
      patch(r, item);
      const at = list.children[i] || null;
      if (at !== r.li) list.insertBefore(r.li, at);
    });
  }

  function makeJobRow(job) {
    const r = row('wait', 'job');
    r.runNow = h('button.btn-secondary.small', { type: 'button', onclick: () => act(() => services.runNow(r.id)) }, L('remix.runNow'));
    r.cancel = h('button.btn-ghost.small', { type: 'button', onclick: () => act(() => services.cancelJob(r.id)) }, L('remix.cancel'));
    r.actions.append(r.runNow, r.cancel);
    r.fill = h('div.progress-fill');
    r.progress = h('div.progress.remix-progress', { role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100 }, r.fill);
    // The job's own steps (separate → arrange → render → analyse → register), so a long job shows where it is.
    r.stages = h('ol.remix-stages', { 'aria-label': L('remix.stages') });
    r.pct = h('span.remix-pct');
    r.steps = h('div.remix-steps', {}, r.stages, r.pct);
    r.stageKey = '';
    r.stageItems = [];
    r.li.append(r.steps, r.progress);
    r.id = job.id;
    return r;
  }

  function patchJobRow(r, job) {
    const v = jobView(job);
    r.li.dataset.tone = v.tone;
    setText(r.name, job.title || '');
    setTitle(r.name, job.title || '');
    setText(r.status, v.status);
    r.runNow.hidden = !v.showRunNow;
    r.cancel.hidden = !v.showCancel;
    r.progress.hidden = job.state !== 'running'; // a waiting job has its steps, not an empty bar
    patchStages(r, job, v);
    if (v.active) {
      const pct = v.percent ?? 0;
      r.fill.style.transform = `scaleX(${pct / 100})`;
      r.progress.setAttribute('aria-valuenow', String(Math.round(pct)));
      r.progress.setAttribute('aria-label', job.title || '');
    }
  }

  function patchStages(r, job, v) {
    const stages = jobStages(job);
    const key = stages.map((x) => x.id).join(',');
    if (key !== r.stageKey) {
      r.stageKey = key;
      r.stageItems = stages.map((x) => h('li.remix-stage', { title: L(`remix.stage.${x.id}`) }, h('span.remix-stage-bar', { 'aria-hidden': 'true' }), h('span.remix-stage-label', {}, L(`remix.stage.${x.id}`))));
      r.stages.replaceChildren(...r.stageItems);
    }
    stages.forEach((x, i) => {
      const li = r.stageItems[i];
      if (li.dataset.state !== x.state) li.dataset.state = x.state;
      if (x.state === 'current') { if (li.getAttribute('aria-current') !== 'step') li.setAttribute('aria-current', 'step'); } else if (li.hasAttribute('aria-current')) li.removeAttribute('aria-current');
    });
    // A finished job needs no steps; a failed or cancelled one keeps them to show where it stopped.
    r.steps.hidden = job.state === 'done';
    setText(r.pct, v.active && job.state === 'running' ? `${Math.floor(v.percent ?? 0)}%` : '');
  }

  function announce(shown) {
    const lines = [];
    for (const job of shown) {
      const was = lastStates.get(job.id);
      if (was && was !== job.state && !['queued', 'running'].includes(job.state)) lines.push(`${job.title || ''}: ${jobView(job).status}`);
    }
    lastStates.clear();
    for (const job of shown) lastStates.set(job.id, job.state);
    if (lines.length) setText(jobAnnounce, lines.join('. '));
  }

  function renderJobs() {
    const shown = jobs.filter((j) => j && typeof j.id === 'string').slice(0, 12);
    syncList(jobList, jobRows, shown, makeJobRow, patchJobRow);
    announce(shown);
    jobsEmpty.hidden = shown.length > 0;
  }

  function makeAssetRow(a) {
    const r = row('ok', 'asset');
    r.id = a.id;
    r.preview = h('button.btn-secondary.small.remix-listen', { type: 'button', onclick: () => togglePreview(r.id) });
    r.add = h('button.btn-secondary.small', { type: 'button', onclick: () => addToSet(r.asset) }, L('remix.addToSet'));
    r.del = h('button.btn-ghost.small.remix-del', { type: 'button', onclick: () => remove(r.asset) }, L('remix.delete'));
    r.actions.append(r.preview, r.add, r.del);
    r.details = h('span.remix-details');
    r.strip = h('div.remix-strip', { hidden: true, role: 'img' });
    r.stripKey = '';
    r.abOriginal = h('button.seg', { type: 'button', role: 'radio', onclick: () => switchSide('original') }, L('remix.ab.original'));
    r.abRemix = h('button.seg', { type: 'button', role: 'radio', onclick: () => switchSide('remix') }, L('remix.ab.remix'));
    r.ab = h('div.segmented.remix-ab', { role: 'radiogroup', 'aria-label': L('remix.ab.label'), hidden: true }, r.abOriginal, r.abRemix);
    radioKeys(r.ab, { original: r.abOriginal, remix: r.abRemix }, switchSide);
    r.li.append(r.details, r.strip, r.ab);
    return r;
  }

  function patchStrip(r, a) {
    const blocks = arrangementBlocks(a.arrangement);
    const key = blocks.map((b) => `${b.section}@${b.left}+${b.width}`).join(',');
    if (key === r.stripKey) return;
    r.stripKey = key;
    r.strip.hidden = blocks.length === 0;
    r.strip.setAttribute('aria-label', blocks.length ? `${t('remix.arrangement')}: ${blocks.map((b) => t(`remix.section.${b.section}`)).join(', ')}` : t('remix.arrangement'));
    r.strip.replaceChildren(...blocks.map((b) => {
      const el = h('span.remix-sec', { dataset: { section: b.section }, title: t(`remix.section.${b.section}`) });
      el.style.left = `${b.left}%`;
      el.style.width = `${b.width}%`;
      return el;
    }));
  }

  function patchAssetRow(r, a) {
    const running = Boolean(state?.running);
    const playing = previewId === a.id;
    r.asset = a;
    r.li.dataset.tone = a.status === 'stale' ? 'wait' : 'ok';
    if (r.li.dataset.playing !== String(playing)) r.li.dataset.playing = String(playing);
    setText(r.name, a.title || '');
    setTitle(r.name, a.title || '');
    setText(r.status, `${remixLabel(a)}${a.status === 'stale' ? ` · ${t('remix.stale')}` : ''}`);
    setText(r.preview, playing ? t('remix.stopPreview') : t('remix.preview'));
    r.preview.disabled = running && !playing;
    setTitle(r.preview, running ? t('remix.previewOff') : '');
    r.add.disabled = !running;
    setTitle(r.add, running ? '' : t('remix.addToSetHint'));
    // The set may be playing this remix (or have it queued): deleting its file would stop the deck mid-track.
    r.del.disabled = running;
    setTitle(r.del, running ? t('remix.deleteOff') : '');
    setText(r.details, assetDetails(a, titleOf).line);
    patchStrip(r, a);
    // A/B: only for the remix being listened to, and only when its original is still a track of the library
    const original = originalOf(a);
    r.ab.hidden = !playing || !original;
    r.abOriginal.disabled = running;
    r.abRemix.disabled = running;
    checkRadios({ original: r.abOriginal, remix: r.abRemix }, playing && previewSide === 'original' ? 'original' : 'remix');
  }

  function setTitle(el, text) {
    if (text) { if (el.getAttribute('title') !== text) el.setAttribute('title', text); } else el.removeAttribute('title');
  }

  function renderAssets() {
    syncList(assetList, assetRows, assets.filter((a) => a && typeof a.id === 'string'), makeAssetRow, patchAssetRow);
    assetsEmpty.hidden = assets.length > 0;
    const usage = Number.isFinite(usageBytes) && usageBytes > 0 ? t('remix.usage', { size: formatSize(usageBytes) }) : '';
    setText(usageLine, usage);
    usageLine.hidden = !usage;
  }

  function render() {
    renderEngine();
    renderForm();
    renderJobs();
    renderAssets();
  }

  // ---- actions
  async function act(fn) {
    try { await fn(); } catch (err) { toast(serverError(err), { error: true }); }
    await poll();
  }

  async function setup() {
    try {
      const r = await services.setup();
      if (r?.setup) runtime = { ...(runtime || {}), setup: r.setup };
    } catch (err) {
      toast(serverError(err), { error: true });
    }
    renderEngine();
    follow();
  }

  async function cancelSetup() {
    try { await services.cancelSetup(); } catch (err) { toast(serverError(err), { error: true }); }
    await poll();
  }

  async function create() {
    if (mode === 'mashup') { createBtn.disabled = true; await createMashup(vocalPick.sel.value, instPick.sel.value); return; }
    if (mode === 'auto') return;
    const req = mode === 'vocal'
      ? buildVocalRemixRequest({ trackId: select.value, ...vocal, quality, bypass })
      : buildRemixRequest({ trackId: select.value, preset, gains, introBars, quality });
    if (!req.ok) { toast(req.error, { error: true }); return; }
    createBtn.disabled = true;
    try {
      const r = await services.create(req.body);
      if (r?.job) toast(t('remix.created', { title: r.job.title }));
    } catch (err) {
      toast(serverError(err), { error: true });
    }
    await poll();
    follow();
  }

  async function addToSet(a) {
    try {
      const ack = await services.addToSet(a.id);
      if (ack && ack.ok === false) toast(ack.error, { error: true });
      else toast(t('remix.added', { title: a.title }));
    } catch (err) {
      toast(serverError(err), { error: true });
    }
  }

  async function remove(a) {
    if (!a) return;
    if (state?.running) { toast(t('remix.deleteOff'), { error: true }); return; }
    // A remix can cost many minutes of work to make again: ask first.
    if (typeof confirm === 'function' && !confirm(t('remix.deleteConfirm', { title: a.title || '' }))) return;
    if (previewId === a.id) stopPreview();
    try {
      await services.deleteAsset(a.id);
      toast(t('remix.deleted'));
      await services.onReady?.();
    } catch (err) {
      toast(serverError(err), { error: true });
    }
    await poll();
  }

  function togglePreview(id) {
    if (previewId === id) { stopPreview(); return; }
    if (state?.running) return; // the decks own the sound while a set plays
    previewId = id;
    previewSide = 'remix';
    audio.src = services.trackUrl(id);
    audio.play?.()?.catch?.(() => {});
    renderAssets();
  }

  /** The A/B toggle: the same page <audio> element switches between the remix and its original, at the same position. */
  function switchSide(side) {
    if (!previewId || state?.running || side === previewSide) return;
    const asset = assets.find((a) => a.id === previewId);
    const id = side === 'original' ? originalOf(asset) : previewId;
    if (!id) return;
    const at = Number(audio.currentTime) || 0;
    previewSide = side;
    audio.src = services.trackUrl(id);
    try { audio.currentTime = at; } catch { /* not seekable yet */ }
    audio.play?.()?.catch?.(() => {});
    renderAssets();
  }

  function stopPreview() {
    try { audio.pause?.(); } catch { /* not playing */ }
    audio.removeAttribute?.('src');
    previewId = null;
    renderAssets();
  }

  // ---- polling (only while the tab is open; faster while something runs)
  async function poll() {
    try {
      const [rt, js, as] = await Promise.all([services.runtime(), services.jobs(), services.assets()]);
      runtime = rt?.runtime ?? runtime;
      jobs = Array.isArray(js?.jobs) ? js.jobs : jobs;
      assets = Array.isArray(as?.assets) ? as.assets : assets;
      usageBytes = Number(as?.usage?.assetBytes);
    } catch {
      return; // a missed poll is retried
    }
    // A job that finished since the last look: the library list (and the set's catalog) must show the new track.
    let fresh = false;
    for (const j of jobs) {
      if (j.state !== 'done' || knownDone.has(j.id)) continue;
      knownDone.add(j.id);
      if (primed) fresh = true;
    }
    primed = true;
    if (fresh) await services.onReady?.();
    render();
    if (!anyActive(jobs) && runtime?.setup?.state !== 'running') slow();
  }

  function follow() {
    clearInterval(timer);
    timer = setInterval(poll, pollMs);
  }

  function slow() {
    clearInterval(timer);
    timer = attached ? setInterval(poll, pollMs * 5) : null;
  }

  async function attach() {
    attached = true;
    try {
      const lib = await services.library();
      sources = remixSources(lib?.tracks);
    } catch {
      sources = [];
    }
    fillSources();
    fillPicker(vocalPick);
    fillPicker(instPick);
    loadSettings();
    await poll();
    if (anyActive(jobs) || runtime?.setup?.state === 'running') follow();
  }

  function stop() {
    attached = false;
    clearInterval(timer);
    timer = null;
  }

  function update(next) {
    const was = Boolean(state?.running);
    state = next || {};
    if (state.running && previewId) stopPreview();
    if (was !== Boolean(state.running)) renderAssets();
    if (mode === 'auto') renderAuto();
  }

  render();
  return { el, update, attach, stop, get jobs() { return jobs; }, get runtime() { return runtime; }, get mode() { return mode; } };
}
