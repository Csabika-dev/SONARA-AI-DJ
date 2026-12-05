// Remix Studio page state (docs/REMIX.md), without DOM: what the engine box, the create form and the job rows show.
// The view (web/ui/remixView.js) renders these; Node tests check them directly.

import { normalizeStemEdit, STEM_EDIT_PRESETS, STEMS, INTRO_BARS, QUALITIES, GAIN_MIN_DB, GAIN_MAX_DB, DEFAULT_REBALANCE } from '../src/remix/recipes.js';
import { DEFAULT_LANGUAGE, LANGUAGES, localizeMessage, lm, t } from './i18n/index.js';

export { STEM_EDIT_PRESETS, STEMS, INTRO_BARS, QUALITIES, GAIN_MIN_DB, GAIN_MAX_DB, DEFAULT_REBALANCE };
export const SETUP_STAGES = Object.freeze(['check', 'gpu', 'download-uv', 'python', 'venv', 'torch', 'packages', 'model', 'selftest']);
export const SETUP_ERRORS = Object.freeze(['download', 'checksum', 'extract', 'python', 'venv', 'torch', 'packages', 'model', 'selftest', 'busy']);
export const JOB_ERRORS = Object.freeze(['low-vram', 'low-memory', 'decode', 'cuda', 'worker-crashed', 'spawn', 'not-installed', 'source-missing', 'source-changed', 'needs-analysis', 'too-long', 'model', 'internal']);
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
    .map((x) => ({ id: x.id, label: `${x.artist || t('live.unknownArtist')} – ${x.title || t('live.unknownTitle')}`, analysed: x.analyzed === true || Number.isFinite(x.bpm) }))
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
  if (job.state === 'running') return t(`remix.job.${['separate', 'render', 'analyse', 'register'].includes(job.stage) ? job.stage : 'queued'}`);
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
    presetLabel: STEM_EDIT_PRESETS.includes(job?.spec?.preset) ? t(`remix.preset.${job.spec.preset}`) : '',
  };
}

/** True while any job still runs or waits (the page keeps polling). */
export const anyActive = (jobs) => (Array.isArray(jobs) ? jobs : []).some((j) => ACTIVE.has(j?.state));
