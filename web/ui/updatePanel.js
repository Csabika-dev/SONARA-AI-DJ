// Updates (Settings -> Updates): SONARA checks its GitHub releases like a game-server manager does (check the latest
// release, download it, replace the files, restart). The server does the work (host-only routes):
//   GET /api/update, POST /api/update/check, POST /api/update/install, POST /api/update/settings { auto }
// all answering { update: { current, latest, available, notes, url, publishedAt, checkedAt, mode, blocked, settings,
// job } }. This module is the page side:
//  - createUpdateWatcher(): polls GET /api/update on load and every 10 minutes, every 2 s while a job runs; while the
//    server restarts after an install it polls the public /api/health and reloads the page once the version changed;
//  - createUpdatePanel(): the Settings block (versions, release notes as plain text, Check now / Update now, the
//    Install automatically / Only tell me / Off switch, job progress, errors and why an update cannot install);
//  - mountUpdateNotice(): a small toast with a button that opens Settings at Updates when a new version is out;
//  - checkLastVersion(): after an update the unpacked Chrome extension is asked to reload so it picks up its new files.
// Pure helpers are exported for tests (test/web-update.test.js).

import { checkRadios, h, radioKeys, setText, toast } from './dom.js';
import { L, getLanguage, lm, locale, onLanguageChange, t } from '../i18n/index.js';

export const UPDATE_POLL_MS = 10 * 60 * 1000;
export const JOB_POLL_MS = 2000;
export const HEALTH_POLL_MS = 2000;
/** While restarting: if the server is back with the old version for this long, go back to the normal polling. */
export const RESTART_GIVE_UP_MS = 2 * 60 * 1000;
export const LAST_VERSION_KEY = 'sonara.lastVersion';
export const AUTO_MODES = Object.freeze(['install', 'notify', 'off']);
export const JOB_STATES = Object.freeze(['idle', 'checking', 'downloading', 'installing', 'restarting', 'done', 'error']);
export const ACTIVE_STATES = Object.freeze(['checking', 'downloading', 'installing', 'restarting']);
export const BLOCKED_REASONS = Object.freeze(['local-changes', 'diverged', 'set-playing', 'no-launcher', 'unsupported']);
const NOTES_LINES = 4;
const NOTES_CHARS = 280;

// ---------------------------------------------------------------- pure helpers

/** "v0.7.0" / " 0.7.0 " -> "0.7.0" ('' for nothing). */
export function plainVersion(v) {
  return String(v ?? '').trim().replace(/^v(?=\d)/i, '');
}

/** True when both versions are known and differ ("v0.7.0" and "0.7.0" are the same). */
export function versionChanged(before, after) {
  const a = plainVersion(before);
  const b = plainVersion(after);
  return Boolean(a && b && a !== b);
}

/**
 * What to do on page load with the stored last version and the server's version:
 * reloadExtension when a version was stored and it changed; store whenever the stored value is not the current one.
 */
export function lastVersionStep(stored, current) {
  const cur = plainVersion(current);
  if (!cur) return { reloadExtension: false, store: false };
  const prev = typeof stored === 'string' ? plainVersion(stored) : '';
  return { reloadExtension: Boolean(prev) && prev !== cur, store: prev !== cur };
}

/** Blocked reason -> its i18n key (null when nothing blocks). */
export function blockedKey(reason) {
  if (!reason) return null;
  const map = {
    'local-changes': 'update.blocked.localChanges',
    diverged: 'update.blocked.diverged',
    'set-playing': 'update.blocked.setPlaying',
    'no-launcher': 'update.blocked.noLauncher',
    unsupported: 'update.blocked.unsupported',
  };
  return map[reason] || 'update.blocked.other';
}

export function jobState(job) {
  return JOB_STATES.includes(job?.state) ? job.state : 'idle';
}

export function jobActive(job) {
  return ACTIVE_STATES.includes(jobState(job));
}

