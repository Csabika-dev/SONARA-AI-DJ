// Android Auto for SONARA: the car shows the moods and what is playing, and its buttons drive SONARA.
// Pure mapping lives in ./carMap.js (tested); this file wires it to the remote context and the native module.
//
// The native side is the local Android Auto module (Media3 MediaLibraryService) with the JS API
// setMoods(list), setNowPlaying(meta), setPlaybackState({ playing, position }), setLabels?(labels), setCurrentMood?(id) and
// addListener('command', fn). It is autolinked from mobile/modules/ (no app.json plugin needed: its own
// AndroidManifest.xml declares the service and the com.google.android.gms.car.application meta-data). Without the
// native module (Expo Go, iOS, an older APK) the module's JS fallback keeps every call a harmless no-op.
//
// Both modes: "On this phone" (the car drives the phone's own engine through the local hub, same commands as the
// screens) and "Remote for my computer" (the car is one more controller of the computer's SONARA).
import { useEffect, useMemo, useRef } from 'react';
import * as AutoModule from '../modules/sonara-auto';
import * as MediaModule from '../modules/sonara-media';
import { resolveArtwork } from './client';
import { getLocale, t } from './i18n/index.js';
import { MOODS, moodLabel } from './moods';
import { useRemote } from './remote';
import { isLiveLink } from './mediaMap';
import { carCommandToRemote, carMoods, carNowPlaying, carPlayback, shouldPushPlayback } from './carMap.js';

const NOOP_SUBSCRIPTION = Object.freeze({ remove() {} });

/** The module that carries the car API (sonara-auto today; sonara-media if it ever takes the API over). */
function pickCarApi() {
  for (const m of [AutoModule, MediaModule]) {
    if (m && typeof m.setMoods === 'function' && typeof m.setNowPlaying === 'function') return m;
  }
  return null;
}

const Car = pickCarApi();

function call(name, arg) {
  if (!Car || typeof Car[name] !== 'function') return;
  try {
    Car[name](arg);
  } catch {
    /* the native side is reloading: the next push catches up */
  }
}

function listen(fn) {
  if (!Car || typeof Car.addListener !== 'function') return NOOP_SUBSCRIPTION;
  try {
    const sub = Car.addListener('command', fn);
    return sub && typeof sub.remove === 'function' ? sub : NOOP_SUBSCRIPTION;
  } catch {
    return NOOP_SUBSCRIPTION;
  }
}

/** Render once inside RemoteProvider or StandaloneProvider (while the main screens show). Renders nothing. */
export function CarBridge() {
  const { snapshot, pairing, command } = useRemote();
  const locale = getLocale();
  const live = isLiveLink(snapshot);
  const state = snapshot.state;

  const moods = useMemo(() => carMoods(MOODS), [locale]); // eslint-disable-line react-hooks/exhaustive-deps
  const moodIds = useMemo(() => moods.map((m) => m.id), [moods]);

  const latest = useRef({ state, command, moodIds, live });
  latest.current = { state, command, moodIds, live };
  const sentPlayback = useRef(null);
  const sentTrackKey = useRef('');

  // Labels and moods follow the app's language.
  useEffect(() => {
    call('setLabels', {
      moods: t('car.moods'),
      nowPlaying: t('car.nowPlaying'),
      nothingPlaying: t('car.nothingPlaying'),
      openApp: t('car.openApp'),
      changeMood: t('car.changeMood'),
    });
    call('setMoods', moods);
  }, [moods, locale]);

  // The mood SONARA is on, chosen anywhere (phone tabs, Drive, computer, car): the car's Change mood moves on from it.
  const currentMood = state && state.mood && typeof state.mood.id === 'string' ? state.mood.id : '';
  useEffect(() => {
    call('setCurrentMood', currentMood || null);
  }, [currentMood]);

  // Now playing: only when the track (or what it shows) changes.
  const nowPlaying = useMemo(
    () =>
      live
        ? carNowPlaying(state, {
            // No token: every app on the phone can read the car's metadata (carMap.js drops /api/ artwork).
            host: pairing && pairing.host,
            resolveArtwork,
            moodLabel,
            hostConnected: true,
          })
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [live, snapshot.stateVersion, pairing && pairing.host, locale]
  );
  useEffect(() => {
    const key = JSON.stringify(nowPlaying);
    if (key === sentTrackKey.current) return;
    sentTrackKey.current = key;
    call('setNowPlaying', nowPlaying);
    sentPlayback.current = null; // a new track: send its position at once
  }, [nowPlaying]);

  // Play state and position, rate-limited (the car extrapolates the position between pushes).
  useEffect(() => {
    const next = carPlayback(state, live);
    const now = Date.now();
    if (!shouldPushPlayback(sentPlayback.current, next, now)) return;
    sentPlayback.current = { ...next, at: now };
    call('setPlaybackState', { playing: next.playing, positionMs: next.positionMs });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, snapshot.stateVersion]);

  // The car's buttons.
  useEffect(() => {
    const sub = listen((cmd) => {
      const { state: s, command: send, moodIds: ids, live: isLive } = latest.current;
      if (!isLive) return;
      const next = carCommandToRemote(cmd, s, ids);
      if (next) send(next.cmd, next.args).catch(() => {});
    });
    return () => sub.remove();
  }, []);

  // Leaving the screens (unpaired, mode switch): the car shows nothing playing.
  useEffect(
    () => () => {
      call('setNowPlaying', null);
      call('setPlaybackState', { playing: false, positionMs: 0 });
      call('setCurrentMood', null);
    },
    []
  );

  return null;
}
