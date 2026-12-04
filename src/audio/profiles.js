// Sound profiles and SoundSettings helpers (pure, Node-testable).
import { clamp, bassEnhancerBoostDb } from './dsp-curves.js';

export const GRAPHIC_BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const FX_NAMES = ['reverb', 'delay', 'width', 'compressor', 'loudness', 'filter'];

const comp = (threshold, ratio, attack, release, knee) => ({ threshold, ratio, attack, release, knee });

/**
 * Built-in profiles. Graphic values are dB per GRAPHIC_BANDS band. Bass `amount` drives the
 * harmonic enhancer, `sub` the 50 Hz shelf. Compressor attack/release are seconds.
 */
export const PROFILES = Object.freeze([
  {
    id: 'club', name: 'Club',
    description: 'Big room sound: solid kick and sub, crisp hats, a touch of space.',
    graphic: [4, 4, 2, 0, -1, 0, 1, 2, 2, 1],
    bass: { amount: 0.6, sub: 0.5 }, width: 1.1,
    // Slow-ish attack lets kick transients through before the compressor grabs.
    compressor: comp(-18, 3, 0.01, 0.2, 6), reverb: 0.08, loudness: true, ceilingDb: -1,
  },
  {
    id: 'hard-bass', name: 'Hard Bass',
    description: 'Maximum low-end punch with a scooped low-mid so the bass stays clean.',
    graphic: [6, 6, 3, -1, -2, -1, 0, 1, 1, 0],
    bass: { amount: 0.85, sub: 0.6 }, width: 1.0,
    compressor: comp(-20, 4, 0.006, 0.15, 6), reverb: 0.04, loudness: true, ceilingDb: -1,
  },
  {
    id: 'subwoofer', name: 'Subwoofer',
    description: 'Deep sub extension for systems with a subwoofer; narrower image keeps lows centred.',
    graphic: [8, 5, 1, -1, -2, -1, 0, 0, 0, 0],
    bass: { amount: 0.5, sub: 0.95 }, width: 0.9,
    compressor: comp(-20, 3.5, 0.012, 0.25, 8), reverb: 0.02, loudness: true, ceilingDb: -1.5,
  },
  {
    id: 'techno', name: 'Techno',
    description: 'Tight kick, dry low-mids and forward percussion for driving four-to-the-floor.',
    graphic: [3, 4, 2, -1, -2, 0, 2, 3, 2, 1],
    bass: { amount: 0.55, sub: 0.45 }, width: 1.15,
    compressor: comp(-16, 3, 0.008, 0.12, 6), reverb: 0.12, loudness: true, ceilingDb: -1,
  },
  {
    id: 'festival', name: 'Festival',
    description: 'Wide, bright and open-air: extra sparkle, stereo spread and reverb.',
    graphic: [4, 3, 1, 0, 0, 1, 2, 3, 3, 2],
    bass: { amount: 0.6, sub: 0.4 }, width: 1.35,
    compressor: comp(-16, 4, 0.005, 0.15, 6), reverb: 0.2, loudness: true, ceilingDb: -1,
  },
  {
    id: 'studio', name: 'Studio',
    description: 'Flat reference: no colouring, only light peak control.',
    graphic: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    bass: { amount: 0, sub: 0 }, width: 1.0,
    compressor: comp(-6, 1.5, 0.02, 0.3, 6), reverb: 0, loudness: false, ceilingDb: -1,
  },
  {
    id: 'balanced', name: 'Balanced',
    description: 'Gentle all-round tuning that suits any music and any speakers.',
    graphic: [1, 1, 0, 0, 0, 0, 0, 0, 1, 1],
    bass: { amount: 0, sub: 0 }, width: 1.0,
    compressor: comp(-14, 2, 0.01, 0.25, 6), reverb: 0.03, loudness: true, ceilingDb: -1,
  },
  {
    id: 'night', name: 'Night Mode',
    description: 'Late-night listening: reduced sub, softened highs, strong compression, lower ceiling.',
    graphic: [-3, -2, 0, 0, 0, 1, 1, 0, -1, -2],
    bass: { amount: 0.15, sub: 0 }, width: 0.9,
    compressor: comp(-28, 6, 0.005, 0.3, 10), reverb: 0.05, loudness: true, ceilingDb: -3,
  },
].map(deepFreeze));

function deepFreeze(o) {
  for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(o);
}

export const PROFILE_IDS = PROFILES.map((p) => p.id);

