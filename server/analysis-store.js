// Analysis cache: data/analysis/<trackId>.json, written by the browser after src/analysis runs.
// Bodies are validated against the analyzeTrack() output shape (ARCHITECTURE §3); unknown
// fields are dropped so the cache can't be used to store arbitrary data.

import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { SECTION_LABELS } from '../src/analysis/sections.js';
import { ANALYSIS_VERSION, analysisVersionOf } from '../src/analysis/version.js';

export const MAX_ANALYSIS_BYTES = 256 * 1024;
export const TRACK_ID_RE = /^[0-9a-f]{16}$/;
/** Remix Studio assets (docs/REMIX.md): `rx-` + 16 hex, served like library tracks. */
export const RX_ID_RE = /^rx-[0-9a-f]{16}$/;
// Analysis cache ids: a library track id, `yt-<videoId>` for a YouTube video measured in capture mode (CONTRACTS §6),
// or `rx-<16hex>` for a Remix Studio asset.
export const ANALYSIS_ID_RE = /^(?:[0-9a-f]{16}|yt-[A-Za-z0-9_-]{11}|rx-[0-9a-f]{16})$/;

const num = z.number(); // zod rejects NaN and ±Infinity
const opt = (schema) => schema.nullable().optional();
const MAX_SECONDS = 24 * 3600;
const seconds = num.min(0).max(MAX_SECONDS);
const unit = num.min(0).max(1);
const region = z.object({ start: seconds, end: seconds, confidence: opt(unit) });

export const AnalysisSchema = z.object({
  duration: num.positive().max(MAX_SECONDS),
  bpm: opt(num.min(20).max(400)),
  bpmConfidence: opt(unit),
  beatInterval: opt(num.positive().max(10)),
  beatOffset: opt(seconds),
  key: opt(z.object({
    tonic: z.string().max(3),
    mode: z.enum(['major', 'minor']),
    camelot: z.string().regex(/^(1[0-2]|[1-9])[AB]$/),
    confidence: opt(unit),
  })),
  energy: opt(unit),
  danceability: opt(unit),
  loudness: opt(z.object({ rmsDb: opt(num), peakDb: opt(num), lufs: opt(num) })),
  structure: opt(z.object({
    introEnd: opt(seconds),
    outroStart: opt(seconds),
    drops: z.array(seconds).max(128).optional(),
    breakdowns: z.array(z.object({ start: seconds, end: seconds })).max(128).optional(),
    phraseBeats: opt(z.number().int().min(1).max(512)),
    sections: z.array(z.object({ start: seconds, end: seconds, energy: opt(unit) })).max(512).optional(),
  })),
  waveform: z.array(unit).max(4000).optional(),
  // Version 2 (src/analysis/version.js): all optional, so version-1 entries stay valid.
  meter: opt(z.object({ beats: z.union([z.literal(3), z.literal(4)]), confidence: opt(unit) })),
  drift: opt(z.object({ detected: z.boolean(), ms: opt(num.min(0).max(1e5)) })),
  sectionLabels: z.array(region.extend({ label: z.enum(SECTION_LABELS) })).max(512).optional(),
  vocalRegions: z.array(region).max(2000).optional(),
  // Version 3: what the mixing needs per bar (src/analysis/mixProfile.js).
  mix: opt(z.object({
    origin: num.min(-60).max(60),
    barLen: num.positive().max(60),
    low: z.array(unit).max(2000),
    tone: z.array(unit).max(2000),
    repeat: z.array(unit).max(2000),
    grooveIn: z.array(unit).max(64),
    grooveOut: z.array(unit).max(64),
  })),
  version: z.number().int().min(0).max(1e6).optional(),
});

export { ANALYSIS_VERSION };

/** Validates an analysis body. → { ok: true, value } | { ok: false, error } */
export function validateAnalysis(body) {
  const result = AnalysisSchema.safeParse(body);
  if (result.success) return { ok: true, value: result.data };
  const issue = result.error.issues[0];
  return { ok: false, error: `Invalid analysis: ${issue.path.join('.') || '(root)'} ${issue.message}` };
}

/** Track fields derived from an analysis, merged into library tracks. */
export function trackFieldsFromAnalysis(a) {
  const s = a.structure || null;
  return {
    duration: a.duration,
    bpm: a.bpm ?? null,
    key: a.key?.camelot ?? null,
    energy: a.energy ?? null,
    danceability: a.danceability ?? null,
    structure: s && {
      beatOffset: a.beatOffset ?? 0,
      ...(a.beatInterval > 0 ? { beatInterval: a.beatInterval } : {}),
      introEnd: s.introEnd ?? null,
      outroStart: s.outroStart ?? null,
      drops: s.drops ?? [],
      breakdowns: s.breakdowns ?? [],
      phraseBeats: s.phraseBeats ?? 32,
      sections: s.sections ?? [],
    },
    meter: a.meter?.beats ?? 4,
    driftMs: a.drift?.ms ?? 0,
    meterConfidence: a.meter?.confidence ?? null,
    sectionLabels: a.sectionLabels ?? [],
    vocalRegions: a.vocalRegions ?? null,
    mix: a.mix ?? null,
    analysisVersion: analysisVersionOf(a),
    estimated: false,
    analyzed: true,
  };
}

/**
 * The analysis to store for a PUT: the new body, keeping the stored `vocalRegions` when the body has none. Vocal
 * regions come from a separated vocal stem (Remix Studio); a browser re-analysis of the mix can't measure them.
 * They are dropped when the length changed by more than a second (the file was replaced: the regions are stale).
 */
export function mergeStoredAnalysis(previous, next) {
  if (previous && Array.isArray(previous.vocalRegions) && !Array.isArray(next.vocalRegions)
    && Math.abs((previous.duration ?? 0) - (next.duration ?? 0)) <= 1) {
    return { ...next, vocalRegions: previous.vocalRegions };
  }
  return next;
}

export function createAnalysisStore({ dataDir }) {
  const dir = path.join(dataDir, 'analysis');
  const cache = new Map();

  async function load() {
    let names = [];
    try {
      names = await readdir(dir);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    for (const name of names) {
      const id = name.replace(/\.json$/, '');
      if (!ANALYSIS_ID_RE.test(id) || !name.endsWith('.json')) continue;
      try {
        const checked = validateAnalysis(JSON.parse(await readFile(path.join(dir, name), 'utf8')));
        if (checked.ok) cache.set(id, checked.value);
      } catch {
        // unreadable cache entries are simply re-analysed
      }
    }
  }

  async function put(id, analysis) {
    if (!ANALYSIS_ID_RE.test(id)) throw new Error('Invalid track id');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${id}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(analysis));
    await rename(tmp, file);
    cache.set(id, analysis);
  }

  /** Forgets an entry and deletes its file (used when a Remix Studio asset is deleted). */
  async function remove(id) {
    if (!ANALYSIS_ID_RE.test(id)) throw new Error('Invalid track id');
    cache.delete(id);
    await rm(path.join(dir, `${id}.json`), { force: true });
  }

  return {
    load,
    put,
    remove,
    get: (id) => cache.get(id) ?? null,
    get size() { return cache.size; },
  };
}
