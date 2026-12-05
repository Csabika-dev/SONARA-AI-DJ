// Remix Studio wiring (docs/REMIX.md): the runtime (managed Python + worker), the stem cache, the asset store and the
// job queue, built once by server/index.js. Nothing here downloads, installs or starts Python by itself: the runtime
// is set up only when the host page asks for it, and the worker only starts when a job needs it.

import { createRemixAssets } from './assets.js';
import { createRemixJobs } from './jobs.js';
import { createRemixRuntime } from './runtime.js';
import { DEFAULT_STEM_CACHE_BYTES, createStemCache } from './stems.js';

export const MIN_STEM_CACHE_GB = 1;
export const MAX_STEM_CACHE_GB = 1000;

/** data/config.json `remix` (lenient): { enabled, stemCacheGB, runtimeDir }. */
export function cleanRemixConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const gb = Number(c.stemCacheGB);
  return {
    enabled: c.enabled !== false,
    stemCacheGB: Number.isFinite(gb) && gb >= MIN_STEM_CACHE_GB && gb <= MAX_STEM_CACHE_GB ? gb : DEFAULT_STEM_CACHE_BYTES / 1024 ** 3,
    runtimeDir: typeof c.runtimeDir === 'string' && c.runtimeDir.trim() ? c.runtimeDir.trim() : null,
  };
}

/**
 * createRemix({ dataDir, library, hub, log, config, version, runtime?, runtimeOptions?, jobOptions? }) →
 * { enabled, config, runtime, stems, assets, jobs, init(), start(), setStemCacheGB(gb), close() }
 * `runtime`: a ready-made runtime (tests inject a fake one); otherwise createRemixRuntime(runtimeOptions).
 */
export function createRemix({ dataDir, library, hub = null, log = () => {}, config = {}, version = '0.0.0', runtime = null, runtimeOptions = {}, jobOptions = {} }) {
  const cfg = cleanRemixConfig(config);
  const rt = runtime || createRemixRuntime({ dataDir, runtimeDir: cfg.runtimeDir, log, ...runtimeOptions });
  const stems = createStemCache({ dataDir, capBytes: cfg.stemCacheGB * 1024 ** 3 });
  const assets = createRemixAssets({ dataDir, library, log });
  const jobs = createRemixJobs({ dataDir, library, runtime: rt, stems, assets, hub, log, version, ...jobOptions });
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
    async close() {
      unsubscribe?.();
      unsubscribe = null;
      await jobs.close();
      rt.stop?.();
    },
  };
}
