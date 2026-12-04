// "Listening ahead": follows the analysis of the track the DJ is preparing next, for the Live view's Up-next card and
// DJState.next (ARCHITECTURE §4). Wraps a catalog's prepare() without changing the Catalog contract (CONTRACTS §1):
//  - every prepare() call becomes the tracked "next" track (status 'pending' or 'running');
//  - catalogs that report progress (capture mode pre-listen: catalog.onProgress) move it on with a fraction 0..1;
//  - the result decides the end state: measured ('ready', with bpm/key), genre estimates ('estimated'), or 'failed'.
// Cancelled work (ABORTED, SUPERSEDED…) clears it; a setup problem (decks busy, extension gone) puts it back to
// 'pending' because the session retries. Pure JavaScript, no DOM.

// Dependency-free on purpose: importing session.js here would load the whole engine graph statically with app.js
// and bypass its boot-error handling (app.js loads the engine with a guarded dynamic import()).
import { isSetupError } from '../src/engine/setupErrors.js';

export const ANALYSIS_STATUSES = Object.freeze(['pending', 'running', 'ready', 'estimated', 'failed']);
const CANCELLED = new Set(['ABORTED', 'SUPERSEDED', 'SUPERSEDED_LOAD', 'DISPOSED']);
// Catalog progress phases → what the listener is told is happening.
const PHASES = Object.freeze({ queued: null, loading: 'loading', recording: 'listening', analysing: 'analysing' });

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const round2 = (v) => Math.round(v * 100) / 100;

/**
 * createAnalysisTracker() → {
 *   wrapCatalog(catalog) → catalog   // same interface; prepare() is observed (other members delegate to the original)
 *   current() → entry | null          // { id, title, artist, status, progress, phase, bpm, key, partial }
 *   subscribe(fn) → unsubscribe       // fn() after every change
 *   reset()                           // forget the tracked track (e.g. on a source switch)
 * }
 */
export function createAnalysisTracker() {
  const listeners = new Set();
  let entry = null;
  let seq = 0;

  function changed() {
    for (const fn of [...listeners]) {
      try { fn(); } catch { /* a broken listener must not break the DJ */ }
    }
  }

  function set(next) {
    entry = next;
    changed();
  }

  function update(token, patch) {
    if (!entry || entry.token !== token) return; // a newer prepare() took over
    set({ ...entry, ...patch });
  }

  function begin(track, { reportsProgress }) {
    const token = ++seq;
    const t = track && typeof track === 'object' ? track : {};
    set({
      token,
      id: t.id == null ? null : String(t.id),
      videoId: typeof t.videoId === 'string' ? t.videoId : null,
      title: typeof t.title === 'string' ? t.title : '',
      artist: typeof t.artist === 'string' ? t.artist : '',
      // A catalog with progress events says itself when the work starts (it may wait for a free deck first).
      status: reportsProgress ? 'pending' : 'running',
      progress: reportsProgress ? 0 : null,
      phase: null,
      bpm: null, key: null, partial: false,
    });
    return token;
  }

  function finish(token, result) {
    const r = result && typeof result === 'object' ? result : {};
    const measured = r.estimated !== true && isNum(r.bpm) && r.bpm > 0;
    update(token, {
      status: measured ? 'ready' : 'estimated',
      progress: measured ? 1 : null,
      phase: null,
      bpm: isNum(r.bpm) && r.bpm > 0 ? r.bpm : null,
      key: typeof r.key === 'string' && r.key ? r.key : null,
      partial: measured && (r.analysisPartial === true || r.structure?.partial === true),
    });
  }

  function fail(token, err) {
    if (!entry || entry.token !== token) return;
    if (CANCELLED.has(err?.code)) { set(null); return; }
    if (isSetupError(err)) { update(token, { status: 'pending', progress: null, phase: null }); return; }
    update(token, { status: 'failed', progress: null, phase: null });
  }

  /** A catalog progress event ({ videoId, phase, fraction }) for the tracked track. */
  function onProgress(event) {
    if (!entry || !event || typeof event !== 'object') return;
    if (entry.status !== 'pending' && entry.status !== 'running') return;
    const id = event.videoId ?? event.id;
    if (id == null || (String(id) !== entry.videoId && String(id) !== entry.id)) return;
    if (!Object.hasOwn(PHASES, event.phase)) return; // 'done' etc.: prepare()'s result decides the end state
    const progress = isNum(event.fraction) ? round2(clamp01(event.fraction)) : entry.progress;
    const patch = event.phase === 'queued'
      ? { status: 'pending', progress: 0, phase: null }
      : { status: 'running', progress, phase: PHASES[event.phase] };
    if (patch.status === entry.status && patch.progress === entry.progress && patch.phase === entry.phase) return;
    update(entry.token, patch);
  }

  const wrapped = new WeakMap();

  function wrapCatalog(catalog) {
    if (!catalog || typeof catalog.prepare !== 'function') return catalog;
    if (wrapped.has(catalog)) return wrapped.get(catalog);
    const reportsProgress = typeof catalog.onProgress === 'function';
    if (reportsProgress) {
      try { catalog.onProgress(onProgress); } catch { /* no progress then: the result still counts */ }
    }
    const proxy = Object.create(catalog);
    proxy.prepare = async function prepare(track) {
      const token = begin(track, { reportsProgress });
      let result;
      try {
        result = await catalog.prepare(track);
      } catch (err) {
        fail(token, err);
        throw err;
      }
      finish(token, { ...(track && typeof track === 'object' ? track : {}), ...(result || {}) });
      return result;
    };
    wrapped.set(catalog, proxy);
    return proxy;
  }

  function current() {
    if (!entry) return null;
    const { token, ...rest } = entry;
    return rest;
  }

  return {
    wrapCatalog,
    current,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    reset() {
      seq++;
      if (entry) set(null);
    },
  };
}

