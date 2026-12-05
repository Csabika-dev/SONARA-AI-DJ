// Remix Studio, phase 3: the mix chain of a vocal remix (docs/REMIX.md §6). Pure: settings in, a declarative chain
// out. The sidecar (server/remix/worker.py `render_graph`) executes the chain; every decision is made here.
//
// Settings are blocks, each with { on } so any of them can be bypassed (Advanced in the Studio):
//   gainStaging  every stem (and the generated beat) pre-gained to a target RMS (−18 dBFS), then trimmed
//   vocalEq      high-pass (120 Hz) + presence peak + air shelf on the vocal bus
//   musicEq      a 1–4 kHz dip on the instrumental buses that follows the vocal (dynamic: deep while the vocal sings)
//   busComp      gentle glue compression on the mix bus
//   sidechain    ducking: kick → bass and the other instruments, vocal → beat
//   reverb       a reverb send on the vocal (return high-passed so it does not muddy the low end)
//   delay        a tempo-synced delay send on the vocal
//   width        stereo width of the instrumental buses (mid/side; the low end stays mono)
//   loudness     normalise the integrated loudness to the source's (ITU-R BS.1770, mono downmix as the analysis)
//   limiter      true-peak limiter (−1 dBTP)

export const MIX_VERSION = 1;
export const MIX_BLOCKS = Object.freeze(['gainStaging', 'vocalEq', 'musicEq', 'busComp', 'sidechain', 'reverb', 'delay', 'width', 'loudness', 'limiter']);
export const TARGET_RMS_DB = -18;
export const CEILING_DBTP = -1;
// Loudness targets are in SONARA's analysis units: the integrated loudness of the MONO downmix the analysis measures
// (src/analysis/loudness.js), which reads about 3 LU below the stereo BS.1770 figure of normal, mostly correlated
// stereo. The worker measures the render the same way. −12 / −19…−9 here ≈ −9 / −16…−6 LUFS stereo.
export const DEFAULT_LUFS = -12;
export const LUFS_RANGE = Object.freeze([-19, -9]);

const BASE = Object.freeze({
  // after staging every part to the same RMS, small trims set the balance (vocals on top, the rest under them)
  gainStaging: { on: true, targetRmsDb: TARGET_RMS_DB, trimDb: { vocals: 1, drums: -2, bass: -1, other: -3, beat: -1 } },
  vocalEq: { on: true, hpfHz: 120, presenceHz: 3500, presenceDb: 2, airHz: 10000, airDb: 1.5 },
  musicEq: { on: true, hz: 2000, q: 0.7, dipDb: -3 },
  busComp: { on: true, thresholdDb: -12, ratio: 2, attackMs: 10, releaseMs: 150 },
  sidechain: { on: true, kickBassDb: -8, kickMusicDb: -3, vocalBeatDb: -2, attackMs: 2, releaseMs: 140 },
  reverb: { on: true, send: 0.14, roomSize: 0.5, damping: 0.5, width: 1 },
  delay: { on: true, send: 0.08, beats: 0.75, feedback: 0.3 },
  width: { on: true, amount: 1.12 },
  loudness: { on: true, targetLufs: null },
  limiter: { on: true, ceilingDbTP: CEILING_DBTP },
});

