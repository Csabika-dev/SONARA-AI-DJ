// Analysis cache in extension storage: one key per video (`sonara.ytm.a.<videoId>`) plus an LRU index
// (`sonara.ytm.a.index` = { v: 1, ids: { [videoId]: lastUsedMs } }). Uses the storage client's async API.

export const ANALYSIS_PREFIX = 'sonara.ytm.a.';
export const INDEX_KEY = 'sonara.ytm.a.index';
const VIDEO_ID = /^[\w-]{11}$/;
const MAX_WAVEFORM = 400;

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/** Validated, size-bounded copy of an `analyzeTrack` result, or null when it is not a usable analysis. */
export function cleanAnalysis(a) {
  if (!a || typeof a !== 'object') return null;
  if (!finite(a.bpm) || a.bpm < 30 || a.bpm > 300) return null;
  if (!finite(a.duration) || a.duration <= 0) return null;
  const s = a.structure && typeof a.structure === 'object' ? a.structure : {};
  const out = {
    duration: a.duration,
    bpm: a.bpm,
    bpmConfidence: finite(a.bpmConfidence) ? a.bpmConfidence : null,
    beatInterval: finite(a.beatInterval) ? a.beatInterval : 60 / a.bpm,
    beatOffset: finite(a.beatOffset) ? a.beatOffset : 0,
    key: a.key && typeof a.key === 'object' ? { tonic: a.key.tonic ?? null, mode: a.key.mode ?? null, camelot: a.key.camelot ?? null, confidence: finite(a.key.confidence) ? a.key.confidence : null } : null,
    energy: finite(a.energy) ? a.energy : null,
    danceability: finite(a.danceability) ? a.danceability : null,
    loudness: a.loudness && typeof a.loudness === 'object' ? { rmsDb: a.loudness.rmsDb ?? null, peakDb: a.loudness.peakDb ?? null, lufs: a.loudness.lufs ?? null } : null,
    structure: {
      introEnd: finite(s.introEnd) ? s.introEnd : 0,
      outroStart: finite(s.outroStart) ? s.outroStart : a.duration,
      drops: Array.isArray(s.drops) ? s.drops.filter(finite) : [],
      breakdowns: Array.isArray(s.breakdowns) ? s.breakdowns.filter((b) => b && finite(b.start) && finite(b.end)).map((b) => ({ start: b.start, end: b.end })) : [],
      phraseBeats: finite(s.phraseBeats) ? s.phraseBeats : 32,
      sections: Array.isArray(s.sections) ? s.sections.filter((x) => x && finite(x.start) && finite(x.end)).slice(0, 64).map((x) => ({ start: x.start, end: x.end, energy: finite(x.energy) ? x.energy : null })) : [],
    },
    waveform: Array.isArray(a.waveform) ? a.waveform.slice(0, MAX_WAVEFORM).map((x) => (finite(x) ? Math.round(x * 1000) / 1000 : 0)) : null,
  };
  if (s.partial) out.structure.partial = true;
  const og = s.outroGrid;
  if (og && finite(og.beatInterval) && og.beatInterval > 0.1 && og.beatInterval < 2 && finite(og.beatOffset) && finite(og.from)) {
    out.structure.outroGrid = { beatInterval: og.beatInterval, beatOffset: og.beatOffset, from: og.from };
  }
  return out;
}

/**
 * @param {{ storage: { getAsync, setAsync, remove }, max?: number, now?: () => number, log?: Function }} deps
 * @returns {{ load(): Promise<void>, get(id): Promise<Analysis|null>, put(id, a): Promise<void>, has(id): boolean,
 *   size(): number, clear(): Promise<void> }}
 */
export function createAnalysisCache({ storage, max = 3000, now = Date.now, log = () => {}, timers = globalThis, indexDelayMs = 3000 } = {}) {
  let index = new Map(); // id → lastUsed
  let loaded = null;
  let indexTimer = null;
  const memo = new Map(); // small in-memory LRU of parsed analyses
  const MEMO_MAX = 200;

  function remember(id, a) {
    memo.delete(id);
    memo.set(id, a);
    if (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value);
  }

  function load() {
    if (!loaded) {
      loaded = (async () => {
        try {
          const raw = await storage.getAsync(INDEX_KEY);
          const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (obj && obj.v === 1 && obj.ids && typeof obj.ids === 'object') {
            index = new Map(Object.entries(obj.ids).filter(([id, t]) => VIDEO_ID.test(id) && finite(t)));
          }
        } catch (e) {
          log('warn', `Analysis index unreadable, starting a new one (${e?.message || e})`);
        }
      })();
    }
    return loaded;
  }

  function saveIndexSoon() {
    if (indexTimer) return;
    indexTimer = timers.setTimeout(() => {
      indexTimer = null;
      saveIndex().catch((e) => log('warn', `Could not save the analysis index: ${e?.message || e}`));
    }, indexDelayMs);
  }

  function saveIndex() {
    return storage.setAsync(INDEX_KEY, { v: 1, ids: Object.fromEntries(index) });
  }

  async function evict() {
    if (index.size <= max) return;
    const sorted = [...index.entries()].sort((a, b) => a[1] - b[1]);
    const drop = sorted.slice(0, index.size - max + Math.floor(max * 0.05)).map(([id]) => id);
    for (const id of drop) {
      index.delete(id);
      memo.delete(id);
    }
    await storage.remove(drop.map((id) => ANALYSIS_PREFIX + id));
  }

  return {
    load,
    has: (id) => index.has(id),
    size: () => index.size,
    async get(id) {
      if (!VIDEO_ID.test(String(id || ''))) return null;
      await load();
      if (memo.has(id)) {
        index.set(id, now());
        saveIndexSoon();
        return memo.get(id);
      }
      if (!index.has(id)) return null;
      let a = null;
      try {
        const raw = await storage.getAsync(ANALYSIS_PREFIX + id);
        const rec = typeof raw === 'string' ? JSON.parse(raw) : raw;
        a = cleanAnalysis(rec?.a ?? rec);
      } catch (e) {
        log('warn', `Cached analysis for ${id} unreadable: ${e?.message || e}`);
      }
      if (!a) {
        index.delete(id);
        saveIndexSoon();
        return null;
      }
      index.set(id, now());
      saveIndexSoon();
      remember(id, a);
      return a;
    },
    async put(id, analysis) {
      if (!VIDEO_ID.test(String(id || ''))) return;
      const a = cleanAnalysis(analysis);
      if (!a) return;
      await load();
      await storage.setAsync(ANALYSIS_PREFIX + id, { v: 1, at: now(), a });
      index.set(id, now());
      remember(id, a);
      await evict();
      await saveIndex();
    },
    async clear() {
      await load();
      const keys = [...index.keys()].map((id) => ANALYSIS_PREFIX + id);
      index.clear();
      memo.clear();
      if (keys.length) await storage.remove(keys);
      await saveIndex();
    },
  };
}
