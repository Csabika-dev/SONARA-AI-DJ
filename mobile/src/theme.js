// Visual identity: black + purple (docs/CONTRACTS.md §7). No magenta/pink accents.
export const colors = {
  bg: '#000000',
  surface: '#0B0B10',
  surfaceHi: '#12121A',
  border: '#1F1F2B',
  text: '#F5F3FF',
  muted: '#A1A1B5',
  faint: '#5C5C70',
  // Purple accent scale
  accentLight: '#C4B5FD',
  accentSoft: '#A78BFA',
  primary: '#8B5CF6',
  accentStrong: '#7C3AED',
  accentDeep: '#6D28D9',
  gradientStart: '#A855F7',
  // Status
  danger: '#F87171',
  ok: '#34D399',
  warn: '#FBBF24',
};

/** Accent gradient: linear-gradient(135deg, #a855f7, #6d28d9). Use with start {0,0} end {1,1}. */
export const gradient = [colors.gradientStart, colors.accentDeep];

/** Glow: 0 0 40px rgba(139, 92, 246, .35) — expressed as React Native shadow props. */
export const glow = {
  shadowColor: colors.primary,
  shadowOpacity: 0.35,
  shadowRadius: 20,
  shadowOffset: { width: 0, height: 0 },
  elevation: 12,
};

export const radius = { sm: 10, md: 16, lg: 24, xl: 32, pill: 999 };

export const space = (n) => n * 4;

export const type = {
  hero: { fontSize: 30, fontWeight: '800', letterSpacing: -0.5, color: colors.text },
  title: { fontSize: 22, fontWeight: '700', color: colors.text },
  body: { fontSize: 16, color: colors.text },
  label: { fontSize: 13, fontWeight: '600', color: colors.muted, letterSpacing: 0.8, textTransform: 'uppercase' },
  small: { fontSize: 13, color: colors.muted },
};

// ---- Liquid glass (docs/PHONE-GLASS.md §3.1) ----------------------------------------------------------------
// Translucent layers over a slowly drifting purple aurora. White and violet only: no hue between 290 and 350.

/** Fills, strokes and highlights for glass panels. */
export const glass = Object.freeze({
  fill: 'rgba(255,255,255,0.06)',
  fillHi: 'rgba(255,255,255,0.10)',
  fillClear: 'rgba(255,255,255,0.03)',
  tint: 'rgba(139,92,246,0.10)',
  tintStrong: 'rgba(139,92,246,0.18)',
  stroke: 'rgba(255,255,255,0.14)',
  strokeTop: 'rgba(255,255,255,0.35)',
  strokeBottom: 'rgba(167,139,250,0.10)',
  sheen: ['rgba(255,255,255,0.18)', 'rgba(255,255,255,0.04)', 'rgba(255,255,255,0)'],
  sheenLocations: [0, 0.35, 1],
  specular: ['rgba(255,255,255,0)', 'rgba(255,255,255,0.55)', 'rgba(255,255,255,0)'],
  caustic: 'rgba(196,181,253,0.18)',
  shadow: 'rgba(0,0,0,0.6)',
  innerGlow: 'rgba(124,58,237,0.25)',
  textShadow: 'rgba(0,0,0,0.35)',
});

/** The animated backdrop behind every screen. */
export const aurora = Object.freeze({
  base: '#05030A',
  orbs: ['#7C3AED', '#6D28D9', '#A855F7', '#4C1D95'],
});

/** Spring and timing constants shared by the glass components. */
export const motion = Object.freeze({
  press: { speed: 40, bounciness: 6 }, // Animated.spring, scale 0.96
  grab: { friction: 7, tension: 120 }, // slider grab / release
  fadeMs: 220,
  drift: [9000, 11000, 12500, 14000], // orb loop durations
});
