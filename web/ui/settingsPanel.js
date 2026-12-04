// Settings dialog: music folder, library/analysis progress, AI planner (local model / Claude / built-in), phone pairing.

import { h, setText, toast } from './dom.js';
import { analysisStatus } from './format.js';

/**
 * createSettingsPanel({ services }) where services (implemented in app.js against the real server) =
 *  { health() -> /api/health, hostInfo() -> { pairingCode }, setMusicDir(path), regeneratePairing() -> { pairingCode }?,
 *    forgetPhones(), libraryProgress() -> { total, analysed },
 *    output: the output device manager (web/output.js) or null, setOutput(deviceId) -> Promise<{ ok, error? }>,
 *    aiStatus(refresh) -> GET /api/ai, setAiSettings(patch) -> POST /api/ai/settings, testAi(text) -> POST /api/ai/test,
 *    ollama? -> { info, start, pull, pullState, cancelPull } (optional; defaults to createOllamaClient(hostInfo)) }
 */
export function createSettingsPanel({ services }) {
  const output = services.output || null;
  const outputSelect = h('select.select-input', { id: 'output-device', onchange: () => chooseOutput(outputSelect.value) });
  const namesBtn = h('button.btn-ghost.small', { type: 'button', onclick: showNames, hidden: true }, 'Show device names');
  const outputLine = h('p.hint', { id: 'output-hint' });
  const outputNotice = h('p.setup-ad', { role: 'status', hidden: true });
  const folderInput = h('input.text-input', { id: 'music-dir', type: 'text', spellcheck: false, autocomplete: 'off', placeholder: 'C:\\Users\\you\\Music' });
  const folderBtn = h('button.btn-secondary', { type: 'submit' }, 'Use this folder');
  const folderForm = h('form.inline-form', { onsubmit: saveFolder }, folderInput, folderBtn);

  const libraryLine = h('p.setting-value');
  const analysisBar = h('div.progress-fill');
  const analysisProgress = h('div.progress.thin', { role: 'progressbar', 'aria-label': 'Analysis progress', 'aria-valuemin': 0, 'aria-valuemax': 100 }, analysisBar);
  const claudeLine = h('p.setting-value');
  const youtubeLine = h('p.setting-value');

  // ---- AI planner (docs/FREE-AI.md 2.4)
  const providerSelect = h('select.select-input', { id: 'ai-provider', onchange: () => saveAi({ provider: providerSelect.value }, 'provider') },
    ...PROVIDER_OPTIONS.map(([value, label]) => h('option', { value }, label)));
  const activeLine = h('p.setting-value.ai-active', { 'aria-live': 'polite' });
  const ollamaLine = h('p.setting-value.ai-backend');
  const lmstudioLine = h('p.setting-value.ai-backend');
  const modelSelect = h('select.select-input', { id: 'ai-model', onchange: () => saveAi(parseModelValue(modelSelect.value), 'model') });
  const refreshAiBtn = h('button.btn-secondary.small', { type: 'button', onclick: () => refreshAi(true) }, 'Refresh');
  const testAiBtn = h('button.btn-secondary.small', { type: 'button', onclick: testAi }, 'Test');
  const testLine = h('p.hint.ai-test', { role: 'status', 'aria-live': 'polite' });
  const localHelp = h('div.setup-ad.ai-help', { hidden: true },
    h('p', {}, 'Prefer LM Studio? Start it, download a model and turn on its local server (Developer, Start server), then press Refresh. '
      + 'Bigger Ollama models also work: run ', h('code', {}, 'ollama pull qwen3:8b'), ' in a terminal (any 7-14B instruct model).'));

  // One-click free AI (docs/FREE-AI.md 2.6): Start Ollama / Download recommended model, each only on a click.
  const ollamaApi = services.ollama || (services.hostInfo ? createOllamaClient(services.hostInfo) : null);
  const ollamaText = h('p', {});
  const installSteps = h('ol.steps', { hidden: true },
    h('li', {}, 'Download Ollama from ', h('a', { href: OLLAMA_DOWNLOAD_URL, target: '_blank', rel: 'noopener noreferrer' }, 'ollama.com/download'),
      ' and install it (Windows, macOS or Linux; it is free).'),
    h('li', {}, 'Come back here and press Refresh. If Ollama is not running yet, press Start Ollama.'),
    h('li', {}, 'Press Download recommended model. SONARA selects it and runs a test when it is ready.'));
  const startOllamaBtn = h('button.btn-secondary.small', { type: 'button', onclick: startOllama, hidden: true }, 'Start Ollama');
  const downloadBtn = h('button.btn-secondary.small', { type: 'button', onclick: downloadModel, hidden: true }, 'Download recommended model');
  const cancelPullBtn = h('button.btn-secondary.small', { type: 'button', onclick: cancelDownload, hidden: true }, 'Cancel download');
  const pullBar = h('div.progress-fill');
  const pullProgress = h('div.progress.thin', { role: 'progressbar', 'aria-label': 'Model download', 'aria-valuemin': 0, 'aria-valuemax': 100, hidden: true }, pullBar);
  const pullLine = h('p.hint', { role: 'status', 'aria-live': 'polite' });
  const ollamaBox = h('div.setup-ad.ai-ollama', { hidden: true },
    ollamaText, installSteps, h('div.button-row', {}, startOllamaBtn, downloadBtn, cancelPullBtn), pullProgress, pullLine);
  let ollamaInfo = null;
  let pullTimer = null;
  let awaitingTest = null; // model whose finished download should be tested (downloads started from this page)

  const localBox = h('div.ai-local', {},
    h('p.hint', {}, 'Local AI (free, private: nothing leaves this computer)'),
    ollamaLine, lmstudioLine,
    h('label.hint', { for: 'ai-model' }, 'Model'),
    h('div.inline-form', {}, modelSelect, refreshAiBtn, testAiBtn),
    testLine, ollamaBox, localHelp);
  let aiInfo = null;

  const code = h('p.pair-code', { 'aria-live': 'polite' }, '······');
  const lanLine = h('p.hint');
  const regenBtn = h('button.btn-secondary', { type: 'button', onclick: regenerate }, 'New code');
  const forgetBtn = h('button.btn-danger', { type: 'button', onclick: forget }, 'Forget paired phones');

  const closeBtn = h('button.btn-icon', { type: 'button', 'aria-label': 'Close settings', onclick: () => el.close() }, '\u00d7');
  const el = h('dialog.settings', { 'aria-labelledby': 'settings-title' },
    h('header.drawer-head', {}, h('h2#settings-title', {}, 'Settings'), closeBtn),
    h('div.settings-body', {},
      block('Music folder', h('label.hint', { for: 'music-dir' }, 'The folder SONARA scans for your own music (MP3, FLAC, WAV, OGG, M4A).'), folderForm),
      block('Library', libraryLine, analysisProgress),
      block('Audio output',
        h('label.hint', { for: 'output-device' }, 'Where SONARA plays: your speakers, headphones, a USB interface or a Bluetooth speaker.'),
        h('div.inline-form', {}, outputSelect, namesBtn), outputNotice, outputLine),
      block('AI planner',
        h('label.hint', { for: 'ai-provider' }, 'What plans the journey when you describe a vibe. Anything that fails falls back to the built-in planner.'),
        providerSelect, activeLine, localBox, claudeLine, youtubeLine),
      block('Use SONARA from the Claude app',
        h('p.hint', {}, 'Claude Desktop or Claude Code can DJ with your normal Claude subscription, no API key. Set it up once (it runs ', h('code', {}, 'npm run mcp'),
          '): see the README section \u2018Control SONARA from Claude\u2019.')),
      block('Phone remote',
        h('ol.steps', {},
          h('li', {}, 'Install the SONARA Remote app on your Android phone.'),
          h('li', {}, 'Connect the phone to the same Wi-Fi as this computer.'),
          h('li', {}, 'In the app, enter this computer\u2019s address and the pairing code below.')),
        lanLine, code, h('div.button-row', {}, regenBtn, forgetBtn))));

  el.addEventListener('click', (e) => { if (e.target === el) el.close(); }); // click on the backdrop closes
  let poll = null;
  el.addEventListener('close', () => { clearInterval(poll); poll = null; stopPullPolling(); });

  async function open() {
    if (!el.open) el.showModal();
    await refresh();
    clearInterval(poll);
    poll = setInterval(renderLibrary, 2000);
  }

  // ---- audio output
  output?.subscribe?.(() => renderOutput());

  function renderOutput() {
    if (!output) {
      outputSelect.disabled = true;
      setText(outputLine, 'Output selection is not available.');
      return;
    }
    const supported = output.supported();
    const list = output.devices || [output.current];
    const cur = output.current;
    const options = list.some((d) => d.deviceId === cur.deviceId) ? list : [...list, cur];
    const sig = options.map((d) => `${d.deviceId}\u0000${d.label}`).join('\u0001');
    if (outputSelect.dataset.sig !== sig) {
      outputSelect.replaceChildren(...options.map((d) => h('option', { value: d.deviceId }, d.label)));
      outputSelect.dataset.sig = sig;
    }
    if (outputSelect.value !== cur.deviceId) outputSelect.value = cur.deviceId;
    outputSelect.disabled = !supported;
    namesBtn.hidden = !supported || output.labelsKnown;
    outputNotice.hidden = !output.notice;
    setText(outputNotice, output.notice || '');
    setText(outputLine, !supported
      ? 'This browser can\u2019t send SONARA to another output; it plays on the system default. Chrome 110 or later can.'
      : 'Remembered on this computer and applied every time SONARA starts. The basic YouTube Music mode plays through the browser\u2019s default output.');
  }

  async function chooseOutput(deviceId) {
    outputSelect.disabled = true;
    try {
      const r = await services.setOutput(deviceId);
      if (r && r.ok === false) toast(r.error, { error: true });
      else toast(`Playing on ${output.current.label}`);
    } finally { renderOutput(); }
  }

  async function showNames() {
    namesBtn.disabled = true;
    try {
      await output.revealLabels();
    } catch (err) {
      toast(err.message, { error: true });
    } finally { namesBtn.disabled = false; renderOutput(); }
  }

  async function refresh() {
    renderLibrary();
    renderOutput();
    if (output) output.list().then(renderOutput, () => renderOutput());
    const [health, host] = await Promise.allSettled([services.health(), services.hostInfo(), refreshAi(false)]);
    if (health.status === 'fulfilled') renderHealth(health.value);
    else setText(claudeLine, 'Server unreachable — is `npm start` still running?');
    if (host.status === 'fulfilled') setText(code, formatCode(host.value.pairingCode));
    renderLan(host.status === 'fulfilled' ? host.value : null);
  }

  function renderHealth(health) {
    if (document.activeElement !== folderInput) folderInput.value = health.musicDir || '';
    renderClaude(health.claude);
    setText(youtubeLine, health.youtubeApi
      ? 'YouTube search uses the official Data API.'
      : 'YouTube search uses YouTube Music\u2019s web search (no API key set).');
  }

  function renderClaude(claude) {
    const provider = aiInfo?.settings?.provider ?? 'auto';
    claudeLine.hidden = provider === 'local' || provider === 'builtin';
    setText(claudeLine, claudeSentence(claude, aiInfo?.status));
  }

  async function refreshAi(force) {
    if (!services.aiStatus) { providerSelect.disabled = true; localBox.hidden = true; return; }
    refreshAiBtn.disabled = true;
    try {
      aiInfo = await services.aiStatus(force);
      renderAi();
      if (force) toast(aiSummary(aiInfo.status));
    } catch (err) {
      setText(activeLine, `Couldn't read the AI status: ${err.message}`);
    } finally { refreshAiBtn.disabled = false; }
    await refreshOllama(false);
  }

  // ---- one-click Ollama: each server action runs only from a button click below
  async function refreshOllama(refresh) {
    if (!ollamaApi) return;
    try {
      ollamaInfo = await ollamaApi.info(refresh);
    } catch {
      ollamaInfo = null; // older server or unreachable: the manual help text still applies
    }
    renderOllama();
    if (ollamaInfo?.pull?.state === 'running') startPullPolling();
  }

  function renderOllama() {
    const provider = aiInfo?.settings?.provider ?? 'auto';
    const view = ollamaSetupView(ollamaInfo);
    ollamaBox.hidden = view.mode === 'hidden' || (provider !== 'auto' && provider !== 'local');
    setText(ollamaText, view.text);
    installSteps.hidden = view.mode !== 'install';
    startOllamaBtn.hidden = view.mode !== 'start' && view.mode !== 'starting';
    startOllamaBtn.disabled = view.mode === 'starting';
    setText(startOllamaBtn, view.mode === 'starting' ? 'Starting Ollama…' : 'Start Ollama');
    const rec = ollamaInfo?.recommended;
    downloadBtn.hidden = view.mode !== 'download';
    setText(downloadBtn, downloadLabel(rec));
    const pull = ollamaInfo?.pull;
    // Nothing to cancel once the download is complete and the server is selecting the model.
    cancelPullBtn.hidden = view.mode !== 'pulling' || pull?.status === 'selecting model';
    const pct = pull?.state === 'running' && Number.isFinite(pull.percent) ? pull.percent : null;
    pullProgress.hidden = view.mode !== 'pulling';
    pullBar.style.transform = `scaleX(${(pct ?? 0) / 100})`;
    if (pct === null) pullProgress.removeAttribute('aria-valuenow');
    else pullProgress.setAttribute('aria-valuenow', String(Math.round(pct)));
    setText(pullLine, pullSentence(pull));
  }

  async function startOllama() {
    if (!ollamaApi) return;
    startOllamaBtn.disabled = true;
    setText(startOllamaBtn, 'Starting Ollama…');
    try {
      const r = await ollamaApi.start();
      if (r?.ok) toast(r.already ? 'Ollama is already running' : 'Ollama is running');
      else toast(`Couldn't start Ollama: ${r?.error || 'unknown error'}`, { error: true });
      if (r?.info) ollamaInfo = r.info;
    } catch (err) {
      toast(`Couldn't start Ollama: ${err.message}`, { error: true });
    }
    await refreshAi(false);
  }

  async function downloadModel() {
    if (!ollamaApi) return;
    const model = ollamaInfo?.recommended?.name;
    downloadBtn.disabled = true;
    try {
      const r = await ollamaApi.pull(model);
      awaitingTest = r?.pull?.model || model || null;
      ollamaInfo = { ...ollamaInfo, pull: r?.pull || ollamaInfo?.pull };
      renderOllama();
      startPullPolling();
    } catch (err) {
      toast(`Couldn't start the download: ${err.message}`, { error: true });
    } finally { downloadBtn.disabled = false; }
  }

  async function cancelDownload() {
    if (!ollamaApi) return;
    cancelPullBtn.disabled = true;
    try {
      const r = await ollamaApi.cancelPull();
      awaitingTest = null;
      ollamaInfo = { ...ollamaInfo, pull: r?.pull || ollamaInfo?.pull };
      stopPullPolling();
      renderOllama();
    } catch (err) {
      toast(`Couldn't cancel the download: ${err.message}`, { error: true });
    } finally { cancelPullBtn.disabled = false; }
  }

  function startPullPolling() {
    if (pullTimer || !el.open) return;
    pullTimer = setInterval(pollPull, PULL_POLL_MS);
  }

  function stopPullPolling() {
    clearInterval(pullTimer);
    pullTimer = null;
  }

  async function pollPull() {
    let pull;
    try {
      pull = (await ollamaApi.pullState())?.pull;
    } catch {
      return; // a missed poll is retried on the next tick
    }
    if (!pull) return;
    ollamaInfo = { ...ollamaInfo, pull };
    renderOllama();
    if (pull.state === 'running') return;
    stopPullPolling();
    if (pull.state === 'done') {
      toast(`${pull.model} is ready`);
      const model = awaitingTest;
      awaitingTest = null;
      await refreshAi(false); // the server already selected the model
      if (model) await testAi();
    } else if (pull.state === 'error') {
      awaitingTest = null;
      toast(`Download failed: ${pull.error}`, { error: true });
    }
  }

  function renderAi() {
    if (!aiInfo) return;
    const { settings, status } = aiInfo;
    if (document.activeElement !== providerSelect) providerSelect.value = settings.provider;
    setText(activeLine, aiSummary(status));
    const showLocal = settings.provider === 'auto' || settings.provider === 'local';
    localBox.hidden = !showLocal;
    setText(ollamaLine, backendLine('Ollama', status.local.ollama));
    setText(lmstudioLine, backendLine('LM Studio', status.local.lmstudio));
    const options = modelOptions(status.local, settings.local);
    const sig = options.map((o) => `${o.value}\u0000${o.label}`).join('\u0001');
    if (modelSelect.dataset.sig !== sig) {
      modelSelect.replaceChildren(...options.map((o) => h('option', { value: o.value }, o.label)));
      modelSelect.dataset.sig = sig;
    }
    if (document.activeElement !== modelSelect) modelSelect.value = modelValue(settings.local, status.local);
    localHelp.hidden = Boolean(status.local.ollama.running || status.local.lmstudio.running);
    if (!localHelp.hidden && status.local.ollama.error === 'forbidden (403)') localHelp.hidden = true;
    renderClaude(status.claude);
    renderOllama();
  }

  async function saveAi(patch, what) {
    if (!services.setAiSettings) return;
    providerSelect.disabled = true;
    modelSelect.disabled = true;
    try {
      const next = await services.setAiSettings(patch);
      aiInfo = { ...aiInfo, ...next };
      renderAi();
      toast(what === 'provider' ? `Planner: ${providerLabel(next.settings.provider)}` : 'Local model saved');
    } catch (err) {
      toast(`Couldn't save the AI setting: ${err.message}`, { error: true });
      renderAi();
    } finally { providerSelect.disabled = false; modelSelect.disabled = false; }
  }

  async function testAi() {
    testAiBtn.disabled = true;
    setText(testLine, 'Testing\u2026 a local model can take up to a minute to load the first time.');
    try {
      const result = await services.testAi();
      setText(testLine, testSentence(result));
      if (aiInfo) { aiInfo = await services.aiStatus(false).catch(() => aiInfo); renderAi(); }
    } catch (err) {
      setText(testLine, `Test failed: ${err.message}`);
    } finally { testAiBtn.disabled = false; }
  }

  /** `info` is the /api/host-token answer, which lists the server's LAN URLs. */
  function renderLan(info) {
    const urls = Array.isArray(info?.lanUrls) ? info.lanUrls : [];
    const port = location.port || (location.protocol === 'https:' ? '443' : '80');
    setText(lanLine, urls.length
      ? `Address: ${urls.join('  or  ')}`
      : `Address: this computer\u2019s LAN URL, printed in the terminal where you ran npm start (for example http://192.168.1.20:${port}).`);
  }

  function renderLibrary() {
    const { total, analysed } = services.libraryProgress();
    setText(libraryLine, total ? `${total} tracks · ${analysisStatus(analysed, total)}` : analysisStatus(0, 0));
    const pct = total ? Math.round((analysed / total) * 100) : 0;
    analysisBar.style.transform = `scaleX(${pct / 100})`;
    analysisProgress.setAttribute('aria-valuenow', String(pct));
  }

  async function saveFolder(e) {
    e.preventDefault();
    const path = folderInput.value.trim();
    if (!path) { toast('Enter a folder path', { error: true }); return; }
    folderBtn.disabled = true;
    try {
      await services.setMusicDir(path);
      toast('Music folder updated — scanning your library');
      await refresh();
    } catch (err) {
      toast(`Couldn't use that folder: ${err.message}`, { error: true });
    } finally { folderBtn.disabled = false; }
  }

  async function regenerate() {
    try {
      const res = await services.regeneratePairing();
      setText(code, formatCode(res?.pairingCode ?? (await services.hostInfo()).pairingCode));
      toast('New pairing code ready');
    } catch (err) { toast(`Couldn't create a new code: ${err.message}`, { error: true }); }
  }

  async function forget() {
    if (!confirm('Forget all paired phones? They will need the pairing code again.')) return;
    try {
      await services.forgetPhones();
      toast('All paired phones were signed out');
    } catch (err) { toast(`Couldn't sign phones out: ${err.message}`, { error: true }); }
  }

  /** Shows a pairing code the server pushed (it rotates after failed attempts or when regenerated). */
  function setPairingCode(value) { if (value != null) setText(code, formatCode(value)); }

  return { el, open, refresh, setPairingCode };
}

