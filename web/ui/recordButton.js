// "Record this mix" (Live view): records the master output (post-limiter, exactly what you hear) and, on Stop, saves
// the audio file through the browser's download, then offers a cue sheet (.txt tracklist, times from the start of the
// recording) behind a "Save tracklist" button, so that second download is started by a click. Nothing is uploaded. Only sources whose audio runs through Web Audio can be recorded (Your music,
// YouTube Music full mixing); with plain YouTube (iframe players) the button stays disabled and says why.
//
// createRecordFlow holds the logic without touching the DOM (Node-testable); createRecordButton renders it.

import { h, setText, setFlag, toast } from './dom.js';
import { currentAudioEngine } from '../../src/audio/engine.js';
import {
  createMixRecorder, createCueTracker, recordingSupport, recordingFilename, cueSheetFilename, buildCueSheet,
  formatBytes, formatDuration, MAX_MIX_SECONDS,
} from '../../src/audio/mixRecorder.js';
import { L, lm, onLanguageChange, t } from '../i18n/index.js';

/** Why a recording stopped on its own (dictionary keys; the text follows the UI language). */
const STOP_REASONS = {
  limit: () => t('rec.stop.limit', { hours: MAX_MIX_SECONDS / 3600 }),
  'size-limit': () => t('rec.stop.size'),
  'set-ended': () => t('rec.stop.setEnded'),
  error: () => t('rec.stop.error'),
};

/** Saves a Blob through a temporary <a download> (local only: an object URL never leaves the page). */
export function downloadBlob(blob, filename, { doc = globalThis.document, URLImpl = globalThis.URL } = {}) {
  const url = URLImpl.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  doc.body.append(a);
  a.click();
  a.remove();
  // Revoke later: the download may still be reading the blob.
  setTimeout(() => URLImpl.revokeObjectURL(url), 60000);
}

/**
 * createRecordFlow({ controller, getEngine?, MediaRecorderImpl?, BlobImpl?, now?, timers?, download?, notify?, maxSeconds? })
 *  → { update(state), toggle(), start(), stop(reason), view(), recording() }
 * `download(blob, filename)` saves a file; `notify(message, { error })` tells the listener.
 */
export function createRecordFlow({
  controller, getEngine = currentAudioEngine, MediaRecorderImpl = globalThis.MediaRecorder, BlobImpl = globalThis.Blob,
  now = () => Date.now(), timers, download = (blob, name) => downloadBlob(blob, name),
  notify = (message, opts) => toast(message, opts), maxSeconds = MAX_MIX_SECONDS,
} = {}) {
  let lastState = null;
  let recorder = null;
  let cue = null;
  let meta = null;      // { mood, date }
  let busy = false;     // start/stop in flight
  let saving = null;    // stop promise
  let pendingCue = null; // { blob, filename }: the last recording's cue sheet, saved on a user click

  /** Saves the last recording's cue sheet. Call it from a click so the browser treats it as user-started. */
  function saveCueSheet() {
    if (!pendingCue) return false;
    download(pendingCue.blob, pendingCue.filename);
    return true;
  }

  const readSetlist = () => {
    try { return controller?.session?.getSetlist?.() ?? null; } catch { return null; }
  };
  const isRecording = () => !!recorder && recorder.status().state !== 'idle';
  const recSeconds = () => (recorder ? recorder.status().seconds : 0);

  function support() {
    const engine = safeEngine();
    return recordingSupport({ provider: lastState?.provider, running: !!lastState?.running, engine, MediaRecorderImpl });
  }

  function safeEngine() {
    try { return getEngine?.() ?? null; } catch { return null; }
  }

  async function start() {
    if (busy || isRecording()) return false;
    const s = support();
    if (!s.ok) { notify(s.reason, { error: true }); return false; }
    busy = true;
    pendingCue = null; // a new recording replaces the previous offer
    try {
      recorder = createMixRecorder({
        engine: safeEngine(), MediaRecorderImpl, BlobImpl, now, maxSeconds,
        ...(timers ? { timers } : {}),
        onAutoStop: (p, reason) => { finishSave(p, reason); },
      });
      meta = { mood: lastState?.mood?.label || 'Mix', date: new Date(now()) };
      cue = createCueTracker();
      const { format } = await recorder.start();
      if (!lastState?.running) {
        // The set ended while the recorder was still starting (the WAV worklet loads on first use): close the tap
        // instead of leaving an unreachable recorder running until its 3-hour auto-stop.
        const r = recorder;
        recorder = null;
        cue = null;
        meta = null;
        await r.stop('set-ended').catch(() => null);
        notify(t('rec.endedBeforeStart'));
        return false;
      }
      cue.observe({ setlist: readSetlist(), paused: !!lastState?.paused, recSeconds: 0 });
      notify(format === 'wav' ? t('rec.startedWav') : t('rec.started'));
      return true;
    } catch (err) {
      recorder = null;
      cue = null;
      notify(t('rec.startFailed', { error: lm(String(err?.message || err)) }), { error: true });
      return false;
    } finally {
      busy = false;
    }
  }

  function stop(reason = 'user') {
    if (saving) return saving;
    if (!isRecording()) return Promise.resolve(null);
    return finishSave(recorder.stop(reason), reason);
  }

  /** Waits for the recorder's result, then downloads the audio and the cue sheet. */
  function finishSave(resultPromise, reason) {
    if (saving) return saving;
    const tracker = cue;
    const info = meta;
    saving = (async () => {
      busy = true;
      try {
        const result = await resultPromise;
        const setlist = readSetlist();
        tracker?.observe({ setlist, paused: !!lastState?.paused, recSeconds: result.seconds });
        tracker?.finish(result.seconds);
        const filename = recordingFilename({ mood: info?.mood, date: info?.date, ext: result.ext });
        const { offset, pauses } = tracker ? tracker.mapping() : { offset: null, pauses: [] };
        const text = buildCueSheet({ setlist, offset, pauses, seconds: result.seconds, filename, mood: info?.mood, date: info?.date });
        download(result.blob, filename);
        // The cue sheet is NOT downloaded here: a second automatic download (after an await, or with no click at all
        // on an auto-stop) trips the browser's multiple-downloads block. It waits for a click on "Save tracklist".
        pendingCue = { blob: new BlobImpl([text], { type: 'text/plain;charset=utf-8' }), filename: cueSheetFilename(filename) };
        const note = STOP_REASONS[result.reason || reason]?.();
        notify(`${note ? `${note} ` : ''}${t('rec.saved', { filename, size: formatBytes(result.bytes) })}`,
          { error: result.reason === 'error' });
        return { ...result, filename, cueSheet: text };
      } catch (err) {
        notify(t('rec.saveFailed', { error: lm(String(err?.message || err)) }), { error: true });
        return null;
      } finally {
        recorder = null;
        cue = null;
        meta = null;
        saving = null;
        busy = false;
      }
    })();
    return saving;
  }

  return {
    update(state) {
      lastState = state || null;
      if (!isRecording() || saving) return;
      if (!state?.running) { stop('set-ended'); return; }
      cue?.observe({ setlist: readSetlist(), paused: !!state.paused, recSeconds: recSeconds() });
      recorder.checkLimit();
    },
    toggle() { return isRecording() ? stop('user') : start(); },
    start,
    stop,
    saveCueSheet,
    recording: isRecording,
    /** What the button shows. */
    view() {
      const rec = isRecording();
      const st = recorder ? recorder.status() : null;
      const s = support();
      return {
        recording: rec,
        saving: !!saving,
        disabled: !!saving || busy || (!rec && !s.ok),
        reason: rec ? '' : lm(s.reason),
        permanent: !rec && s.permanent,
        label: saving ? t('rec.saving') : rec ? t('rec.stopLabel') : t('rec.record'),
        status: rec && st ? `${formatDuration(st.seconds)} · ${formatBytes(st.bytes)}` : '',
        format: st?.format ?? null,
        cueSheet: !rec && !saving && pendingCue ? pendingCue.filename : null,
      };
    },
  };
}

