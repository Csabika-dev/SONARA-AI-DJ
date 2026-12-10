// "Cast" (Live view): plays the live mix on a Chromecast or Google/Nest speaker. Chrome's own device dialog picks the
// device; this page encodes the master output (src/cast/castEncoder.js) and uploads it to SONARA's server, which the
// Chromecast plays from over the local network (server/cast.js). While casting, this computer's speakers go quiet
// (the cast is a few seconds behind, so both together would echo). YouTube (simple) can't be cast: its sound never
// reaches SONARA's mixer.
//
// createCastFlow holds the logic without touching the DOM (Node-testable); createCastButton renders it.

import { h, setText, toast } from './dom.js';
import { currentAudioEngine } from '../../src/audio/engine.js';
import { castBlocker, createCastEncoder } from '../../src/cast/castEncoder.js';
import { loadCastSdk } from '../../src/cast/castSdk.js';
import { lm, onLanguageChange, t } from '../i18n/index.js';

export const CHUNK_TIMEOUT_MS = 10000;

const BLOCKER_KEYS = {
  youtube: 'cast.reason.youtube',
  'no-engine': 'cast.reason.noEngine',
  'no-recorder': 'cast.reason.noRecorder',
  'not-running': 'cast.reason.startFirst',
};

function errorText(err) {
  if (err?.code === 'CAST_UNSUPPORTED') return t('cast.reason.browser');
  if (err?.code === 'CAST_SDK_FAILED') return t('cast.reason.sdk');
  if (err?.code === 'NO_NETWORK') return t('cast.reason.network');
  return t('cast.failed', { error: lm(String(err?.message || err)) });
}

/** The Default Media Receiver load request for the live stream. */
export function buildLoadRequest(chromeApi, { url, title, subtitle }) {
  const media = new chromeApi.cast.media.MediaInfo(url, 'audio/webm');
  media.streamType = chromeApi.cast.media.StreamType.LIVE;
  const meta = new chromeApi.cast.media.MusicTrackMediaMetadata();
  meta.title = title;
  if (subtitle) meta.artist = subtitle;
  media.metadata = meta;
  const request = new chromeApi.cast.media.LoadRequest(media);
  request.autoplay = true;
  return request;
}

/**
 * createCastFlow({ controller, api, getEngine?, loadSdk?, MediaRecorderImpl?, notify? })
 *  → { update(state), toggle(), start(), stop(reason), view(), casting() }
 * `api` is the page's server API ({ post(path, body), raw(path, opts) }).
 */
