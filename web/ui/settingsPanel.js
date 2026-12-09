// Settings dialog: music folder, library/analysis progress, AI planner (local model / Claude / built-in), phone pairing.
// Text comes from web/i18n (settings.*, ai.*, phone.*). The site quotes the English labels "Audio output" and
// "Show device names", the AI block has "Set up free AI" and, under Advanced, the Ollama box with "Start Ollama",
// "Download recommended model" and "Cancel download": keep them in step when renaming (test/site-links.test.js,
// test/web-ollama-setup.test.js).

import { h, prefersReducedMotion, setFlag, setText, toast } from './dom.js';
import { analysisStatus } from './format.js';
import { createOpenvinoAiSetup, createOpenvinoClient, deviceLabel as ovDeviceLabel, ovBackendLine } from './openvinoAiSetup.js';
import { createPairQr } from './pairQr.js';
import { L, getLanguage, lm, onLanguageChange, t } from '../i18n/index.js';

/**
 * createSettingsPanel({ services }) where services (implemented in app.js against the real server) =
 *  { health() -> /api/health, hostInfo() -> { pairingCode, lanUrls }, setMusicDir(path), regeneratePairing() -> { pairingCode }?,
 *    forgetPhones(), libraryProgress() -> { total, analysed },
 *    output: the output device manager (web/output.js) or null, setOutput(deviceId) -> Promise<{ ok, error? }>,
 *    aiStatus(refresh) -> GET /api/ai, setAiSettings(patch) -> POST /api/ai/settings, testAi(text) -> POST /api/ai/test,
 *    aiGpu()? -> GET /api/ai/gpu ("Check again" for the graphics card warning; falls back to aiStatus(true)),
 *    ollama? -> { info, start, pull, pullState, cancelPull } (optional; defaults to createOllamaClient(hostInfo)),
 *    openvino? -> createOpenvinoClient(hostInfo) shape (optional; the "Run the free AI on this laptop’s graphics" box,
 *    web/ui/openvinoAiSetup.js) }
 */
