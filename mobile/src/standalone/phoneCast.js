// "On this phone" casting: plays the live mix on a Chromecast or Google/Nest speaker. The pieces:
//  - the engine page (WebView) encodes the master output (src/cast/castEncoder.js) and emits 'castChunk' events;
//  - the native module (mobile/modules/sonara-cast) relays those bytes over Wi-Fi and drives the Cast session.
// This file only orders the steps and keeps one small state for the UI. Pure: native and link are injected.
//
// state: { available, phase: 'idle' | 'searching' | 'connecting' | 'casting', devices: [{ id, name }], device, error }
// error is a reason code ('youtube', 'not-running', 'ERR_CAST_NO_WIFI', ..., 'ended') the UI turns into words.

const IDLE = Object.freeze({ phase: 'idle', devices: [], device: '', error: null });

function codeOf(err) {
  return (err && (err.code || err.reason)) || 'failed';
}

/**
 * createPhoneCast({ native, link, getSubtitle? }) → { getState, subscribe, search, endSearch, castTo, stop,
 *   onChunk(base64), onPageEnded(reason), onNativeState(event), onDevices(event), setRunning(bool) }
 */
export function createPhoneCast({ native, link, getSubtitle = () => '' }) {
  let state = { available: !!native?.isAvailable?.(), ...IDLE };
  const subs = new Set();
  let attempt = 0;

  function set(patch) {
    state = { ...state, ...patch };
    for (const fn of [...subs]) fn();
  }

  async function quietStop() {
    await link.request('cast.stop').catch(() => {});
    await Promise.resolve().then(() => native.stop()).catch(() => {});
  }

  async function search() {
    if (!state.available || state.phase === 'connecting' || state.phase === 'casting') return;
    set({ phase: 'searching', error: null });
    try {
      const devices = await native.startDiscovery();
      if (state.phase === 'searching') set({ devices });
    } catch (err) {
      set({ ...IDLE, error: codeOf(err) });
    }
  }

  function endSearch() {
    native.stopDiscovery();
    if (state.phase === 'searching') set({ phase: 'idle', devices: [] });
  }

  async function castTo(device) {
    if (!device?.id || state.phase === 'connecting' || state.phase === 'casting') return false;
    const mine = ++attempt;
    set({ phase: 'connecting', device: device.name || '', error: null });
    try {
      const { url } = await native.openStream();
      const page = await link.request('cast.start');
      if (!page?.ok) throw Object.assign(new Error('the engine cannot cast'), { code: page?.reason || 'failed' });
      const done = await native.castTo(device.id, { url, title: 'SONARA', subtitle: getSubtitle() || '' });
      if (mine !== attempt) return false; // stopped meanwhile
      await link.request('cast.mute', { on: true });
      native.stopDiscovery();
      set({ phase: 'casting', devices: [], device: done?.device || device.name || '' });
      return true;
    } catch (err) {
      if (mine !== attempt) return false;
      await quietStop();
      set({ ...IDLE, error: codeOf(err) });
      return false;
    }
  }

  async function stop(reason = null) {
    attempt += 1;
    const was = state.phase;
    set({ ...IDLE, error: reason });
    if (was === 'searching') native.stopDiscovery();
    await quietStop();
  }

  return {
    getState: () => state,
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    search,
    endSearch,
    castTo,
    stop,
    onChunk(base64) {
      if (state.phase === 'connecting' || state.phase === 'casting') native.push(base64);
    },
    /** The engine page stopped encoding on its own (error) or was reloaded. */
    onPageEnded(reason = 'error') {
      if (state.phase === 'connecting' || state.phase === 'casting') stop(reason);
    },
    /** The device ended the session (someone stopped it on the TV, Wi-Fi dropped). */
    onNativeState(e) {
      if (e?.state === 'idle' && state.phase === 'casting') stop('ended');
    },
    onDevices(e) {
      if (state.phase === 'searching') set({ devices: Array.isArray(e?.devices) ? e.devices : [] });
    },
    setRunning(running) {
      if (!running && (state.phase === 'casting' || state.phase === 'connecting')) stop('set-ended');
    },
  };
}

const ERROR_KEYS = {
  youtube: 'cast.err.youtube',
  'not-running': 'cast.err.startFirst',
  'no-engine': 'cast.err.engine',
  'no-recorder': 'cast.err.engine',
  ERR_CAST_NO_WIFI: 'cast.err.wifi',
  ERR_CAST_UNAVAILABLE: 'cast.err.unavailable',
  ERR_CAST_NO_DEVICE: 'cast.err.gone',
  ERR_CAST_CONNECT: 'cast.err.connect',
  ERR_CAST_LOAD: 'cast.err.play',
  ended: 'cast.ended',
  'set-ended': 'cast.setEnded',
  error: 'cast.err.stream',
};

/** The i18n key for a cast state's error/reason code (null: say nothing, e.g. the listener stopped it). */
export function castMessageKey(code) {
  if (!code || code === 'reload' || code === 'ERR_CAST_STOPPED' || code === 'ERR_CAST_REPLACED') return null;
  return ERROR_KEYS[code] || 'cast.err.failed';
}
