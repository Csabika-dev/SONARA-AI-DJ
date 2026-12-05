// Remix Studio tab (docs/REMIX.md): set up the remix engine, pick one of your own tracks and either a stem edit
// (instrumental, acapella, rebalance, extended intro) or a vocal remix (a style, sliders for intensity, vocal level,
// beat, effects, energy and length, and per-step bypass switches for the mix chain under Advanced), follow the job,
// preview the result on the page's own <audio> element (never decks A/B; off while a set plays) and add it to the
// running set. The server owns jobs and the setup; this view only starts, follows and cancels them, and re-attaches
// after a reload.

import { h, setFlag, setText, toast } from './dom.js';
import { L, Lx, t } from '../i18n/index.js';
import {
  DEFAULT_REBALANCE, DRUM_MODES, GAIN_MAX_DB, GAIN_MIN_DB, INTRO_BARS, LENGTH_IDS, MIX_BLOCKS, QUALITIES, REMIX_MODES, STEMS,
  STEM_EDIT_PRESETS, VOCAL_LEVEL_DB, VOCAL_REMIX_DEFAULTS, anyActive, buildRemixRequest, buildVocalRemixRequest, filterSources,
  gainLabel, jobView, percentLabel, remixLabel, remixSources, runtimeView, serverError, styleChoices, tempoHint,
} from '../remixStudio.js';

export const REMIX_POLL_MS = 1000;
const MAX_OPTIONS = 400;

