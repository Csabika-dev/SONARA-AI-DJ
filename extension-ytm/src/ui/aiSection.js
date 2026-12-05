// "AI planner" block of the Mix tab: which planner turns a described vibe into a journey (Auto / Local AI / Built-in),
// and ONE button, "Use free AI", that sets the free local AI up (ai/freeAi.js): permission, detection, model choice and
// a quick test. When the free AI is not installed yet it says, in one sentence, that one click in the SONARA desktop
// app (Settings → "Set up free AI") installs everything (Windows; elsewhere: shows the one-line install), links to the
// app (or the docs), and keeps checking.
// Once a model is there: the detected backends, the model choice and Test. Free and private: the model runs on the
// user's own PC; no API key. docs/FREE-AI.md section 4.

import { setText, setAttr, setClass, setProp, clear } from './h.js';
import { backendName } from '../ai/planner.js';
import { appLink, isBusy, isForbidden, hostOs, installKey } from '../ai/freeAi.js';
import { t, tr } from '../i18n/index.js';
import { EN } from '../i18n/strings.js';

export const PROVIDER_OPTIONS = Object.freeze([
  { value: 'auto', label: 'Auto: local AI for described vibes' },
  { value: 'local', label: 'Local AI (free, on this PC)' },
  { value: 'builtin', label: 'Built-in (no AI)' },
]);

/** The English texts (the panel shows them in the current language). */
export const FORBIDDEN_HINT = EN['ai.hint.forbidden'];
export const SETUP_HINT = EN['ai.setup.install'];
/** The same on macOS / Linux, where the desktop app shows the one-line install instead of installing by itself. */
export const SETUP_HINT_MANUAL = EN['ai.setup.installManual'];

/** The "not set up yet" text for the OS (ai.os, for tests; else the browser's). */
const installText = (ai) => t(installKey('ai.setup.install', ai?.os || hostOs()));

/** Models that cannot chat (embedding / vision-only). Same rule as src/ai/localLlm.js uses for the automatic pick. */
export const NOT_CHAT_MODEL = /embed|embedding|vision-only/i;

/** The detected models that can plan a set (embedding models such as nomic-embed-text left out). Pure. */
export function chatModels(st) {
  const list = Array.isArray(st?.models) ? st.models : [];
  return list.filter((m) => m && typeof m.id === 'string' && m.id && !NOT_CHAT_MODEL.test(m.id));
}

/** One line per backend, e.g. "Ollama: running, qwen3:8b (8.2B) + 2 more". Pure. */
export function backendLine(name, st) {
  const backend = backendName(name);
  if (!st) return t('ai.line.notChecked', { backend });
  if (!st.running) {
    if (st.error === 'forbidden (403)') return t('ai.line.blocked', { backend });
    return st.error ? t('ai.line.error', { backend, error: st.error }) : t('ai.line.notRunning', { backend });
  }
  const models = chatModels(st);
  if (!models.length) {
    const any = Array.isArray(st.models) && st.models.length > 0;
    return t(any ? 'ai.line.noChat' : 'ai.line.noModel', { backend });
  }
  const model = models[0].label || models[0].id;
  return models.length > 1 ? t('ai.line.models', { backend, model, more: models.length - 1 }) : t('ai.line.model', { backend, model });
}

/** Model select options: Automatic + every detected model, value "backend|id". Pure. */
export function modelOptions(status) {
  const out = [{ value: '', label: t('ai.automatic') }];
  for (const b of ['ollama', 'lmstudio']) {
    const st = status?.[b];
    if (!st?.running) continue;
    for (const m of chatModels(st)) {
      out.push({ value: `${b}|${m.id}`, label: `${m.label || m.id} · ${backendName(b)}` });
    }
  }
  return out;
}

/** "backend|id" → { backend, model }; '' → automatic. Pure. */
export function parseModelValue(v) {
  if (typeof v !== 'string' || !v) return { backend: 'auto', model: null };
  const i = v.indexOf('|');
  const backend = v.slice(0, i);
  if (i < 0 || !['ollama', 'lmstudio'].includes(backend)) return { backend: 'auto', model: null };
  return { backend, model: v.slice(i + 1) || null };
}

