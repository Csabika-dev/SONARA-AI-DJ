// Remix Studio page state (docs/REMIX.md), without DOM: what the engine box, the create form and the job rows show.
// The view (web/ui/remixView.js) renders these; Node tests check them directly.

import { normalizeStemEdit, STEM_EDIT_PRESETS, STEMS, INTRO_BARS, QUALITIES, GAIN_MIN_DB, GAIN_MAX_DB, DEFAULT_REBALANCE } from '../src/remix/recipes.js';
import {
  DRUM_MODES, LENGTH_IDS, MIX_BLOCKS, STYLE_IDS, VOCAL_LEVEL_DB, VOCAL_REMIX_DEFAULTS, normalizeVocalRemix,
} from '../src/remix/vocalRemix.js';
import { fitStyleTempo } from '../src/remix/beats.js';
import { DEFAULT_LANGUAGE, LANGUAGES, localizeMessage, lm, t } from './i18n/index.js';

export { STEM_EDIT_PRESETS, STEMS, INTRO_BARS, QUALITIES, GAIN_MIN_DB, GAIN_MAX_DB, DEFAULT_REBALANCE };
export { DRUM_MODES, LENGTH_IDS, MIX_BLOCKS, STYLE_IDS, VOCAL_LEVEL_DB, VOCAL_REMIX_DEFAULTS };
/** The Studio's modes: stem edits (phase 1), vocal remixes (phase 3), mashups (phase 4) and automatic remixing (phase 5). */
export const REMIX_MODES = Object.freeze(['edit', 'vocal', 'mashup', 'auto']);
/** The remix.auto levels (src/engine/remixAdvisor.js REMIX_AUTO_LEVELS); 'suggest' is the default. */
export const AUTO_LEVELS = Object.freeze(['off', 'suggest', 'auto']);
export const DEFAULT_AUTO = 'suggest';
/** Every reason code src/engine/mashup.js scorePair gives, plus the server's 'no-slot'; each has EN+HU text (msg.mashup.*). */
export const MASHUP_REASONS = Object.freeze([
  'same-track', 'not-analysed', 'tempo-unknown', 'tempo-too-far', 'tempo-folded', 'tempo-close', 'tempo-stretch', 'key-unknown',
  'key-clash', 'key-match', 'key-shift', 'meter-mismatch', 'meter-uncertain', 'drift', 'vocals-unknown', 'too-few-vocals',
  'vocals-ok', 'inst-vocals-unknown', 'inst-too-vocal', 'inst-stem', 'inst-ok', 'energy-close', 'energy-far', 'genre-match',
  'genre-far', 'no-slot',
]);
/** Reasons that speak against a pair (shown with a warning tone). */
const BAD_REASONS = new Set(['same-track', 'not-analysed', 'tempo-unknown', 'tempo-too-far', 'key-unknown', 'key-clash', 'meter-mismatch',
  'meter-uncertain', 'drift', 'vocals-unknown', 'too-few-vocals', 'inst-vocals-unknown', 'inst-too-vocal', 'energy-far', 'genre-far', 'no-slot', 'tempo-stretch']);
/** Arrangement sections (src/remix/arrange.js ROLES) with a colour each in the strip. */
export const ARRANGEMENT_SECTIONS = Object.freeze(['intro', 'build', 'main', 'breakdown', 'drop', 'outro']);
export const SETUP_STAGES = Object.freeze(['check', 'gpu', 'download-uv', 'python', 'venv', 'torch', 'packages', 'model', 'selftest', 'openvino', 'accel']);
export const SETUP_ERRORS = Object.freeze(['download', 'checksum', 'extract', 'python', 'venv', 'torch', 'packages', 'model', 'selftest', 'busy']);
export const JOB_ERRORS = Object.freeze(['low-vram', 'low-memory', 'decode', 'cuda', 'igpu', 'npu', 'openvino', 'worker-crashed', 'spawn', 'not-installed', 'source-missing', 'source-changed', 'needs-analysis', 'too-long', 'model', 'internal', 'drift', 'meter-uncertain', 'style-tempo', 'no-vocals', 'stretch', 'effects']);
const JOB_STAGE_NAMES = Object.freeze(['separate', 'arrange', 'render', 'analyse', 'register']);
/** The stages a job runs (server/remix/jobs.js JOB_STAGES / VOCAL_REMIX_STAGES), when the job has no `plan` of its own. */
const EDIT_PLAN = Object.freeze(['separate', 'render', 'analyse', 'register']);
const VOCAL_PLAN = JOB_STAGE_NAMES;
const ACTIVE = new Set(['queued', 'running']);