export function createCastFlow({
  controller, api, getEngine = currentAudioEngine, loadSdk = () => loadCastSdk(),
  MediaRecorderImpl = globalThis.MediaRecorder, notify = (message, opts) => toast(message, opts),
} = {}) {
  let lastState = null;
  let phase = 'idle'; // 'idle' | 'connecting' | 'casting'
  let device = '';
  let encoder = null;
  let engine = null;
  let context = null; // cast.framework.CastContext
  let sdk = null;
  let listening = false;

  const safeEngine = () => { try { return getEngine?.() ?? null; } catch { return null; } };
  const blocker = () => castBlocker({ provider: lastState?.provider, running: !!lastState?.running, engine: safeEngine(), MediaRecorderImpl });

  function onSessionState(e) {
    const ended = sdk?.cast?.framework?.SessionState?.SESSION_ENDED;
    if (phase === 'casting' && e?.sessionState === ended) stop('device');
  }

  async function upload(bytes) {
    const res = await api.raw('/api/cast/chunk', {
      method: 'POST', body: bytes, timeout: CHUNK_TIMEOUT_MS, headers: { 'Content-Type': 'application/octet-stream' },
    });
    await res.text?.().catch(() => {});
  }

  async function start() {
    if (phase !== 'idle') return false;
    const why = blocker();
    if (why) { notify(t(BLOCKER_KEYS[why]), { error: true }); return false; }
    phase = 'connecting';
    try {
      sdk = await loadSdk();
      context = sdk.cast.framework.CastContext.getInstance();
      context.setOptions({
        receiverApplicationId: sdk.chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
        autoJoinPolicy: sdk.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
      });
      if (!listening) {
        context.addEventListener(sdk.cast.framework.CastContextEventType.SESSION_STATE_CHANGED, onSessionState);
        listening = true;
      }
      try {
        await context.requestSession();
      } catch (err) {
        // The listener closed Chrome's device dialog: not an error.
        if (String(err?.code ?? err) === 'cancel') { phase = 'idle'; return false; }
        throw err;
      }
      const session = context.getCurrentSession();
      if (!session) throw new Error('no cast device');
      const stream = await api.post('/api/cast/start', {});
      if (!stream?.url) throw Object.assign(new Error('no network address'), { code: 'NO_NETWORK' });
      engine = safeEngine();
      encoder = createCastEncoder({
        engine, MediaRecorderImpl, onChunk: upload,
        onError: (err) => { if (phase !== 'idle') { notify(errorText(err), { error: true }); stop('error'); } },
      });
      encoder.start();
      const mood = lastState?.mood?.label || '';
      await session.loadMedia(buildLoadRequest(sdk.chrome, { url: stream.url, title: 'SONARA', subtitle: mood }));
      engine?.setLocalMute?.(true);
      device = session.getCastDevice?.()?.friendlyName || '';
      phase = 'casting';
      notify(t('cast.started', { device: device || 'Chromecast' }));
      return true;
    } catch (err) {
      await teardown();
      notify(errorText(err), { error: true });
      return false;
    }
  }

  async function teardown({ endSession = true } = {}) {
    encoder?.stop();
    encoder = null;
    engine?.setLocalMute?.(false);
    engine = null;
    phase = 'idle';
    device = '';
    await api.post('/api/cast/stop', {}).catch(() => {});
    if (endSession) { try { context?.endCurrentSession(true); } catch { /* already gone */ } }
  }

  async function stop(reason = 'user') {
    if (phase === 'idle') return false;
    await teardown({ endSession: reason !== 'device' });
    if (reason === 'device') notify(t('cast.ended'));
    else if (reason === 'set-ended') notify(t('cast.setEnded'));
    else if (reason === 'user') notify(t('cast.stopped'));
    return true;
  }

  return {
    update(state) {
      const wasRunning = !!lastState?.running;
      lastState = state;
      if (wasRunning && !state?.running && phase === 'casting') stop('set-ended');
    },
    toggle: () => (phase === 'idle' ? start() : stop('user')),
    start,
    stop,
    casting: () => phase === 'casting',
    view() {
      const why = phase === 'idle' ? blocker() : null;
      return {
        phase,
        device,
        disabled: phase === 'connecting' || !!why,
        permanent: why === 'youtube',
        reason: why ? t(BLOCKER_KEYS[why]) : '',
      };
    },
  };
}

/**
 * createCastButton({ controller, api, ...createCastFlow options }) → { el, update(state), flow, dispose() }
 * Subscribes to the controller itself, so the Live view only has to place `el`.
 */
export function createCastButton({ controller, api, ...options } = {}) {
  const flow = createCastFlow({ controller, api, ...options });
  const label = h('span.cast-label', {}, t('cast.cast'));
  const button = h('button.btn-ghost.cast-btn', {
    type: 'button', 'aria-pressed': 'false',
    onclick: () => { flow.toggle().finally(render); render(); },
  }, h('span.cast-icon', { 'aria-hidden': 'true' }), label);
  const el = h('div.cast', { dataset: { state: 'idle' } }, button);

  function render() {
    const v = flow.view();
    setText(label, v.phase === 'casting' ? t('cast.stop') : v.phase === 'connecting' ? t('cast.connecting') : t('cast.cast'));
    button.disabled = v.disabled;
    button.setAttribute('aria-pressed', String(v.phase === 'casting'));
    button.title = v.phase === 'casting' ? t('cast.on', { device: v.device || 'Chromecast' }) : (v.reason || t('cast.title'));
    el.dataset.state = v.phase === 'idle' && v.disabled ? 'disabled' : v.phase;
  }

  function update(state) {
    flow.update(state);
    render();
  }

  const unsubscribe = typeof controller?.subscribe === 'function' ? controller.subscribe(update) : null;
  const offLang = onLanguageChange(() => render());
  try { update(controller?.getState?.() ?? null); } catch { render(); }

  return {
    el, update, flow,
    dispose() {
      unsubscribe?.();
      offLang();
    },
  };
}