/** The select value for the saved settings (kept even when the model is not detected right now). Pure. */
export function modelValue(ai) {
  return ai?.model && (ai.backend === 'ollama' || ai.backend === 'lmstudio') ? `${ai.backend}|${ai.model}` : '';
}

/** The hint under the model choice once a model is there (test result, testing, selected). → { text, error }. Pure. */
export function aiHint(ai = {}) {
  if (ai.testing) return { text: t('ai.hint.testing'), error: false };
  if (ai.test) {
    const r = ai.test;
    if (r.ok) {
      return { text: t('ai.hint.planned', { label: r.label, secs: (r.ms / 1000).toFixed(1), model: r.model, backend: backendName(r.backend) }), error: false };
    }
    return { text: r.code === 'forbidden' ? t('ai.hint.forbidden') : r.error || t('ai.hint.testFailed'), error: true };
  }
  if (ai.permission === false) return { text: t('ai.setup.allow'), error: false };
  if (isForbidden(ai.status)) return { text: t('ai.hint.forbidden'), error: true };
  if (ai.error) return { text: ai.error, error: true };
  if (ai.status && !ai.selected) return { text: installText(ai), error: false };
  if (ai.selected) return { text: t('ai.hint.selected', { model: ai.model || ai.selected.model }), error: false };
  return { text: '', error: false };
}

/** True when a chat model was found and may be used (the model choice and Test are shown). Pure. */
export function aiReady(ai = {}) {
  return ai.permission !== false && Boolean(ai.selected);
}

/**
 * The one-sentence setup message next to "Use free AI" while the free AI is not ready. → { text, error, link } with
 * link = { href, label } (the SONARA app when it answers on this computer, else the docs) or null. Pure.
 */
export function setupMessage(ai = {}) {
  const phase = ai.setup || null;
  const link = () => {
    const l = appLink(ai.sonara);
    return { href: l.href, label: t(l.app ? 'ai.setup.openApp' : 'ai.setup.openDocs') };
  };
  if (phase === 'checking' || (!phase && ai.detecting && !ai.status && ai.permission !== false)) {
    return { text: t('ai.setup.checking'), error: false, link: null };
  }
  if (aiReady(ai)) return { text: '', error: false, link: null };
  if (phase === 'permission') {
    return ai.openFailed ? { text: t('err.openSetup'), error: true, link: null } : { text: t('ai.setup.permission'), error: false, link: null };
  }
  if (ai.permission === false) return { text: t('ai.setup.allow'), error: false, link: null };
  if (phase === 'error') return { text: ai.error || t('ai.err.failed'), error: true, link: null };
  if (phase === 'forbidden' || (!phase && isForbidden(ai.status))) return { text: t('ai.setup.forbidden'), error: true, link: link() };
  if (phase === 'install' || ai.status) return { text: installText(ai), error: false, link: link() };
  if (ai.error) return { text: ai.error, error: true, link: null };
  return { text: t('ai.setup.intro'), error: false, link: null };
}

/** One short status for the collapsed "AI planner" heading, e.g. "Local AI: qwen3:8b". Pure. */
export function aiSummary(ai = {}) {
  if (!ai || !ai.provider) return '';
  if (ai.provider === 'builtin') return t('ai.summary.builtin');
  if (ai.testing) return t('ai.summary.testing');
  if (ai.setup === 'checking') return t('ai.summary.looking');
  if (ai.permission === false) return t('ai.summary.notAllowed');
  if (ai.detecting && !ai.status) return t('ai.summary.looking');
  if (ai.selected) return t('ai.summary.local', { model: ai.model || ai.selected.model });
  if (ai.status) return t('ai.summary.none');
  return ai.provider === 'local' ? t('ai.summary.localPlain') : t('ai.summary.auto');
}