/** Per-style changes to the base settings (deep styles: more space; club styles: more pump; hip-hop: drier). */
const STYLE_MIX = Object.freeze({
  house: {},
  'deep-house': { reverb: { send: 0.2, roomSize: 0.62 }, delay: { send: 0.1 }, sidechain: { kickBassDb: -7, kickMusicDb: -2 } },
  'tech-house': { sidechain: { kickBassDb: -9, kickMusicDb: -4 }, reverb: { send: 0.1 }, delay: { beats: 0.5 } },
  techno: { sidechain: { kickBassDb: -10, kickMusicDb: -5, releaseMs: 120 }, busComp: { ratio: 2.5 }, reverb: { send: 0.12, roomSize: 0.6 } },
  'melodic-techno': { reverb: { send: 0.2, roomSize: 0.7 }, delay: { send: 0.12 }, sidechain: { kickMusicDb: -4 } },
  'progressive-house': { reverb: { send: 0.17, roomSize: 0.6 }, delay: { send: 0.1 } },
  'drum-and-bass': { sidechain: { kickBassDb: -6, releaseMs: 90 }, delay: { beats: 0.5 }, reverb: { send: 0.1 } },
  'hip-hop': { sidechain: { kickBassDb: -4, kickMusicDb: -1, vocalBeatDb: -3 }, reverb: { send: 0.07, roomSize: 0.35 }, delay: { send: 0.05, beats: 0.5 }, width: { amount: 1.05 } },
  rnb: { vocalEq: { presenceDb: 2.5, airDb: 2 }, reverb: { send: 0.18, roomSize: 0.55 }, delay: { send: 0.07 }, sidechain: { kickBassDb: -4, kickMusicDb: -1 } },
});

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const r3 = (v) => Math.round(v * 1000) / 1000;
const clone = (v) => JSON.parse(JSON.stringify(v));

/** The default mix settings of a style (every block on). */
export function defaultMix(style) {
  const out = clone(BASE);
  const over = STYLE_MIX[style] || {};
  for (const [block, patch] of Object.entries(over)) Object.assign(out[block], patch);
  return out;
}

/**
 * The settings for a remix: the style's defaults, scaled by the Studio's effects slider (0..1, 0.5 = the defaults),
 * and with the blocks the user switched off. `bypass`: { block: false } (or { block: { on: false } }).
 */
export function mixSettings(style, { effects = 0.5, bypass = null, targetLufs = null } = {}) {
  const s = defaultMix(style);
  const fx = clamp(isNum(effects) ? effects : 0.5, 0, 1);
  const scale = fx * 2; // 0 → dry, 1 → the defaults, 2 → twice the sends
  s.reverb.send = r3(clamp(s.reverb.send * scale, 0, 0.45));
  s.delay.send = r3(clamp(s.delay.send * scale, 0, 0.35));
  s.width.amount = r3(1 + (s.width.amount - 1) * scale);
  if (fx === 0) { s.reverb.on = false; s.delay.on = false; }
  if (isNum(targetLufs)) s.loudness.targetLufs = r3(clamp(targetLufs, ...LUFS_RANGE));
  if (isObj(bypass)) {
    for (const [block, v] of Object.entries(bypass)) {
      if (!MIX_BLOCKS.includes(block)) continue;
      const on = isObj(v) ? v.on : v;
      if (typeof on === 'boolean') s[block].on = s[block].on && on;
    }
  }
  return s;
}

/**
 * The declarative chain the sidecar runs. `ctx`: { bpm (remix tempo, for the delay), vocalGainDb, targetLufs }. → {
 *   version, gainStaging: { on, targetRmsDb, trimDb: { vocals, drums, bass, other, beat } },
 *   buses: [{ id, sources: [stem…], gainDb, chain: [block…], sidechain: [{ on, key, depthDb, attackMs, releaseMs }],
 *            duck?: { on, key, … } (dynamic EQ), sends: [{ bus, amount }], width? }],
 *   returns: [{ id, chain }], master: [block…]
 * } Block types: hpf, peak, highShelf, compressor, reverb, delay, width, loudness, limiter (each { type, on, … }).
 * Bus `sources` name the stems (vocals, drums, bass, other) and `beat` (the generated drums).
 */