/**
 * createRemixView({ controller, services, pollMs }) → { el, update(state), attach(), stop() }
 * services: runtime(), setup(), cancelSetup(), jobs(), create(body), cancelJob(id), runNow(id), assets(),
 *           deleteAsset(id), library(), trackUrl(id), addToSet(id) → Promise<ack>, onReady()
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
  const knownDone = new Set();
  let primed = false; // the first poll only learns which jobs were already done

  // ---- engine box
  const engineBtn = h('button.btn-primary.free-ai-btn', { type: 'button', onclick: () => setup() }, L('remix.engine.button'));
  const engineCancel = h('button.btn-secondary.small', { type: 'button', hidden: true, onclick: () => cancelSetup() }, L('remix.engine.cancel'));
  const engineBar = h('div.progress-fill');
  const engineProgress = h('div.progress.free-ai-progress', { role: 'progressbar', 'aria-label': L('remix.engine.progress'), 'aria-valuemin': 0, 'aria-valuemax': 100, hidden: true }, engineBar);
  const engineStage = h('p.hint.free-ai-stage', { role: 'status', 'aria-live': 'polite' });
  const engineResult = h('p.free-ai-result', { role: 'status', 'aria-live': 'polite' });
  const engineNotice = h('p.hint.remix-notice');
  const cpuNote = h('p.hint', { hidden: true }, L('remix.engine.cpuNote'));
  const engineCard = h('section.card.remix-engine', { 'aria-labelledby': 'remix-engine-title' },
    h('h2#remix-engine-title.eyebrow', {}, L('remix.engine')),
    h('p.hint.remix-intro', {}, L('remix.engine.about')),
    engineNotice,
    h('p.hint.remix-notice', {}, L('remix.engine.license'), ' ', h('a', { href: 'https://github.com/adefossez/demucs', target: '_blank', rel: 'noopener noreferrer' }, 'github.com/adefossez/demucs')),
    h('div.button-row', {}, engineBtn, engineCancel),
    engineProgress, engineStage, engineResult, cpuNote);

  // ---- create form
  const search = h('input.text-input', { type: 'search', id: 'remix-search', placeholder: L('remix.search'), 'aria-label': L('remix.search'), oninput: () => fillSources() });
  const select = h('select.select-input', { id: 'remix-source', onchange: () => renderForm() });
  const noSources = h('p.hint', { hidden: true }, L('remix.noSources'));
  const presetButtons = Object.fromEntries(STEM_EDIT_PRESETS.map((id) => [id,
    h('button.seg', { type: 'button', role: 'radio', onclick: () => { preset = id; renderForm(); } }, L(`remix.preset.${id}`))]));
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
  const gainBox = h('div.remix-gains', { hidden: true }, ...gainRows);
  const barsSelect = h('select.select-input', { id: 'remix-bars', onchange: () => { introBars = Number(barsSelect.value); } },
    ...INTRO_BARS.map((n) => h('option', { value: String(n) }, Lx(() => t('remix.bars', { n })))));
  barsSelect.value = String(introBars);
  const barsBox = h('div.field', { hidden: true }, h('label', { for: 'remix-bars' }, L('remix.introBars')), barsSelect);
  const qualitySelect = h('select.select-input', { id: 'remix-quality', onchange: () => { quality = qualitySelect.value; } },
    ...QUALITIES.map((q) => h('option', { value: q }, L(`remix.quality.${q}`))));
  const createBtn = h('button.btn-start.remix-create', { type: 'button', onclick: () => create() }, L('remix.createButton'));
  const createHint = h('p.hint', { role: 'status' });
  const modeButtons = Object.fromEntries(REMIX_MODES.map((id) => [id,
    h('button.seg', { type: 'button', role: 'radio', onclick: () => { mode = id; renderForm(); } }, L(`remix.mode.${id}`))]));
  const modeHint = h('p.hint');
  const editBox = h('div.remix-edit', {},
    h('div.field', {}, h('span.label', {}, L('remix.preset')),
      h('div.segmented.segmented-wrap', { role: 'radiogroup', 'aria-label': L('remix.preset') }, ...Object.values(presetButtons)), presetHint),
    gainBox, barsBox);

  // ---- vocal remix
  const styleSelect = h('select.select-input', { id: 'remix-style', onchange: () => { vocal.style = styleSelect.value; renderForm(); } });
  const styleHint = h('p.hint');
  const slider = (id, label, { min, max, step, key, format }) => {
    const out = h('output.value', { for: id });
    const input = h('input.slider', {
      id, type: 'range', min, max, step, value: vocal[key],
      oninput: () => { vocal[key] = +input.value; setText(out, format(vocal[key])); },
    });
    setText(out, format(vocal[key]));
    return h('div.field.remix-gain', {}, h('label', { for: id }, h('span', {}, L(label)), out), input);
  };
  const lengthButtons = Object.fromEntries(LENGTH_IDS.map((id) => [id,
    h('button.seg', { type: 'button', role: 'radio', onclick: () => { vocal.length = id; renderForm(); } }, L(`remix.length.${id}`))]));
  const lengthHint = h('p.hint');
  const drumsSelect = h('select.select-input', { id: 'remix-drums', onchange: () => { vocal.drums = drumsSelect.value; } },
    ...DRUM_MODES.map((d) => h('option', { value: d }, L(`remix.drums.${d}`))));
  drumsSelect.value = vocal.drums;
  const blockSwitches = MIX_BLOCKS.map((block) => {
    const input = h('input.switch', { type: 'checkbox', role: 'switch', checked: true, onchange: () => { bypass[block] = input.checked; } });
    return h('label.switch-row.remix-block', {}, input, h('span', {}, L(`remix.block.${block}`)));
  });
  const vocalBox = h('div.remix-vocal', { hidden: true },
    h('div.field', {}, h('label', { for: 'remix-style' }, L('remix.style')), styleSelect, styleHint),
    h('div.remix-gains', {},
      slider('remix-intensity', 'remix.intensity', { min: 0, max: 1, step: 0.05, key: 'intensity', format: percentLabel }),
      slider('remix-vocal-level', 'remix.vocalLevel', { min: VOCAL_LEVEL_DB[0], max: VOCAL_LEVEL_DB[1], step: 0.5, key: 'vocalLevel', format: gainLabel }),
      slider('remix-beat', 'remix.beatIntensity', { min: 0, max: 1, step: 0.05, key: 'beatIntensity', format: percentLabel }),
      slider('remix-effects', 'remix.effects', { min: 0, max: 1, step: 0.05, key: 'effects', format: percentLabel }),
      slider('remix-energy', 'remix.energy', { min: 0, max: 1, step: 0.05, key: 'energy', format: percentLabel })),
    h('div.field', {}, h('span.label', {}, L('remix.length')),
      h('div.segmented.segmented-wrap', { role: 'radiogroup', 'aria-label': L('remix.length') }, ...Object.values(lengthButtons)), lengthHint),
    h('details.remix-advanced', {},
      h('summary', {}, L('remix.advanced')),
      h('div.field', {}, h('label', { for: 'remix-drums' }, L('remix.drums')), drumsSelect, h('p.hint', {}, L('remix.drumsHint'))),
      h('div.field', {}, h('span.label', {}, L('remix.mixBlocks')), h('div.remix-blocks', {}, ...blockSwitches))));

  const formCard = h('section.card.remix-form', { 'aria-labelledby': 'remix-form-title' },
    h('h2#remix-form-title.eyebrow', {}, L('remix.create')),
    h('div.field', {}, h('label', { for: 'remix-source' }, L('remix.source')), search, select, noSources),
    h('div.field', {}, h('span.label', {}, L('remix.mode')),
      h('div.segmented', { role: 'radiogroup', 'aria-label': L('remix.mode') }, ...Object.values(modeButtons)), modeHint),
    editBox, vocalBox,
    h('div.field', {}, h('label', { for: 'remix-quality' }, L('remix.quality')), qualitySelect),
    createBtn, createHint);

  // ---- jobs and remixes
  // The lists are patched in place (keyed by id), never rebuilt: a focused button keeps its focus across polls.
  // Screen readers hear only state changes (done, failed, cancelled), from one status line.
  const jobList = h('ul.deck-list.remix-jobs');
  const jobAnnounce = h('p.visually-hidden', { role: 'status', 'aria-live': 'polite' });
  const jobRows = new Map(); // job id → row
  const assetRows = new Map(); // asset id → row
  const lastStates = new Map(); // job id → state, for the announcements
  const jobsEmpty = h('p.hint', {}, L('remix.jobsEmpty'));
  const assetList = h('ul.deck-list.remix-assets');
  const assetsEmpty = h('p.hint', {}, L('remix.jobsEmpty'));
  const audio = h('audio', { preload: 'none', hidden: true, onended: () => { previewId = null; renderAssets(); } });
  const listCard = h('section.card.remix-lists', { 'aria-labelledby': 'remix-jobs-title' },
    h('h2#remix-jobs-title.eyebrow', {}, L('remix.jobs')), jobList, jobsEmpty, jobAnnounce,
    h('h2.eyebrow.remix-sub', {}, L('remix.library')), assetList, assetsEmpty, audio,
    h('p.hint.remix-legal', {}, L('remix.legal')));

  const el = h('section.view.view-remix', { 'aria-labelledby': 'remix-title', hidden: true },
    h('header.start-head', {}, h('h1#remix-title.display', {}, L('remix.title')), h('p.lede', {}, L('remix.lede'))),
    h('div.remix-grid', {}, h('div.remix-col', {}, engineCard, formCard), listCard));

  // ---- rendering
  function renderEngine() {
    const v = runtimeView(runtime);
    engineBtn.hidden = v.button === 'hidden';
    setText(engineBtn, v.button === 'continue' ? t('remix.engine.continue') : t('remix.engine.button'));
    engineCancel.hidden = !v.showCancel;
    engineProgress.hidden = !v.busy;
    const pct = v.percent ?? 0;
    engineBar.style.transform = `scaleX(${pct / 100})`;
    engineProgress.setAttribute('aria-valuenow', String(Math.round(pct)));
    setText(engineStage, v.busy ? `${v.stage} ${Math.floor(pct)}%` : '');
    setText(engineResult, v.result);
    engineResult.className = `free-ai-result${v.kind ? ` is-${v.kind}` : ''}`;
    setText(engineNotice, v.installed ? '' : v.notice);
    engineNotice.hidden = v.installed;
    cpuNote.hidden = !v.cpu;
  }

  function fillSources() {
    const keep = select.value;
    const list = filterSources(sources, search.value).slice(0, MAX_OPTIONS);
    select.replaceChildren(...list.map((s) => h('option', { value: s.id }, s.label)));
    select.value = list.some((s) => s.id === keep) ? keep : (list[0]?.id ?? ''); // the first match when the choice is filtered out
    noSources.hidden = sources.length > 0;
    renderForm();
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
    for (const [id, btn] of Object.entries(modeButtons)) btn.setAttribute('aria-checked', String(id === mode));
    setText(modeHint, t(`remix.modeHint.${mode}`));
    editBox.hidden = mode !== 'edit';
    vocalBox.hidden = mode !== 'vocal';
    for (const [id, btn] of Object.entries(presetButtons)) btn.setAttribute('aria-checked', String(id === preset));
    setText(presetHint, t(`remix.presetHint.${preset}`));
    gainBox.hidden = preset !== 'rebalance';
    barsBox.hidden = preset !== 'extended-intro';
    for (const [id, btn] of Object.entries(lengthButtons)) btn.setAttribute('aria-checked', String(id === vocal.length));
    setText(lengthHint, t(`remix.lengthHint.${vocal.length}`));
    const source = sources.find((s) => s.id === select.value);
    const style = renderStyles(source);
    const needsGrid = mode === 'vocal' || preset === 'extended-intro';
    let hint = '';
    if (!runtime?.installed) hint = t('remix.needsEngine');
    else if (needsGrid && source && !source.analysed) hint = mode === 'vocal' ? t('remix.needsAnalysisVocal') : t('remix.needsAnalysis');
    setText(createHint, hint);
    createBtn.disabled = !runtime?.installed || !source || (needsGrid && !source.analysed) || (mode === 'vocal' && Boolean(style?.disabled));
  }

  function row(tone) {
    const name = h('span.deck-name');
    const status = h('span.deck-status');
    const actions = h('span.remix-actions');
    const li = h('li.deck-row.remix-row', { dataset: { tone } }, h('span.deck-dot', { 'aria-hidden': 'true' }), name, status, actions);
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
    const r = row('wait');
    r.runNow = h('button.btn-secondary.small', { type: 'button', onclick: () => act(() => services.runNow(r.id)) }, L('remix.runNow'));
    r.cancel = h('button.btn-ghost.small', { type: 'button', onclick: () => act(() => services.cancelJob(r.id)) }, L('remix.cancel'));
    r.actions.append(r.runNow, r.cancel);
    r.fill = h('div.progress-fill');
    r.progress = h('div.progress.thin.remix-progress', { role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100 }, r.fill);
    r.li.append(r.progress);
    r.id = job.id;
    return r;
  }

  function patchJobRow(r, job) {
    const v = jobView(job);
    r.li.dataset.tone = v.tone;
    setText(r.name, job.title || '');
    setText(r.status, v.status);
    r.runNow.hidden = !v.showRunNow;
    r.cancel.hidden = !v.showCancel;
    r.progress.hidden = !v.active;
    if (v.active) {
      const pct = v.percent ?? 0;
      r.fill.style.transform = `scaleX(${pct / 100})`;
      r.progress.setAttribute('aria-valuenow', String(Math.round(pct)));
      r.progress.setAttribute('aria-label', job.title || '');
    }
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
    const r = row('ok');
    r.id = a.id;
    r.preview = h('button.btn-ghost.small', { type: 'button', onclick: () => togglePreview(r.id) });
    r.add = h('button.btn-secondary.small', { type: 'button', onclick: () => addToSet(r.asset) }, L('remix.addToSet'));
    r.del = h('button.btn-ghost.small', { type: 'button', onclick: () => remove(r.asset) }, L('remix.delete'));
    r.actions.append(r.preview, r.add, r.del);
    return r;
  }

  function patchAssetRow(r, a) {
    const running = Boolean(state?.running);
    const playing = previewId === a.id;
    r.asset = a;
    r.li.dataset.tone = a.status === 'stale' ? 'wait' : 'ok';
    setText(r.name, a.title || '');
    setText(r.status, `${remixLabel(a)}${a.status === 'stale' ? ` · ${t('remix.stale')}` : ''}`);
    setText(r.preview, playing ? t('remix.stopPreview') : t('remix.preview'));
    r.preview.disabled = running && !playing;
    setTitle(r.preview, running ? t('remix.previewOff') : '');
    r.add.disabled = !running;
    setTitle(r.add, running ? '' : t('remix.addToSetHint'));
    // The set may be playing this remix (or have it queued): deleting its file would stop the deck mid-track.
    r.del.disabled = running;
    setTitle(r.del, running ? t('remix.deleteOff') : '');
  }

  function setTitle(el, text) {
    if (text) { if (el.getAttribute('title') !== text) el.setAttribute('title', text); } else el.removeAttribute('title');
  }

  function renderAssets() {
    syncList(assetList, assetRows, assets.filter((a) => a && typeof a.id === 'string'), makeAssetRow, patchAssetRow);
    assetsEmpty.hidden = assets.length > 0;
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
    audio.src = services.trackUrl(id);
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
  }

  render();
  return { el, update, attach, stop, get jobs() { return jobs; }, get runtime() { return runtime; } };
}
