// Remix Studio wiring (docs/REMIX.md): the runtime (managed Python + worker), the stem cache, the asset store and the
// job queue, built once by server/index.js. Nothing here downloads, installs or starts Python by itself: the runtime
// is set up only when the host page asks for it, and the worker only starts when a job needs it.

import { MAX_MASHUP_STRETCH, MIN_HARMONIC, bestTranspose, mashupRate, rankMashups } from '../../src/engine/mashup.js';
import { mashupTrack, scoreMashup } from '../../src/remix/mashupPlan.js';
import { TRACK_ID_RE } from '../analysis-store.js';
import { createRemixAssets } from './assets.js';
import { createRemixJobs } from './jobs.js';
import { createRemixRuntime } from './runtime.js';
import { DEFAULT_STEM_CACHE_BYTES, createStemCache } from './stems.js';

export const MAX_CANDIDATES = 50;
/**
 * Pairs scored at most for one candidates request. Pairs that cannot pass tempo or key are dropped first (cheap,
 * by tempo bucket); if more remain, they are sampled evenly over the whole library, never cut off at its start.
 */
export const MAX_PAIRS = 2500;
/** The scoring view of the library is rebuilt at most this often (analyses change slowly; a scan is minutes). */
const POOL_TTL_MS = 15_000;

const brief = (t) => ({ id: t.id, title: t.title ?? null, artist: t.artist ?? null, bpm: t.bpm ?? null, key: t.key ?? null });
const reasonsOf = (r) => (Array.isArray(r) ? r.map((x) => ({ code: x.code, text: x.text })) : []);

/**
 * The vocal side before its separation: its vocal regions are measured on the vocal stem (in the arrange stage), so
 * an unknown coverage is not a refusal yet (the same rule as POST /api/remix, scoreMashup `provisional`).
 */
export function provisionalVocal(t) {
  if (!t || Array.isArray(t.vocalRegions) || !(t.duration > 0)) return t;
  return { ...t, vocalRegions: [{ start: 0, end: t.duration }], provisional: true };
}

/** Index of the first entry of `sorted` (by bpm) with bpm >= value. */
function lowerBound(sorted, value) {
  let lo = 0, hi = sorted.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid].bpm < value) lo = mid + 1; else hi = mid; }
  return lo;
}

/**
 * The pairs worth scoring, as [vocal, [insts]] groups: instrumentals whose key fits (bestTranspose, as scorePair) and
 * whose tempo is near (the vocal's tempo, half or double, ±12 %), found by key bucket and bpm range without visiting
 * every pair. When there are more than `maxPairs`, they are sampled evenly over all of them (in library order), so
 * the whole library takes part. Work: O(n · keys · log n + maxPairs).
 */
export function candidatePairs(vocals, insts, maxPairs = MAX_PAIRS) {
  const byKey = new Map();
  for (const x of insts) {
    if (!(x?.bpm > 0) || typeof x.key !== 'string') continue;
    if (!byKey.has(x.key)) byKey.set(x.key, []);
    byKey.get(x.key).push(x);
  }
  for (const list of byKey.values()) list.sort((a, b) => a.bpm - b.bpm);
  const fits = new Map(); // vocal key → inst keys that pass the key check
  const fitKeys = (vk) => {
    if (!fits.has(vk)) {
      fits.set(vk, [...byKey.keys()].filter((ik) => { const tr = bestTranspose(vk, ik); return !!tr && tr.harmonic >= MIN_HARMONIC - 1e-6; }));
    }
    return fits.get(vk);
  };
  // Every vocal's candidate ranges: [vocal, [[list, from, to], ...]] and the total pair count.
  const spans = [];
  let total = 0;
  for (const v of vocals) {
    if (!(v?.bpm > 0) || typeof v.key !== 'string') continue;
    const ranges = [];
    for (const ik of fitKeys(v.key)) {
      const list = byKey.get(ik);
      for (const f of [0.5, 1, 2]) {
        const b = v.bpm * f;
        const from = lowerBound(list, b * (1 - MAX_MASHUP_STRETCH) - 0.5);
        const to = lowerBound(list, b * (1 + MAX_MASHUP_STRETCH) + 0.5);
        if (to > from) { ranges.push([list, from, to]); total += to - from; }
      }
    }
    if (ranges.length) spans.push([v, ranges]);
  }
  const stride = Math.max(1, total / Math.max(1, maxPairs));
  const groups = [];
  let n = 0, next = 0;
  for (const [v, ranges] of spans) {
    const keep = [];
    for (const [list, from, to] of ranges) {
      const len = to - from;
      // the sampled positions inside this range: next, next + stride, ... (< n + len)
      while (next < n + len) {
        const x = list[from + Math.floor(next - n)];
        next += stride;
        if (x === v || (x.id != null && x.id === v.id)) continue;
        const tp = mashupRate(v.bpm, x.bpm);
        if (tp && Math.abs(tp.rate - 1) <= MAX_MASHUP_STRETCH + 1e-6) keep.push(x);
      }
      n += len;
    }
    if (keep.length) groups.push([v, keep]);
  }
  return groups;
}