// ---- pure helpers (tested in test/web-ui.test.js)

export const PROVIDER_OPTIONS = [
  ['auto', 'Auto (recommended)'],
  ['local', 'Local AI (free, on this PC)'],
  ['claude', 'Claude API (paid key)'],
  ['builtin', 'Built-in (no AI)'],
];
const BACKEND_LABELS = { ollama: 'Ollama', lmstudio: 'LM Studio' };

export function providerLabel(provider) {
  return (PROVIDER_OPTIONS.find(([v]) => v === provider) || PROVIDER_OPTIONS[0])[1];
}

/** 'Ollama: running, 3 models' / 'LM Studio: not running' / 'Ollama: blocked …'. */
export function backendLine(name, s) {
  if (!s) return `${name}: unknown`;
  if (s.running) {
    const n = Array.isArray(s.models) ? s.models.length : 0;
    return n ? `${name}: running, ${n} model${n === 1 ? '' : 's'}` : `${name}: running, but no model is downloaded yet`;
  }
  if (s.error === 'forbidden (403)') return `${name}: refused the connection (403). Check its allowed origins setting`;
  if (s.error === 'timed out') return `${name}: not answering (timed out)`;
  if (s.error === 'unexpected reply') return `${name}: something else answers on that port`;
  return `${name}: not running`;
}

