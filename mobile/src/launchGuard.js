// Launch guard for "On this phone". If that mode closes the app while it starts (a JavaScript error, or a native
// crash that JavaScript never sees), every later launch would crash the same way, because the mode is remembered.
// So each phone-mode start is marked as pending until it has run for STABLE_MS; a JavaScript crash is recorded too.
// The next launch then goes back to remote mode and says why, instead of crashing again.
// Plain functions, no React Native imports: tested in Node.

/** How long phone mode must run before its start counts as good. */
export const STABLE_MS = 10000;
/** Unfinished phone-mode starts in a row (a native crash leaves no error) before falling back. */
export const MAX_PENDING = 2;

/** -> { pending: number, error: string|null } from whatever was stored. */
export function normalizeGuard(raw) {
  const g = raw && typeof raw === 'object' ? raw : {};
  const pending = Number.isInteger(g.pending) && g.pending > 0 ? Math.min(g.pending, 99) : 0;
  const error = typeof g.error === 'string' && g.error.trim() ? g.error.trim().slice(0, 600) : null;
  return { pending, error };
}

/**
 * Which mode to start in. stored: the remembered mode ('remote' | 'phone' | null).
 * -> { mode, fellBack, error, guard } where guard is what to store before rendering.
 */
export function decideStartMode(stored, rawGuard) {
  const g = normalizeGuard(rawGuard);
  const mode = stored === 'phone' ? 'phone' : 'remote';
  if (mode === 'phone' && (g.error || g.pending >= MAX_PENDING)) {
    return { mode: 'remote', fellBack: true, error: g.error, guard: { pending: 0, error: null } };
  }
  if (mode === 'phone') return { mode, fellBack: false, error: null, guard: { pending: g.pending + 1, error: null } };
  return { mode, fellBack: false, error: null, guard: { pending: 0, error: null } };
}

/** A short, readable line for an error (message plus where it happened), for the fallback banner. */
export function describeError(err) {
  if (!err) return 'Unknown error';
  const name = (err && err.name) || 'Error';
  const message = String((err && err.message) || err).trim();
  const where = String((err && err.stack) || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith(name) && !l.includes(message))
    .slice(0, 2)
    .join(' · ');
  return (where ? `${name}: ${message} (${where})` : `${name}: ${message}`).slice(0, 600);
}