export function mixChain(settings, ctx = {}) {
  const s = isObj(settings) ? settings : defaultMix('house');
  const bpm = isNum(ctx.bpm) && ctx.bpm > 0 ? ctx.bpm : 120;
  const beat = 60 / bpm;
  const on = (b) => Boolean(s[b]?.on);
  const sc = s.sidechain;
  const duck = (key, depthDb) => ({ on: on('sidechain') && depthDb < 0, key, depthDb: r3(depthDb), attackMs: sc.attackMs, releaseMs: sc.releaseMs });
  const musicDip = { on: on('musicEq'), key: 'vocals', hz: s.musicEq.hz, q: s.musicEq.q, depthDb: s.musicEq.dipDb };
  const sends = [];
  if (on('reverb') && s.reverb.send > 0) sends.push({ bus: 'reverb', amount: r3(s.reverb.send) });
  if (on('delay') && s.delay.send > 0) sends.push({ bus: 'delay', amount: r3(s.delay.send) });
  const width = { type: 'width', on: on('width'), amount: s.width.amount, monoBelowHz: 150 };
  return {
    version: MIX_VERSION,
    gainStaging: { on: on('gainStaging'), targetRmsDb: s.gainStaging.targetRmsDb, trimDb: { ...s.gainStaging.trimDb } },
    buses: [
      {
        id: 'vocals', sources: ['vocals'], gainDb: r3(clamp(isNum(ctx.vocalGainDb) ? ctx.vocalGainDb : 0, -24, 12)),
        chain: [
          { type: 'hpf', on: on('vocalEq'), hz: s.vocalEq.hpfHz, order: 2 },
          { type: 'peak', on: on('vocalEq'), hz: s.vocalEq.presenceHz, gainDb: s.vocalEq.presenceDb, q: 0.9 },
          { type: 'highShelf', on: on('vocalEq'), hz: s.vocalEq.airHz, gainDb: s.vocalEq.airDb, q: 0.7 },
          { type: 'compressor', on: on('vocalEq'), thresholdDb: -20, ratio: 2.5, attackMs: 5, releaseMs: 100 },
        ],
        sidechain: [], sends,
      },
      { id: 'bass', sources: ['bass'], gainDb: 0, chain: [], sidechain: [duck('kick', sc.kickBassDb)], sends: [] },
      { id: 'music', sources: ['drums', 'other'], gainDb: 0, chain: [width], sidechain: [duck('kick', sc.kickMusicDb)], duck: musicDip, sends: [] },
      { id: 'beat', sources: ['beat'], gainDb: -2, chain: [], sidechain: [duck('vocals', sc.vocalBeatDb)], sends: [] },
    ],
    returns: [
      { id: 'reverb', chain: [
        { type: 'reverb', on: on('reverb'), roomSize: s.reverb.roomSize, damping: s.reverb.damping, width: s.reverb.width },
        { type: 'hpf', on: on('reverb'), hz: 250, order: 1 },
      ] },
      { id: 'delay', chain: [
        { type: 'delay', on: on('delay'), seconds: r3(clamp(beat * s.delay.beats, 0.05, 2)), feedback: s.delay.feedback },
        { type: 'hpf', on: on('delay'), hz: 300, order: 1 },
      ] },
    ],
    master: [
      { type: 'compressor', on: on('busComp'), thresholdDb: s.busComp.thresholdDb, ratio: s.busComp.ratio, attackMs: s.busComp.attackMs, releaseMs: s.busComp.releaseMs },
      { type: 'loudness', on: on('loudness'), targetLufs: r3(clamp(isNum(s.loudness.targetLufs) ? s.loudness.targetLufs : isNum(ctx.targetLufs) ? ctx.targetLufs : DEFAULT_LUFS, ...LUFS_RANGE)) },
      { type: 'limiter', on: on('limiter'), ceilingDbTP: s.limiter.ceilingDbTP, releaseMs: 80, truePeak: true },
    ],
  };
}

/** Which blocks are on: { block: boolean } (stored with the asset). */
export function mixFlags(settings) {
  return Object.fromEntries(MIX_BLOCKS.map((b) => [b, Boolean(settings?.[b]?.on)]));
}