export function createSettingsPanel({ services, languageSwitch = null, appearanceSwitch = null, performanceSwitch = null, updateSection = null }) {
  const output = services.output || null;
  const outputSelect = h('select.select-input', { id: 'output-device', onchange: () => chooseOutput(outputSelect.value) });
  const namesBtn = h('button.btn-ghost.small', { type: 'button', onclick: showNames, hidden: true }, L('settings.showNames'));
  const outputLine = h('p.hint', { id: 'output-hint' });
  const outputNotice = h('p.setup-ad', { role: 'status', hidden: true });
  const folderInput = h('input.text-input', { id: 'music-dir', type: 'text', spellcheck: false, autocomplete: 'off', placeholder: L('settings.folderPlaceholder') });
  const folderBtn = h('button.btn-secondary', { type: 'submit' }, L('settings.useFolder'));
  const folderForm = h('form.inline-form', { onsubmit: saveFolder }, folderInput, folderBtn);

  const libraryLine = h('p.setting-value');
  const analysisBar = h('div.progress-fill');
  const analysisProgress = h('div.progress.thin', { role: 'progressbar', 'aria-label': L('settings.analysisProgress'), 'aria-valuemin': 0, 'aria-valuemax': 100 }, analysisBar);
  const claudeLine = h('p.setting-value');
  const youtubeLine = h('p.setting-value');

  // ---- AI planner (docs/FREE-AI.md 2.4)
  const providerSelect = h('select.select-input', { id: 'ai-provider', onchange: () => saveAi({ provider: providerSelect.value }, 'provider') },
    ...PROVIDER_OPTIONS.map(([value]) => h('option', { value }, L(`ai.provider.${value}`))));
  const activeLine = h('p.setting-value.ai-active', { 'aria-live': 'polite' });
  const ollamaLine = h('p.setting-value.ai-backend');
  const lmstudioLine = h('p.setting-value.ai-backend');
  const modelSelect = h('select.select-input', { id: 'ai-model', onchange: () => saveAi(parseModelValue(modelSelect.value), 'model') });
  const refreshAiBtn = h('button.btn-secondary.small', { type: 'button', onclick: () => refreshAi(true) }, L('settings.refresh'));
  const testAiBtn = h('button.btn-secondary.small', { type: 'button', onclick: testAi }, L('settings.test'));
  const testLine = h('p.hint.ai-test', { role: 'status', 'aria-live': 'polite' });
  const localHelp = h('div.setup-ad.ai-help', { hidden: true },
    h('p', {}, L('ai.lmstudioHelp1'), h('code', {}, 'ollama pull qwen3:8b'), L('ai.lmstudioHelp2')));

  // One-click free AI (docs/FREE-AI.md 2.6): Start Ollama / Download recommended model, each only on a click.
  const ollamaApi = services.ollama || (services.hostInfo ? createOllamaClient(services.hostInfo) : null);
  const ollamaText = h('p', {});
  const installSteps = h('ol.steps', { hidden: true },
    h('li', {}, L('ai.install1a'), h('a', { href: OLLAMA_DOWNLOAD_URL, target: '_blank', rel: 'noopener noreferrer' }, 'ollama.com/download'),
      L('ai.install1b')),
    h('li', {}, L('ai.install2')),
    h('li', {}, L('ai.install3')));
  const startOllamaBtn = h('button.btn-secondary.small', { type: 'button', onclick: startOllama, hidden: true }, t('ai.startOllama'));
  const downloadBtn = h('button.btn-secondary.small', { type: 'button', onclick: downloadModel, hidden: true }, t('ai.download'));
  const cancelPullBtn = h('button.btn-secondary.small', { type: 'button', onclick: cancelDownload, hidden: true }, L('ai.cancelDownload'));
  const pullBar = h('div.progress-fill');
  const pullProgress = h('div.progress.thin', { role: 'progressbar', 'aria-label': L('ai.modelDownload'), 'aria-valuemin': 0, 'aria-valuemax': 100, hidden: true }, pullBar);
  const pullLine = h('p.hint', { role: 'status', 'aria-live': 'polite' });
  const ollamaBox = h('div.setup-ad.ai-ollama', { hidden: true },
    ollamaText, installSteps, h('div.button-row', {}, startOllamaBtn, downloadBtn, cancelPullBtn), pullProgress, pullLine);
  // "Set up free AI" (docs/FREE-AI.md 2.7): the one button most people need; the controls above stay under Advanced.
  const freeAi = createFreeAiSetup({ api: ollamaApi, onDone: freeAiDone });
  // "Run the free AI on this laptop's graphics" (docs/FREE-AI.md 2.8): only shown when the server found Intel graphics
  // or an NPU.
  const ovApi = services.openvino || (services.hostInfo ? createOpenvinoClient(services.hostInfo) : null);
  const ovAi = createOpenvinoAiSetup({ api: ovApi, onDone: freeAiDone });
  let ollamaInfo = null;
  let pullTimer = null;
  let awaitingTest = null; // model whose finished download should be tested (downloads started from this page)

  const ollamaDot = h('span.dot', { 'aria-hidden': 'true' });
  const lmstudioDot = h('span.dot', { 'aria-hidden': 'true' });
  const ovDot = h('span.dot', { 'aria-hidden': 'true' });
  const ovLine = h('p.setting-value.ai-backend');
  const ovRow = h('li.ai-backend-row', { hidden: true }, ovDot, ovLine);
  const localBox = h('div.ai-local', {},
    h('p.hint.ai-local-title', {}, L('ai.localTitle')),
    h('ul.ai-backends', {},
      h('li.ai-backend-row', {}, ollamaDot, ollamaLine),
      h('li.ai-backend-row', {}, lmstudioDot, lmstudioLine),
      ovRow),
    h('label.label', { for: 'ai-model' }, L('ai.model')),
    h('div.inline-form', {}, modelSelect, refreshAiBtn, testAiBtn),
    testLine, ollamaBox, localHelp);
  const advanced = h('details.ai-advanced', {}, h('summary', {}, L('ai.free.advanced')), localBox);
  // Ollama on the processor although this computer has an NVIDIA card (server/ollama-gpu.js): say why and what to do.
  const gpuText = h('p', {});
  const gpuCheckBtn = h('button.btn-secondary.small', { type: 'button', onclick: checkGpu }, L('ai.gpu.checkAgain'));
  const gpuRestartBtn = h('button.btn-primary.small', { type: 'button', onclick: restartOllamaForGpu }, L('ai.gpu.restart'));
  const gpuBox = h('div.setup-ad.ai-gpu-warning', { role: 'status', hidden: true }, gpuText, h('div.button-row', {}, gpuRestartBtn, gpuCheckBtn));
  let aiInfo = null;

  const code = h('p.pair-code', { 'aria-live': 'polite' }, '······');
  const lanLine = h('p.hint.pair-lan');
  const qr = createPairQr(); // the pairing QR (docs/QR-LINKING.md); the typed address + code stay below it
  const regenBtn = h('button.btn-secondary.small', { type: 'button', onclick: regenerate }, L('phone.newCode'));
  const forgetBtn = h('button.btn-danger.small', { type: 'button', onclick: forget }, L('phone.forget'));

  // Library: one status line, a percent readout and a thin bar (a meter, not an input underline).
  const libraryPct = h('span.settings-lib-pct');
  const libraryPanel = h('div.panel.settings-lib', {},
    h('div.settings-lib-line', {}, libraryLine, libraryPct), analysisProgress);

  // Links to the two other places that hold settings (the Sound panel and Remix Studio). They close this dialog first.
  const soundBtn = h('button.btn-secondary.small', { type: 'button', onclick: () => goElsewhere('sound') }, L('settings.openSound'));
  const remixBtn = h('button.btn-secondary.small', { type: 'button', onclick: () => goElsewhere('remix') }, L('settings.openRemix'));

  // Hidden (with its nav entry) while Remix Studio is switched off in the config (the /api/remix routes answer 404).
  const remixSection = section('remix', L('settings.sec.remix'), null,
    h('div.settings-link', {}, h('p.hint', {}, L('settings.remixHint')), remixBtn));
  const plannerDot = h('span.dot', { 'aria-hidden': 'true' });
  const closeBtn = h('button.btn-icon', { type: 'button', 'aria-label': L('settings.close'), onclick: () => el.close() }, '\u00d7');
  const nav = h('ul.settings-nav-list');
  const body = h('div.settings-body', {},
    section('library', L('settings.sec.library'), L('settings.sec.libraryHint'),
      field(L('settings.musicFolder'), 'music-dir', folderForm, L('settings.musicFolderHint')),
      field(L('settings.library'), null, libraryPanel)),
    section('ai', L('settings.sec.ai'), L('settings.aiHint'),
      field(L('settings.ai'), 'ai-provider', providerSelect),
      h('p.ai-status', {}, plannerDot, activeLine),
      gpuBox,
      ollamaApi ? freeAi.el : null,
      ovApi ? ovAi.el : null,
      advanced,
      h('ul.settings-facts', {}, h('li', {}, claudeLine), h('li', {}, youtubeLine)),
      h('div.settings-sub', {},
        h('h4.settings-sub-title', {}, L('settings.claudeApp')),
        h('p.hint', {}, L('settings.claudeApp1'), h('code', {}, 'npm run mcp'), L('settings.claudeApp2')))),
    section('audio', L('settings.output'), L('settings.outputHint'),
      h('label.visually-hidden', { for: 'output-device' }, L('settings.output')),
      h('div.inline-form', {}, outputSelect, namesBtn), outputNotice, outputLine,
      h('div.settings-link', {}, h('p.hint', {}, L('settings.soundHint')), soundBtn)),
    section('phone', L('settings.phone'), null,
      h('div.pair', {},
        h('div.pair-card', {},
          qr.el,
          h('span.label', {}, L('phone.code')), code,
          h('div.button-row', {}, regenBtn, forgetBtn)),
        h('div.pair-how', {},
          h('ol.steps', {},
            h('li', {}, L('phone.step1')),
            h('li', {}, L('phone.step2')),
            h('li', {}, L('phone.step3'))),
          lanLine))),
    remixSection,
    languageSwitch ? section('language', L('lang.title'), L('lang.hint'), languageSwitch) : null,
    appearanceSwitch ? section('appearance', L('glass.title'), L('glass.hint'), appearanceSwitch) : null,
    performanceSwitch ? section('performance', L('perf.title'), L('perf.hint'), performanceSwitch) : null,
    updateSection ? section('updates', L('update.title'), L('update.hint'), updateSection) : null); // web/ui/updatePanel.js
  const navBox = h('nav.settings-nav', { 'aria-label': L('settings.nav') }, nav);
  // Phone: the entries scroll sideways in one row. A fade marks the side with more entries, and only that side, so the
  // last entry is never left faded once the row reaches its end (.more-start / .more-end, settings.css).
  function markNavEdges() {
    const max = (navBox.scrollWidth || 0) - (navBox.clientWidth || 0);
    const x = navBox.scrollLeft || 0;
    navBox.classList?.toggle?.('more-start', max > 2 && x > 2);
    navBox.classList?.toggle?.('more-end', max > 2 && x < max - 2);
  }
  navBox.addEventListener('scroll', markNavEdges, { passive: true });
  const head = h('header.drawer-head.settings-head', {}, h('h2#settings-title', {}, L('settings.title')), closeBtn);
  const el = h('dialog.settings', { 'aria-labelledby': 'settings-title' },
    head,
    h('div.settings-layout', {},
      navBox,
      body));

  el.addEventListener('click', (e) => { if (e.target === el) el.close(); }); // click on the backdrop closes
  // Phone: the sheet's header (with its grabber) drags the sheet down; let go far or fast enough and it closes,
  // otherwise it springs back. Uses `translate`, which stacks on the open animation's transform.
  let drag = null;
  const sheetMode = () => globalThis.matchMedia?.('(max-width: 760px)')?.matches === true;
  head.addEventListener('pointerdown', (e) => {
    if (!sheetMode() || e.button > 0 || e.target?.closest?.('button')) return;
    drag = { id: e.pointerId, y0: e.clientY, t0: e.timeStamp, dy: 0 };
    try { head.setPointerCapture?.(e.pointerId); } catch { /* not an active pointer */ }
    el.style.transition = 'none';
  });
  head.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag.dy = Math.max(0, e.clientY - drag.y0);
    el.style.translate = `0 ${drag.dy}px`;
  });
  const endDrag = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { dy, t0 } = drag;
    drag = null;
    const fast = dy > 24 && dy / Math.max(1, e.timeStamp - t0) > 0.6; // a flick: px per ms
    el.style.transition = '';
    el.style.translate = '';
    if (e.type === 'pointerup' && (dy > 120 || fast)) el.close();
  };
  head.addEventListener('pointerup', endDrag);
  head.addEventListener('pointercancel', endDrag);
  let poll = null;
  el.addEventListener('close', () => { clearInterval(poll); poll = null; stopPullPolling(); freeAi.stop(); ovAi.stop(); });
  // Language switch while the dialog is open: re-render the lines built from state.
  let lastHealth = null;
  let lastHost = null;
  onLanguageChange(() => {
    renderNav();
    renderLibrary();
    renderOutput();
    renderAi();
    renderOllama();
    if (lastHealth) renderHealth(lastHealth);
    renderLan(lastHost);
  });

  /** Remix Studio is on unless app.js says otherwise (services.remixAvailable) or its tab is hidden. */
  function remixAvailable() {
    if (typeof services.remixAvailable === 'function') return services.remixAvailable() !== false;
    return !globalThis.document?.getElementById?.('tab-remix')?.hidden;
  }

  async function open() {
    remixSection.hidden = !remixAvailable();
    if (!el.open) el.showModal();
    renderNav(); // sections added later (the welcome guide block) get their entry too
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(markNavEdges);
    await refresh();
    clearInterval(poll);
    poll = setInterval(renderLibrary, 2000);
  }

  // ---- section navigation: one entry per section of the body (built from the headings, so blocks other modules
  // append, like the welcome guide, are listed too). Clicking scrolls the section to the top and moves focus to it.
  let navSig = '';
  let navItems = [];
  function renderNav() {
    const sections = [...body.children].filter((c) => c.localName === 'section' && !c.hidden);
    sections.forEach((sec, i) => {
      if (!sec.id) sec.id = `settings-sec-${i + 1}`;
      const head = sec.querySelector('h3');
      if (head && !head.hasAttribute('tabindex')) head.setAttribute('tabindex', '-1');
      if (head && !head.id) head.id = `${sec.id}-title`;
      if (head && !sec.hasAttribute('aria-labelledby')) sec.setAttribute('aria-labelledby', head.id);
    });
    const entries = sections.map((sec) => ({ id: sec.id, label: sec.querySelector('h3')?.textContent || '' }));
    const sig = entries.map((e) => `${e.id}\u0000${e.label}`).join('\u0001');
    if (sig === navSig) return;
    navSig = sig;
    navItems = entries.map((e) => {
      const a = h('a.settings-nav-item', { href: `#${e.id}`, dataset: { target: e.id }, onclick: (ev) => { ev.preventDefault(); goTo(e.id); } }, e.label);
      return a;
    });
    nav.replaceChildren(...navItems.map((a) => h('li', {}, a)));
    markNav(entries[0]?.id);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(markNavEdges);
  }

  // A clicked entry stays current while its smooth scroll runs: the scroll spy would otherwise pick whatever the body
  // stops on (a short last section can never reach the top, so its neighbour below would light up instead).
  let pinned = null;
  let pinTimer = null;
  function pin(id, ms) {
    pinned = id;
    clearTimeout(pinTimer);
    pinTimer = setTimeout(() => { pinned = null; }, ms);
    pinTimer?.unref?.();
  }
  body.addEventListener('scrollend', () => { if (pinned) pin(pinned, 0); });

  function goTo(id) {
    const sec = body.querySelector(`#${id}`);
    if (!sec) return;
    const smooth = !prefersReducedMotion();
    pin(id, 700);
    if (typeof sec.scrollIntoView === 'function') sec.scrollIntoView({ block: 'start', behavior: smooth ? 'smooth' : 'auto' });
    sec.querySelector('h3')?.focus?.({ preventScroll: true });
    markNav(id);
  }

  function markNav(id) {
    for (const a of navItems) {
      const on = a.dataset.target === id;
      if ((a.getAttribute('aria-current') === 'true') !== on) {
        if (on) a.setAttribute('aria-current', 'true');
        else a.removeAttribute('aria-current');
      }
    }
  }

  // Scroll spy: the last section whose top passed the top of the body is current. One read per frame at most.
  let spyQueued = false;
  body.addEventListener('scroll', () => {
    if (pinned) { pin(pinned, 160); return; } // still gliding to a clicked section: keep its entry lit
    if (spyQueued || typeof requestAnimationFrame !== 'function') return;
    spyQueued = true;
    requestAnimationFrame(() => {
      spyQueued = false;
      const top = body.scrollTop + 32;
      const atEnd = body.scrollTop + body.clientHeight >= body.scrollHeight - 4;
      const sections = [...body.children].filter((c) => c.localName === 'section');
      let current = sections[0];
      for (const sec of sections) if (sec.offsetTop <= top) current = sec; // .settings-body is position: relative
      if (atEnd) current = sections[sections.length - 1];
      if (current) markNav(current.id);
    });
  }, { passive: true });

  /** Opens the Sound panel or Remix Studio: app.js may pass services.openSound/openRemix; else the page's own buttons. */
  function goElsewhere(where) {
    el.close();
    const fn = where === 'sound' ? services.openSound : services.openRemix;
    if (typeof fn === 'function') { fn(); return; }
    if (where === 'sound') {
      // Opening the drawer moves focus into it (role=dialog, aria-modal): do not pull focus back to the opener.
      document.querySelector('[aria-controls="sound-drawer"]')?.click?.();
      return;
    }
    const tab = document.getElementById('tab-remix');
    if (!tab || tab.hidden || !remixAvailable()) return;
    tab.click?.();
    tab.focus?.();
  }

  // ---- audio output
  output?.subscribe?.(() => renderOutput());

  function renderOutput() {
    if (!output) {
      outputSelect.disabled = true;
      setText(outputLine, t('settings.outputUnavailable'));
      return;
    }
    const supported = output.supported();
    const list = output.devices || [output.current];
    const cur = output.current;
    const options = list.some((d) => d.deviceId === cur.deviceId) ? list : [...list, cur];
    const sig = `${getLanguage()}\u0001${options.map((d) => `${d.deviceId}\u0000${d.label}`).join('\u0001')}`;
    if (outputSelect.dataset.sig !== sig) {
      outputSelect.replaceChildren(...options.map((d) => h('option', { value: d.deviceId }, deviceLabel(d))));
      outputSelect.dataset.sig = sig;
    }
    if (outputSelect.value !== cur.deviceId) outputSelect.value = cur.deviceId;
    outputSelect.disabled = !supported;
    namesBtn.hidden = !supported || output.labelsKnown;
    outputNotice.hidden = !output.notice;
    setText(outputNotice, lm(output.notice || ''));
    setText(outputLine, !supported ? t('settings.outputUnsupported') : t('settings.outputRemembered'));
  }

  async function chooseOutput(deviceId) {
    outputSelect.disabled = true;
    try {
      const r = await services.setOutput(deviceId);
      if (r && r.ok === false) toast(r.error, { error: true });
      else toast(t('settings.playingOn', { device: deviceLabel(output.current) }));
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
    if (health.status === 'fulfilled') { lastHealth = health.value; renderHealth(health.value); }
    else setText(claudeLine, t('settings.serverUnreachable'));
    if (host.status === 'fulfilled') setText(code, formatCode(host.value.pairingCode));
    lastHost = host.status === 'fulfilled' ? host.value : null;
    renderLan(lastHost);
    qr.update({ lanUrls: lastHost?.lanUrls ?? [], code: lastHost?.pairingCode });
  }

  function renderHealth(health) {
    if (document.activeElement !== folderInput) folderInput.value = health.musicDir || '';
    renderClaude(health.claude);
    setText(youtubeLine, health.youtubeApi ? t('settings.youtubeApi') : t('settings.youtubeWeb'));
  }

  function renderClaude(claude) {
    const provider = aiInfo?.settings?.provider ?? 'auto';
    claudeLine.hidden = provider === 'local' || provider === 'builtin';
    setText(claudeLine, claudeSentence(claude, aiInfo?.status));
  }

  async function refreshAi(force) {
    if (!services.aiStatus) { providerSelect.disabled = true; localBox.hidden = true; advanced.hidden = true; return; }
    if (!force) freeAi.attach(); // re-attach to a setup that runs on the server (page reloaded, Settings reopened)
    if (ovApi) ovAi.refresh(force).catch(() => {});
    refreshAiBtn.disabled = true;
    try {
      aiInfo = await services.aiStatus(force);
      renderAi();
      if (force) toast(aiSummary(aiInfo.status));
    } catch (err) {
      setText(activeLine, t('ai.statusFailed', { error: lm(err.message) }));
    } finally { refreshAiBtn.disabled = false; }
    await refreshOllama(false);
  }

  /** A setup this page followed has ended: show the new AI status and the Test result it ran. */
  async function freeAiDone(job) {
    if (job.state === 'done') toast(t('ai.free.ready'));
    if (job.test) setText(testLine, job.test.ok ? testSentence({ ok: true, provider: 'local', model: job.test.model, ms: job.test.ms, spec: { label: job.test.label || '' } }) : '');
    await refreshAi(false);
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
    freeAi.setExtension(ollamaInfo);
    const provider = aiInfo?.settings?.provider ?? 'auto';
    const view = ollamaSetupView(ollamaInfo);
    ollamaBox.hidden = view.mode === 'hidden' || (provider !== 'auto' && provider !== 'local');
    setText(ollamaText, view.text);
    installSteps.hidden = view.mode !== 'install';
    startOllamaBtn.hidden = view.mode !== 'start' && view.mode !== 'starting';
    startOllamaBtn.disabled = view.mode === 'starting';
    setText(startOllamaBtn, view.mode === 'starting' ? t('ai.startingOllama') : t('ai.startOllama'));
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
    setText(startOllamaBtn, t('ai.startingOllama'));
    try {
      const r = await ollamaApi.start();
      if (r?.ok) toast(r.already ? t('ai.ollamaAlready') : t('ai.ollamaRunning'));
      else toast(t('ai.ollamaStartFailed', { error: r?.error ? lm(r.error) : t('common.unknownError') }), { error: true });
      if (r?.info) ollamaInfo = r.info;
    } catch (err) {
      toast(t('ai.ollamaStartFailed', { error: lm(err.message) }), { error: true });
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
      toast(t('ai.downloadStartFailed', { error: lm(err.message) }), { error: true });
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
      toast(t('ai.downloadCancelFailed', { error: lm(err.message) }), { error: true });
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
      toast(t('ai.modelReady', { model: pull.model }));
      const model = awaitingTest;
      awaitingTest = null;
      await refreshAi(false); // the server already selected the model
      if (model) await testAi();
    } else if (pull.state === 'error') {
      awaitingTest = null;
      toast(t('ai.downloadFailed', { error: lm(pull.error) }), { error: true });
    }
  }

  function renderAi() {
    if (!aiInfo) return;
    const { settings, status } = aiInfo;
    if (document.activeElement !== providerSelect) providerSelect.value = settings.provider;
    setText(activeLine, aiSummary(status));
    const showLocal = settings.provider === 'auto' || settings.provider === 'local';
    localBox.hidden = !showLocal;
    advanced.hidden = !showLocal;
    setText(ollamaLine, backendLine('Ollama', status.local.ollama));
    setText(lmstudioLine, backendLine('LM Studio', status.local.lmstudio));
    setTone(ollamaDot, backendTone(status.local.ollama));
    setTone(lmstudioDot, backendTone(status.local.lmstudio));
    ovRow.hidden = !status.local.openvino || status.local.openvino.error === 'no device';
    if (status.local.openvino) {
      setText(ovLine, ovBackendLine(status.local.openvino));
      setTone(ovDot, status.local.openvino.running ? 'ok' : '');
    }
    setTone(plannerDot, plannerTone(status));
    const options = modelOptions(status.local, settings.local);
    const sig = `${getLanguage()}\u0001${options.map((o) => `${o.value}\u0000${o.label}`).join('\u0001')}`;
    if (modelSelect.dataset.sig !== sig) {
      modelSelect.replaceChildren(...options.map((o) => h('option', { value: o.value }, o.label)));
      modelSelect.dataset.sig = sig;
    }
    if (document.activeElement !== modelSelect) modelSelect.value = modelValue(settings.local, status.local);
    localHelp.hidden = Boolean(status.local.ollama.running || status.local.lmstudio.running);
    if (!localHelp.hidden && status.local.ollama.error === 'forbidden (403)') localHelp.hidden = true;
    renderClaude(status.claude);
    renderGpu();
    renderOllama();
    freeAi.setReady(freeAiReady(status.active, status.local.selected));
    ovAi.setReady(status.active === 'local' && status.local.selected?.backend === 'openvino');
  }

  function renderGpu() {
    const text = gpuWarningText(aiInfo?.gpu);
    gpuBox.hidden = !text;
    setText(gpuText, text || '');
    gpuRestartBtn.hidden = typeof services.restartOllama !== 'function' || aiInfo?.gpu?.power === 'battery';
  }

  /** "Restart Ollama": quit and start it, so it looks for the graphics card again; then check once more. */
  async function restartOllamaForGpu() {
    if (typeof services.restartOllama !== 'function') return;
    gpuRestartBtn.disabled = true;
    setText(gpuRestartBtn, t('ai.gpu.restarting'));
    try {
      const r = await services.restartOllama();
      if (r?.ok) toast(t('ai.gpu.restarted'));
      else toast(t('ai.ollamaStartFailed', { error: r?.error ? lm(r.error) : t('common.unknownError') }), { error: true });
    } catch (err) {
      toast(t('ai.ollamaStartFailed', { error: lm(err.message) }), { error: true });
    } finally {
      gpuRestartBtn.disabled = false;
      setText(gpuRestartBtn, t('ai.gpu.restart'));
    }
  }

  /** "Check again": asks Ollama once more where the model runs (after the user restarted Ollama). */
  async function checkGpu() {
    gpuCheckBtn.disabled = true;
    try {
      const gpu = services.aiGpu ? (await services.aiGpu()).gpu : (await services.aiStatus(true)).gpu;
      aiInfo = { ...aiInfo, gpu: gpu ?? null };
      renderGpu();
      toast(gpuCheckToast(gpu));
    } catch (err) {
      toast(t('ai.statusFailed', { error: lm(err.message) }), { error: true });
    } finally { gpuCheckBtn.disabled = false; }
  }

  async function saveAi(patch, what) {
    if (!services.setAiSettings) return;
    providerSelect.disabled = true;
    modelSelect.disabled = true;
    try {
      const next = await services.setAiSettings(patch);
      aiInfo = { ...aiInfo, ...next };
      renderAi();
      toast(what === 'provider' ? t('ai.plannerSet', { planner: providerLabel(next.settings.provider) }) : t('ai.modelSaved'));
    } catch (err) {
      toast(t('ai.saveFailed', { error: lm(err.message) }), { error: true });
      renderAi();
    } finally { providerSelect.disabled = false; modelSelect.disabled = false; }
  }

  async function testAi() {
    testAiBtn.disabled = true;
    setText(testLine, t('ai.testing'));
    try {
      const result = await services.testAi();
      setText(testLine, testSentence(result));
      if (aiInfo) { aiInfo = await services.aiStatus(false).catch(() => aiInfo); renderAi(); }
    } catch (err) {
      setText(testLine, t('ai.testFailedError', { error: lm(err.message) }));
    } finally { testAiBtn.disabled = false; }
  }

  /** `info` is the /api/host-token answer, which lists the server's LAN URLs. */
  function renderLan(info) {
    const urls = Array.isArray(info?.lanUrls) ? info.lanUrls : [];
    const port = location.port || (location.protocol === 'https:' ? '443' : '80');
    setText(lanLine, urls.length
      ? t('phone.address', { urls: urls.join(t('phone.or')) })
      : t('phone.addressUnknownLan', { port }));
  }

  function renderLibrary() {
    const { total, analysed } = services.libraryProgress();
    setText(libraryLine, total ? t('settings.libraryLine', { count: total, status: analysisStatus(analysed, total) }) : analysisStatus(0, 0));
    const pct = total ? Math.round((analysed / total) * 100) : 0;
    setText(libraryPct, total ? `${pct}%` : '');
    analysisBar.style.transform = `scaleX(${pct / 100})`;
    analysisProgress.setAttribute('aria-valuenow', String(pct));
  }

  async function saveFolder(e) {
    e.preventDefault();
    const path = folderInput.value.trim();
    if (!path) { toast(t('settings.enterFolder'), { error: true }); return; }
    folderBtn.disabled = true;
    try {
      await services.setMusicDir(path);
      toast(t('settings.folderUpdated'));
      await refresh();
    } catch (err) {
      toast(t('settings.folderFailed', { error: lm(err.message) }), { error: true });
    } finally { folderBtn.disabled = false; }
  }

  async function regenerate() {
    try {
      const res = await services.regeneratePairing();
      const next = res?.pairingCode ?? (await services.hostInfo()).pairingCode;
      setText(code, formatCode(next));
      qr.setCode(next);
      toast(t('phone.codeReady'));
    } catch (err) { toast(t('phone.codeFailed', { error: lm(err.message) }), { error: true }); }
  }

  async function forget() {
    if (!confirm(t('phone.forgetConfirm'))) return;
    try {
      await services.forgetPhones();
      toast(t('phone.forgotten'));
    } catch (err) { toast(t('phone.forgetFailed', { error: lm(err.message) }), { error: true }); }
  }

  /** Shows a pairing code the server pushed (it rotates after failed attempts or when regenerated). */
  function setPairingCode(value) { if (value != null) { setText(code, formatCode(value)); qr.setCode(value); } }

  /** Opens the dialog at one section (e.g. 'updates' from the "new version" notice). */
  function openAt(key) {
    const done = open();
    goTo(`settings-sec-${key}`);
    return done;
  }

  return { el, open, openAt, refresh, setPairingCode };
}

