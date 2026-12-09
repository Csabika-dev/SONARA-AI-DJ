// Turns Android's record of how the app last ended (ActivityManager exit info, via the sonara-update module) and
// the AI library's last log lines into a short note for the AI screen, so a phone that closes the app while the
// model runs on a chip says why. Plain JavaScript: tested in Node.

/** ApplicationExitInfo.REASON_* -> words. */
export const EXIT_REASONS = Object.freeze({
  1: 'exited by itself',
  2: 'stopped by a signal',
  3: 'low memory',
  4: 'Java crash',
  5: 'native crash',
  6: 'not responding',
  7: 'failed to start',
  9: 'used too many resources',
  10: 'closed by the user',
  11: 'stopped by the user',
  13: 'other',
  14: 'frozen',
});

/** Exit reasons that explain a crash, most telling first: native crash, Java crash, not responding, low memory,
 *  signal, exited by itself. */
const CRASH_REASONS = [5, 4, 6, 3, 2, 1];
const LOG_TAIL = 12;
const MAX = 1500;

/**
 * exits: [{ reason, status, description, timestamp, trace }] newest first; sinceMs: when the device started (an exit
 * before that is an older one); log: the AI library's last lines. -> text, or null when there is nothing to say.
 */
export function describeExit({ exits = [], sinceMs = 0, log = [] } = {}) {
  const list = Array.isArray(exits) ? exits : [];
  // A little slack: the stored start time and Android's clock are both wall-clock, taken moments apart. Later exits
  // (the app swiped away before the AI screen was opened again) are newer: prefer a crash, else the oldest.
  const since = (Number(sinceMs) || 0) - 5000;
  const after = list.filter((e) => e && Number.isFinite(e.timestamp) && e.timestamp >= since);
  const rank = (e) => {
    const i = CRASH_REASONS.indexOf(e.reason);
    return i < 0 ? CRASH_REASONS.length : i;
  };
  const exit = after.length
    ? after.reduce((best, e) => (rank(e) < rank(best) || (rank(e) === rank(best) && e.timestamp < best.timestamp) ? e : best))
    : null;
  const parts = [];
  if (exit) {
    const reason = EXIT_REASONS[exit.reason] || `reason ${exit.reason}`;
    const status = Number.isFinite(exit.status) && exit.status !== 0 ? ` (status ${exit.status})` : '';
    parts.push(`Android: ${reason}${status}`);
    const desc = String(exit.description || '').trim();
    if (desc) parts.push(desc);
    const trace = String(exit.trace || '').trim();
    if (trace) parts.push(trace);
  }
  const tail = (Array.isArray(log) ? log : []).map((l) => String(l).trim()).filter(Boolean).slice(-LOG_TAIL);
  if (tail.length) parts.push(`Last log:\n${tail.join('\n')}`);
  const text = parts.join('\n').trim();
  return text ? text.slice(0, MAX) : null;
}
