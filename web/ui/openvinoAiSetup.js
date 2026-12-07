// "Run the free AI on this laptop's graphics" (Settings → AI planner; docs/FREE-AI.md 2.8). Shown only when the server
// found Intel graphics or an NPU. The server owns the job (GET/POST /api/ai/openvino/setup, host only): download the
// model, check it, measure the integrated graphics and the NPU, test, select. When the remix engine (the Python this AI
// runs in) is not set up yet, the box offers that first through the remix engine's own setup routes, then continues
// with this setup by itself. Text comes from web/i18n (ai.ov.*). Pure helpers are exported for
// test/web-openvino-ai-setup.test.js.

import { h, setFlag, setText, toast } from './dom.js';
import { L, lm, onLanguageChange, t } from '../i18n/index.js';

const POLL_MS = 800;
export const OV_STAGES = ['check', 'packages', 'download', 'verify', 'measure', 'test', 'select'];
export const OV_ERRORS = ['none', 'vendor', 'platform', 'no-engine', 'no-uv', 'packages', 'download', 'manifest', 'insecure',
  'too-big', 'checksum', 'measure', 'slower', 'test', 'select'];
export const OV_DEVICES = ['igpu', 'npu', 'cpu'];
// Errors whose server detail (English) helps: shown in brackets after the translated reason.
const DETAILED = new Set(['download', 'packages', 'measure', 'test']);

/**
 * Host-only client for /api/ai/openvino and the remix engine's setup routes, authenticated with the host token from
 * /api/host-token (`hostInfo`: the Settings panel's service). A 401 re-reads the token once.
 */