const NOT_CHAT = /embed|embedding/i; // embedding models cannot plan (Ollama answers /api/chat with 400)

/** Model select options: Automatic + every detected chat model (value `backend|model`). */
export function modelOptions(local, saved = {}) {
  const out = [{ value: 'auto', label: 'Automatic' }];
  for (const backend of ['ollama', 'lmstudio']) {
    const s = local?.[backend];
    if (!s?.running) continue;
    for (const m of s.models || []) if (!NOT_CHAT.test(m.id)) out.push({ value: `${backend}|${m.id}`, label: `${m.label || m.id} \u00b7 ${BACKEND_LABELS[backend]}` });
  }
  const current = modelValue(saved, local);
  if (current !== 'auto' && !out.some((o) => o.value === current)) {
    const [backend, model] = current.split(/\|(.*)/s);
    out.push({ value: current, label: `${model} \u00b7 ${BACKEND_LABELS[backend] || 'local'} (not found)` });
  }
  return out;
}

/** The select value for saved settings `{ backend, model }`. */
export function modelValue(saved, local) {
  if (!saved?.model) return 'auto';
  let backend = saved.backend;
  if (backend !== 'ollama' && backend !== 'lmstudio') {
    backend = ['ollama', 'lmstudio'].find((b) => (local?.[b]?.models || []).some((m) => m.id === saved.model)) || 'ollama';
  }
  return `${backend}|${saved.model}`;
}

