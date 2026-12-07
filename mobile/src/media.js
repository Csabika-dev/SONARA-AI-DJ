// React Native bridge between SONARA's remote state and the phone's media session (modules/sonara-media):
// lock-screen / control-centre controls, hardware volume keys and the experimental rear-screen remote.
// Pure logic lives in ./mediaMap.js (tested); this file only wires it to React, AppState and the native module.
// Without the native module (Expo Go, iOS, web) everything here is a no-op.
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { AppState, PermissionsAndroid, Platform } from 'react-native';
import * as Media from '../modules/sonara-media';
import { resolveArtwork, throttle } from './client';
import { t } from './i18n/index.js';
import { moodLabel } from './moods';
import { useRemote } from './remote';
import { loadMediaSettings, saveMediaSettings } from './storage';
import {
  DEFAULT_MEDIA_SETTINGS,
  MEDIA_VOLUME_STEPS,
  isLiveLink,
  metadataFromState,
  normalizeMediaSettings,
  shouldApplyServerVolume,
  shouldRunSession,
  stepsToValue,
  transportToCommand,
} from './mediaMap';

const VOLUME_SEND_MS = 80;
const VOLUME_IDLE_FLUSH_MS = 300;

// ---------------------------------------------------------------------------
// Settings store: one module-level copy shared by MediaBridge and MediaSettings.
// ---------------------------------------------------------------------------

let store = { settings: { ...DEFAULT_MEDIA_SETTINGS }, ready: false };
let loading = null;
const listeners = new Set();

function emitStore() {
  for (const l of [...listeners]) l();
}

function subscribeStore(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const getStore = () => store;

function ensureLoaded() {
  if (!loading) {
    loading = loadMediaSettings()
      .then((raw) => {
        // A change made before loading finished wins over the stored value.
        store = { settings: store.ready ? store.settings : normalizeMediaSettings(raw), ready: true };
      })
      .catch(() => {
        store = { ...store, ready: true };
      })
      .finally(emitStore);
  }
  return loading;
}

export function setMediaSetting(key, value) {
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_MEDIA_SETTINGS, key)) return;
  const settings = { ...store.settings, [key]: !!value };
  store = { settings, ready: true };
  emitStore();
  saveMediaSettings(settings);
}

/** -> { settings, setSetting(key, bool), ready } shared by every component that uses it. */
export function useMediaSettings() {
  useEffect(() => {
    ensureLoaded();
  }, []);
  const snap = useSyncExternalStore(subscribeStore, getStore, getStore);
  return { settings: snap.settings, ready: snap.ready, setSetting: setMediaSetting };
}

// ---------------------------------------------------------------------------
// MediaBridge
// ---------------------------------------------------------------------------

const available = () => Platform.OS === 'android' && Media.isAvailable();

async function askNotificationsOnce(settings) {
  if (settings.notifAsked) return;
  // Android 13+ asks at runtime. A denial is not fatal: media-session notifications are exempt.
  if (Platform.OS !== 'android' || !(Number(Platform.Version) >= 33)) return;
  const perm = PermissionsAndroid && PermissionsAndroid.PERMISSIONS && PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
  if (!perm) return;
  setMediaSetting('notifAsked', true);
  try {
    await PermissionsAndroid.request(perm, {
      title: 'SONARA',
      message: t('media.notifPermission'),
      buttonPositive: t('media.ok'),
    });
  } catch {
    /* ignore */
  }
}

