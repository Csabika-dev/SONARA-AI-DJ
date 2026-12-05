// Remix listening evaluation (docs/remix-eval.md): renders the fixed evaluation set through a running SONARA server's
// Remix Studio API and writes a blind rating sheet plus the objective numbers next to it. `npm test` never runs it.
//
//   npm run remix:eval                      → uses http://127.0.0.1:4870 (the server must run on this computer)
//   npm run remix:eval -- --base http://127.0.0.1:4871 --data ./data
//   npm run remix:eval -- --dry-run         → only writes the report skeleton from the set file (no server calls)
//
// The set lives in <data>/remix/eval/set.json: { version, seed, tracks:[{ id, style }], pairs:[{ vocal, inst }] }.
// When it is missing, the script proposes one from the library (10 analysed own tracks across genres, the 10 best
// mashup pairs) and saves it: from then on the set stays fixed, so runs are comparable. Edit it by hand to choose your
// own tracks. Every render uses the set's fixed seed and default settings, so the same engine version gives the same
// files (re-runs reuse the stored remix when the recipe and the source did not change).
//
// Output: <data>/remix/eval/<run>/report.md (blind sheet: items as A/B in a shuffled order) and key.json (which side
// is the remix: open it only after rating). Nothing is uploaded anywhere.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi } from '../src/providers/api.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);

export const EVAL_VERSION = 1;
export const EVAL_SEED = 20260601;
export const TRACK_COUNT = 10;
export const PAIR_COUNT = 10;
export const STYLES = Object.freeze(['house', 'deep-house', 'tech-house', 'techno', 'melodic-techno', 'progressive-house', 'drum-and-bass', 'hip-hop', 'rnb']);
export const CRITERIA = Object.freeze([
  ['separation', 'Separation artefacts (1 = watery/garbled, 5 = clean)'],
  ['groove', 'Groove lock (1 = drifts/flams, 5 = locked)'],
  ['intelligibility', 'Vocal intelligibility (1 = lost, 5 = clear)'],
  ['harmony', 'Harmonic clash (1 = clashes, 5 = consonant)'],
  ['transitions', 'Transition smoothness (1 = abrupt, 5 = seamless)'],
  ['loudness', 'Loudness consistency vs neighbours (1 = jumps, 5 = even)'],
]);

/** Deterministic PRNG (mulberry32) so the blind order is reproducible from the run's seed. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle(list, seed) {
  const r = rng(seed);
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Proposes a set: up to 10 analysed own tracks, spread over genres; styles assigned in turn. */
export function proposeTracks(tracks) {
  const pool = (Array.isArray(tracks) ? tracks : [])
    .filter((x) => x && (x.provider ?? 'local') === 'local' && !x.remix && /^[0-9a-f]{16}$/.test(x.id) && x.bpm > 0 && x.key)
    .sort((a, b) => a.id.localeCompare(b.id));
  const byGenre = new Map();
  for (const x of pool) {
    const g = (Array.isArray(x.genres) && x.genres[0]) || '';
    if (!byGenre.has(g)) byGenre.set(g, []);
    byGenre.get(g).push(x);
  }
  const picked = [];
  while (picked.length < TRACK_COUNT && [...byGenre.values()].some((l) => l.length)) {
    for (const l of byGenre.values()) if (l.length && picked.length < TRACK_COUNT) picked.push(l.shift());
  }
  return picked.map((x, i) => ({ id: x.id, label: `${x.artist || ''} – ${x.title || ''}`, style: STYLES[i % STYLES.length] }));
}

/** The report skeleton (Markdown): one blind section per item, a rating table, and the objective numbers. */
export function reportMarkdown({ run, set, items, engine }) {
  const lines = [
    `# Remix listening evaluation — run ${run}`,
    '',
    `Set version ${set.version}, seed ${set.seed}. Engine: ${engine || 'unknown'}.`,
    '',
    'Listen to A and B for every item without opening key.json. Rate each criterion 1–5 for both sides.',
    'Mark "usable in a set" yes/no for the remix only after you have opened the key.',
    '',
  ];
  items.forEach((item, n) => {
    lines.push(`## Item ${n + 1}: ${item.title}`, '', `- A: ${item.a}`, `- B: ${item.b}`, '');
    lines.push('| Criterion | A | B |', '| --- | --- | --- |');
    for (const [, text] of CRITERIA) lines.push(`| ${text} |  |  |`);
    lines.push('', 'Objective (remix):', '');
    const o = item.objective || {};
    lines.push(`- BPM: plan ${fmt(o.planBpm)}, re-analysed ${fmt(o.bpm)} (error ${fmt(o.bpmError)})`);
    lines.push(`- Key: re-analysed ${o.key ?? '–'}`);
    lines.push(`- Loudness: ${fmt(o.lufs)} LUFS (target ${fmt(o.targetLufs)}), true peak ${fmt(o.truePeak)} dBTP`);
    lines.push(`- Status: ${o.status || '–'}`, '', 'Usable in a set: yes / no', '');
  });
  return lines.join('\n');
}

const fmt = (v) => (Number.isFinite(v) ? String(Math.round(v * 100) / 100) : '–');