/** 'auto' -> automatic pick; 'ollama|qwen3:8b' -> that backend and model. -> settings patch */
export function parseModelValue(value) {
  if (typeof value !== 'string' || value === 'auto' || !value.includes('|')) return { local: { backend: 'auto', model: null } };
  const i = value.indexOf('|');
  return { local: { backend: value.slice(0, i), model: value.slice(i + 1) } };
}

/**
 * The Claude line under the AI planner. In Auto with a local model active, a missing Claude key is only
 * optional: the local model plans described vibes (presets then use the built-in planner).
 */
export function claudeSentence(claude, status) {
  if (claude) return 'Claude is connected: describe any vibe in your own words and it plans the journey.';
  if (status?.provider === 'auto' && status.active === 'local') {
    return 'Claude API: not configured (optional). Described vibes use the local model; preset moods use the built-in planner.';
  }
  return 'Claude is not configured (set ANTHROPIC_API_KEY or run `ant auth login`, then restart). SONARA uses its built-in mood parser instead.';
}

/** One line about what plans a described vibe right now. */
export function aiSummary(status) {
  if (!status) return '';
  const sel = status.local?.selected;
  if (status.active === 'local' && sel) {
    // Auto only sends described vibes to the local model; presets never wait for it.
    const what = status.provider === 'auto' ? 'Now planning described vibes' : 'Now planning';
    if (/[-:]cloud$/i.test(sel.model)) return `${what} with Ollama cloud (${sel.model}): the vibe text is sent to ollama.com.`;
    return `${what} with ${BACKEND_LABELS[sel.backend]} (${sel.model}), free on this computer.`;
  }
  if (status.active === 'claude') return 'Now planning with Claude (API key).';
  if (status.provider === 'builtin') return 'Using the built-in planner (no AI).';
  if (status.provider === 'local') return 'No local model is running: the built-in planner is used until one is.';
  if (status.provider === 'claude') return 'Claude is not configured: the built-in planner is used.';
  return 'No AI found: the built-in planner is used. Start a local model (free) to plan from your own words.';
}