// ---- pure helpers (tested in test/web-ui.test.js)

export const PROVIDER_OPTIONS = [
  ['auto', 'Auto (recommended)'],
  ['local', 'Local AI (free, on this PC)'],
  ['claude', 'Claude API (paid key)'],
  ['builtin', 'Built-in (no AI)'],
];
const BACKEND_LABELS = { ollama: 'Ollama', lmstudio: 'LM Studio', openvino: 'OpenVINO' };
const OV_MODEL_NAME = 'Qwen2.5 1.5B Instruct';

export function providerLabel(provider) {
  const [value] = PROVIDER_OPTIONS.find(([v]) => v === provider) || PROVIDER_OPTIONS[0];
  return t(`ai.provider.${value}`);
}

/** An output device's label; the system default is named in the UI language. */
function deviceLabel(d) {
  return !d?.deviceId && (!d?.label || d.label === 'System default') ? t('settings.systemDefault') : d.label || t('settings.outputDevice');
}

/** 'Ollama: running, 3 models' / 'LM Studio: not running' / 'Ollama: blocked …'. */
export function backendLine(name, s) {
  if (!s) return t('ai.backend.unknown', { name });
  if (s.running) {
    const n = Array.isArray(s.models) ? s.models.length : 0;
    return n ? t('ai.backend.running', { name, count: n }) : t('ai.backend.noModel', { name });
  }
  if (s.error === 'forbidden (403)') return t('ai.backend.forbidden', { name });
  if (s.error === 'timed out') return t('ai.backend.timeout', { name });
  if (s.error === 'unexpected reply') return t('ai.backend.unexpected', { name });
  return t('ai.backend.notRunning', { name });
}

