// Error shapes that say the *playback setup* is broken, not the track. Dependency-free on purpose: the web UI
// (web/analysisTracker.js) imports this without pulling in the engine graph, which app.js loads dynamically so a
// load failure can show a boot error. Keep in sync with SETUP_ERROR_CODES in session.js (a test checks it).

export const SETUP_ERROR_CODES = new Set([
  'EXTENSION_NOT_FOUND', 'EXTENSION_UNAVAILABLE', 'EXTENSION_RESTARTED', 'NOT_PAIRED', 'NO_MEDIA_DEVICES',
  'CAPTURE_FAILED', 'CAPTURE_TIMEOUT', 'NEEDS_GESTURE', 'ALREADY_CAPTURED', 'GET_USER_MEDIA_FAILED',
  'DECK_NOT_OPEN', 'DECK_NOT_READY', 'DECK_CLOSED', 'DECK_DISCONNECTED', 'DECK_LOST', 'STREAM_ENDED',
  'NAVIGATED_AWAY', 'TIMEOUT',
]);

export const isSetupError = (e) => !!e && (e.setup === true || SETUP_ERROR_CODES.has(e.code));