/** True for an English server message the UI knows how to say in every language (not raw technical text). */
function isKnownMessage(msg) {
  if (typeof msg !== 'string' || !msg) return false;
  return LANGUAGES.some((lang) => lang !== DEFAULT_LANGUAGE && localizeMessage(msg, lang) !== msg);
}

/** 3_800_000_000 → '3.8 GB'; 84_000_000 → '84 MB'. */
export function formatSize(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 MB';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(n / 1e6))} MB`;
}

/** The text inside "… failed: HTTP 400 (text)" from src/providers/api.js, in the UI language. */
export function serverError(err) {
  const msg = String(err?.message || err || '');
  const m = /HTTP \d{3} \((.*)\)$/s.exec(msg);
  return lm(m ? m[1] : msg) || t('common.unknownError');
}

/**
 * Local library tracks a remix can be made from: provider local, not a remix itself, not unplayable, sorted by
 * artist then title. → [{ id, label, analysed }]
 */
export function remixSources(tracks) {
  return (Array.isArray(tracks) ? tracks : [])
    .filter((x) => x && typeof x.id === 'string' && (x.provider ?? 'local') === 'local' && !x.remix && !x.unplayable && /^[0-9a-f]{16}$/.test(x.id))
    .map((x) => ({
      id: x.id, label: `${x.artist || t('live.unknownArtist')} – ${x.title || t('live.unknownTitle')}`,
      analysed: x.analyzed === true || Number.isFinite(x.bpm), bpm: Number.isFinite(x.bpm) && x.bpm > 0 ? x.bpm : null,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** Sources whose label contains every word of `query` (case-insensitive). */
export function filterSources(sources, query) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return sources;
  return sources.filter((s) => { const l = s.label.toLowerCase(); return words.every((w) => l.includes(w)); });
}

/**
 * The POST /api/remix body for the form's choices, checked with the same rules as the server.
 * → { ok: true, body } | { ok: false, error }
 */
export function buildRemixRequest({ trackId, preset, gains, introBars, quality }) {
  if (typeof trackId !== 'string' || !trackId) return { ok: false, error: t('remix.pickTrack') };
  const checked = normalizeStemEdit({ preset, quality, ...(preset === 'rebalance' ? { gains } : {}), ...(preset === 'extended-intro' ? { introBars } : {}) });
  if (!checked.ok) return { ok: false, error: lm(checked.error) };
  const v = checked.value;
  const body = { trackId, preset: v.preset, quality: v.quality };
  if (v.gains) body.gains = v.gains;
  if (v.introBars) body.introBars = v.introBars;
  return { ok: true, body };
}

/**
 * The style picker for a source: every style with its fit for the source's tempo (needs the source's BPM; without
 * it every style is offered and the server checks). → [{ id, label, disabled, fit }]
 */
export function styleChoices(source) {
  const bpm = source?.bpm;
  return STYLE_IDS.map((id) => {
    const style = t(`remix.style.${id}`);
    if (!Number.isFinite(bpm)) return { id, label: style, disabled: false, fit: null };
    const fit = fitStyleTempo(id, bpm);
    if (!fit.ok) return { id, label: t('remix.styleNoFit', { style }), disabled: true, fit };
    const label = Math.abs(fit.stretch - 1) > 1e-4 ? t('remix.styleAt', { style, bpm: Math.round(fit.targetBpm * 10) / 10 })
      : fit.feel !== 'normal' ? t('remix.styleFeel', { style, feel: t(`remix.feel.${fit.feel}`) }) : style;
    return { id, label, disabled: false, fit };
  });
}

/** The line under the style picker: the remix's tempo. */
export function tempoHint(source, styleId) {
  if (!Number.isFinite(source?.bpm)) return '';
  const fit = fitStyleTempo(styleId, source.bpm);
  if (!fit.ok) return t('remix.styleUnavailable');
  const bpm = Math.round(fit.targetBpm * 10) / 10;
  if (Math.abs(fit.stretch - 1) > 1e-4) return t('remix.tempoHintStretched', { bpm, source: Math.round(source.bpm * 10) / 10 });
  return t('remix.tempoHint', { bpm });
}

/**
 * The POST /api/remix body for a vocal remix, checked with the same rules as the server. `bypass`: { block: false }
 * for the mix blocks switched off. → { ok: true, body } | { ok: false, error }
 */
export function buildVocalRemixRequest({ trackId, bypass = {}, ...settings }) {
  if (typeof trackId !== 'string' || !trackId) return { ok: false, error: t('remix.pickTrack') };
  const mix = Object.fromEntries(Object.entries(bypass || {}).filter(([, on]) => on === false).map(([b]) => [b, { on: false }]));
  const checked = normalizeVocalRemix({ ...settings, mix });
  if (!checked.ok) return { ok: false, error: lm(checked.error) };
  return { ok: true, body: { trackId, ...checked.value } };
}

/** 0.6 → '60%'. */
export const percentLabel = (v) => `${Math.round((Number(v) || 0) * 100)}%`;

/** What a job or asset row says about the remix: the stem edit's preset, or the vocal remix's style and tempo. */
export function remixLabel(item) {
  const s = item?.settings || item?.spec || {};
  if (item?.kind === 'mashup' || s.kind === 'mashup') return t('remix.mode.mashup');
  if (item?.kind === 'vocal-remix' || s.kind === 'vocal-remix') {
    const style = STYLE_IDS.includes(s.style) ? t(`remix.style.${s.style}`) : t('remix.mode.vocal');
    const bpm = Number(item?.bpm ?? item?.summary?.bpm);
    return Number.isFinite(bpm) && bpm > 0 ? t('remix.styleAt', { style, bpm: Math.round(bpm * 10) / 10 }) : style;
  }
  return STEM_EDIT_PRESETS.includes(s.preset) ? t(`remix.preset.${s.preset}`) : '';
}

/** '+3 dB', '−6 dB', 'off'. */
export function gainLabel(db) {
  if (!Number.isFinite(db) || db <= GAIN_MIN_DB) return t('remix.off');
  if (db === 0) return '0 dB';
  return `${db > 0 ? '+' : '−'}${Math.abs(db)} dB`;
}

function setupStageText(job) {
  if (!job || !SETUP_STAGES.includes(job.stage)) return t('remix.setup.stage.check');
  if (job.stage === 'download-uv' && job.total > 0) return t('remix.setup.stage.downloadUvSized', { done: formatSize(job.completed), total: formatSize(job.total) });
  return t(`remix.setup.stage.${job.stage}`);
}

/**
 * The engine box for GET /api/remix/runtime `runtime`.
 * → { installed, busy, button: 'hidden'|'start'|'continue', percent, stage, showCancel, result, kind: ''|'ok'|'error'|'manual', notice, cpu }
 */
export function runtimeView(runtime) {
  const view = { installed: false, busy: false, button: 'start', percent: null, stage: '', showCancel: false, result: '', kind: '', notice: '', cpu: false };
  if (!runtime) return { ...view, button: 'hidden' };
  const job = runtime.setup || {};
  const size = formatSize(runtime.download?.bytes);
  view.notice = t('remix.engine.size', { size, kind: runtime.download?.gpu ? t('remix.engine.kindGpu') : t('remix.engine.kindCpu') });
  view.installed = Boolean(runtime.installed);
  view.cpu = view.installed && runtime.device === 'cpu';
  if (job.state === 'running') {
    return { ...view, busy: true, button: 'hidden', percent: Number.isFinite(job.percent) ? job.percent : 0, stage: setupStageText(job), showCancel: Boolean(job.cancellable) };
  }
  if (job.state === 'error') {
    const code = job.error?.code;
    const why = SETUP_ERRORS.includes(code) ? t(`remix.setup.err.${code}`) : lm(job.error?.message || t('common.unknownError'));
    const detail = code && code !== 'busy' && SETUP_ERRORS.includes(code) && job.error?.message ? ` (${lm(job.error.message)})` : '';
    return { ...view, button: view.installed ? 'start' : 'continue', result: t('remix.engine.error', { error: `${why}${detail}` }), kind: 'error' };
  }
  // An x64 Node.js under emulation on Windows on ARM: the setup cannot help until the ARM64 Node.js runs SONARA.
  if (job.state === 'manual' && job.manual?.reason === 'native-node') return { ...view, button: 'hidden', result: t('remix.engine.manualNode', { url: job.manual.url || '' }), kind: 'manual' };
  if (job.state === 'manual') return { ...view, button: 'continue', result: t('remix.engine.manualUv', { url: job.manual?.url || '' }), kind: 'manual' };
  if (runtime.emulated === true && !view.installed) return { ...view, button: 'hidden', result: t('remix.engine.manualNode', { url: 'https://nodejs.org/en/download' }), kind: 'manual' };
  if (job.state === 'cancelled' && !view.installed) return { ...view, button: 'continue', result: t('remix.engine.cancelled') };
  if (view.installed) {
    const device = engineDeviceName(runtime);
    const ready = Number.isFinite(runtime.speed)
      ? t('remix.engine.readySpeed', { device, speed: runtime.speed >= 10 ? Math.round(runtime.speed) : runtime.speed.toFixed(1) })
      : t('remix.engine.ready', { device });
    const notes = [
      runtime.torchFallback === 'cpu' ? t('remix.engine.cpuFallback') : '',
      runtime.effects === 'reduced' ? t('remix.engine.effectsReduced') : '',
    ].filter(Boolean);
    return { ...view, button: 'hidden', result: [ready, ...notes].join(' '), kind: 'ok' };
  }
  return view;
}

/** The status line of one job (GET /api/remix/jobs). */
export function jobStatusText(job) {
  if (!job) return '';
  if (job.state === 'queued') {
    if (job.waiting === 'set-running') return t('remix.job.waitSet');
    if (job.waiting === 'runtime' || job.waiting === 'setup') return t('remix.job.waitEngine');
    return t('remix.job.queued');
  }
  if (job.state === 'running') {
    if (job.stage === 'analyse' && job.kind === 'vocal-remix') return t('remix.job.analyseVocal');
    return t(`remix.job.${JOB_STAGE_NAMES.includes(job.stage) ? job.stage : 'queued'}`);
  }
  if (job.state === 'done') return job.existing ? t('remix.job.existing') : t('remix.job.done');
  if (job.state === 'cancelled') return t('remix.job.cancelled');
  // Known codes and known server messages in plain words; anything else (an unexpected Python exception) gets a
  // generic line: the raw technical text stays in the server log.
  const code = job.error?.code;
  const msg = job.error?.message;
  const why = JOB_ERRORS.includes(code) ? t(`remix.err.${code}`)
    : MASHUP_REASONS.includes(code) ? t(`msg.mashup.${code}`)
    : isKnownMessage(msg) ? lm(msg) : t('remix.err.internal');
  return t('remix.job.error', { error: why });
}

/**
 * One job row. → { active, percent|null, status, showCancel, showRunNow, tone: 'wait'|'ok'|'error', presetLabel }
 */
export function jobView(job) {
  const active = ACTIVE.has(job?.state);
  return {
    active,
    percent: active ? (Number.isFinite(job.percent) ? job.percent : 0) : null,
    status: jobStatusText(job),
    showCancel: active,
    showRunNow: job?.state === 'queued' && job.waiting === 'set-running',
    tone: job?.state === 'done' ? 'ok' : job?.state === 'error' ? 'error' : 'wait',
    presetLabel: remixLabel(job),
  };
}

/**
 * The step-by-step view of a job: its plan (separate → arrange → render → analyse → register) with the state of each
 * step, from the job's own `plan` and `stage` (nothing estimated). → [{ id, label, state: 'done'|'current'|'todo'|'error'|'stopped' }]
 */
export function jobStages(job) {
  const own = Array.isArray(job?.plan) ? job.plan.filter((s) => JOB_STAGE_NAMES.includes(s)) : [];
  const kind = job?.kind ?? job?.spec?.kind;
  const plan = own.length ? own : kind === 'vocal-remix' || kind === 'mashup' ? VOCAL_PLAN : EDIT_PLAN;
  const at = plan.indexOf(job?.stage);
  const st = job?.state;
  return plan.map((id, i) => {
    let state = 'todo';
    if (st === 'done') state = 'done';
    else if (at >= 0 && i < at) state = 'done';
    else if (at >= 0 && i === at) state = st === 'running' ? 'current' : st === 'error' ? 'error' : st === 'cancelled' ? 'stopped' : 'todo';
    return { id, label: t(`remix.stage.${id}`), state };
  });
}

/** The line about the chosen source track: its tempo and whether its beat grid is ready (both real library data). */
export function sourceFacts(source) {
  if (!source) return [];
  const facts = [];
  if (Number.isFinite(source.bpm)) facts.push({ id: 'bpm', text: t('remix.src.bpm', { bpm: Math.round(source.bpm * 10) / 10 }), tone: '' });
  facts.push(source.analysed ? { id: 'grid', text: t('remix.src.analysed'), tone: 'ok' } : { id: 'grid', text: t('remix.src.notAnalysed'), tone: 'wait' });
  return facts;
}

/** True while any job still runs or waits (the page keeps polling). */
export const anyActive = (jobs) => (Array.isArray(jobs) ? jobs : []).some((j) => ACTIVE.has(j?.state));

// ---- mashups (phase 4) and automatic mode (phase 5)

/** One scorePair reason in plain words, in the UI language (unknown codes: the server's text, translated if known). */
export function reasonText(reason) {
  const code = typeof reason === 'string' ? reason : reason?.code;
  if (MASHUP_REASONS.includes(code)) return t(`msg.mashup.${code}`);
  return lm(reason?.text || '') || '';
}

/** 'good' | 'bad' for a reason's tone. */
export const reasonTone = (reason) => (BAD_REASONS.has(reason?.code ?? reason) ? 'bad' : 'good');

/** '+1 semitone', '−2 semitones', 'no key change'. */
export function semitoneLabel(n) {
  const v = Math.round(Number(n) || 0);
  if (!v) return t('remix.mashup.noShift');
  return t('remix.mashup.shift', { sign: v > 0 ? '+' : '−', count: Math.abs(v) });
}

/** The vocal's tempo change: rate 1.04, target 126 → '+4 % → 126 BPM'; rate 1 → 'no tempo change'. */
export function tempoChangeLabel(rate, targetBpm) {
  const r = Number(rate);
  const pct = Number.isFinite(r) && r > 0 ? Math.round((r - 1) * 1000) / 10 : 0;
  const bpm = Number.isFinite(Number(targetBpm)) && targetBpm > 0 ? Math.round(targetBpm * 10) / 10 : null;
  if (!pct) return bpm ? t('remix.mashup.noStretchAt', { bpm }) : t('remix.mashup.noStretch');
  const change = `${pct > 0 ? '+' : '−'}${Math.abs(pct)} %`;
  return bpm ? t('remix.mashup.stretchAt', { change, bpm }) : change;
}

/** 0.734 → 73 (the compatibility meter, 0..100). */
export const scorePercent = (score) => Math.round(Math.min(1, Math.max(0, Number(score) || 0)) * 100);

/**
 * One row of the pair list or the manual score box. `c`: a candidate (or a /score answer).
 * → { ok, percent, meterLabel, key, tempo, reasons: [{ code, text, tone }], refuse: text|'' }
 */
export function mashupView(c) {
  const ok = c?.ok !== false && !c?.refuse;
  const percent = ok ? scorePercent(c?.score) : 0;
  const reasons = (Array.isArray(c?.reasons) ? c.reasons : [])
    .filter((r) => r && typeof r.code === 'string')
    .map((r) => ({ code: r.code, text: reasonText(r), tone: reasonTone(r) }));
  return {
    ok,
    percent,
    meterLabel: t('remix.mashup.compat', { percent }),
    key: semitoneLabel(c?.semitones),
    tempo: tempoChangeLabel(c?.rate, c?.targetBpm),
    reasons,
    refuse: ok ? '' : reasonText({ code: c?.refuse, text: c?.error }),
  };
}

/** 'Artist – Title' of a candidate side ({ id, title, artist }). */
export const sideLabel = (side) => `${side?.artist || t('live.unknownArtist')} – ${side?.title || t('live.unknownTitle')}`;

/**
 * The POST /api/remix body for a mashup (docs/REMIX.md). → { ok: true, body } | { ok: false, error }
 * vocalLevel: dB, −12..+6; effects: 0..1.
 */
export function buildMashupRequest({ vocalTrackId, instTrackId, quality = 'fast', vocalLevel = 0, effects } = {}) {
  if (typeof vocalTrackId !== 'string' || !vocalTrackId || typeof instTrackId !== 'string' || !instTrackId) return { ok: false, error: t('remix.mashup.pickBoth') };
  if (vocalTrackId === instTrackId) return { ok: false, error: t('msg.mashup.same-track') };
  const body = { kind: 'mashup', vocalTrackId, instTrackId, quality: QUALITIES.includes(quality) ? quality : 'fast' };
  const level = Number(vocalLevel);
  if (Number.isFinite(level) && level !== 0) body.vocalLevel = Math.min(6, Math.max(-12, level));
  const fx = Number(effects);
  if (Number.isFinite(fx)) body.effects = Math.min(1, Math.max(0, fx));
  return { ok: true, body };
}

/** The remix.auto level from a GET/POST /api/remix/settings answer ({ auto } or { settings: { auto } }). */
export function autoLevelOf(answer) {
  const v = answer?.settings?.auto ?? answer?.auto;
  return AUTO_LEVELS.includes(v) ? v : DEFAULT_AUTO;
}

/**
 * The automatic-remix list from DJ state `remix` ({ auto, pending:[{trackId, action, status, percent}], ready:[assetIds] }).
 * `titleOf(id)`: a display title for a track or asset id. → [{ id, title, status, percent|null, ready }]
 */
export function autoRows(remix, titleOf = (id) => id) {
  const pending = Array.isArray(remix?.pending) ? remix.pending : [];
  // Only what the DJ prepared during this set (DJState.remix.prepared), not every remix in the library (remix.ready).
  const ready = (Array.isArray(remix?.prepared) ? remix.prepared : Array.isArray(remix?.ready) ? remix.ready : []).slice(0, 20);
  const rows = [];
  for (const p of pending) {
    if (!p || typeof p.trackId !== 'string') continue;
    const action = typeof p.action === 'string' ? p.action : '';
    const what = action === 'mashup' ? t('remix.mode.mashup') : action === 'vocal-remix' || action === 'vocal' ? t('remix.mode.vocal') : action ? t('remix.mode.edit') : '';
    const pct = Number.isFinite(p.percent) ? Math.round(p.percent) : null;
    const status = p.status === 'running' ? t('remix.auto.making', { percent: pct ?? 0 }) : p.status === 'error' ? t('remix.auto.failed') : t('remix.job.queued');
    rows.push({ id: `p:${p.trackId}:${action}`, title: `${titleOf(p.trackId)}${what ? ` · ${what}` : ''}`, status, percent: p.status === 'running' ? pct : null, ready: false });
  }
  for (const id of ready) {
    if (typeof id !== 'string') continue;
    rows.push({ id: `r:${id}`, title: titleOf(id), status: t('remix.job.done'), percent: null, ready: true });
  }
  // What the advisor would remix next (the 'suggest' level's output): listed, never made without the user.
  const busy = new Set(pending.map((p) => p?.trackId));
  const suggestions = Array.isArray(remix?.suggestions) ? remix.suggestions : [];
  for (const g of suggestions.slice(0, 5)) {
    if (!g || typeof g.trackId !== 'string' || busy.has(g.trackId)) continue;
    const what = g.action === 'mashup' ? t('remix.mode.mashup') : g.action === 'vocal-remix' ? t('remix.mode.vocal') : t('remix.mode.edit');
    const name = titleOf(g.trackId) !== g.trackId ? titleOf(g.trackId) : (typeof g.title === 'string' && g.title) || g.trackId;
    rows.push({ id: `s:${g.trackId}:${g.action}`, title: `${name} · ${what}`, status: t('remix.auto.suggested'), percent: null, ready: false });
  }
  return rows;
}

/** 245.3 → '4:05'. */
export function durationLabel(sec) {
  const s = Number(sec);
  if (!Number.isFinite(s) || s <= 0) return '';
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

/**
 * The asset manager line: kind, sources, duration, size (only what the asset has).
 * `titleOf(trackId)`: the source's title. → { kind, sources, duration, size, line }
 */
export function assetDetails(a, titleOf = () => '') {
  const kind = a?.kind === 'mashup' ? t('remix.mode.mashup') : a?.kind === 'vocal-remix' ? t('remix.mode.vocal') : t('remix.mode.edit');
  const sources = (Array.isArray(a?.sources) ? a.sources : [])
    .map((s) => {
      const name = s?.title || titleOf(s?.trackId) || '';
      if (!name) return '';
      return s?.role === 'vocals' ? t('remix.asset.vocalsFrom', { title: name }) : s?.role === 'instrumental' ? t('remix.asset.instFrom', { title: name }) : name;
    })
    .filter(Boolean).join(' + ');
  const duration = durationLabel(a?.duration);
  const size = Number(a?.bytes) > 0 ? formatSize(a.bytes) : '';
  return { kind, sources, duration, size, line: [kind, sources, duration, size].filter(Boolean).join(' · ') };
}

/** Mashup arrangement roles (src/engine/mashup.js alignVocals) → strip sections. */
const MASHUP_ROLE_SECTIONS = Object.freeze({ intro: 'intro', build: 'build', vocal: 'main', instrumental: 'breakdown', outro: 'outro' });

/**
 * The arrangement strip: [{ section, left, width }] in percent, or [] without usable data. Takes vocal-remix
 * sections ({ section, startBar, bars }) or mashup phrases ({ start, end (seconds), role }).
 */
export function arrangementBlocks(arrangement) {
  const all = Array.isArray(arrangement) ? arrangement : [];
  const r = (x) => Math.round(x * 100) / 100;
  const list = all.filter((x) => x && ARRANGEMENT_SECTIONS.includes(x.section) && Number.isFinite(x.startBar) && Number(x.bars) > 0);
  if (list.length) {
    const total = Math.max(...list.map((x) => x.startBar + x.bars));
    if (!(total > 0)) return [];
    return list.map((x) => ({ section: x.section, left: r((x.startBar / total) * 100), width: r((x.bars / total) * 100) }));
  }
  const timed = all.filter((x) => x && Object.hasOwn(MASHUP_ROLE_SECTIONS, x.role) && Number.isFinite(x.start) && Number.isFinite(x.end) && x.end > x.start);
  if (!timed.length) return [];
  const total = Math.max(...timed.map((x) => x.end));
  if (!(total > 0)) return [];
  return timed.map((x) => ({ section: MASHUP_ROLE_SECTIONS[x.role], left: r((x.start / total) * 100), width: r(((x.end - x.start) / total) * 100) }));
}

export const ENGINE_DEVICES = Object.freeze(['cuda', 'mps', 'igpu', 'npu', 'cpu']);

/** Intel's graphics family from the device name: 'Arc', 'Iris' or 'UHD' ('Arc' when the name says nothing). */
function intelFamily(name) {
  const m = /\b(arc|iris|uhd)\b/i.exec(String(name ?? ''));
  return !m ? 'Arc' : m[1].toLowerCase() === 'uhd' ? 'UHD' : m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
}

/** The separation device in words: 'NVIDIA graphics card', 'Intel Arc graphics', 'NPU', 'Processor', … */
export function engineDeviceName(runtime) {
  const device = ENGINE_DEVICES.includes(runtime?.device) ? runtime.device : 'cpu';
  if (device === 'igpu') return t('remix.engine.device.igpu', { family: intelFamily(runtime.gpu) });
  return t(`remix.engine.device.${device}`);
}

const speedText = (x) => (x >= 10 ? Math.round(x) : x.toFixed(1));

/** What the setup measured without a working NVIDIA card: 'measured: Intel Arc graphics 15×, NPU 3.4×, Processor 2.6×'. */
export function engineMeasuredText(runtime) {
  const accel = runtime?.accel;
  if (!accel || typeof accel !== 'object') return '';
  const parts = [];
  for (const kind of ['igpu', 'npu']) {
    const a = accel[kind];
    if (!a || a.present === false) continue;
    const name = kind === 'igpu' ? t('remix.engine.device.igpu', { family: intelFamily(a.name) }) : t('remix.engine.device.npu');
    parts.push(a.ok && Number.isFinite(a.speed) ? `${name} ${speedText(a.speed)}×` : t('remix.engine.measuredFailed', { device: name }));
  }
  const cpu = Number.isFinite(runtime.cpuSpeed) ? runtime.cpuSpeed : runtime.device === 'cpu' ? runtime.speed : null;
  if (parts.length && Number.isFinite(cpu) && cpu > 0) parts.push(`${t('remix.engine.device.cpu')} ${speedText(cpu)}×`);
  return parts.length ? t('remix.engine.measured', { list: parts.join(', ') }) : '';
}

/** The engine card's device line: the device and the measured speed (and what else was measured). '' when unknown. */
export function engineDeviceLine(runtime) {
  if (!runtime?.installed) return '';
  const device = runtime.device === 'cuda' && typeof runtime.gpu === 'string' && runtime.gpu ? runtime.gpu : engineDeviceName(runtime);
  const speed = Number.isFinite(runtime.speed) && runtime.speed > 0 ? speedText(runtime.speed) : null;
  const line = speed ? t('remix.engine.deviceSpeed', { device, speed }) : t('remix.engine.deviceOnly', { device });
  const measured = engineMeasuredText(runtime);
  return measured ? `${line} · ${measured}` : line;
}

/** The source track of an asset for the Original side of the A/B preview: the vocal (mashup) or the only source. */
export function originalOf(asset) {
  const src = Array.isArray(asset?.sources) ? asset.sources : [];
  const pick = src.find((s) => s?.role === 'vocals') || src[0];
  return typeof pick?.trackId === 'string' ? pick.trackId : null;
}