const NOT_CHAT = /embed|embedding/i; // embedding models cannot plan (Ollama answers /api/chat with 400)

/** Model select options: Automatic + every detected chat model (value `backend|model`). */
export function modelOptions(local, saved = {}) {
  const out = [{ value: 'auto', label: t('ai.automatic') }];
  for (const backend of ['ollama', 'lmstudio']) {
    const s = local?.[backend];
    if (!s?.running) continue;
    for (const m of s.models || []) if (!NOT_CHAT.test(m.id)) out.push({ value: `${backend}|${m.id}`, label: `${m.label || m.id} \u00b7 ${BACKEND_LABELS[backend]}` });
  }
  // OpenVINO runs one model on the device its setup measured: choosing it means "use it" (backend openvino, no model).
  if (local?.openvino?.running) out.push({ value: 'openvino', label: t('ai.ov.option', { model: local.openvino.models?.[0]?.label || 'Qwen2.5', device: ovDeviceLabel(local.openvino.device) }) });
  const current = modelValue(saved, local);
  if (current !== 'auto' && !out.some((o) => o.value === current)) {
    const [backend, model] = current.split(/\|(.*)/s);
    out.push({ value: current, label: t('ai.notFound', { model, backend: BACKEND_LABELS[backend] || t('ai.local') }) });
  }
  return out;
}

