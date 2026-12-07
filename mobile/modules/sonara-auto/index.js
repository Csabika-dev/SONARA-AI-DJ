// JS side of the local "SonaraAuto" native module (Android only): Android Auto browsing ("Moods", "Now playing")
// and car controls for SONARA through a Media3 MediaLibraryService. The audio itself plays elsewhere (the
// standalone WebView or the computer), so the car's play/pause/next/previous/mood choices arrive as 'command'
// events. Without the native module (Expo Go, iOS, web, tests) the same API is a pure JS fallback.
import { requireOptionalNativeModule } from 'expo';
import { createSonaraAuto } from './src/core.js';

const api = createSonaraAuto(requireOptionalNativeModule('SonaraAuto'));

export const isAvailable = api.isAvailable;
/** [{ id, name|label, subtitle|hint?, artworkUrl? }] -> shown under "Moods" in the car. */
export const setMoods = api.setMoods;
/** { id?, title, artist, album?, artworkUrl, duration (s) | durationMs, playing?, position (s) | positionMs? } or null. */
export const setNowPlaying = api.setNowPlaying;
/** { playing, position (s) | positionMs }. */
export const setPlaybackState = api.setPlaybackState;
/** { moods, nowPlaying, nothingPlaying, openApp, changeMood } in the app's language (defaults follow the phone: en/hu). */
export const setLabels = api.setLabels;
/** The id of the mood SONARA is on (or null): the car's Change mood button moves on from it. */
export const setCurrentMood = api.setCurrentMood;
/** addListener('command', ({ type, moodId }) => ...) -> { remove() }. */
export const addListener = api.addListener;
export const dispatchCommand = api.dispatchCommand;
export const getState = api.getState;
