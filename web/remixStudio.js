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
/** The Studio's two kinds of remix: stem edits (phase 1) and vocal remixes (phase 3). */
export const REMIX_MODES = Object.freeze(['edit', 'vocal']);
export const SETUP_STAGES = Object.freeze(['check', 'gpu', 'download-uv', 'python', 'venv', 'torch', 'packages', 'model', 'selftest']);
export const SETUP_ERRORS = Object.freeze(['download', 'checksum', 'extract', 'python', 'venv', 'torch', 'packages', 'model', 'selftest', 'busy']);
export const JOB_ERRORS = Object.freeze(['low-vram', 'low-memory', 'decode', 'cuda', 'worker-crashed', 'spawn', 'not-installed', 'source-missing', 'source-changed', 'needs-analysis', 'too-long', 'model', 'internal', 'drift', 'meter-uncertain', 'style-tempo', 'no-vocals', 'stretch']);
const JOB_STAGE_NAMES = Object.freeze(['separate', 'arrange', 'render', 'analyse', 'register']);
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
  if (job.state === 'manual') return { ...view, button: 'continue', result: t('remix.engine.manualUv', { url: job.manual?.url || '' }), kind: 'manual' };
  if (job.state === 'cancelled' && !view.installed) return { ...view, button: 'continue', result: t('remix.engine.cancelled') };
  if (view.installed) {
    const device = runtime.device === 'cuda' || runtime.device === 'mps' ? t('remix.engine.deviceGpu') : t('remix.engine.deviceCpu');
    const result = Number.isFinite(runtime.speed)
      ? t('remix.engine.readySpeed', { device, speed: runtime.speed >= 10 ? Math.round(runtime.speed) : runtime.speed.toFixed(1) })
      : t('remix.engine.ready', { device });
    return { ...view, button: 'hidden', result, kind: 'ok' };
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
  const why = JOB_ERRORS.includes(code) ? t(`remix.err.${code}`) : isKnownMessage(msg) ? lm(msg) : t('remix.err.internal');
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

/** True while any job still runs or waits (the page keeps polling). */
export const anyActive = (jobs) => (Array.isArray(jobs) ? jobs : []).some((j) => ACTIVE.has(j?.state));