/** The select value for saved settings `{ backend, model }`. */
export function modelValue(saved, local) {
  if (saved?.backend === 'openvino') return 'openvino';
  if (!saved?.model) return 'auto';
  let backend = saved.backend;
  if (backend !== 'ollama' && backend !== 'lmstudio') {
    backend = ['ollama', 'lmstudio'].find((b) => (local?.[b]?.models || []).some((m) => m.id === saved.model)) || 'ollama';
  }
  return `${backend}|${saved.model}`;
}

/** 'auto' -> automatic pick; 'ollama|qwen3:8b' -> that backend and model. -> settings patch */
export function parseModelValue(value) {
  if (value === 'openvino') return { local: { backend: 'openvino', model: null } };
  if (typeof value !== 'string' || value === 'auto' || !value.includes('|')) return { local: { backend: 'auto', model: null } };
  const i = value.indexOf('|');
  return { local: { backend: value.slice(0, i), model: value.slice(i + 1) } };
}

/**
 * The Claude line under the AI planner. In Auto with a local model active, a missing Claude key is only
 * optional: the local model plans described vibes (presets then use the built-in planner).
 */
export function claudeSentence(claude, status) {
  if (claude) return t('ai.claude.connected');
  if (status?.provider === 'auto' && status.active === 'local') return t('ai.claude.optional');
  return t('ai.claude.missing');
}

