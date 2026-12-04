// First-run welcome guide: three short steps (music source, AI planner, phone remote) in a modal dialog.
// Shown at boot when no music folder is set up (or it holds no tracks) and the guide was not dismissed before;
// Settings has a "Show welcome guide" button to reopen it. Skippable, keyboard accessible and focus-trapped.

import { h, setText, toast } from './dom.js';

export const WELCOME_KEY = 'sonara.welcome';

const SITE_DOCS = 'https://csabika-dev.github.io/SONARA-AI-DJ/docs/';
export const LINKS = {
  docs: SITE_DOCS,
  youtube: `${SITE_DOCS}#capture`,
  localAi: `${SITE_DOCS}#local-ai`,
  claudeApp: `${SITE_DOCS}#claude-app`,
  phone: `${SITE_DOCS}#phone`,
  apk: 'https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest',
};

export const STEPS = [
  { id: 'source', title: 'Where does your music come from?' },
  { id: 'ai', title: 'Who plans the journey?' },
  { id: 'phone', title: 'Control it from your phone' },
];

// ---------------------------------------------------------------- pure helpers (tested in test/web-onboarding.test.js)

/** True when the guide was skipped or finished on this computer (storage is app.js's JSON { get, set }). */
export function isDismissed(storage) {
  try {
    const v = storage?.get(WELCOME_KEY);
    return v === true || Boolean(v && v.dismissed);
  } catch { return false; }
}

export function markDismissed(storage, now = Date.now()) {
  try { storage?.set(WELCOME_KEY, { dismissed: true, at: now }); } catch { /* storage disabled: shows again next time */ }
}

/**
 * Show the guide on its own at boot? Only when it was not dismissed and the /api/health answer says there is no music
 * folder (or the folder holds no tracks yet). No answer (server unreachable): don't show.
 */
export function shouldShowWelcome({ dismissed, health }) {
  return welcomeDecision({ dismissed, health }) === 'show';
}

/**
 * 'show' | 'hide' | 'wait'. 'wait': a music folder is set, it has no tracks yet and the server is still scanning it
 * (the first scan of a big folder can take minutes and the track count stays 0 until it ends), so don't decide yet.
 */
export function welcomeDecision({ dismissed, health }) {
  if (dismissed || !health || typeof health !== 'object') return 'hide';
  if (!health.musicDir) return 'show';
  if (Number(health.tracks) > 0) return 'hide';
  return health.scanning === true ? 'wait' : 'show';
}