/**
 * Mashup scoring over the local library (contract: GET /api/remix/mashup/candidates and /score). Only scanned local
 * tracks with a stored analysis take part (never remixes, never YouTube). The instrumental is always separated, so
 * its own vocals never count against it; the vocal side's coverage is measured after its separation (provisional).
 */
export function createMashupScorer(library, { now = () => Date.now() } = {}) {
  function scoringTrack(id) {
    if (typeof id !== 'string' || !TRACK_ID_RE.test(id) || !library.isScanned?.(id)) return null;
    const t = library.getTrack(id);
    if (!t) return null;
    const meta = { id, title: t.title, artist: t.artist, genres: Array.isArray(t.genres) ? t.genres : [], energy: t.energy ?? null };
    return mashupTrack(meta, library.analysis?.get(id) ?? null);
  }
  let cache = null; // { at, list }
  function pool() {
    if (cache && now() - cache.at < POOL_TTL_MS) return cache.list;
    const out = [];
    for (const t of library.tracks()) {
      if (!TRACK_ID_RE.test(t.id) || !library.isScanned?.(t.id) || !library.analysis?.get(t.id)) continue;
      const s = scoringTrack(t.id);
      if (s) out.push(s);
    }
    cache = { at: now(), list: out };
    return out;
  }
  return {
    scoringTrack,
    /** Drops the cached scoring view (after a scan or new analyses). */
    invalidate() { cache = null; },
    /** → { ok, candidates } | { ok: false, status, error } */
    candidates({ vocal = null, inst = null, limit = 10 } = {}) {
      if (vocal && inst) return { ok: false, status: 400, error: 'Fix at most one of vocal and inst' };
      const fixed = vocal || inst;
      const one = fixed ? scoringTrack(fixed) : null;
      if (fixed && !one) return { ok: false, status: 404, error: 'Unknown track' };
      const n = Math.max(1, Math.min(MAX_CANDIDATES, Number.isInteger(limit) ? limit : 10));
      const all = pool();
      const vocals = vocal ? [provisionalVocal(one)] : all.map(provisionalVocal);
      const insts = inst ? [one] : all;
      const ranked = [];
      for (const [v, list] of candidatePairs(vocals, insts)) {
        ranked.push(...rankMashups(list, { vocal: v, limit: n, instStem: true }));
      }
      ranked.sort((a, b) => b.rank - a.rank || b.score - a.score
        || String(a.vocal.id).localeCompare(String(b.vocal.id)) || String(a.inst.id).localeCompare(String(b.inst.id)));
      return {
        ok: true,
        candidates: ranked.slice(0, n).map((c) => ({
          vocal: brief(c.vocal), inst: brief(c.inst), score: c.score, rate: c.rate, semitones: c.semitones,
          targetBpm: c.targetBpm, reasons: reasonsOf(c.reasons),
        })),
      };
    },
    /**
     * → { ok: true, result: { ok, score, rate, semitones, targetBpm, reasons, refuse?, provisional } } | { ok: false, status, error }
     * provisional: the vocal track was never separated, so its vocal coverage is checked when the mashup is made.
     */
    score(vocal, inst) {
      const v = scoringTrack(vocal);
      const x = scoringTrack(inst);
      if (!v || !x) return { ok: false, status: 404, error: 'Unknown track' };
      const r = scoreMashup(v, x, { provisional: true });
      return {
        ok: true,
        result: {
          ok: r.ok, score: r.score, rate: r.rate, semitones: r.semitones, targetBpm: r.targetBpm, offered: r.offered,
          reasons: reasonsOf(r.reasons), ...(r.ok ? {} : { refuse: r.refuse }), provisional: !Array.isArray(v.vocalRegions),
        },
      };
    },
  };
}

