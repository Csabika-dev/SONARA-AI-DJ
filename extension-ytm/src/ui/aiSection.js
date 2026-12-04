// "AI planner" block of the Mix tab: which planner turns a described vibe into a journey (Auto / Local AI / Built-in),
// what local AI was detected on this computer (Ollama, LM Studio), the model, and Detect / Test / Allow local AI.
// Free and private: the model runs on the user's own PC; no API key. docs/FREE-AI.md section 4.

import { setText, setClass, setProp, clear } from './h.js';
import { backendName } from '../ai/planner.js';
import { t, tr } from '../i18n/index.js';

export const PROVIDER_OPTIONS = Object.freeze([
  { value: 'auto', label: 'Auto: local AI for described vibes' },
  { value: 'local', label: 'Local AI (free, on this PC)' },
  { value: 'builtin', label: 'Built-in (no AI)' },
]);

export const FORBIDDEN_HINT = 'Ollama blocked the extension. Set the environment variable OLLAMA_ORIGINS to chrome-extension://*,moz-extension://* and restart Ollama.';
export const SETUP_HINT = 'Install Ollama (ollama.com) and run "ollama pull qwen3:8b" (any 7-14B instruct model works), or start LM Studio\'s local server. Then press Detect.';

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

/** The hint under the buttons. → { text, error }. Pure. */
export function aiHint(ai = {}) {
  if (ai.testing) return { text: t('ai.hint.testing'), error: false };
  if (ai.test) {
    const r = ai.test;
    if (r.ok) {
      return { text: t('ai.hint.planned', { label: r.label, secs: (r.ms / 1000).toFixed(1), model: r.model, backend: backendName(r.backend) }), error: false };
    }
    return { text: r.code === 'forbidden' ? t('ai.hint.forbidden') : r.error || t('ai.hint.testFailed'), error: true };
  }
  if (ai.permission === false) return { text: t('ai.hint.permission'), error: false };
  if (ai.status?.ollama?.error === 'forbidden (403)') return { text: t('ai.hint.forbidden'), error: true };
  if (ai.error) return { text: ai.error, error: true };
  if (ai.status && !ai.selected) return { text: t('ai.hint.setup'), error: false };
  if (ai.selected) return { text: t('ai.hint.selected', { model: ai.model || ai.selected.model }), error: false };
  return { text: '', error: false };
}

/** One short status for the collapsed "AI planner" heading, e.g. "Local AI: qwen3:8b". Pure. */
export function aiSummary(ai = {}) {
  if (!ai || !ai.provider) return '';
  if (ai.provider === 'builtin') return t('ai.summary.builtin');
  if (ai.testing) return t('ai.summary.testing');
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
  const allowBtn = h('button', { class: 'btn primary', type: 'button', hidden: true, onClick: () => dispatch('openAiSetup', {}) }, tr('ai.allow'));
  const detectBtn = h('button', { class: 'btn', type: 'button', onClick: () => dispatch('detectAi', {}) }, t('ai.detect'));
  const testBtn = h('button', { class: 'btn', type: 'button', onClick: () => dispatch('testAi', {}) }, t('ai.test'));
  const hint = h('div', { class: 'hint' }, '');
  const local = h('div', { class: 'ai-local' },
    lines.ollama, lines.lmstudio,
    h('div', { class: 'row ai-row' }, h('div', { class: 'grow' }, model), detectBtn, testBtn),
    allowBtn, hint);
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
    const noPerm = a.permission === false;
    setText(lines.ollama, noPerm ? t('ai.notAllowedLine') : a.detecting && !a.status ? t('ai.looking') : backendLine('ollama', a.status?.ollama));
    setText(lines.lmstudio, noPerm || (a.detecting && !a.status) ? '' : backendLine('lmstudio', a.status?.lmstudio));
    lines.lmstudio.hidden = noPerm || (a.detecting && !a.status);
    renderModels(a);
    allowBtn.hidden = !noPerm;
    setProp(detectBtn, 'disabled', Boolean(a.detecting));
    setText(detectBtn, a.detecting ? t('ai.detecting') : t('ai.detect'));
    setProp(testBtn, 'disabled', Boolean(a.testing) || noPerm);
    setText(testBtn, a.testing ? t('ai.testing') : t('ai.test'));
    setProp(model, 'disabled', noPerm);
    const hv = aiHint(a);
    setText(hint, hv.text);
    setClass(hint, 'error', hv.error);
  }

  // The option texts include translated words ("Automatic"): rebuilt on the next update.
  function relocalize() { modelKey = ''; }

  return { el, update, relocalize, provider, model, allowBtn, detectBtn, testBtn, hint, lines };
}