/** Same folder? Ignores trailing separators; Windows-style paths compare case-insensitively. */
export function samePath(a, b) {
  const norm = (p) => {
    let s = String(p ?? '').trim().replace(/[\\/]+$/, '');
    if (/^[a-z]:/i.test(s) || s.includes('\\')) s = s.replace(/\//g, '\\').toLowerCase();
    return s;
  };
  const x = norm(a);
  return Boolean(x) && x === norm(b);
}

const isTimeout = (err) => err?.code === 'TIMEOUT' || /timed? ?out/i.test(String(err?.message ?? err ?? ''));

/** 0 -> 'no tracks yet', 1 -> '1 track', 1234 -> '1,234 tracks'. */
export function trackCountText(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return 'no tracks yet';
  return `${Math.round(v).toLocaleString('en-US')} track${Math.round(v) === 1 ? '' : 's'}`;
}

/** The line about the detected music folder. */
export function folderText(musicDir, tracks, scanning = false) {
  if (!musicDir) return 'No music folder found yet. Enter the folder that holds your music files.';
  if (Number(tracks) > 0) return `Found your music folder: ${musicDir} (${trackCountText(tracks)}).`;
  if (scanning) return `Found your music folder: ${musicDir}. Scanning it now… this can take a few minutes for a big library.`;
  return `Found a music folder: ${musicDir}, but it has no tracks SONARA can play yet. Choose another folder.`;
}

/** "123456" -> "123 456". */
export function formatPairCode(c) {
  const s = String(c ?? '');
  return /^\d{6}$/.test(s) ? `${s.slice(0, 3)} ${s.slice(3)}` : (s || '······');
}

/** The address a phone types: the server's LAN URLs, or where to find them. */
export function lanAddressText(urls, port = '4870') {
  const list = Array.isArray(urls) ? urls.filter((u) => typeof u === 'string' && u) : [];
  return list.length
    ? `Address: ${list.join('  or  ')}`
    : `Address: this computer\u2019s network address, printed in the terminal where you ran npm start (for example http://192.168.1.20:${port}).`;
}

/**
 * Focus trap: which element Tab (or Shift+Tab) should move to, or null to let the browser move focus normally.
 * Wraps from the last focusable to the first (and back), and pulls focus in when it is outside the dialog.
 */
export function focusTrapTarget(list, active, shift, inside = list.includes(active)) {
  if (!list.length) return null;
  const first = list[0];
  const last = list[list.length - 1];
  if (!inside) return shift ? last : first;
  if (shift && active === first) return last;
  if (!shift && active === last) return first;
  return null;
}

const FOCUSABLE = 'button, a[href], input, select, textarea, [tabindex="0"]';

function isShown(el, root) {
  for (let n = el; n && n !== root; n = n.parentNode) if (n.hidden === true) return false;
  return true;
}

/** Visible, enabled, tabbable elements inside `root`, in document order. */
export function focusableIn(root) {
  return [...root.querySelectorAll(FOCUSABLE)].filter((el) => !el.disabled && el.getAttribute?.('tabindex') !== '-1' && isShown(el, root));
}

// ---------------------------------------------------------------- the dialog

/**
 * createOnboarding({ services, storage }) where services (implemented in app.js) =
 *  { health() -> /api/health ({ musicDir?, tracks, scanning? }), hostInfo() -> { pairingCode, lanUrls },
 *    setMusicDir(path) -> Promise<{ musicDir, tracks }?> (POST /api/library/path, then a library reload),
 *    reloadLibrary()? -> Promise (after a scan the guide waited for), libraryProgress() -> { total, analysed }?,
 *    getSource() -> source id, setSource(id) -> Promise, openSettings(focusId)? opens Settings at a section }
 * Options for tests: pollMs (how often to re-check /api/health while the server scans), maxWaitMs, sleep(ms).
 * -> { el, open({ step }), close(), maybeShow(), setPairingCode(code), isOpen(), get step }
 */
export function createOnboarding({
  services = {}, storage = null, pollMs = 3000, maxWaitMs = 30 * 60 * 1000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  let step = 0;
  let choice = 'local';
  let pairPort = '4870';
  let lastHealth = null;
  let scanWait = null;

  const show = (el, on) => { el.hidden = !on; return el; };
  const link = (href, text) => h('a.onb-link', { href, target: '_blank', rel: 'noopener noreferrer' }, text);

  // ---- step 1: music source
  const choiceLocal = h('button.onb-choice', { type: 'button', 'aria-pressed': 'true', onclick: () => choose('local') },
    h('span.onb-choice-title', {}, 'Your music'),
    h('span.onb-choice-text', {}, 'Files on this computer (MP3, FLAC, WAV, OGG, M4A). Full mixing: beatmatching, EQ and effects.'));
  const choiceYt = h('button.onb-choice', { type: 'button', 'aria-pressed': 'false', onclick: () => choose('youtube') },
    h('span.onb-choice-title', {}, 'YouTube Music'),
    h('span.onb-choice-text', {}, 'Mix from YouTube Music with a free browser extension.'));
  const detectedLine = h('p.onb-detected', { 'aria-live': 'polite' }, 'Looking for your music folder\u2026');
  const folderInput = h('input.text-input', { id: 'onb-music-dir', type: 'text', spellcheck: false, autocomplete: 'off', placeholder: 'C:\\Users\\you\\Music' });
  const folderBtn = h('button.btn-secondary', { type: 'submit' }, 'Use this folder');
  const folderForm = h('form.inline-form', { onsubmit: saveFolder }, folderInput, folderBtn);
  const scanLine = h('p.hint.onb-scan', { role: 'status', 'aria-live': 'polite' });
  const localPanel = h('div.onb-panel', {},
    detectedLine,
    h('label.hint', { for: 'onb-music-dir' }, 'Music folder (the full path, for example the Music folder in your user folder)'),
    folderForm, scanLine);
  const ytBtn = h('button.btn-secondary', { type: 'button', onclick: useYouTube }, 'Use YouTube Music (full mixing)');
  const ytPanel = h('div.onb-panel', {},
    h('p', {}, 'In this app, choose ', h('strong', {}, 'YouTube Music (full mixing)'), ' as the source: SONARA mixes two YouTube Music tabs live, with beatmatching, EQ and effects. It needs Chrome and the ',
      h('strong', {}, 'SONARA Capture'), ' browser extension, loaded once from the project\u2019s extension folder.'),
    h('p.hint', {}, 'Prefer no server at all? ', h('strong', {}, 'SONARA for YouTube Music'), ' is a separate extension that DJs right inside music.youtube.com.'),
    h('div.button-row.onb-actions', {}, ytBtn, link(LINKS.youtube, 'Open the setup guide')));
  show(ytPanel, false);
  const stepSource = h('section.onb-step', { 'aria-labelledby': 'onb-title-0' },
    h('h2#onb-title-0.onb-title', { tabindex: '-1' }, STEPS[0].title),
    h('div.onb-choices', { role: 'group', 'aria-label': 'Music source' }, choiceLocal, choiceYt),
    localPanel, ytPanel);

  // ---- step 2: AI planner
  const aiSettingsBtn = h('button.btn-secondary.small', { type: 'button', onclick: () => openSettings('ai-provider') }, 'Open AI settings');
  const stepAi = h('section.onb-step', { 'aria-labelledby': 'onb-title-1' },
    h('h2#onb-title-1.onb-title', { tabindex: '-1' }, STEPS[1].title),
    h('p.hint.onb-lead', {}, 'Pick a mood or describe a vibe, and a planner turns it into an energy curve for the whole set. You can change this any time in Settings.'),
    h('ul.onb-options', {},
      h('li.onb-option', {},
        h('span.onb-option-title', {}, 'Built-in'),
        h('p', {}, 'Works right away, no setup and no account. Plans every preset mood.')),
      h('li.onb-option', {},
        h('span.onb-option-title', {}, 'Free local AI'),
        h('p', {}, 'Ollama or LM Studio on this computer: free and private. Describe any vibe in your own words.'),
        h('div.button-row.onb-actions', {}, aiSettingsBtn, link(LINKS.localAi, 'How to set it up'))),
      h('li.onb-option', {},
        h('span.onb-option-title', {}, 'Claude app'),
        h('p', {}, 'Use Claude Desktop or Claude Code? Let Claude DJ through MCP with your normal subscription, no API key.'),
        h('div.button-row.onb-actions', {}, link(LINKS.claudeApp, 'Connect the Claude app')))));
  if (!services.openSettings) show(aiSettingsBtn, false);

  // ---- step 3: phone remote
  const lanLine = h('p.hint.onb-lan', {}, lanAddressText([], pairPort));
  const code = h('p.pair-code.onb-code', { 'aria-live': 'polite', 'aria-label': 'Pairing code' }, '······');
  const stepPhone = h('section.onb-step', { 'aria-labelledby': 'onb-title-2' },
    h('h2#onb-title-2.onb-title', { tabindex: '-1' }, STEPS[2].title),
    h('ol.steps', {},
      h('li', {}, 'Install the SONARA Remote app on your Android phone: ', link(LINKS.apk, 'download the APK'), '.'),
      h('li', {}, 'Connect the phone to the same Wi-Fi as this computer.'),
      h('li', {}, 'In the app, enter this address and the pairing code below.')),
    lanLine, code,
    h('p.hint', {}, 'The code is also in Settings, under Phone remote.'));

  const stepEls = [stepSource, stepAi, stepPhone];

  // ---- frame
  const progress = h('span#onb-progress.onb-progress', { 'aria-live': 'polite' });
  const dots = h('ol.onb-dots', { 'aria-hidden': 'true' }, ...STEPS.map(() => h('li')));
  const skipBtn = h('button.btn-ghost.onb-skip', { type: 'button', onclick: () => finish('skip') }, 'Skip');
  const backBtn = h('button.btn-secondary.onb-back', { type: 'button', onclick: () => go(step - 1) }, 'Back');
  const nextBtn = h('button.onb-next', { type: 'button', onclick: () => (step < STEPS.length - 1 ? go(step + 1) : finish('done')) }, 'Next');
  const closeBtn = h('button.btn-icon', { type: 'button', 'aria-label': 'Close the welcome guide', onclick: () => finish('skip') }, '\u00d7');

  const el = h('dialog.onboarding', { 'aria-labelledby': 'onb-heading', 'aria-describedby': 'onb-progress' },
    h('header.onb-head', {},
      h('div', {},
        h('p#onb-heading.onb-eyebrow', {}, 'Welcome to SONARA'),
        h('div.onb-meta', {}, dots, progress)),
      closeBtn),
    h('div.onb-body', {}, ...stepEls),
    h('footer.onb-foot', {}, skipBtn, h('div.onb-nav', {}, backBtn, nextBtn)));

  // Escape: the dialog's cancel event. It counts as Skip (the guide stays reachable from Settings).
  el.addEventListener('cancel', (e) => { e.preventDefault?.(); finish('skip'); });
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const list = focusableIn(el);
    const doc = el.ownerDocument || globalThis.document;
    const active = doc?.activeElement ?? null;
    const target = focusTrapTarget(list, active, Boolean(e.shiftKey), list.includes(active) || el.contains(active));
    if (target) { e.preventDefault?.(); target.focus(); }
  });

  function render() {
    stepEls.forEach((s, i) => show(s, i === step));
    setText(progress, `Step ${step + 1} of ${STEPS.length}`);
    [...dots.children].forEach((d, i) => {
      d.className = i === step ? 'is-current' : i < step ? 'is-done' : '';
    });
    show(backBtn, step > 0);
    setText(nextBtn, step === STEPS.length - 1 ? 'Start mixing' : 'Next');
    el.dataset.step = STEPS[step].id;
  }

  function go(i) {
    step = Math.max(0, Math.min(STEPS.length - 1, i));
    render();
    if (STEPS[step].id === 'phone') loadPairing();
    stepEls[step].querySelector('.onb-title')?.focus();
  }

  function choose(which) {
    choice = which;
    choiceLocal.setAttribute('aria-pressed', String(which === 'local'));
    choiceYt.setAttribute('aria-pressed', String(which === 'youtube'));
    show(localPanel, which === 'local');
    show(ytPanel, which === 'youtube');
  }

  async function loadFolder() {
    if (!services.health) { setText(detectedLine, folderText(null)); return; }
    try {
      const health = await services.health();
      lastHealth = health;
      setText(detectedLine, folderText(health?.musicDir, health?.tracks, health?.scanning === true));
      const doc = el.ownerDocument || globalThis.document;
      if (health?.musicDir && doc?.activeElement !== folderInput && !folderInput.value) folderInput.value = health.musicDir;
      if (health?.scanning === true) {
        // Refresh the line once the server's scan ends (the count stays 0 until then).
        waitForScan().then(async (done) => {
          if (!done) return;
          if (Number(done.tracks) > 0) await refreshLibrary();
          setText(detectedLine, folderText(done.musicDir, done.tracks, false));
        });
      }
    } catch {
      setText(detectedLine, 'Couldn\u2019t reach the SONARA server. Is npm start still running?');
    }
  }

  /** Polls /api/health until the server is no longer scanning. -> the last health, or null (gave up). Shared. */
  function waitForScan() {
    if (scanWait) return scanWait;
    scanWait = (async () => {
      for (let waited = 0; waited < maxWaitMs; waited += pollMs) {
        await sleep(pollMs);
        let health;
        try { health = await services.health?.(); } catch { continue; }
        if (!health || typeof health !== 'object') continue;
        lastHealth = health;
        if (health.scanning !== true) return health;
      }
      return null;
    })().finally(() => { scanWait = null; });
    return scanWait;
  }

  async function refreshLibrary() {
    try { await services.reloadLibrary?.(); } catch { /* the app's library catches up on its own */ }
  }

  async function reportScan(dir, tracks) {
    setText(scanLine, tracks > 0
      ? `Scanned: ${trackCountText(tracks)} in ${dir}. SONARA analyses them in the background (tempo, key, phrases).`
      : `Scanned ${dir}: no tracks SONARA can play were found there. Try another folder.`);
    setText(detectedLine, folderText(dir, tracks));
    if (tracks > 0 && services.getSource?.() !== 'local') await services.setSource?.('local');
  }

  /** The server is (still) scanning `path`: wait for it instead of starting another scan or reporting a timeout. */
  async function finishAfterScan(path) {
    setText(scanLine, 'Scanning\u2026 this can take a few minutes for a big library.');
    const done = await waitForScan();
    if (!done) {
      setText(scanLine, 'Still scanning. The track count shows in Settings when it is done.');
      return;
    }
    if (done.musicDir && !samePath(done.musicDir, path)) {
      setText(scanLine, `Couldn\u2019t confirm that folder: the server still uses ${done.musicDir}. Check it in Settings.`);
      setText(detectedLine, folderText(done.musicDir, done.tracks));
      return;
    }
    const tracks = Number(done.tracks) || 0;
    if (tracks > 0) await refreshLibrary();
    await reportScan(done.musicDir || path, tracks);
  }

  async function loadPairing() {
    if (!services.hostInfo) return;
    try {
      const info = await services.hostInfo();
      if (info?.pairingCode != null) setText(code, formatPairCode(info.pairingCode));
      setText(lanLine, lanAddressText(info?.lanUrls, pairPort));
    } catch {
      setText(lanLine, lanAddressText([], pairPort));
    }
  }

  async function saveFolder(e) {
    e?.preventDefault?.();
    const path = folderInput.value.trim();
    if (!path) { setText(scanLine, 'Enter a folder path first.'); folderInput.focus(); return; }
    if (!services.setMusicDir) return;
    folderBtn.disabled = true;
    try {
      // The detected folder is already being scanned (first run): wait for that scan instead of starting another.
      if (lastHealth?.scanning === true && lastHealth.musicDir && samePath(path, lastHealth.musicDir)) {
        await finishAfterScan(path);
        return;
      }
      setText(scanLine, 'Scanning the folder\u2026 this can take a few minutes for a big library.');
      let res;
      try {
        res = await services.setMusicDir(path);
      } catch (err) {
        // The server keeps scanning after a client timeout and then saves the folder: follow it via /api/health.
        if (isTimeout(err)) { await finishAfterScan(path); return; }
        throw err;
      }
      let tracks = Number(res?.tracks);
      if (!Number.isFinite(tracks)) tracks = Number(services.libraryProgress?.()?.total) || 0;
      await reportScan(res?.musicDir || path, tracks);
    } catch (err) {
      setText(scanLine, `Couldn\u2019t use that folder: ${err?.message || err}`);
    } finally { folderBtn.disabled = false; }
  }

  async function useYouTube() {
    try {
      await services.setSource?.('youtube-capture');
      if (services.getSource?.() === 'youtube-capture') toast('Source: YouTube Music (full mixing). The setup checklist is on the Moods page.');
    } catch (err) { toast(`Couldn\u2019t switch source: ${err?.message || err}`, { error: true }); }
  }

  function openSettings(focusId) {
    try { services.openSettings?.(focusId); } catch (err) { toast(`Couldn\u2019t open Settings: ${err?.message || err}`, { error: true }); }
  }

  function open({ step: at = 0 } = {}) {
    if (typeof location !== 'undefined' && location?.port) pairPort = location.port;
    choose(services.getSource?.()?.startsWith?.('youtube') ? 'youtube' : choice);
    if (!el.open) el.showModal();
    go(at);
    loadFolder();
    loadPairing();
  }

  function close() { if (el.open) el.close?.(); }

  /** Skip, Escape, × and "Start mixing" all mark the guide as seen; Settings can reopen it. */
  function finish(how) {
    markDismissed(storage);
    close();
    if (how === 'done') toast('All set. Pick a mood and press START.');
  }

  /** Boot: opens the guide when shouldShowWelcome() says so. -> Promise<boolean> (shown?) */
  async function maybeShow() {
    if (isDismissed(storage)) return false;
    let health = null;
    try { health = await services.health?.(); } catch { return false; }
    let decision = welcomeDecision({ dismissed: isDismissed(storage), health });
    // The first scan of a big folder reports 0 tracks until it ends: wait for it rather than call the folder empty.
    while (decision === 'wait') {
      health = await waitForScan();
      if (!health || el.open) return false; // gave up, or the user opened the guide from Settings meanwhile
      decision = welcomeDecision({ dismissed: isDismissed(storage), health });
    }
    if (decision !== 'show') return false;
    open();
    return true;
  }

  function setPairingCode(value) { if (value != null) setText(code, formatPairCode(value)); }

  render();
  return { el, open, close, maybeShow, setPairingCode, isOpen: () => Boolean(el.open), get step() { return step; } };
}

/**
 * Adds a "Welcome guide" block with a "Show welcome guide" button to the Settings dialog (after its last block).
 * Kept here so settingsPanel.js stays untouched; calling it twice does not add a second button. -> the button
 */
export function mountWelcomeButton(settingsEl, onOpen) {
  const body = settingsEl?.querySelector?.('.settings-body') || settingsEl;
  if (!body) return null;
  const existing = body.querySelector?.('.onb-reopen');
  if (existing) return existing;
  const btn = h('button.btn-secondary.onb-reopen', { type: 'button', onclick: () => onOpen?.() }, 'Show welcome guide');
  body.append(h('section.settings-block.onb-settings-block', {},
    h('h3.section-title', {}, 'Welcome guide'),
    h('p.hint', {}, 'The short tour from the first start: music source, AI planner and phone remote.'),
    btn));
  return btn;
}
