// Deck doctor for "YouTube Music (full mixing)": when a running set has no track playing for too long (a deck tab
// that stopped answering, a stale tab, an older SONARA page holding the decks), it repairs the decks by itself and,
// if that does not help, falls back to plain YouTube Music so the music keeps going.
//
//   stuck ≥ softAfterMs  → repair({ hard: false }): close other SONARA pages and stray deck tabs, reload dead decks
//   stuck ≥ hardAfterMs  → repair({ hard: true }):  close both deck tabs and open fresh ones
//   stuck ≥ fallbackAfterMs → fallback(): switch to plain YouTube Music and start the same vibe there
//
// Pure: no DOM and no timers of its own; app.js calls check() on every tick, so it is tested in Node.

export const DOCTOR_DEFAULTS = Object.freeze({ softAfterMs: 20_000, hardAfterMs: 45_000, fallbackAfterMs: 75_000 });

/**
 * Session status lines that mean the decks (not the tracks) are the problem (src/providers/capturePerformer.js
 * describeCaptureError, via the session's setup-error status). "Planning the journey", "Finding music", loading
 * and ads never match, so a slow start is never "stuck".
 */
export const DECK_TROUBLE = /not responding yet|stopped responding|deck tabs are closed|disconnected|click the SONARA icon|SONARA Capture was reloaded|controls the decks/i;

/** A capture set is stuck when it runs, is not paused, and the session reports a deck problem. */
export function isStuck(state) {
  return !!state && state.running === true && state.paused !== true && DECK_TROUBLE.test(String(state.status || ''));
}

/**
 * createDeckDoctor({ repair, fallback, notify, clock, ...DOCTOR_DEFAULTS })
 *  - repair({ hard }) → Promise: the bridge's repairDecks
 *  - fallback() → Promise: switch to plain YouTube and restart the vibe
 *  - notify(key): 'repairing' | 'resetting' | 'fallback' | 'fixed', for a toast
 */
export function createDeckDoctor({
  repair, fallback, notify = () => {}, clock = { now: () => Date.now() },
  softAfterMs = DOCTOR_DEFAULTS.softAfterMs, hardAfterMs = DOCTOR_DEFAULTS.hardAfterMs,
  fallbackAfterMs = DOCTOR_DEFAULTS.fallbackAfterMs, clearAfterMs = 15_000,
} = {}) {
  let since = null; // when the current stuck stretch started
  let lastTrouble = 0; // last tick that showed a deck problem
  let stage = 0; // 0 = nothing done, 1 = soft repair done, 2 = hard repair done, 3 = fell back
  let busy = false;

  const run = async (fn) => {
    busy = true;
    try { await fn(); } catch { /* the next stage tries something stronger */ } finally { busy = false; }
  };

  /**
   * Call on every tick with the DJ state and whether the capture source is the active one. The session's status
   * flickers while it retries ("Looking for playable music" between two "Deck A is not responding" lines), so a
   * problem only counts as gone after clearAfterMs without it.
   */
  function check(state, { capture = true } = {}) {
    const t = clock.now();
    if (!capture || !state?.running || state.paused) {
      since = null;
      stage = 0;
      return stage;
    }
    if (isStuck(state)) {
      lastTrouble = t;
      if (since === null) since = t;
    } else if (since !== null && t - lastTrouble >= clearAfterMs) {
      if (stage > 0 && stage < 3) notify('fixed');
      since = null;
      stage = 0;
      return stage;
    }
    if (since === null || busy) return stage;
    const stuckMs = t - since;
    if (stage < 1 && stuckMs >= softAfterMs) {
      stage = 1;
      notify('repairing');
      run(() => repair({ hard: false }));
    } else if (stage < 2 && stuckMs >= hardAfterMs) {
      stage = 2;
      notify('resetting');
      run(() => repair({ hard: true }));
    } else if (stage < 3 && stuckMs >= fallbackAfterMs) {
      stage = 3;
      notify('fallback');
      run(() => fallback());
    }
    return stage;
  }

  return { check, get stage() { return stage; }, reset() { since = null; stage = 0; } };
}