/**
 * createRecordButton({ controller, ...createRecordFlow options }) → { el, update(state), flow, dispose() }
 * Subscribes to the controller itself, so the Live view only has to place `el`.
 */
export function createRecordButton({ controller, ...options } = {}) {
  const flow = createRecordFlow({ controller, ...options });
  const dot = h('span.rec-dot', { 'aria-hidden': 'true' });
  const label = h('span.rec-label', {}, t('rec.record'));
  const button = h('button.btn-ghost.rec-btn', { type: 'button', 'aria-pressed': 'false', onclick: () => { flow.toggle().finally(render); render(); } }, dot, label);
  const status = h('span.rec-status', { 'aria-hidden': 'true' });
  const note = h('span.rec-note', { hidden: true });
  const cueButton = h('button.btn-ghost.rec-cue', {
    type: 'button', hidden: true, title: L('rec.cueTitle'),
    onclick: () => { flow.saveCueSheet(); },
  }, L('rec.saveTracklist'));
  const el = h('div.rec', { dataset: { state: 'idle' } }, button, status, cueButton, note);

  function render() {
    const v = flow.view();
    setText(label, v.label);
    button.disabled = v.disabled;
    button.setAttribute('aria-pressed', String(v.recording));
    button.setAttribute('aria-label', v.recording ? t('rec.stopAria', { status: v.status }) : t('rec.recordAria'));
    button.title = v.recording ? t('rec.stopTitle') : (v.reason || t('rec.recordTitle'));
    el.dataset.state = v.saving ? 'saving' : v.recording ? 'recording' : v.disabled ? 'disabled' : 'idle';
    setText(status, v.status ? `REC ${v.status}` : '');
    setFlag(status, 'hidden', !v.status);
    // A source that can never be recorded gets a visible reason; "start a set first" only needs the tooltip.
    setText(note, v.permanent ? v.reason : '');
    setFlag(note, 'hidden', !v.permanent);
    setFlag(cueButton, 'hidden', !v.cueSheet);
    cueButton.setAttribute('aria-label', v.cueSheet ? t('rec.cueAria', { filename: v.cueSheet }) : t('rec.saveTracklist'));
  }

  function update(state) {
    flow.update(state);
    render();
  }

  const unsubscribe = typeof controller?.subscribe === 'function' ? controller.subscribe(update) : null;
  const offLang = onLanguageChange(() => render());
  try { update(controller?.getState?.() ?? null); } catch { render(); }

  const onBeforeUnload = (e) => {
    if (!flow.recording()) return;
    e.preventDefault();
    e.returnValue = ''; // leaving now would lose the recording
  };
  globalThis.window?.addEventListener?.('beforeunload', onBeforeUnload);

  return {
    el, update, flow,
    dispose() {
      unsubscribe?.();
      offLang();
      globalThis.window?.removeEventListener?.('beforeunload', onBeforeUnload);
    },
  };
}
