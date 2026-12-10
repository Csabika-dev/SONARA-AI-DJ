// "On this phone" casting: plays the live mix on a Chromecast or Google/Nest speaker. The pieces:
//  - the engine page (WebView) encodes the master output (src/cast/castEncoder.js) and emits 'castChunk' events;
//  - the native module (mobile/modules/sonara-cast) relays those bytes over Wi-Fi and drives the Cast session.
// This file only orders the steps and keeps one small state for the UI. Pure: native and link are injected.
//
// state: { available, phase: 'idle' | 'searching' | 'connecting' | 'casting', devices: [{ id, name }], device, error }
// error is a reason code ('youtube', 'not-running', 'ERR_CAST_NO_WIFI', ..., 'ended') the UI turns into words.

const IDLE = Object.freeze({ phase: 'idle', devices: [], device: '', error: null });

// Nothing found after this long: say so instead of searching forever (other Wi-Fi, speaker off, multicast blocked).
export const SEARCH_MS = 15_000;
// Connecting (stream, encoder, Cast session, the device loading the stream) gives up after this long.
export const CONNECT_MS = 30_000;

function codeOf(err) {
  return (err && (err.code || err.reason)) || 'failed';
}

/** Rejects with code ERR_CAST_TIMEOUT when promise has not settled within ms. */
function withTimeout(promise, ms, timers) {
  let id = null;
  const timeout = new Promise((_, reject) => {
    id = timers.setTimeout(() => reject(Object.assign(new Error('The device did not answer'), { code: 'ERR_CAST_TIMEOUT' })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => timers.clearTimeout(id));
}

const realTimers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) };

/**
 * createPhoneCast({ native, link, getSubtitle?, timers? }) → { getState, subscribe, search, endSearch, castTo, stop,
 *   onChunk(base64), onPageEnded(reason), onNativeState(event), onDevices(event), setRunning(bool) }
 */
export function createPhoneCast({ native, link, getSubtitle = () => '', timers = realTimers }) {
  let state = { available: !!native?.isAvailable?.(), ...IDLE };
  const subs = new Set();
  let attempt = 0;
  let searchTimer = null;

  function clearSearchTimer() {
    if (searchTimer !== null) timers.clearTimeout(searchTimer);
    searchTimer = null;
  }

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
    set({ phase: 'searching', devices: [], error: null });
    clearSearchTimer();
    searchTimer = timers.setTimeout(() => {
      searchTimer = null;
      if (state.phase !== 'searching' || state.devices.length) return;
      Promise.resolve().then(() => native.stopDiscovery()).catch(() => {});
      set({ ...IDLE, error: 'none-found' });
    }, SEARCH_MS);
    try {
      const devices = await native.startDiscovery();
      if (state.phase === 'searching' && Array.isArray(devices) && devices.length) {
        clearSearchTimer();
        set({ devices });
      }
    } catch (err) {
      clearSearchTimer();
      set({ ...IDLE, error: codeOf(err) });
    }
  }

  function endSearch() {
    clearSearchTimer();
    native.stopDiscovery();
    if (state.phase === 'searching') set({ phase: 'idle', devices: [] });
  }

  async function castTo(device) {
    if (!device?.id || state.phase === 'connecting' || state.phase === 'casting') return false;
    const mine = ++attempt;
    clearSearchTimer();
    set({ phase: 'connecting', device: device.name || '', error: null });
    try {
      const done = await withTimeout((async () => {
        const { url } = await native.openStream();
        if (mine !== attempt) return null;
        const page = await link.request('cast.start');
        if (!page?.ok) throw Object.assign(new Error('the engine cannot cast'), { code: page?.reason || 'failed' });
        if (mine !== attempt) return null;
        return native.castTo(device.id, { url, title: 'SONARA', subtitle: getSubtitle() || '' });
      })(), CONNECT_MS, timers);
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
    clearSearchTimer();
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
      if (state.devices.length) clearSearchTimer();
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
  ERR_CAST_TIMEOUT: 'cast.err.timeout',
  'none-found': 'cast.err.noneFound',
  ended: 'cast.ended',
  'set-ended': 'cast.setEnded',
  error: 'cast.err.stream',
};

/** The i18n key for a cast state's error/reason code (null: say nothing, e.g. the listener stopped it). */
export function castMessageKey(code) {
  if (!code || code === 'reload' || code === 'ERR_CAST_STOPPED' || code === 'ERR_CAST_REPLACED') return null;
  return ERROR_KEYS[code] || 'cast.err.failed';
}