/** Built-in or custom profile by id. */
export function getProfile(id, customProfiles = []) {
  return PROFILES.find((p) => p.id === id) ?? customProfiles.find((p) => p && p.id === id);
}

const DEFAULT_PARAMETRIC = () => [{ freq: 100, gain: 0, q: 1 }, { freq: 3000, gain: 0, q: 1 }];

/** Fresh SoundSettings (Balanced profile applied). */
export function defaultSound() {
  const base = {
    profile: 'balanced',
    volume: 0.8,
    eq: { bass: 0, mid: 0, treble: 0 },
    bassBoost: { enabled: false, amount: 0.5, sub: 0.5 },
    graphic: new Array(10).fill(0),
    parametric: DEFAULT_PARAMETRIC(),
    fx: {
      reverb: { enabled: false, amount: 0.2 },
      delay: { enabled: false, amount: 0.3 },
      width: { enabled: false, amount: 0.5 },
      compressor: { enabled: true, amount: 0.5 },
      loudness: { enabled: true, amount: 0.5 },
      filter: { enabled: false, amount: 0.5 },
    },
    dynamics: { compressor: { ...getProfile('balanced').compressor }, ceilingDb: -1 },
  };
  return applyProfile(base, getProfile('balanced'));
}

/**
 * Settings with a profile applied. Volume, delay and filter stay as the user left them;
 * everything the profile defines is replaced. When the profile has no bass enhancement,
 * bass boost is switched off but its amount slider keeps its previous position.
 */
export function applyProfile(settings, profile) {
  const s = clampSettings(settings);
  if (!profile) return s;
  const hasBass = profile.bass.amount > 0 || profile.bass.sub > 0;
  const next = {
    ...s,
    profile: profile.id,
    eq: { bass: 0, mid: 0, treble: 0, ...(profile.eq ?? {}) },
    graphic: [...profile.graphic],
    parametric: profile.parametric ? profile.parametric.map((b) => ({ ...b })) : DEFAULT_PARAMETRIC(),
    bassBoost: hasBass
      ? { enabled: true, amount: profile.bass.amount, sub: profile.bass.sub }
      : { ...s.bassBoost, enabled: false },
    fx: {
      ...s.fx,
      reverb: { enabled: profile.reverb > 0, amount: profile.reverb > 0 ? profile.reverb : s.fx.reverb.amount },
      width: { enabled: profile.width !== 1, amount: profile.width / 2 },
      compressor: { enabled: true, amount: 0.5 },
      loudness: { ...s.fx.loudness, enabled: Boolean(profile.loudness) },
    },
    dynamics: { compressor: { ...profile.compressor }, ceilingDb: profile.ceilingDb },
  };
  return clampSettings(next);
}

// ---------------------------------------------------------------------------
// Clamping
// ---------------------------------------------------------------------------

const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const range = (v, lo, hi, fallback) => clamp(num(v, fallback), lo, hi);
const unit = (v, fallback) => range(v, 0, 1, fallback);
const db12 = (v) => range(v, -12, 12, 0);

function clampFx(fx = {}) {
  const out = {};
  for (const name of FX_NAMES) {
    const f = fx[name] ?? {};
    out[name] = { enabled: Boolean(f.enabled), amount: unit(f.amount, name === 'filter' || name === 'width' ? 0.5 : 0.3) };
  }
  return out;
}

function clampCompressor(c = {}) {
  return {
    threshold: range(c.threshold, -60, 0, -14),
    ratio: range(c.ratio, 1, 20, 2),
    attack: range(c.attack, 0, 1, 0.01),
    release: range(c.release, 0, 1, 0.25),
    knee: range(c.knee, 0, 40, 6),
  };
}

/** New, fully populated settings with every value forced into its legal range. */
export function clampSettings(settings = {}) {
  const s = settings ?? {};
  const eq = s.eq ?? {};
  const bb = s.bassBoost ?? {};
  const graphic = Array.from({ length: 10 }, (_, i) => db12(s.graphic?.[i]));
  const params = Array.isArray(s.parametric) && s.parametric.length ? s.parametric : DEFAULT_PARAMETRIC();
  const fallbackParam = DEFAULT_PARAMETRIC();
  return {
    profile: typeof s.profile === 'string' && s.profile ? s.profile : 'balanced',
    volume: unit(s.volume, 0.8),
    eq: { bass: db12(eq.bass), mid: db12(eq.mid), treble: db12(eq.treble) },
    bassBoost: { enabled: Boolean(bb.enabled), amount: unit(bb.amount, 0.5), sub: unit(bb.sub, 0.5) },
    graphic,
    parametric: [0, 1].map((i) => {
      const b = params[i] ?? fallbackParam[i];
      return {
        freq: range(b.freq, 20, 20000, fallbackParam[i].freq),
        gain: db12(b.gain),
        q: range(b.q, 0.3, 10, 1),
      };
    }),
    fx: clampFx(s.fx),
    dynamics: {
      compressor: clampCompressor(s.dynamics?.compressor),
      ceilingDb: range(s.dynamics?.ceilingDb, -6, 0, -1),
    },
  };
}