/** Result of POST /api/ai/test as a sentence. */
export function testSentence(r) {
  if (!r) return 'Test failed.';
  const secs = `${((Number(r.ms) || 0) / 1000).toFixed(1)} s`;
  if (r.ok && r.spec) {
    const who = r.provider === 'local' ? (r.model || 'the local model') : r.provider === 'claude' ? 'Claude' : r.provider;
    return `Planned \u201c${r.spec.label}\u201d in ${secs} with ${who}.`;
  }
  return `Test failed: ${r.error || 'no plan came back'}`;
}

// ---- one-click Ollama (docs/FREE-AI.md 2.6)

export const OLLAMA_DOWNLOAD_URL = 'https://ollama.com/download';
const PULL_POLL_MS = 700;

/**
 * Host-only client for the /api/ai/ollama routes, authenticated with the host token from /api/host-token
 * (`hostInfo` is the panel's existing service). A 401 re-reads the token once (it rotates on restart).
 */
export function createOllamaClient(hostInfo, fetchImpl = (...a) => globalThis.fetch(...a)) {
  let token = null;
  async function call(method, path, body, retry = true) {
    if (!token) token = (await hostInfo())?.token;
    const headers = { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetchImpl(path, { method, cache: 'no-store', headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    if (res.status === 401 && retry) { token = null; return call(method, path, body, false); }
    let json = null;
    try { json = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) throw new Error(json?.error || `${path} answered ${res.status}`);
    return json;
  }
  return {
    info: (refresh) => call('GET', refresh ? '/api/ai/ollama?refresh=1' : '/api/ai/ollama'),
    start: () => call('POST', '/api/ai/ollama/start', {}),
    pull: (model) => call('POST', '/api/ai/ollama/pull', model ? { model } : {}),
    pullState: () => call('GET', '/api/ai/ollama/pull'),
    cancelPull: () => call('POST', '/api/ai/ollama/pull/cancel', {}),
  };
}

/**
 * What the Ollama helper box shows for GET /api/ai/ollama `info`.
 * → { mode: 'hidden'|'install'|'start'|'starting'|'download'|'pulling', text }
 */
export function ollamaSetupView(info) {
  if (!info || typeof info !== 'object') return { mode: 'hidden', text: '' };
  if (info.pull?.state === 'running') {
    return { mode: 'pulling', text: `Downloading ${info.pull.model || 'the model'}. You can keep using SONARA; closing Settings does not stop it.` };
  }
  if (!info.running && info.probeError) return { mode: 'hidden', text: '' };
  if (!info.installed) {
    return { mode: 'install', text: 'Free AI on this computer: install Ollama once, then SONARA can start it and download a model for you.' };
  }
  if (!info.running) {
    if (info.starting) return { mode: 'starting', text: 'Starting Ollama…' };
    const why = info.startError ? ` Last try: ${info.startError}.` : '';
    return { mode: 'start', text: `Ollama is installed but not running. Start it here (it only listens on this computer).${why}` };
  }
  if (!info.hasModel) {
    const rec = info.recommended;
    const what = rec ? `${rec.label || rec.name} (${rec.name}, ${rec.size} download)` : 'a small model';
    return { mode: 'download', text: `Ollama is running but has no chat model yet. Recommended: ${what}, small and good at following the plan format. It is only downloaded when you press the button.` };
  }
  return { mode: 'hidden', text: '' };
}

/** 'Download recommended model (qwen2.5:3b, 1.9 GB)'. */
export function downloadLabel(rec) {
  return rec?.name ? `Download recommended model (${rec.name}, ${rec.size})` : 'Download recommended model';
}

/** 1234567890 -> '1.2 GB'. */
export function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 MB';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(n / 1e6))} MB`;
}

/** The progress / result line under the download buttons. */
export function pullSentence(pull) {
  if (!pull || pull.state === 'idle' || !pull.state) return '';
  const model = pull.model || 'the model';
  switch (pull.state) {
    case 'running': {
      if (pull.status === 'selecting model') return `${model} is downloaded. Selecting it…`;
      if (Number.isFinite(pull.percent) && pull.total > 0) {
        return `Downloading ${model}: ${pull.percent.toFixed(1)}% (${formatBytes(pull.completed)} of ${formatBytes(pull.total)})`;
      }
      return `Downloading ${model}: ${pull.status || 'starting'}…`;
    }
    case 'done': return `${model} is downloaded and selected.`;
    case 'cancelled': return 'Download cancelled. Press Download again to resume where it stopped.';
    case 'error': return `Download failed: ${pull.error || 'unknown error'}`;
    default: return '';
  }
}

function block(title, ...children) {
  return h('section.settings-block', {}, h('h3.section-title', {}, title), ...children);
}

/** "123456" -> "123 456" for reading aloud / typing on a phone. */
function formatCode(c) {
  const s = String(c ?? '');
  return /^\d{6}$/.test(s) ? `${s.slice(0, 3)} ${s.slice(3)}` : (s || '······');
}