export function autoMode(update) {
  const a = update?.settings?.auto;
  return AUTO_MODES.includes(a) ? a : 'notify';
}

/** True when the page should watch /api/health for the new version (restart under the launcher, or by hand). */
export function awaitingRestart(update) {
  const state = jobState(update?.job);
  return state === 'restarting' || (state === 'done' && update?.blocked === 'no-launcher');
}

/** Notes long enough to collapse behind "Show more". */
export function notesNeedToggle(notes) {
  const s = String(notes ?? '');
  return s.split('\n').length > NOTES_LINES || s.length > NOTES_CHARS;
}

/** A release link only when it points at GitHub over https (the server passes GitHub's html_url). */
export function safeReleaseUrl(url) {
  return typeof url === 'string' && /^https:\/\/github\.com\//.test(url) ? url : null;
}

/** "2026-12-03T10:00:00Z" -> "Dec 3, 2026" / "2026. dec. 3." ('' when not a date). */
export function formatReleaseDate(iso, lang = getLanguage()) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try { return new Intl.DateTimeFormat(locale(lang), { dateStyle: 'medium' }).format(d); } catch { return d.toISOString().slice(0, 10); }
}

/** The server's own words from an api error: "POST … failed: HTTP 409 (set-playing)" -> "set-playing". */
export function errorDetail(err) {
  const msg = String(err?.message ?? err ?? '');
  const m = msg.match(/HTTP \d+ \(([\s\S]*)\)$/);
  return (m ? m[1] : msg).trim();
}

/**
 * Server answer (the `update` object) -> what the panel shows. `actionError` is a failed Check now / Update now /
 * setting change, `loadError` a failed GET /api/update.
 * -> { current, latest, publishedAt, notes, url, available, state, busy, progress, auto, canInstall, canCheck,
 *      blockedKey, statusKey, statusVars, tone, errorText }
 */
export function updateView(update, { actionError = null, loadError = null } = {}) {
  const u = update && typeof update === 'object' ? update : null;
  const job = u?.job || {};
  const state = jobState(job);
  const busy = ACTIVE_STATES.includes(state);
  const available = Boolean(u?.available);
  const blocked = u?.blocked || (u?.mode === 'unsupported' ? 'unsupported' : null);
  const p = Number(job.progress);
  const progress = state === 'downloading' && job.progress != null && Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : null;
  const latest = plainVersion(u?.latest);

  let statusKey;
  let statusVars;
  let tone = '';
  if (!u) {
    statusKey = loadError ? 'update.status.unreachable' : 'update.status.notChecked';
    tone = loadError ? 'error' : '';
  } else if (state === 'error') {
    statusKey = 'update.status.error';
    statusVars = { error: job.error || '' };
    tone = 'error';
  } else if (state === 'downloading' && progress !== null) {
    statusKey = 'update.status.downloadingPct';
    statusVars = { pct: Math.round(progress * 100) };
    tone = 'next';
  } else if (state !== 'idle') {
    statusKey = `update.status.${state}`;
    tone = state === 'done' ? 'ok' : 'next';
  } else if (available) {
    statusKey = 'update.status.available';
    statusVars = { version: latest };
    tone = 'next';
  } else if (latest) {
    statusKey = 'update.status.upToDate';
    tone = 'ok';
  } else {
    statusKey = 'update.status.notChecked';
  }

  return {
    current: plainVersion(u?.current),
    latest,
    publishedAt: u?.publishedAt || null,
    notes: String(u?.notes ?? '').replace(/\r\n?/g, '\n').trim(),
    url: safeReleaseUrl(u?.url),
    available,
    state,
    busy,
    progress,
    auto: autoMode(u),
    canInstall: available && !blocked && !busy && state !== 'done',
    canCheck: !busy,
    // Why Update now is missing: only worth saying when there is something to install (or the install waits for a
    // restart); a copy that cannot update itself says so always.
    blockedKey: available || state === 'done' || blocked === 'unsupported' ? blockedKey(blocked) : null,
    statusKey,
    statusVars,
    tone,
    errorText: actionError || null,
  };
}