export function createAiSection(b, { dispatch }) {
  const { h } = b;
  const provider = h('select', {
    class: 'input', 'aria-label': tr('ai.title'),
    onChange: () => dispatch('setAi', { provider: provider.value }),
  }, PROVIDER_OPTIONS.map((o) => h('option', { value: o.value }, tr(`ai.provider.${o.value}`))));
  const lines = { ollama: h('div', { class: 'muted' }, ''), lmstudio: h('div', { class: 'muted' }, '') };
  const model = h('select', {
    class: 'input', 'aria-label': tr('ai.modelAria'),
    onChange: () => dispatch('setAi', parseModelValue(model.value)),
  });
  const useBtn = h('button', { class: 'btn primary', type: 'button', onClick: () => dispatch('useFreeAi', {}) }, t('ai.useFree'));
  const testBtn = h('button', { class: 'btn', type: 'button', onClick: () => dispatch('testAi', {}) }, t('ai.test'));
  const setupText = h('div', { class: 'hint ai-setup-text', role: 'status', 'aria-live': 'polite' }, '');
  const link = h('a', { class: 'ai-link', target: '_blank', rel: 'noopener noreferrer', hidden: true }, '');
  const setup = h('div', { class: 'ai-setup' }, useBtn, setupText, link);
  const modelRow = h('div', { class: 'row ai-row' }, h('div', { class: 'grow' }, model), testBtn);
  const hint = h('div', { class: 'hint' }, '');
  const local = h('div', { class: 'ai-local' }, setup, lines.ollama, lines.lmstudio, modelRow, hint);
  const el = h('div', { class: 'section card ai' },
    h('div', { class: 'row' }, h('div', { class: 'label grow' }, tr('ai.title')), h('span', { class: 'muted ai-free' }, tr('ai.free'))),
    provider, local);

  let modelKey = '';
  function renderModels(a) {
    const opts = modelOptions(a.status);
    const want = modelValue(a);
    if (want && !opts.some((o) => o.value === want)) opts.push({ value: want, label: t('ai.notDetected', { model: a.model, backend: backendName(a.backend) }) });
    const key = JSON.stringify([opts, want]);
    if (key === modelKey) return;
    modelKey = key;
    clear(model);
    for (const o of opts) model.appendChild(h('option', { value: o.value }, o.label));
    model.value = want;
  }

  function update(s) {
    const a = s.ai || {};
    if (provider.value !== a.provider && a.provider) provider.value = a.provider;
    local.hidden = a.provider === 'builtin';
    if (a.provider === 'builtin') return;
    const ready = aiReady(a);
    const phase = a.setup || null;
    const checking = phase === 'checking';

    // The one button, while the free AI is not ready (or a setup round is checking).
    const msg = setupMessage(a);
    setProp(useBtn, 'hidden', ready && !checking);
    setProp(useBtn, 'disabled', isBusy(phase));
    setText(useBtn, checking ? t('ai.settingUp') : t('ai.useFree'));
    setText(setupText, msg.text);
    setProp(setupText, 'hidden', !msg.text);
    setClass(setupText, 'error', msg.error);
    if (msg.link) {
      setAttr(link, 'href', msg.link.href);
      setText(link, msg.link.label);
    }
    setProp(link, 'hidden', !msg.link);

    // Once a model is there: backends, model choice, Test and its result.
    const showLines = ready || (Boolean(a.status) && a.permission !== false && !checking);
    setText(lines.ollama, showLines ? backendLine('ollama', a.status?.ollama) : '');
    setText(lines.lmstudio, showLines ? backendLine('lmstudio', a.status?.lmstudio) : '');
    setProp(lines.ollama, 'hidden', !showLines);
    setProp(lines.lmstudio, 'hidden', !showLines);
    setProp(modelRow, 'hidden', !ready);
    if (ready) renderModels(a);
    setProp(testBtn, 'disabled', Boolean(a.testing));
    setText(testBtn, a.testing ? t('ai.testing') : t('ai.test'));
    setProp(model, 'disabled', Boolean(a.testing));
    const hv = ready ? aiHint(a) : { text: '', error: false };
    setText(hint, hv.text);
    setProp(hint, 'hidden', !hv.text);
    setClass(hint, 'error', hv.error);
  }

  // The option texts include translated words ("Automatic"): rebuilt on the next update.
  function relocalize() { modelKey = ''; }

  return { el, update, relocalize, provider, model, useBtn, testBtn, setupText, link, hint, lines, modelRow };
}
