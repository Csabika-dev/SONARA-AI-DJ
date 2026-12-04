// Settings dialog: music folder, library/analysis progress, Claude status, phone pairing.

import { h, setText, toast } from './dom.js';
import { analysisStatus } from './format.js';

/**
 * createSettingsPanel({ services }) where services (implemented in app.js against the real server) =
 *  { health() -> /api/health, hostInfo() -> { pairingCode }, setMusicDir(path), regeneratePairing() -> { pairingCode }?,
 *    forgetPhones(), libraryProgress() -> { total, analysed },
 *    output: the output device manager (web/output.js) or null, setOutput(deviceId) -> Promise<{ ok, error? }> }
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
      block('AI planner', claudeLine, youtubeLine),
      block('Phone remote',
        h('ol.steps', {},
          h('li', {}, 'Install the SONARA Remote app on your Android phone.'),
          h('li', {}, 'Connect the phone to the same Wi-Fi as this computer.'),
          h('li', {}, 'In the app, enter this computer\u2019s address and the pairing code below.')),
        lanLine, code, h('div.button-row', {}, regenBtn, forgetBtn))));

  el.addEventListener('click', (e) => { if (e.target === el) el.close(); }); // click on the backdrop closes
  let poll = null;
  el.addEventListener('close', () => { clearInterval(poll); poll = null; });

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
    const [health, host] = await Promise.allSettled([services.health(), services.hostInfo()]);
    if (health.status === 'fulfilled') renderHealth(health.value);
    else setText(claudeLine, 'Server unreachable — is `npm start` still running?');
    if (host.status === 'fulfilled') setText(code, formatCode(host.value.pairingCode));
    renderLan(host.status === 'fulfilled' ? host.value : null);
  }

  function renderHealth(health) {
    if (document.activeElement !== folderInput) folderInput.value = health.musicDir || '';
    setText(claudeLine, health.claude
      ? 'Claude is connected: describe any vibe in your own words and it plans the journey.'
      : 'Claude is not configured (set ANTHROPIC_API_KEY or run `ant auth login`, then restart). SONARA uses its built-in mood parser instead.');
    setText(youtubeLine, health.youtubeApi
      ? 'YouTube search uses the official Data API.'
      : 'YouTube search uses YouTube Music\u2019s web search (no API key set).');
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

function block(title, ...children) {
  return h('section.settings-block', {}, h('h3.section-title', {}, title), ...children);
}

/** "123456" -> "123 456" for reading aloud / typing on a phone. */
function formatCode(c) {
  const s = String(c ?? '');
  return /^\d{6}$/.test(s) ? `${s.slice(0, 3)} ${s.slice(3)}` : (s || '······');
}