/** One line about what plans a described vibe right now. */
export function aiSummary(status) {
  if (!status) return '';
  const sel = status.local?.selected;
  if (status.active === 'local' && sel) {
    // Auto only sends described vibes to the local model; presets never wait for it.
    const auto = status.provider === 'auto';
    if (/[-:]cloud$/i.test(sel.model)) return t(auto ? 'ai.summary.cloudAuto' : 'ai.summary.cloud', { model: sel.model });
    if (sel.backend === 'openvino') return t(auto ? 'ai.ov.summaryAuto' : 'ai.ov.summary', { model: OV_MODEL_NAME, device: ovDeviceLabel(status.local?.openvino?.device) });
    return t(auto ? 'ai.summary.localAuto' : 'ai.summary.local', { backend: BACKEND_LABELS[sel.backend], model: sel.model });
  }
  if (status.active === 'claude') return t('ai.summary.claude');
  if (status.provider === 'builtin') return t('ai.summary.builtin');
  if (status.provider === 'local') return t('ai.summary.noLocal');
  if (status.provider === 'claude') return t('ai.summary.noClaude');
  return t('ai.summary.none');
}

/** The graphics card warning for a /api/ai `gpu` value ('cpu' | 'partial'), or null when there is nothing to say. */
export function gpuWarningText(gpu) {
  if (gpu?.warning === 'cpu' && gpu.power === 'battery') return t('ai.gpu.battery');
  if (gpu?.warning === 'cpu') return t('ai.gpu.cpu');
  if (gpu?.warning === 'partial' && gpu.contextLength > 32768) return t('ai.gpu.longContext', { context: gpu.contextLength });
  if (gpu?.warning === 'partial') return t('ai.gpu.partial');
  return null;
}

/**
 * The toast after "Check again" for a GET /api/ai/gpu `gpu` value: still slow, fixed, no model loaded yet (stale or
 * unknown: the check cannot confirm anything until a plan loads the model), or Ollama is not the planner in use.
 */
export function gpuCheckToast(gpu) {
  if (!gpu) return t('ai.gpu.notInUse');
  if (gpu.stale || gpu.placement === 'unknown') return t('ai.gpu.loadFirst');
  if (gpu.warning === 'cpu' || gpu.warning === 'partial') return t('ai.gpu.still');
  if (gpu.placement === 'gpu') return t('ai.gpu.nowGpu');
  return t('ai.gpu.noWarning');
}

/** Result of POST /api/ai/test as a sentence. */
export function testSentence(r) {
  if (!r) return t('ai.test.failed');
  const secs = t('common.seconds', { n: ((Number(r.ms) || 0) / 1000).toFixed(1) });
  if (r.ok && r.spec) {
    const who = r.provider === 'local' ? (r.model || t('ai.test.localModel')) : r.provider === 'claude' ? 'Claude' : r.provider;
    return t('ai.test.planned', { label: r.spec.label, secs, who });
  }
  return t('ai.testFailedError', { error: r.error ? lm(r.error) : t('ai.test.noPlan') });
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
    setup: () => call('POST', '/api/ai/setup', {}),
    setupState: () => call('GET', '/api/ai/setup'),
    cancelSetup: () => call('POST', '/api/ai/setup/cancel', {}),
  };
}

// ---- "Set up free AI": one button, one bar (docs/FREE-AI.md 2.7). The server owns the job; this only shows it.