// ---------------------------------------------------------------------------
// Gain staging
// ---------------------------------------------------------------------------

const pos = (v) => Math.max(0, v);

/**
 * Pre-gain (dB, ≤ 0) placed before the EQ so low-end boosts can't drive the rest of the
 * chain into the limiter. Estimates the worst-case boost below ~300 Hz:
 *  - graphic 31–250 Hz bands overlap (octave Q), so the strongest band counts fully and
 *    its neighbours partially;
 *  - tone "bass" shelf, low parametric bands and the bass enhancer add on top.
 * 80 % of that boost is removed; the loudness stage and limiter absorb the rest, so the
 * user still hears more bass relative to the mids instead of everything just getting louder.
 */
export function headroomDb(settings) {
  const s = clampSettings(settings);
  const lowGraphic = s.graphic.slice(0, 4).map(pos);
  const strongest = Math.max(...lowGraphic);
  const graphicBoost = strongest + 0.35 * (lowGraphic.reduce((a, b) => a + b, 0) - strongest);
  const paramBoost = s.parametric
    .filter((b) => b.freq <= 300)
    .reduce((sum, b) => sum + pos(b.gain), 0);
  const boost = graphicBoost + paramBoost + pos(s.eq.bass) + bassEnhancerBoostDb(s.bassBoost);
  const db = -Math.min(18, 0.8 * boost);
  return db === 0 ? 0 : db; // avoid -0
}

// ---------------------------------------------------------------------------
// Custom profiles
// ---------------------------------------------------------------------------

/** FNV-1a 32-bit hash as 8 hex digits (stable, dependency-free). */
function fnv1aHex(text) {
  let h = 0x811c9dc5;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    // Hash every code point byte-wise (up to 3 bytes is enough to keep distinct code points distinct).
    for (const byte of [cp & 0xff, (cp >>> 8) & 0xff, (cp >>> 16) & 0xff]) {
      h ^= byte;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * Id-safe slug (a-z, 0-9, '-'; at most 40 chars). Latin names (accents folded) keep their readable slug. When the
 * name has letters/digits outside a-z0-9 (Cyrillic, Greek, CJK…) or nothing survives (punctuation only), a hash of
 * the name is appended/used so different names never collapse onto the same id. Only an empty name → 'profile'.
 */
export function slugify(name) {
  const folded = String(name ?? '').trim()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase();
  if (!folded) return 'profile';
  const ascii = folded.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const lossy = /[\p{L}\p{N}]/u.test(folded.replace(/[a-z0-9]/g, ''));
  if (ascii && !lossy) return ascii.slice(0, 40).replace(/-+$/, '');
  const hash = fnv1aHex(folded.normalize('NFC'));
  const head = ascii.slice(0, 40 - hash.length - 1).replace(/-+$/, '');
  return head ? `${head}-${hash}` : `p-${hash}`;
}

/** Snapshot the current settings as a profile with id `custom-<slug>`. */
export function saveCustomProfile(name, settings) {
  const s = clampSettings(settings);
  const label = String(name ?? '').trim().slice(0, 40) || 'Custom';
  const bb = s.bassBoost;
  return {
    id: `custom-${slugify(label)}`,
    name: label,
    description: 'Custom profile',
    custom: true,
    graphic: [...s.graphic],
    bass: bb.enabled ? { amount: bb.amount, sub: bb.sub } : { amount: 0, sub: 0 },
    width: s.fx.width.enabled ? s.fx.width.amount * 2 : 1,
    compressor: { ...s.dynamics.compressor },
    reverb: s.fx.reverb.enabled ? s.fx.reverb.amount : 0,
    loudness: s.fx.loudness.enabled,
    ceilingDb: s.dynamics.ceilingDb,
    // Extra fields so applying a custom profile restores the tone controls too.
    eq: { ...s.eq },
    parametric: s.parametric.map((b) => ({ ...b })),
  };
}
