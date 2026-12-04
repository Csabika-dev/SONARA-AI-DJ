// Pure JavaScript (no React Native imports) so it can be tested with node:test.
// Reads the music source and its capabilities from DJState (docs/ARCHITECTURE.md §DJState,
// docs/CONTRACTS.md §6). Capabilities always come from the host's state, never from the provider id.

const LABELS = {
  local: 'Your music',
  youtube: 'YouTube Music',
  'youtube-capture': 'YouTube Music · full mixing',
};

/** Plain-language name of the music source, or null when the host has not said. */
export function providerLabel(provider) {
  if (typeof provider !== 'string' || !provider) return null;
  return LABELS[provider] || null;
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
    return 'Sound controls need your own music files or YouTube Music with full mixing (set up on your computer).';
  }
  if (provider === 'youtube-capture') {
    return 'Sound controls are not available right now — check the deck connection on your computer.';
  }
  return 'Sound controls are not available with the current music source.';
}