const SETUP_POLL_MS = 700;
const SETUP_STAGES = ['check', 'download-ollama', 'verify', 'install', 'start', 'restart', 'download-model', 'select', 'test'];
const SETUP_ERRORS = ['download', 'port-busy', 'timeout', 'spawn', 'not-installed', 'bad-url', 'pull', 'select', 'test', 'restart'];

/** The plain-language line for the stage the job is in (with MB of GB while downloading). */
export function setupStageText(job) {
  if (!job || !SETUP_STAGES.includes(job.stage)) return t('ai.free.stage.check');
  const sized = job.total > 0 && Number.isFinite(job.completed);
  if (job.stage === 'download-ollama' && sized) return t('ai.free.stage.downloadOllamaSized', { done: formatBytes(job.completed), total: formatBytes(job.total) });
  if (job.stage === 'download-model' && sized) {
    return t('ai.free.stage.downloadModelSized', { model: job.model || t('ai.theModel'), done: formatBytes(job.completed), total: formatBytes(job.total) });
  }
  return t(`ai.free.stage.${job.stage}`, { model: job.model || t('ai.theModel') });
}

/**
 * What the "Set up free AI" box shows for a job (GET /api/ai/setup `setup`). `ready`: the AI status already says a
 * local model plans (then an idle job shows "ready" and no button). `extensionBlocked`: the running Ollama answers
 * the browser extension with 403 (GET /api/ai/ollama `extensionAccess`); then "ready" keeps the button, which
 * repairs it (Windows) — the extension's own hint sends people here. `platform`: the server's (for the wording).
 * → { busy, button: 'hidden'|'start'|'continue', disabled, percent|null, stage, showCancel, result, kind: ''|'ok'|'error'|'manual', manual }
 */
export function freeAiView(job, { ready = false, extensionBlocked = false, platform = null } = {}) {
  const view = { busy: false, button: 'start', disabled: false, percent: null, stage: '', showCancel: false, result: '', kind: '', manual: null };
  const state = job?.state || 'idle';
  const blockedText = () => (platform && platform !== 'win32' ? t('ai.free.extensionBlockedManual') : t('ai.free.extensionBlocked'));
  if (state === 'running') {
    return { ...view, busy: true, button: 'hidden', percent: Number.isFinite(job.percent) ? job.percent : 0, stage: setupStageText(job), showCancel: Boolean(job.cancellable) };
  }
  if (state === 'done') {
    const tr = job.test;
    const detail = tr?.ok && tr.label ? t('ai.free.readyDetail', { label: tr.label, secs: t('common.seconds', { n: (tr.ms / 1000).toFixed(1) }), model: tr.model || job.model }) : '';
    const result = detail ? `${t('ai.free.ready')} ${detail}` : t('ai.free.ready');
    // The page's newer look at Ollama wins over what the job saw when it ended (e.g. Ollama restarted since).
    const blocked = extensionBlocked || (job.extension === 'blocked' && platform == null);
    if (blocked) return { ...view, button: 'start', percent: 100, result: `${result} ${blockedText()}`, kind: 'manual' };
    return { ...view, button: 'hidden', percent: 100, result, kind: 'ok' };
  }
  if (state === 'cancelled') return { ...view, button: 'continue', result: t('ai.free.cancelled') };
  if (state === 'error') {
    const code = job.error?.code;
    const why = SETUP_ERRORS.includes(code) ? t(`ai.free.err.${code}`) : lm(job.error?.message || t('common.unknownError'));
    const extra = code === 'test' || code === 'pull' || code === 'download' ? job.error?.message : '';
    return { ...view, button: 'continue', result: t('ai.free.error', { error: extra ? `${why} (${lm(extra)})` : why }), kind: 'error' };
  }
  if (state === 'manual') {
    const m = job.manual || {};
    const reason = ['signature', 'install', 'admin'].includes(m.reason) ? m.reason : m.platform === 'linux' ? 'linux' : m.platform === 'darwin' ? 'mac' : 'install';
    return {
      ...view, button: 'continue', kind: 'manual', result: t(`ai.free.manual.${reason}`),
      manual: { url: m.url || OLLAMA_DOWNLOAD_URL, command: typeof m.command === 'string' ? m.command : null },
    };
  }
  if (ready && extensionBlocked) return { ...view, button: 'start', result: `${t('ai.free.ready')} ${blockedText()}`, kind: 'manual' };
  if (ready) return { ...view, button: 'hidden', result: t('ai.free.ready'), kind: 'ok' };
  return view;
}

/**
 * "Set up free AI" is done: a local model on this computer plans the set. A cloud model served through Ollama
 * ("…-cloud" / "…:cloud") does not count. Shared by Settings (/api/ai: status.local.selected) and the welcome guide
 * (/api/health ai, which carries the selected model for requests from this computer), so both say the same.
 * freeAiReady(active, selected: { model } | null) -> boolean
 */
export function freeAiReady(active, selected) {
  return active === 'local' && Boolean(selected) && !/[-:]cloud$/i.test(selected.model || '');
}

/**
 * The "Set up free AI" box (Settings → AI planner and the welcome guide). `api`: createOllamaClient(...).
 * onDone(job) runs once when a job this box follows finishes (any end state).
 * → { el, attach() (read the server's job, follow it if it runs), start(), cancel(), stop(), setReady(bool), get job }
 */