export const MIN_STEM_CACHE_GB = 1;
export const MAX_STEM_CACHE_GB = 1000;
/** Automatic remixing (docs/REMIX-STUDIO-PLAN.md phase 5): off, suggest (prepare, ask before playing), auto. */
export const REMIX_AUTO_LEVELS = Object.freeze(['off', 'suggest', 'auto']);
export const DEFAULT_REMIX_AUTO = 'suggest';

/** data/config.json `remix` (lenient): { enabled, stemCacheGB, runtimeDir, auto }. */
export function cleanRemixConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const gb = Number(c.stemCacheGB);
  return {
    enabled: c.enabled !== false,
    stemCacheGB: Number.isFinite(gb) && gb >= MIN_STEM_CACHE_GB && gb <= MAX_STEM_CACHE_GB ? gb : DEFAULT_STEM_CACHE_BYTES / 1024 ** 3,
    runtimeDir: typeof c.runtimeDir === 'string' && c.runtimeDir.trim() ? c.runtimeDir.trim() : null,
    auto: REMIX_AUTO_LEVELS.includes(c.auto) ? c.auto : DEFAULT_REMIX_AUTO,
  };
}

/**
 * createRemix({ dataDir, library, hub, log, config, version, runtime?, runtimeOptions?, jobOptions? }) →
 * { enabled, config, runtime, stems, assets, jobs, init(), start(), setStemCacheGB(gb), setAuto(level), close() }
 * `runtime`: a ready-made runtime (tests inject a fake one); otherwise createRemixRuntime(runtimeOptions).
 */
export function createRemix({ dataDir, library, hub = null, log = () => {}, config = {}, version = '0.0.0', runtime = null, runtimeOptions = {}, jobOptions = {} }) {
  const cfg = cleanRemixConfig(config);
  const rt = runtime || createRemixRuntime({ dataDir, runtimeDir: cfg.runtimeDir, log, ...runtimeOptions });
  const stems = createStemCache({ dataDir, capBytes: cfg.stemCacheGB * 1024 ** 3 });
  const assets = createRemixAssets({ dataDir, library, log });
  const jobs = createRemixJobs({ dataDir, library, runtime: rt, stems, assets, hub, log, version, ...jobOptions });
  const mashups = createMashupScorer(library);
  // One stale check at a time; a scan that ends during a check queues exactly one more.
  let checking = null;
  let again = false;
  function checkStale() {
    if (checking) { again = true; return checking; }
    checking = (async () => {
      do {
        again = false;
        await assets.checkStale().catch((err) => log('warn', `Could not check the remixes: ${err.message}`));
      } while (again);
    })().finally(() => { checking = null; });
    return checking;
  }
  let unsubscribe = null;
  return {
    get enabled() { return cfg.enabled; },
    get config() { return { ...cfg }; },
    runtime: rt,
    stems,
    assets,
    jobs,
    mashups,
    /** Boot, before serving: list the saved remixes, read the runtime marker and load the saved queue. */
    async init() {
      if (!cfg.enabled) return;
      await assets.load();
      await rt.load?.();
      await jobs.load();
    },
    /**
     * After the first library scan: mark remixes of changed files stale and resume the saved queue. Later scans
     * (a new music folder, a rescan) check the sources again.
     */
    async start() {
      if (!cfg.enabled) return;
      await checkStale();
      unsubscribe ??= library.onScan?.(() => checkStale()) ?? null;
      jobs.start();
    },
    /** Re-checks every remix's sources (stale ↔ ready). */
    checkStale,
    setStemCacheGB(gb) {
      cfg.stemCacheGB = gb;
      stems.setCap(gb * 1024 ** 3);
    },
    /** 'off' | 'suggest' | 'auto' (read by the set's remix advisor through config.auto). */
    setAuto(level) {
      if (!REMIX_AUTO_LEVELS.includes(level)) throw new Error('Invalid remix auto level');
      cfg.auto = level;
    },
    /** The config to save in data/config.json `remix`. */
    savedConfig() {
      const { enabled, stemCacheGB, runtimeDir, auto } = cfg;
      return { enabled, stemCacheGB, auto, ...(runtimeDir ? { runtimeDir } : {}) };
    },
    async close() {
      unsubscribe?.();
      unsubscribe = null;
      await jobs.close();
      rt.stop?.();
    },
  };
}