/** Render once inside RemoteProvider (only while paired) or StandaloneProvider. Renders nothing. */
export function MediaBridge() {
  const { snapshot, pairing, command } = useRemote();
  const { settings: saved, ready } = useMediaSettings();
  const enabled = available();
  // "On this phone" the phone itself is the audio source: the volume keys stay with Android (STREAM_MUSIC, also for
  // Bluetooth and the car) instead of moving the engine page's master gain.
  const phoneMode = !!(pairing && pairing.local);
  const settings = useMemo(() => (phoneMode ? { ...saved, volumeKeys: false } : saved), [saved, phoneMode]);

  // Paired with a computer, or "On this phone" (pairing.local): there the session also keeps the app, and so the
  // engine page that plays the music, alive while the screen is off.
  const paired = !!(pairing && pairing.token && (pairing.host || pairing.local));
  const hostConnected = isLiveLink(snapshot);
  const wantRun = enabled && ready && shouldRunSession({ settings, paired, connected: hostConnected });
  // Once running, a short disconnect does not stop the session: Android does not let us start it again
  // from the background. It stops when unpaired, when both settings are off, or on unmount.
  const keepRun = enabled && ready && paired && (settings.lockScreen || settings.volumeKeys);

  const running = useRef(false);
  const starting = useRef(false);
  const appState = useSyncExternalStore(subscribeAppState, getAppState, getAppState);

  // Latest values for the native event handlers (registered once).
  const latest = useRef({ snapshot, command, settings, keepRun, pairing });
  latest.current = { snapshot, command, settings, keepRun, pairing };
  const alive = useRef(true);

  const lastLocalAt = useRef(-Infinity);
  const lastLocalValue = useRef(null);

  const sendVolume = useMemo(() => {
    const send = throttle((v) => {
      latest.current.command('setVolume', { value: v }).catch(() => {});
    }, VOLUME_SEND_MS);
    let idle = null;
    const fn = (v) => {
      send(v);
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => {
        idle = null;
        send.flush();
      }, VOLUME_IDLE_FLUSH_MS);
    };
    fn.cancel = () => {
      if (idle) clearTimeout(idle);
      idle = null;
      send.cancel();
    };
    return fn;
  }, []);

  // Start / stop the native session.
  useEffect(() => {
    if (!enabled) return;
    if (!running.current && !starting.current && wantRun && appState === 'active') {
      starting.current = true;
      (async () => {
        await askNotificationsOnce(latest.current.settings);
        const ok = await Media.start({
          volumeSteps: MEDIA_VOLUME_STEPS,
          volumeKeys: !!latest.current.settings.volumeKeys,
          channelName: t('media.channelName'),
          channelDescription: t('media.channelDescription'),
          labels: {
            play: t('media.play'),
            pause: t('media.pause'),
            next: t('media.next'),
            stop: t('media.stop'),
            openApp: t('media.openApp'),
          },
        });
        starting.current = false;
        running.current = ok;
        if (ok && (!alive.current || !latest.current.keepRun)) {
          // Turned off or unpaired while starting.
          running.current = false;
          Media.stop();
        } else if (ok) {
          pushUpdate();
          Media.setVolumeKeysEnabled(!!latest.current.settings.volumeKeys);
        }
      })();
    } else if (running.current && !keepRun) {
      running.current = false;
      Media.stop();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, wantRun, keepRun, appState]);

  // Stop on unmount (unpaired / app closing).
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      sendVolume.cancel();
      if (running.current || starting.current) {
        running.current = false;
        Media.stop();
      }
    };
  }, [sendVolume]);

  function pushUpdate() {
    const { snapshot: snap, settings: st, pairing: pr } = latest.current;
    const info = metadataFromState(snap.state, {
      host: pr && pr.host,
      token: pr && pr.token,
      resolveArtwork,
      moodLabel,
      hostConnected: snap.hostConnected === true,
    });
    // Offline (relay or computer): report paused, so Android gives the volume keys back to the phone.
    if (!isLiveLink(snap)) info.playing = false;
    if (lastLocalValue.current != null && !shouldApplyServerVolume(lastLocalAt.current, Date.now())) {
      info.volume = lastLocalValue.current;
    }
    info.showOnLockScreen = !!st.lockScreen;
    Media.update(info);
  }

  // Every new state (and connection change) goes to the session.
  useEffect(() => {
    if (!enabled) return;
    pushUpdate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, snapshot.stateVersion, snapshot.hostConnected, snapshot.status, settings.lockScreen]);

  // Volume keys on/off.
  useEffect(() => {
    if (!enabled) return;
    Media.setVolumeKeysEnabled(!!settings.volumeKeys);
  }, [enabled, settings.volumeKeys]);

  // Native events: volume keys / system panel / rear screen, and transport buttons.
  useEffect(() => {
    if (!enabled) return undefined;
    const vol = Media.addListener('onVolume', (e) => {
      // Offline: drop the press instead of toasting an error for every key press.
      if (!isLiveLink(latest.current.snapshot)) return;
      const v = stepsToValue(e && e.steps, e && e.max);
      lastLocalAt.current = Date.now();
      lastLocalValue.current = v;
      sendVolume(v);
    });
    const transport = Media.addListener('onTransport', (e) => {
      const { snapshot: snap, command: cmd } = latest.current;
      const next = transportToCommand(e && e.action, snap.state);
      if (next) cmd(next.cmd, next.args).catch(() => {});
    });
    return () => {
      vol.remove();
      transport.remove();
    };
  }, [enabled, sendVolume]);

  return null;
}

function subscribeAppState(listener) {
  const sub = AppState.addEventListener('change', listener);
  return () => sub.remove();
}

const getAppState = () => AppState.currentState;
