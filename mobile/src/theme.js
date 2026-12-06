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
  // The same top light as an arc on circles (strong) and capsule ends (soft), and the left rim arc on circles.
  specularArc: 'rgba(255,255,255,0.5)',
  specularArcSoft: 'rgba(255,255,255,0.3)',
  rimArc: 'rgba(255,255,255,0.22)',
  caustic: 'rgba(196,181,253,0.18)',
  shadow: 'rgba(0,0,0,0.6)',
  innerGlow: 'rgba(124,58,237,0.25)',
  textShadow: 'rgba(0,0,0,0.35)',
  // ---- iOS 26-style material (docs/PHONE-GLASS.md §3.1, second pass) ----
  // Body: a frosted, purple-tinted gradient (top-left lit, bottom-right deeper). It stands in for the backdrop blur
  // Android cannot draw: the aurora shows through, but softened and darkened so labels stay readable.
  bodyClear: ['rgba(46,30,82,0.22)', 'rgba(14,9,28,0.30)'],
  bodyRegular: ['rgba(46,30,82,0.40)', 'rgba(14,9,28,0.56)'],
  bodyThick: ['rgba(50,32,90,0.56)', 'rgba(12,8,26,0.74)'],
  bodySolid: ['rgba(26,16,46,1)', 'rgba(20,12,36,1)'],
  // Lens edge: a faint bright band just inside the rim (light concentrates at the edge of real glass).
  lensEdge: 'rgba(196,181,253,0.07)',
  // Second, inner hairline one dp inside the outer stroke.
  edgeInner: 'rgba(255,255,255,0.07)',
  // Edge light that wraps the top-left corner, and the fainter answer on the bottom-right edge.
  rimLeft: ['rgba(255,255,255,0.38)', 'rgba(255,255,255,0)'],
  rimBottom: ['rgba(196,181,253,0)', 'rgba(196,181,253,0.30)', 'rgba(196,181,253,0)'],
  // Purple light bouncing up from the bottom of a panel.
  bounce: ['rgba(124,58,237,0)', 'rgba(124,58,237,0.16)'],
  // Glow that blooms under a finger.
  pressGlow: ['rgba(255,255,255,0.16)', 'rgba(196,181,253,0.06)', 'rgba(255,255,255,0)'],
  // Selected capsule (tab lens, chips, segments).
  selectFill: 'rgba(139,92,246,0.24)',
  selectStroke: 'rgba(196,181,253,0.45)',
  // Track of sliders and switches.
  track: 'rgba(255,255,255,0.10)',
  trackInset: 'rgba(0,0,0,0.35)',
  // Scroll-edge fade behind floating bars and the scrim behind sheets.
  // Kept light: the floating bar must still have some aurora under it to read as glass, not a dark pill.
  edgeFade: ['rgba(5,3,10,0)', 'rgba(5,3,10,0.4)', 'rgba(5,3,10,0.55)'],
  edgeFadeTop: ['rgba(5,3,10,0.85)', 'rgba(5,3,10,0)'],
  scrim: 'rgba(5,3,10,0.45)',
  // Purple halo around floating controls (outer box-shadow, API 28+).
  halo: 'rgba(124,58,237,0.38)',
  divider: 'rgba(255,255,255,0.08)',
});

/** Text on glass (vibrancy): primary, secondary and tertiary white. */
export const ink = Object.freeze({
  primary: 'rgba(255,255,255,0.94)',
  secondary: 'rgba(255,255,255,0.62)',
  tertiary: 'rgba(255,255,255,0.38)',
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
  release: { speed: 14, bounciness: 10 }, // press release: a small wobble back to 1
  morph: { speed: 18, bounciness: 6 }, // tab lens / segmented selector
  squishX: 0.985, // horizontal scale at full press (vertical follows PRESS_SCALE): glass flattens a little
  stretch: 0.28, // how much the tab lens elongates mid-move
  barMs: 260, // floating bar shrink / grow
});

/** Floating chrome: the capsule tab bar and the space content needs below it. */
export const chrome = Object.freeze({
  tabBarHeight: 66, // 52 dp tabs + 6 dp padding x2 + 1 dp border x2
  tabBarCompact: 0.9, // scale while scrolled down
  tabBarGap: 12, // distance from the bottom safe edge
  scrollThreshold: 8, // dp of scroll before the bar reacts
});