export function createFreeAiSetup({ api, onDone = () => {}, lead = true, pollMs = SETUP_POLL_MS } = {}) {
  let job = null;
  let ready = false;
  let extension = { blocked: false, platform: null };
  let timer = null;
  let following = false;
  const button = h('button.btn-primary.free-ai-btn', { type: 'button', onclick: () => start() }, t('ai.free.button'));
  const cancelBtn = h('button.btn-secondary.small', { type: 'button', onclick: () => cancel(), hidden: true }, L('ai.free.cancel'));
  const bar = h('div.progress-fill');
  const progress = h('div.progress.free-ai-progress', { role: 'progressbar', 'aria-label': L('ai.free.progress'), 'aria-valuemin': 0, 'aria-valuemax': 100, hidden: true }, bar);
  const stageLine = h('p.hint.free-ai-stage', { role: 'status', 'aria-live': 'polite' });
  const resultLine = h('p.free-ai-result', { role: 'status', 'aria-live': 'polite' });
  const manualLink = h('a', { href: OLLAMA_DOWNLOAD_URL, target: '_blank', rel: 'noopener noreferrer' }, 'ollama.com/download');
  const manualCode = h('code', {});
  const manualBox = h('p.free-ai-manual', { hidden: true }, manualLink, ' ', manualCode);
  const leadEl = lead ? h('p.hint.free-ai-lead', {}, L('ai.free.lead')) : null;
  const el = h('div.free-ai', {},
    leadEl,
    h('div.button-row', {}, button, cancelBtn),
    progress, stageLine, resultLine, manualBox);

  function render() {
    const v = freeAiView(job, { ready, extensionBlocked: extension.blocked, platform: extension.platform });
    button.hidden = v.button === 'hidden';
    // Once a local model plans, the pitch for setting one up is noise: show only the result line.
    if (leadEl) leadEl.hidden = v.button === 'hidden';
    setFlag(el, '.is-done', v.button === 'hidden' && v.kind === 'ok');
    setText(button, v.button === 'continue' ? t('ai.free.continue') : t('ai.free.button'));
    cancelBtn.hidden = !v.showCancel;
    progress.hidden = !v.busy;
    const pct = v.percent ?? 0;
    bar.style.transform = `scaleX(${pct / 100})`;
    progress.setAttribute('aria-valuenow', String(Math.round(pct)));
    setText(stageLine, v.busy ? `${v.stage} ${Math.floor(pct)}%` : '');
    setText(resultLine, v.result);
    resultLine.className = `free-ai-result${v.kind ? ` is-${v.kind}` : ''}`;
    manualBox.hidden = !v.manual;
    if (v.manual) {
      manualLink.setAttribute('href', /^https:\/\//.test(v.manual.url) ? v.manual.url : OLLAMA_DOWNLOAD_URL);
      setText(manualCode, v.manual.command || '');
      manualCode.hidden = !v.manual.command;
    }
  }

  function follow() {
    following = true;
    if (!timer) timer = setInterval(poll, pollMs);
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  async function poll() {
    let next;
    try { next = (await api.setupState())?.setup; } catch { return; } // a missed poll is retried on the next tick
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

  async function attach() {
    if (!api?.setupState) return;
    try { job = (await api.setupState())?.setup || null; } catch { job = null; }
    render();
    if (job?.state === 'running') follow();
  }

  async function start() {
    if (!api?.setup) return;
    button.disabled = true;
    try {
      job = (await api.setup())?.setup || job;
      render();
      follow();
    } catch (err) {
      job = { state: 'error', error: { code: 'request', message: err.message } };
      render();
    } finally { button.disabled = false; }
  }

  async function cancel() {
    if (!api?.cancelSetup) return;
    cancelBtn.disabled = true;
    try {
      const r = await api.cancelSetup();
      if (r?.setup) { job = r.setup; render(); }
    } catch (err) {
      toast(t('ai.free.cancelFailed', { error: lm(err.message) }), { error: true });
    } finally { cancelBtn.disabled = false; }
  }

  function setReady(on) {
    ready = Boolean(on);
    render();
  }

  /** From GET /api/ai/ollama: does the running Ollama block the browser extension (and on which platform)? */
  function setExtension(info) {
    extension = { blocked: info?.extensionAccess === 'blocked', platform: typeof info?.platform === 'string' ? info.platform : null };
    render();
  }

  onLanguageChange(render);
  render();
  return { el, attach, start, cancel, stop, setReady, setExtension, get job() { return job; } };
}

/**
 * What the Ollama helper box shows for GET /api/ai/ollama `info`.
 * → { mode: 'hidden'|'install'|'start'|'starting'|'download'|'pulling', text }
 */
export function ollamaSetupView(info) {
  if (!info || typeof info !== 'object') return { mode: 'hidden', text: '' };
  if (info.pull?.state === 'running') {
    return { mode: 'pulling', text: t('ai.ollama.pulling', { model: info.pull.model || t('ai.theModel') }) };
  }
  if (!info.running && info.probeError) return { mode: 'hidden', text: '' };
  if (!info.installed) {
    return { mode: 'install', text: t('ai.ollama.install') };
  }
  if (!info.running) {
    if (info.starting) return { mode: 'starting', text: t('ai.startingOllama') };
    const why = info.startError ? t('ai.ollama.lastTry', { error: lm(info.startError) }) : '';
    return { mode: 'start', text: t('ai.ollama.start', { why }) };
  }
  if (!info.hasModel) {
    const rec = info.recommended;
    const what = rec ? t('ai.ollama.recommended', { label: rec.label || rec.name, name: rec.name, size: rec.size }) : t('ai.ollama.smallModel');
    return { mode: 'download', text: t('ai.ollama.download', { what }) };
  }
  return { mode: 'hidden', text: '' };
}

/** 'Download recommended model (qwen2.5:3b, 1.9 GB)'. */
export function downloadLabel(rec) {
  return rec?.name ? t('ai.downloadNamed', { name: rec.name, size: rec.size }) : t('ai.download');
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
  const model = pull.model || t('ai.theModel');
  switch (pull.state) {
    case 'running': {
      if (pull.status === 'selecting model') return t('ai.pull.selecting', { model });
      if (Number.isFinite(pull.percent) && pull.total > 0) {
        return t('ai.pull.progress', { model, pct: pull.percent.toFixed(1), done: formatBytes(pull.completed), total: formatBytes(pull.total) });
      }
      return t('ai.pull.status', { model, status: pull.status || t('ai.pull.starting') });
    }
    case 'done': return t('ai.pull.done', { model });
    case 'cancelled': return t('ai.pull.cancelled');
    case 'error': return t('ai.downloadFailed', { error: pull.error ? lm(pull.error) : t('common.unknownError') });
    default: return '';
  }
}

/** A settings section: heading, an optional one-line description, then its content. */
function section(key, title, lead, ...children) {
  return h(`section#settings-sec-${key}.settings-block.settings-sec`, {},
    h('h3.settings-sec-title', {}, title),
    lead ? h('p.hint.settings-sec-lead', {}, lead) : null,
    ...children);
}

/** A labelled control: a small label above it (linked with `for` when the control has an id) and an optional hint. */
function field(label, forId, control, hint = null) {
  return h('div.settings-field', {},
    forId ? h('label.label', { for: forId }, label) : h('span.label', {}, label),
    control,
    hint ? h('p.hint', {}, hint) : null);
}

function setTone(dot, tone) {
  if (tone) { if (dot.dataset.tone !== tone) dot.dataset.tone = tone; } else if (dot.dataset.tone) delete dot.dataset.tone;
}

/** Status-dot tone for one local backend: 'ok' running with a model, 'next' running without one, '' otherwise. */
export function backendTone(s) {
  if (!s?.running) return s?.error === 'forbidden (403)' ? 'error' : '';
  return Array.isArray(s.models) && s.models.length ? 'ok' : 'next';
}

/** Status-dot tone for the planner line: 'ok' when an AI plans, '' for the built-in planner or a fallback. */
export function plannerTone(status) {
  return status?.active === 'local' || status?.active === 'claude' ? 'ok' : '';
}

/** "123456" -> "123 456" for reading aloud / typing on a phone. */
function formatCode(c) {
  const s = String(c ?? '');
  return /^\d{6}$/.test(s) ? `${s.slice(0, 3)} ${s.slice(3)}` : (s || '······');
}