/** Show the "new version" toast? Once per version, never with updates switched off. */
export function shouldNotify(update, alreadyNotified) {
  if (!update?.available || autoMode(update) === 'off') return false;
  const latest = plainVersion(update.latest);
  return Boolean(latest) && latest !== plainVersion(alreadyNotified) && !jobActive(update.job);
}

// ---------------------------------------------------------------- page load: extension reload after an update

/**
 * Compares the server's version with the one this browser saw last ({ get, set } storage, LAST_VERSION_KEY). After a
 * change it asks the capture extension to reload (bridge.reloadExtension, optional, failures ignored); the first load
 * only stores the version. -> { version, reloaded }
 */
export async function checkLastVersion({ fetchHealth, storage, bridge = null, reloadPage = null, timers = globalThis, reloadDelayMs = 1500 }) {
  let version = '';
  try { version = plainVersion((await fetchHealth())?.version); } catch { return { version: '', reloaded: false }; }
  let stored = null;
  try { stored = storage?.get?.(LAST_VERSION_KEY); } catch { stored = null; }
  const step = lastVersionStep(stored, version);
  let reloaded = false;
  if (step.reloadExtension) {
    try { reloaded = Boolean((await bridge?.reloadExtension?.())?.ok); } catch { /* no extension, or it went away */ }
  }
  // Stored before the page reload below, so the next load sees no change (no reload loop).
  if (step.store) { try { storage?.set?.(LAST_VERSION_KEY, version); } catch { /* storage disabled */ } }
  // The reloaded extension cut this tab's content script off: load the page again once the extension is back, so
  // the capture decks work without a reload by hand.
  if (reloaded && typeof reloadPage === 'function') timers.setTimeout(reloadPage, reloadDelayMs);
  return { version, reloaded };
}

// ---------------------------------------------------------------- watcher (polling)

/**
 * createUpdateWatcher({ api, fetchHealth, reload, timers, now }) -> {
 *   start(), stop(), refresh(), check(), install(), setAuto(auto), update(), view(), onChange(fn)
 * }
 * api: { get(path), post(path, body) } (the host api); fetchHealth() -> /api/health (public).
 */