const labelOf = (v, fallback) => (typeof v === 'string' && v ? v : fallback);
const titleOf = (t) => labelOf(t?.title, 'Unknown title');
const artistOf = (t) => labelOf(t?.artist, 'Unknown artist');
/** Same track by its shown title/artist, with the same fallbacks on both sides ('' and missing are equal). */
const sameTrack = (a, b) => !!a && !!b && titleOf(a) === titleOf(b) && artistOf(a) === artistOf(b);
const IN_FLIGHT = new Set(['pending', 'running']);

/**
 * DJState.next from a tracker entry: { title, artist, analysis: { status, progress, phase, bpm, key, partial } }, or
 * null once that track is the one playing (it is not "next" any more) or when nothing is tracked.
 * `upcoming` (the session's upcoming list, when given) keeps a finished entry (ready/estimated/failed) honest: it is
 * shown only while it is still upcoming[0]. With nothing upcoming (the session dropped its next track: mood change,
 * setup error, every attempt failed) only a prepare in flight (pending/running) is shown.
 */
export function nextAnalysisState(entry, { track = null, upcoming = null } = {}) {
  if (!entry || typeof entry !== 'object' || !ANALYSIS_STATUSES.includes(entry.status)) return null;
  const title = titleOf(entry);
  const artist = artistOf(entry);
  if (track && sameTrack(track, entry)) return null;
  if (Array.isArray(upcoming)) {
    const first = upcoming[0];
    if (first ? !sameTrack(first, entry) : !IN_FLIGHT.has(entry.status)) return null;
  }
  return {
    title,
    artist,
    analysis: {
      status: entry.status,
      progress: isNum(entry.progress) ? round2(clamp01(entry.progress)) : null,
      phase: typeof entry.phase === 'string' ? entry.phase : null,
      bpm: isNum(entry.bpm) ? Math.round(entry.bpm * 10) / 10 : null,
      key: typeof entry.key === 'string' && entry.key ? entry.key : null,
      partial: entry.partial === true,
    },
  };
}