export function createOpenvinoClient(hostInfo, fetchImpl = (...a) => globalThis.fetch(...a)) {
  let token = null;
  async function call(method, path, body, retry = true) {
    if (!token) token = (await hostInfo())?.token;
    const headers = { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetchImpl(path, { method, cache: 'no-store', headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    if (res.status === 401 && retry) { token = null; return call(method, path, body, false); }
    let json = null;
    try { json = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) throw Object.assign(new Error(json?.error || `${path} answered ${res.status}`), { status: res.status });
    return json;
  }
  return {
    info: (refresh) => call('GET', refresh ? '/api/ai/openvino?refresh=1' : '/api/ai/openvino'),
    setup: () => call('POST', '/api/ai/openvino/setup', {}),
    setupState: () => call('GET', '/api/ai/openvino/setup'),
    cancelSetup: () => call('POST', '/api/ai/openvino/setup/cancel', {}),
    engine: () => call('GET', '/api/remix/runtime'),
    engineSetup: () => call('POST', '/api/remix/runtime/setup', {}),
  };
}

/** 920123013 → '0.9 GB'. */
const gb = (n) => `${(Math.max(0, Number(n) || 0) / 1e9).toFixed(1)} GB`;
const mb = (n) => (n >= 1e9 ? gb(n) : `${Math.max(0, Math.round((Number(n) || 0) / 1e6))} MB`);

/** 'igpu' → 'Intel graphics' / 'Intel grafika'. */
export function deviceLabel(device) {
  return OV_DEVICES.includes(device) ? t(`ai.ov.device.${device}`) : t('ai.ov.device.igpu');
}

/** 'Intel graphics (Intel Arc 140T GPU) and an NPU (Intel AI Boost)'. */
export function devicesText(devices) {
  const gpu = devices?.igpu?.name;
  const npu = devices?.npu?.name;
  if (gpu && npu) return t('ai.ov.devices.both', { gpu, npu });
  if (gpu) return t('ai.ov.devices.igpu', { gpu });
  if (npu) return t('ai.ov.devices.npu', { npu });
  return '';
}

/** The line for the stage a job is in (with MB of GB while downloading). */
export function ovStageText(job) {
  if (!job || !OV_STAGES.includes(job.stage)) return t('ai.ov.stage.check');
  if (job.stage === 'download' && job.total > 0 && Number.isFinite(job.completed)) {
    return t('ai.ov.stage.downloadSized', { done: mb(job.completed), total: mb(job.total) });
  }
  return t(`ai.ov.stage.${job.stage}`);
}

/** Numbers from a finished test: 'first word after 0.4 s, 52.5 tokens/s'. */
export function ovSpeedText(test) {
  if (!test) return '';
  const parts = [];
  if (Number.isFinite(test.ttftMs)) parts.push(t('ai.ov.ttft', { secs: t('common.seconds', { n: (test.ttftMs / 1000).toFixed(1) }) }));
  if (Number.isFinite(test.tokPerS)) parts.push(t('ai.ov.tokPerS', { n: test.tokPerS.toFixed(1) }));
  return parts.join(', ');
}

/** 'Measured: Intel graphics 52.5 tokens/s, NPU 5.3 tokens/s.' from { igpu, npu, cpu } measurements. */
export function measuredText(measured) {
  if (!measured || typeof measured !== 'object') return '';
  const list = OV_DEVICES.filter((d) => measured[d]).map((d) => (measured[d].ok && Number.isFinite(measured[d].tokPerS)
    ? t('ai.ov.measuredItem', { device: deviceLabel(d), n: measured[d].tokPerS.toFixed(1) })
    : t('ai.ov.measuredFailed', { device: deviceLabel(d) })));
  return list.length ? t('ai.ov.measured', { list: list.join(', ') }) : '';
}

/** The outdated-NPU-driver hint (Intel recommends a newer one), or ''. */
export function driverHint(devices) {
  const npu = devices?.npu;
  return npu?.driverOutdated ? t('ai.ov.driverOld', { version: npu.driver, min: npu.minDriver }) : '';
}

/**
 * What the box shows. `info`: GET /api/ai/openvino `openvino`; `job`: its setup job (newer than info.setup when
 * polled); `engine`: the remix engine setup this box started (GET /api/remix/runtime `runtime.setup`) or null;
 * `ready`: the AI status says this backend plans now.
 * → { hidden, button: 'hidden'|'start'|'continue'|'engine', busy, percent|null, stage, showCancel, lead, result, kind, hint }
 */
export function ovSetupView(info, job = info?.setup, { engine = null, ready = false } = {}) {
  const view = { hidden: false, button: 'start', busy: false, percent: null, stage: '', showCancel: false, lead: '', result: '', kind: '', hint: '' };
  const devices = info?.devices;
  if (!devices?.igpu && !devices?.npu) return { ...view, hidden: true, button: 'hidden' };
  view.hint = [driverHint(devices), info.preferred === false && info.supported ? t('ai.ov.nvidiaFirst') : ''].filter(Boolean).join(' ');
  if (!info.supported) {
    return { ...view, button: 'hidden', result: t(info.reason === 'platform' ? 'ai.ov.unsupportedPlatform' : 'ai.ov.unsupported'), kind: 'manual' };
  }
  view.lead = t('ai.ov.lead', { devices: devicesText(devices), size: gb(info.model?.bytes), model: info.model?.name || 'Qwen2.5', license: info.model?.license || 'Apache-2.0' });
  if (!info.engine?.available) return { ...view, button: 'hidden', result: t('ai.ov.noRemix'), kind: 'manual' };
  if (engine?.state === 'running') {
    return {
      ...view, button: 'hidden', busy: true, percent: Number.isFinite(engine.percent) ? engine.percent : 0,
      stage: t('ai.ov.engineRunning'), showCancel: false,
    };
  }
  const state = job?.state || 'idle';
  if (state === 'running') {
    return { ...view, button: 'hidden', busy: true, percent: Number.isFinite(job.percent) ? job.percent : 0, stage: ovStageText(job), showCancel: Boolean(job.cancellable) };
  }
  if (engine?.state === 'error' || engine?.state === 'manual') {
    return { ...view, button: 'engine', result: t('ai.ov.engineFailed', { error: lm(engine.error?.message || t('common.unknownError')) }), kind: 'error' };
  }
  if (state === 'needs-engine' || (!info.engine?.installed && state !== 'done')) {
    return { ...view, button: 'engine', result: t('ai.ov.needsEngine'), kind: 'manual' };
  }
  if (state === 'done') {
    const tr = job.test;
    const speed = ovSpeedText(tr);
    const detail = tr?.ok && tr.label ? t('ai.ov.readyDetail', { label: tr.label, secs: t('common.seconds', { n: ((tr.ms || 0) / 1000).toFixed(1) }) }) : '';
    const result = [t('ai.ov.ready', { device: deviceLabel(job.device || tr?.device) }), detail, speed ? `(${speed})` : '', measuredText(job.measured)];
    return { ...view, button: 'hidden', percent: 100, result: result.filter(Boolean).join(' '), kind: 'ok' };
  }
  if (state === 'cancelled') return { ...view, button: 'continue', result: t('ai.ov.cancelled') };
  if (state === 'error') {
    const code = job.error?.code;
    const why = OV_ERRORS.includes(code) ? t(`ai.ov.err.${code}`) : lm(job.error?.message || t('common.unknownError'));
    const extra = DETAILED.has(code) && job.error?.message ? ` (${lm(job.error.message)})` : '';
    const measured = measuredText(job.measured);
    return { ...view, button: 'continue', result: [t('ai.ov.error', { error: `${why}${extra}` }), measured].filter(Boolean).join(' '), kind: 'error' };
  }
  if (ready) {
    return { ...view, button: 'hidden', result: [t('ai.ov.ready', { device: deviceLabel(info.device) }), measuredText(info.measured)].filter(Boolean).join(' '), kind: 'ok' };
  }
  if (info.model?.installed) return { ...view, button: 'start', lead: t('ai.ov.leadInstalled', { devices: devicesText(devices) }) };
  return view;
}

/**
 * The box. `api`: createOpenvinoClient(...). onDone(job) runs once when a job this box followed finishes.
 * → { el, refresh(force), attach(), stop(), setReady(bool), get info, get job }
 */
export function createOpenvinoAiSetup({ api, onDone = () => {}, pollMs = POLL_MS } = {}) {
  let info = null;
  let job = null;
  let engine = null; // the remix engine setup this box started
  let ready = false;
  let timer = null;
  let following = false;
  let engineFollow = false;

  const title = h('p.label.ov-ai-title', {}, L('ai.ov.title'));
  const leadEl = h('p.hint.ov-ai-lead', {});
  const button = h('button.btn-secondary.ov-ai-btn', { type: 'button', onclick: () => onButton() }, t('ai.ov.button'));
  const cancelBtn = h('button.btn-secondary.small', { type: 'button', onclick: () => cancel(), hidden: true }, L('ai.ov.cancel'));
  const bar = h('div.progress-fill');
  const progress = h('div.progress.free-ai-progress', { role: 'progressbar', 'aria-label': L('ai.ov.progress'), 'aria-valuemin': 0, 'aria-valuemax': 100, hidden: true }, bar);
  const stageLine = h('p.hint.free-ai-stage', { role: 'status', 'aria-live': 'polite' });
  const resultLine = h('p.free-ai-result', { role: 'status', 'aria-live': 'polite' });
  const hintLine = h('p.hint.ov-ai-hint', {});
  const el = h('div.free-ai.ov-ai', { hidden: true },
    title, leadEl,
    h('div.button-row', {}, button, cancelBtn),
    progress, stageLine, resultLine, hintLine);

  function render() {
    const v = ovSetupView(info, job ?? info?.setup, { engine, ready });
    el.hidden = v.hidden;
    if (v.hidden) return;
    setText(leadEl, v.lead);
    leadEl.hidden = !v.lead || (v.button === 'hidden' && v.kind === 'ok');
    button.hidden = v.button === 'hidden';
    setText(button, v.button === 'engine' ? t('ai.ov.engineButton') : v.button === 'continue' ? t('ai.ov.continue') : t('ai.ov.button'));
    cancelBtn.hidden = !v.showCancel;
    progress.hidden = !v.busy;
    const pct = v.percent ?? 0;
    bar.style.transform = `scaleX(${pct / 100})`;
    progress.setAttribute('aria-valuenow', String(Math.round(pct)));
    setText(stageLine, v.busy ? `${v.stage} ${Math.floor(pct)}%` : '');
    setText(resultLine, v.result);
    resultLine.className = `free-ai-result${v.kind ? ` is-${v.kind}` : ''}`;
    setText(hintLine, v.hint);
    hintLine.hidden = !v.hint;
    setFlag(el, '.is-done', v.button === 'hidden' && v.kind === 'ok');
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  function startPolling() {
    if (!timer) timer = setInterval(poll, pollMs);
  }

  async function poll() {
    if (engineFollow) {
      let rt;
      try { rt = (await api.engine())?.runtime; } catch { return; }
      engine = rt?.setup || null;
      if (info && rt) info = { ...info, engine: { ...info.engine, installed: Boolean(rt.installed), settingUp: engine?.state === 'running' } };
      render();
      if (engine?.state === 'running') return;
      engineFollow = false;
      if (engine?.state === 'done' || rt?.installed) {
        engine = null;
        await start(); // the click was for this AI: go on with it
      } else if (!following) stop();
      return;
    }
    let next;
    try { next = (await api.setupState())?.setup; } catch { return; }
    if (!next) return;
    job = next;
    render();
    if (job.state === 'running') return;
    stop();
    if (following) {
      following = false;
      try { await onDone(job); } catch { /* the box already shows the result */ }
    }
  }

  /** Reads GET /api/ai/openvino; follows a job that runs on the server (page reloaded, Settings reopened). */
  async function refresh(force = false) {
    if (!api?.info) return;
    try {
      info = (await api.info(force))?.openvino || null;
    } catch {
      info = null; // older server: no box
    }
    job = info?.setup || job;
    render();
    if (job?.state === 'running') {
      following = true;
      startPolling();
    }
  }

  async function start() {
    if (!api?.setup) return;
    button.disabled = true;
    try {
      job = (await api.setup())?.setup || job;
      following = true;
      render();
      startPolling();
    } catch (err) {
      job = { state: 'error', error: { code: 'request', message: err.message } };
      render();
    } finally { button.disabled = false; }
  }

  async function startEngine() {
    if (!api?.engineSetup) return;
    button.disabled = true;
    try {
      const r = await api.engineSetup();
      engine = r?.setup || { state: 'running', percent: 0 };
      engineFollow = true;
      render();
      startPolling();
    } catch (err) {
      engine = { state: 'error', error: { message: err.message } };
      render();
    } finally { button.disabled = false; }
  }

  function onButton() {
    const v = ovSetupView(info, job ?? info?.setup, { engine, ready });
    return v.button === 'engine' ? startEngine() : start();
  }

  async function cancel() {
    if (!api?.cancelSetup) return;
    cancelBtn.disabled = true;
    try {
      const r = await api.cancelSetup();
      if (r?.setup) { job = r.setup; render(); }
    } catch (err) {
      toast(t('ai.ov.cancelFailed', { error: lm(err.message) }), { error: true });
    } finally { cancelBtn.disabled = false; }
  }

  function setReady(on) {
    ready = Boolean(on);
    render();
  }

  onLanguageChange(render);
  render();
  return {
    el, refresh, attach: () => refresh(false), stop, setReady, start, cancel, onButton,
    get info() { return info; },
    get job() { return job; },
  };
}

/** The row under "Local AI": 'Intel graphics (Intel Arc 140T GPU): ready, Qwen2.5 1.5B Instruct (Intel graphics)'. */
export function ovBackendLine(s) {
  if (!s) return '';
  const label = s.device ? deviceLabel(s.device) : t('ai.ov.device.igpu');
  const name = s.name ? `${label} (${s.name})` : label;
  if (s.running) return t('ai.ov.line.ready', { name, model: s.models?.[0]?.label || s.model || '' });
  if (s.error === 'unsupported') return t('ai.ov.line.unsupported', { name });
  if (s.error === 'no engine') return t('ai.ov.line.noEngine', { name });
  return t('ai.ov.line.notSetUp', { name });
}