async function main() {
  const base = arg('base', 'http://127.0.0.1:4870');
  const dataDir = path.resolve(arg('data', path.join(ROOT, 'data')));
  const dry = flag('dry-run');
  const evalDir = path.join(dataDir, 'remix', 'eval');
  await mkdir(evalDir, { recursive: true });
  const setFile = path.join(evalDir, 'set.json');

  let api = null;
  if (!dry) {
    const info = await fetch(new URL('/api/host-token', base)).then((r) => r.json());
    api = createApi({ base, token: info?.token, timeoutMs: 60_000 });
  }

  let set = await readFile(setFile, 'utf8').then(JSON.parse).catch(() => null);
  if (!set) {
    if (dry) throw new Error(`No evaluation set yet (${setFile}): run once without --dry-run to propose one.`);
    const lib = await api.get('/api/library');
    const tracks = proposeTracks(lib?.tracks);
    let pairs = [];
    try {
      const r = await api.get(`/api/remix/mashup/candidates?limit=${PAIR_COUNT}`);
      pairs = (r?.candidates || []).slice(0, PAIR_COUNT).map((c) => ({ vocal: c.vocal.id, inst: c.inst.id, label: `${c.vocal.title} × ${c.inst.title}` }));
    } catch (err) {
      console.warn(`Mashup candidates unavailable (${err.message}): the set has no pairs yet.`);
    }
    set = { version: EVAL_VERSION, seed: EVAL_SEED, tracks, pairs };
    await writeFile(setFile, `${JSON.stringify(set, null, 2)}\n`);
    console.log(`Proposed an evaluation set (${tracks.length} tracks, ${pairs.length} pairs): ${setFile}`);
  }

  const requests = [
    ...set.tracks.map((x) => ({ title: `${x.label || x.id} (${x.style})`, original: x.id, body: { kind: 'vocal-remix', trackId: x.id, style: x.style, seed: set.seed } })),
    ...set.pairs.map((p) => ({ title: p.label || `${p.vocal} × ${p.inst}`, original: p.vocal, body: { kind: 'mashup', vocalTrackId: p.vocal, instTrackId: p.inst, seed: set.seed } })),
  ];

  const results = [];
  let engine = '';
  if (!dry) {
    const rt = await api.get('/api/remix/runtime').catch(() => null);
    engine = rt?.runtime ? `${rt.runtime.device || '?'}${rt.runtime.gpu ? ` (${rt.runtime.gpu})` : ''}, torch ${rt.runtime.torch || '?'}` : '';
    for (const req of requests) {
      try {
        const r = await api.post('/api/remix', req.body);
        results.push({ ...req, jobId: r?.job?.id, assetId: r?.job?.assetId || null });
        console.log(`queued: ${req.title}`);
      } catch (err) {
        results.push({ ...req, error: err.message });
        console.warn(`refused: ${req.title}: ${err.message}`);
      }
    }
    // wait for every job (polls every 5 s; a CPU-only engine can take minutes per item)
    for (;;) {
      const { jobs = [] } = await api.get('/api/remix/jobs');
      const mine = jobs.filter((j) => results.some((r) => r.jobId === j.id));
      if (!mine.some((j) => j.state === 'queued' || j.state === 'running')) {
        for (const j of mine) { const r = results.find((x) => x.jobId === j.id); r.assetId = j.assetId || r.assetId; r.state = j.state; }
        break;
      }
      await new Promise((r) => setTimeout(r, 5000));
    }
    const { assets = [] } = await api.get('/api/remix/assets');
    const lib = await api.get('/api/library').catch(() => ({ tracks: [] }));
    for (const r of results) {
      const a = assets.find((x) => x.id === r.assetId);
      const tr = (lib.tracks || []).find((x) => x.id === r.assetId);
      const planBpm = Number(a?.bpm);
      const bpm = Number(tr?.bpm);
      r.objective = {
        status: r.error ? `refused: ${r.error}` : r.state || a?.status || 'unknown',
        planBpm, bpm, bpmError: Number.isFinite(planBpm) && Number.isFinite(bpm) ? bpm - planBpm : null, key: tr?.key ?? null,
        lufs: Number(a?.render?.loudnessDb), targetLufs: Number(a?.render?.targetLufs), truePeak: Number(a?.render?.truePeakDb),
      };
    }
  } else {
    for (const req of requests) results.push({ ...req, objective: { status: 'not rendered (dry run)' } });
  }

  const run = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const runSeed = Number.parseInt(run.replace(/\D/g, '').slice(-9), 10) || set.seed;
  const items = shuffle(results, runSeed).map((r, i) => {
    const remixFirst = rng(runSeed + i)() < 0.5;
    const remix = r.assetId ? `remix ${r.assetId}` : 'remix (not rendered)';
    const original = `original ${r.original}`;
    return { title: `#${i + 1}`, a: remixFirst ? remix : original, b: remixFirst ? original : remix, objective: r.objective, key: { item: r.title, remix: remixFirst ? 'A' : 'B' } };
  });
  // the sheet shows the sides only by role-neutral ids; the key says which is the remix
  const blind = items.map((it, i) => ({ ...it, a: `side A of item ${i + 1}`, b: `side B of item ${i + 1}` }));
  const outDir = path.join(evalDir, run);
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, 'report.md'), reportMarkdown({ run, set, items: blind, engine }));
  await writeFile(path.join(outDir, 'key.json'), `${JSON.stringify(items.map((it, i) => ({ item: i + 1, title: it.key.item, A: it.a, B: it.b, remix: it.key.remix })), null, 2)}\n`);
  console.log(`Report: ${path.join(outDir, 'report.md')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err?.message || err); process.exit(1); });
}