export function createUpdateWatcher({
  api, fetchHealth, reload = () => globalThis.location?.reload?.(), timers = globalThis, now = () => Date.now(),
  pollMs = UPDATE_POLL_MS, jobPollMs = JOB_POLL_MS, healthPollMs = HEALTH_POLL_MS,
} = {}) {
  let update = null;
  let loadError = null;
  let actionError = null;
  let pending = false; // a Check now / Update now / setting change in flight
  let timer = null;
  let started = false;
  let baseline = null; // the version before the restart
  let watchingSince = null;
  let reloading = false;
  const listeners = new Set();

  const emit = () => { for (const fn of listeners) { try { fn(update); } catch { /* a listener's own problem */ } } };

  function accept(res) {
    const u = res?.update;
    if (!u || typeof u !== 'object') return;
    update = u;
    loadError = null;
    // A new version answered (the restart happened between two polls, e.g. an automatic update): load its page.
    if (baseline && u.current && versionChanged(baseline, u.current) && !reloading) {
      reloading = true;
      clear();
      reload();
      return;
    }
    if (u.current && !baseline) baseline = plainVersion(u.current);
    if (!awaitingRestart(u)) watchingSince = null;
    else if (watchingSince === null) watchingSince = now();
  }

  function clear() { if (timer !== null) { timers.clearTimeout(timer); timer = null; } }

  function schedule() {
    clear();
    if (!started || reloading) return;
    if (awaitingRestart(update)) {
      const gaveUp = jobState(update?.job) === 'restarting' && watchingSince !== null && now() - watchingSince > RESTART_GIVE_UP_MS;
      if (!gaveUp) { timer = timers.setTimeout(healthTick, healthPollMs); return; }
      timer = timers.setTimeout(refresh, jobPollMs);
      return;
    }
    timer = timers.setTimeout(refresh, jobActive(update?.job) ? jobPollMs : pollMs);
  }

  async function healthTick() {
    timer = null;
    try {
      const health = await fetchHealth();
      if (versionChanged(baseline, health?.version)) {
        reloading = true;
        clear();
        reload();
        return;
      }
    } catch { /* the server is restarting */ }
    schedule();
  }

  async function refresh() {
    clear();
    try {
      accept(await api.get('/api/update'));
    } catch (err) {
      loadError = errorDetail(err) || 'error';
      // The server may be restarting (an update), or came back with a new host token: ask the public health
      // endpoint whether the version changed before the next normal poll.
      emit();
      if (started && !reloading) { clear(); timer = timers.setTimeout(healthTick, healthPollMs); }
      return update;
    }
    emit();
    schedule();
    return update;
  }

  async function action(path, body, failKey) {
    pending = true;
    actionError = null;
    emit();
    try {
      accept(await api.post(path, body));
    } catch (err) {
      const detail = errorDetail(err);
      actionError = BLOCKED_REASONS.includes(detail) ? t(blockedKey(detail)) : t(failKey, { error: lm(detail) });
      try { accept(await api.get('/api/update')); } catch { /* keep the last answer */ }
    }
    pending = false;
    emit();
    schedule();
    return update;
  }

  return {
    start() { if (started) return; started = true; refresh(); },
    stop() { started = false; clear(); },
    refresh,
    check: () => action('/api/update/check', {}, 'update.checkFailed'),
    install: () => action('/api/update/install', {}, 'update.installFailed'),
    setAuto(auto) {
      if (!AUTO_MODES.includes(auto)) return Promise.resolve(update);
      return action('/api/update/settings', { auto }, 'update.settingsFailed');
    },
    update: () => update,
    pending: () => pending,
    view: () => updateView(update, { actionError, loadError }),
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

// ---------------------------------------------------------------- Settings block

/** The Settings -> Updates content. -> { el, render } */
export function createUpdatePanel(watcher) {
  const currentLine = h('p.setting-value.update-current');
  const latestLine = h('p.setting-value.update-latest');
  const dot = h('span.dot', { 'aria-hidden': 'true' });
  const statusText = h('span.update-status-text');
  const status = h('p.ai-status.update-status', { role: 'status', 'aria-live': 'polite' }, dot, statusText);
  const bar = h('div.progress-fill');
  const progress = h('div.progress.thin.update-progress', { role: 'progressbar', 'aria-label': L('update.progress'), 'aria-valuemin': 0, 'aria-valuemax': 100, hidden: true }, bar);
  const blockedLine = h('p.setup-ad.update-blocked', { hidden: true });
  const errorLine = h('p.hint.update-error', { role: 'alert', hidden: true });

  let expanded = false;
  const notesText = h('p.hint.update-notes.collapsed', {});
  const notesToggle = h('button.btn-ghost.small.update-notes-toggle', {
    type: 'button', 'aria-expanded': 'false', onclick: () => { expanded = !expanded; render(); },
  });
  const releaseLink = h('a.update-release-link', { target: '_blank', rel: 'noopener noreferrer', hidden: true }, L('update.release'));
  const notesBox = h('div.settings-sub.update-notes-box', { hidden: true },
    h('h4.settings-sub-title', {}, L('update.notes')), notesText, h('div.button-row', {}, notesToggle, releaseLink));

  const checkBtn = h('button.btn-secondary', { type: 'button', onclick: () => watcher.check() }, L('update.check'));
  const installBtn = h('button.btn-primary', { type: 'button', hidden: true, onclick: () => watcher.install() }, L('update.install'));

  const autoButtons = Object.fromEntries(AUTO_MODES.map((m) => [m, h('button.seg', {
    type: 'button', role: 'radio', dataset: { auto: m }, onclick: () => watcher.setAuto(m),
  }, L(`update.auto.${m}`))]));
  const autoGroup = h('div.segmented.segmented-wrap', { role: 'radiogroup', 'aria-labelledby': 'update-auto-label' }, ...Object.values(autoButtons));
  radioKeys(autoGroup, autoButtons, (m) => watcher.setAuto(m));
  const autoHint = h('p.hint.update-auto-hint');

  const el = h('div.update-panel', {},
    currentLine, latestLine, status, progress, blockedLine, errorLine,
    h('div.button-row.update-actions', {}, checkBtn, installBtn),
    notesBox,
    h('div.settings-field.update-auto', {},
      h('span.label', { id: 'update-auto-label' }, L('update.auto.label')), autoGroup, autoHint));

  function render() {
    const v = watcher.view();
    const pending = Boolean(watcher.pending?.());
    setText(currentLine, t('update.current', { version: v.current || '?' }));
    const date = formatReleaseDate(v.publishedAt);
    setText(latestLine, !v.latest ? t('update.latestUnknown')
      : date ? t('update.latestDated', { version: v.latest, date }) : t('update.latest', { version: v.latest }));
    setText(statusText, t(v.statusKey, v.statusVars));
    if (v.tone) { if (dot.dataset.tone !== v.tone) dot.dataset.tone = v.tone; } else if (dot.dataset.tone) delete dot.dataset.tone;

    progress.hidden = v.progress === null && v.state !== 'installing';
    progress.classList?.toggle?.('indeterminate', v.progress === null);
    const pct = v.progress === null ? 0 : Math.round(v.progress * 100);
    bar.style.transform = v.progress === null ? '' : `scaleX(${v.progress})`;
    if (v.progress === null) progress.removeAttribute('aria-valuenow'); else progress.setAttribute('aria-valuenow', String(pct));

    blockedLine.hidden = !v.blockedKey;
    setText(blockedLine, v.blockedKey ? t(v.blockedKey) : '');
    errorLine.hidden = !v.errorText;
    setText(errorLine, v.errorText || '');

    checkBtn.disabled = !v.canCheck || pending;
    installBtn.hidden = !v.canInstall;
    installBtn.disabled = pending;

    // Release notes: plain text only (textContent), a few lines until "Show more".
    notesBox.hidden = !v.notes;
    setText(notesText, v.notes);
    const long = notesNeedToggle(v.notes);
    notesToggle.hidden = !long;
    notesText.classList?.toggle?.('collapsed', long && !expanded);
    notesToggle.setAttribute('aria-expanded', String(long && expanded));
    setText(notesToggle, t(expanded ? 'update.showLess' : 'update.showMore'));
    releaseLink.hidden = !v.url;
    if (v.url && releaseLink.getAttribute('href') !== v.url) releaseLink.setAttribute('href', v.url);

    checkRadios(autoButtons, v.auto);
    for (const b of Object.values(autoButtons)) b.disabled = pending;
    setText(autoHint, t(`update.auto.${v.auto}Hint`));
  }

  watcher.onChange(render);
  onLanguageChange(render);
  render();
  return { el, render };
}

// ---------------------------------------------------------------- "new version" notice

/**
 * A toast with "See update" once per new version (not while updates are Off). onOpen() opens Settings at Updates.
 * `notify` defaults to the page's toast (web/ui/dom.js). -> unsubscribe
 */
export function mountUpdateNotice(watcher, { onOpen, notify = toast } = {}) {
  let notified = null;
  return watcher.onChange((update) => {
    if (!shouldNotify(update, notified)) return;
    notified = plainVersion(update.latest);
    notify(t('update.notice', { version: notified }), { action: { label: t('update.noticeOpen'), onClick: () => onOpen?.() } });
  });
}
