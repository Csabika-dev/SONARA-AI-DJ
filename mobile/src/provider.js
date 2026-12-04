// Pure JavaScript (no React Native imports) so it can be tested with node:test.
// Reads the music source and its capabilities from DJState (docs/ARCHITECTURE.md §DJState,
// docs/CONTRACTS.md §6). Capabilities always come from the host's state, never from the provider id.

import { t } from './i18n/index.js';

const LABEL_KEYS = {
  local: 'provider.local',
  youtube: 'provider.youtube',
  'youtube-capture': 'provider.youtube-capture',
};

/** Plain-language name of the music source, or null when the host has not said. */
export function providerLabel(provider) {
  if (typeof provider !== 'string' || !provider) return null;
  return Object.prototype.hasOwnProperty.call(LABEL_KEYS, provider) ? t(LABEL_KEYS[provider]) : null;
}

/** `{ eq, fx, tempo }` as booleans, taken only from `state.capabilities`. Missing → false. */
export function capabilitiesOf(state) {
  const c = state && typeof state.capabilities === 'object' && state.capabilities ? state.capabilities : {};
  return { eq: c.eq === true, fx: c.fx === true, tempo: c.tempo === true };
}

/**
 * One-line explanation shown when a sound control is unavailable (`kind` = 'eq' | 'fx').
 * Returns null when the control works.
 */
export function soundNote(state, kind = 'eq') {
  const caps = capabilitiesOf(state);
  if (kind === 'fx' ? caps.fx : kind === 'any' ? caps.eq || caps.fx : caps.eq) return null;
  const provider = state && state.provider;
  if (provider === 'youtube') {
    return t('sound.noteYoutube');
  }
  if (provider === 'youtube-capture') {
    return t('sound.noteCapture');
  }
  return t('sound.noteSource');
}
