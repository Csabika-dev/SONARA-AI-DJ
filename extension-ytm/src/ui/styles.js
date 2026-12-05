// Shadow-root CSS for the SONARA panel. It follows the SONARA web design system (web/styles/tokens.css,
// docs/DESIGN.md): near-black and charcoal surfaces, ONE violet accent, no pink or magenta, light instead of glass.
//
// The panel lives inside music.youtube.com, whose root font size is not ours (YouTube sets html { font-size: 10px }),
// so every size here is in px: the web's rem steps at its 16px root, written out. Colours are the web tokens with the
// same names and values; test/ytm-ui-panel.test.js checks that they stay equal to web/styles/tokens.css.

/** Raw colour tokens, same names and values as web/styles/tokens.css. */
export const TOKENS = Object.freeze({
  white: '#ffffff',
  black: '#000000',
  'white-rgb': '255 255 255',
  'black-rgb': '0 0 0',
  'bg-0': '#08080b',
  'bg-1': '#0e0e13',
  'bg-2': '#15151c',
  'bg-3': '#1c1c25',
  'bg-4': '#262631',
  'text-1': '#f4f2fb',
  'text-2': '#b4b2c6',
  'text-3': '#9391a8',
  'text-4': '#5f5d72',
  'violet-100': '#ede9fe',
  'violet-200': '#ddd6fe',
  'violet-300': '#c4b5fd',
  'violet-400': '#a78bfa',
  'violet-500': '#8b5cf6',
  'violet-600': '#7c3aed',
  'violet-700': '#6d28d9',
  'violet-800': '#5b21b6',
  'violet-900': '#3b2a5c',
  'violet-950': '#1d1433',
  'violet-400-rgb': '167 139 250',
  'violet-500-rgb': '139 92 246',
  'violet-700-rgb': '109 40 217',
  next: '#a5b4fc',
  'next-rgb': '165 180 252',
  success: '#34d399',
  'success-rgb': '52 211 153',
  warning: '#fbbf24',
  'warning-rgb': '251 191 36',
  error: '#f87171',
  'error-rgb': '248 113 113',
  'error-strong': '#ef4444',
  'error-text': '#fecaca',
});

export const LAYOUT = Object.freeze({
  panelWidth: 440,
  playerBar: 72,     // YouTube Music's bottom player bar
  launcherSize: 52,
  launcherBottom: 96,
  deckSize: 208,
  dockHeight: 288,
  statusHeight: 34,
  zPanel: 2147483000,
});

/** Everything that is not a raw colour: semantic colours, type, spacing, radii, light, motion (px, see above). */
const DERIVED = `
  --fill-1: rgb(var(--white-rgb) / .04);
  --fill-2: rgb(var(--white-rgb) / .07);
  --fill-3: rgb(var(--white-rgb) / .10);
  --fill-4: rgb(var(--white-rgb) / .14);
  --line-1: rgb(var(--white-rgb) / .06);
  --line-2: rgb(var(--white-rgb) / .11);
  --line-3: rgb(var(--white-rgb) / .20);

  --accent: var(--violet-500);
  --accent-rgb: var(--violet-500-rgb);
  --accent-strong: var(--violet-600);
  --accent-deep: var(--violet-700);
  --accent-text: var(--violet-300);
  --accent-fill: linear-gradient(180deg, var(--violet-600), var(--violet-700));
  --accent-gradient: linear-gradient(135deg, var(--violet-500), var(--violet-700));
  --accent-wash: rgb(var(--accent-rgb) / .12);
  --accent-edge: rgb(var(--accent-rgb) / .55);
  --live: var(--violet-400);
  --live-rgb: var(--violet-400-rgb);

  --font-sans: "Inter", "InterVariable", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI",
    Roboto, "Helvetica Neue", "Noto Sans", "Ubuntu", "Cantarell", Arial, sans-serif;
  --font-mono: ui-monospace, "SF Mono", "Cascadia Mono", "JetBrains Mono", "Roboto Mono", Menlo, Consolas, monospace;
  --fs-2xs: 11px;
  --fs-xs: 12px;
  --fs-sm: 13px;
  --fs-md: 14px;
  --fs-base: 16px;
  --fs-lg: 18px;
  --fs-xl: 22px;
  --fw-regular: 400;
  --fw-medium: 500;
  --fw-semibold: 600;
  --fw-bold: 700;
  --fw-heavy: 800;
  --lh-tight: 1.1;
  --lh-snug: 1.3;
  --lh-body: 1.45;
  --tracking-tight: -0.02em;
  --tracking-caps: .12em;
  --tracking-wordmark: .32em;

  --space-0: 2px;
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 20px;
  --space-6: 24px;
  --space-7: 32px;

  --radius-xs: 3px;
  --radius-sm: 6px;
  --radius-md: 8px;
  --radius-lg: 12px;
  --radius-pill: 999px;

  --highlight: inset 0 1px 0 rgb(var(--white-rgb) / .05);
  --surface-panel: linear-gradient(180deg, rgb(var(--white-rgb) / .025), rgb(var(--white-rgb) / 0) 120px), var(--bg-1);
  --surface-raised: linear-gradient(180deg, rgb(var(--white-rgb) / .04), rgb(var(--white-rgb) / .01)), var(--bg-2);
  --surface-accent: linear-gradient(160deg, rgb(var(--accent-rgb) / .14), rgb(var(--accent-rgb) / .03) 70%), var(--bg-1);
  --shadow-1: 0 1px 2px rgb(var(--black-rgb) / .5);
  --shadow-2: 0 8px 24px rgb(var(--black-rgb) / .45);
  --shadow-3: 0 24px 64px rgb(var(--black-rgb) / .6);
  --glow-accent: 0 0 0 1px rgb(var(--accent-rgb) / .35), 0 8px 28px rgb(var(--accent-rgb) / .22);

  --focus-color: var(--violet-300);

  --dur-instant: 80ms;
  --dur-fast: 140ms;
  --dur-base: 200ms;
  --dur-slow: 320ms;
  --ease-out: cubic-bezier(.2, .7, .2, 1);
  --ease-in-out: cubic-bezier(.4, 0, .2, 1);
`;

/** The `--name: value;` block for the raw tokens. */
export function tokenBlock(t = TOKENS) {
  return Object.entries(t).map(([k, v]) => `  --${k}: ${v};`).join('\n');
}

export function css(t = TOKENS, L = LAYOUT) {
  return `
:host {
  all: initial;
${tokenBlock(t)}
${DERIVED}
  color-scheme: dark;
}
* { box-sizing: border-box; }
.root {
  font-family: var(--font-sans); color: var(--text-1); font-size: var(--fs-md); line-height: var(--lh-body);
  -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; text-align: left;
}
button, input, select, textarea { font: inherit; color: inherit; margin: 0; }
button { cursor: pointer; }
button:disabled, input:disabled, select:disabled { cursor: not-allowed; }
:focus { outline: none; }
:focus-visible { outline: 2px solid var(--focus-color); outline-offset: 2px; }
[hidden] { display: none !important; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.num { font-variant-numeric: tabular-nums; }

/* ================================================================ launcher */
.launcher {
  position: fixed; right: 24px; bottom: ${L.launcherBottom}px; width: ${L.launcherSize}px; height: ${L.launcherSize}px;
  border-radius: 50%; border: 0; padding: 0; z-index: ${L.zPanel + 1};
  display: grid; place-items: center; color: var(--white);
  background: var(--accent-fill);
  box-shadow: var(--highlight), 0 0 0 1px rgb(var(--accent-rgb) / .35), 0 10px 28px rgb(var(--accent-rgb) / .30), var(--shadow-2);
  transition: transform var(--dur-fast) var(--ease-out), opacity var(--dur-base) var(--ease-out);
}
.launcher:hover { transform: translateY(-2px); }
.launcher:active { transform: translateY(0); }
.launcher svg { width: 24px; height: 24px; }
.launcher.mixing::after {
  content: ""; position: absolute; inset: -5px; border-radius: 50%; border: 2px solid var(--violet-400);
  animation: sonara-pulse 1.8s var(--ease-out) infinite; pointer-events: none;
}
.launcher.open { opacity: 0; pointer-events: none; }
@keyframes sonara-pulse { from { transform: scale(.92); opacity: .85; } to { transform: scale(1.3); opacity: 0; } }

/* ================================================================ panel shell */
.panel {
  position: fixed; top: 0; right: 0; bottom: ${L.playerBar}px; width: ${L.panelWidth}px; max-width: 100vw;
  background: var(--bg-0); border-left: 1px solid var(--line-2); box-shadow: var(--shadow-3); z-index: ${L.zPanel};
  display: flex; flex-direction: column; transform: translateX(105%); visibility: hidden;
  transition: transform var(--dur-slow) var(--ease-out), visibility 0s linear var(--dur-slow);
}
.panel.open { transform: none; visibility: visible; transition: transform var(--dur-slow) var(--ease-out), visibility 0s; }
.head {
  display: flex; align-items: center; gap: var(--space-3); padding: var(--space-3) var(--space-3) var(--space-3) var(--space-4);
  min-height: 56px; background: var(--bg-0);
}
.brand { display: inline-flex; align-items: center; gap: var(--space-2); }
.logo {
  width: 18px; height: 18px; border-radius: 50%; flex: none;
  background: radial-gradient(circle, var(--bg-0) 0 3px, transparent 3.5px), var(--accent-gradient);
  box-shadow: 0 0 12px rgb(var(--accent-rgb) / .35);
}
.wordmark { font-weight: var(--fw-heavy); letter-spacing: var(--tracking-wordmark); font-size: 15px; color: var(--text-1); margin-right: calc(-1 * var(--tracking-wordmark)); }
.dot { display: inline-block; flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--text-4); }
.dot.on { background: var(--live); box-shadow: 0 0 8px rgb(var(--live-rgb) / .7); }
.dot.warn { background: var(--error); box-shadow: none; }
.head .spacer { flex: 1; }
.badge {
  display: inline-flex; align-items: center; gap: var(--space-1); padding: 2px var(--space-2); border-radius: var(--radius-xs);
  font-size: var(--fs-2xs); font-weight: var(--fw-bold); letter-spacing: .08em; text-transform: uppercase; line-height: 1.4;
  background: var(--fill-2); color: var(--text-2); white-space: nowrap;
}
.badge.accent { background: rgb(var(--accent-rgb) / .18); color: var(--accent-text); }
.iconbtn {
  display: grid; place-items: center; flex: none; width: 32px; height: 32px; padding: 0; border: 0; border-radius: var(--radius-md);
  background: var(--fill-1); color: var(--text-2); font-size: 15px; line-height: 1;
  transition: background-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
.iconbtn:hover { background: var(--fill-3); color: var(--text-1); }
.tabs { display: flex; gap: var(--space-1); padding: 0 var(--space-3); border-bottom: 1px solid var(--line-1); background: var(--bg-0); }
.tab {
  flex: 1; position: relative; background: transparent; border: 0; padding: var(--space-2) 0 var(--space-3);
  color: var(--text-3); font-size: var(--fs-md); font-weight: var(--fw-semibold);
  transition: color var(--dur-fast) var(--ease-out);
}
.tab::after {
  content: ""; position: absolute; left: 20%; right: 20%; bottom: -1px; height: 2px; border-radius: var(--radius-pill);
  background: var(--accent); transform: scaleX(0); transition: transform var(--dur-base) var(--ease-out);
}
.tab:hover { color: var(--text-1); }
.tab[aria-selected="true"] { color: var(--text-1); }
.tab[aria-selected="true"]::after { transform: scaleX(1); }
.tab:focus-visible { outline-offset: -2px; border-radius: var(--radius-sm); }
.body {
  flex: 1; overflow-y: auto; padding: var(--space-4) var(--space-4) var(--space-6);
  scrollbar-width: thin; scrollbar-color: var(--bg-4) transparent; overscroll-behavior: contain;
}
.body::-webkit-scrollbar { width: 10px; }
.body::-webkit-scrollbar-thumb { background: var(--bg-4); border-radius: var(--radius-pill); border: 3px solid var(--bg-0); }
.view[hidden] { display: none; }
.dockspace { flex: 0 0 ${L.dockHeight}px; border-top: 1px solid var(--line-1); }
.dockspace[hidden] { display: none; }
.statusline {
  flex: 0 0 ${L.statusHeight}px; display: flex; align-items: center; gap: var(--space-2); padding: 0 var(--space-4);
  border-top: 1px solid var(--line-1); color: var(--text-2); font-size: var(--fs-xs); background: var(--bg-1);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.statusline.error { color: var(--error-text); background: linear-gradient(90deg, rgb(var(--error-rgb) / .12), transparent 70%), var(--bg-1); }

/* ================================================================ deck dock (one element that never moves in the DOM: moving an iframe reloads it) */
.dock {
  position: fixed; z-index: ${L.zPanel + 2}; width: ${L.panelWidth}px; max-width: 100vw; height: ${L.dockHeight}px;
  padding: var(--space-2) var(--space-2) 10px; overflow: hidden;
  background: var(--bg-1); display: flex; flex-direction: column; gap: 6px; font-family: var(--font-sans); color: var(--text-1);
}
.dock.in-panel { right: 0; bottom: ${L.playerBar + L.statusHeight}px; border-top: 1px solid var(--line-1); }
.dock.floating { right: 16px; bottom: ${L.launcherBottom + L.launcherSize + 12}px; border: 1px solid var(--line-2); border-radius: var(--radius-lg); box-shadow: var(--highlight), var(--shadow-3); }
.dock.hidden { visibility: hidden; pointer-events: none; }
.captions { flex: 0 0 auto; display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-2); padding: 0 var(--space-1); }
.cap { min-width: 0; }
.cap .role { font-size: var(--fs-2xs); font-weight: var(--fw-bold); letter-spacing: var(--tracking-caps); text-transform: uppercase; color: var(--text-3); }
.cap .role.live { color: var(--live); }
.cap .role.next { color: var(--next); }
.cap .role.busy { color: var(--accent-text); }
.cap .role.warn { color: var(--error); }
.cap .t { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: var(--fw-semibold); font-size: var(--fs-sm); }
.cap .d { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--text-3); font-size: var(--fs-xs); font-variant-numeric: tabular-nums; }
.decks { flex: 0 0 auto; display: flex; gap: var(--space-2); justify-content: space-between; }
.decks iframe {
  width: ${L.deckSize}px; height: ${L.deckSize}px; min-width: 200px; min-height: 200px;
  border: 1px solid var(--line-2); border-radius: var(--radius-md); background: var(--black);
}
.decks iframe.live { border-color: var(--accent); box-shadow: 0 0 0 1px rgb(var(--accent-rgb) / .35), 0 0 18px rgb(var(--accent-rgb) / .25); }
.hiddenmount { position: fixed; width: 1px; height: 1px; left: -10px; top: -10px; overflow: hidden; opacity: 0; pointer-events: none; }

/* ================================================================ text roles & surfaces */
.section { margin-bottom: var(--space-6); }
.section:last-child { margin-bottom: 0; }
.label {
  display: block; margin: 0 0 var(--space-2); font-size: var(--fs-xs); font-weight: var(--fw-semibold);
  letter-spacing: var(--tracking-caps); text-transform: uppercase; color: var(--text-3);
}
.label-row { display: flex; align-items: baseline; gap: var(--space-2); margin-bottom: var(--space-2); }
.label-row .label { margin: 0; }
.card {
  background: var(--surface-panel); border: 1px solid var(--line-1); border-radius: var(--radius-lg);
  box-shadow: var(--highlight); padding: var(--space-4);
}
.card.accent { background: var(--surface-accent); border-color: rgb(var(--accent-rgb) / .22); }
.well { background: var(--bg-2); border-radius: var(--radius-md); padding: var(--space-3); }
.row { display: flex; gap: var(--space-2); align-items: center; }
.grow { flex: 1; min-width: 0; }
.muted { color: var(--text-3); }
.hint { font-size: var(--fs-sm); color: var(--text-3); margin-top: var(--space-1); line-height: var(--lh-snug); }
/* Live regions (role=status) stay rendered while empty, so screen readers announce text that arrives later. */
.hint:empty:not([role="status"]) { display: none; }
.hint.error { color: var(--error); }
a { color: var(--accent-text); text-underline-offset: 2px; }
a:hover { color: var(--violet-200); }

/* ================================================================ buttons: .btn (secondary), .btn.primary, .btn.ghost, .btn.danger, .btn.sm, .btn.big (hero) */
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: var(--space-2);
  min-height: 36px; padding: var(--space-2) var(--space-4); border-radius: var(--radius-md);
  border: 1px solid var(--line-2); background: var(--bg-2); color: var(--text-1); box-shadow: var(--highlight);
  font-size: var(--fs-md); font-weight: var(--fw-semibold); line-height: 1.2; white-space: nowrap; text-decoration: none;
  transition: background-color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out),
    color var(--dur-fast) var(--ease-out), transform var(--dur-instant) var(--ease-out);
}
.btn:hover:not(:disabled) { background: var(--bg-3); border-color: var(--line-3); }
.btn:active:not(:disabled) { transform: translateY(1px); }
.btn:disabled { color: var(--text-4); background: var(--bg-1); border-color: var(--line-1); box-shadow: none; }
.btn.primary { background: var(--accent-fill); border-color: transparent; color: var(--white); box-shadow: var(--highlight), var(--shadow-1); }
.btn.primary:hover:not(:disabled) { background: var(--accent-fill); border-color: transparent; box-shadow: var(--highlight), var(--glow-accent); }
.btn.primary:disabled { background: var(--bg-3); color: var(--text-3); box-shadow: none; }
.btn.ghost { background: transparent; border-color: transparent; color: var(--text-2); box-shadow: none; }
.btn.ghost:hover:not(:disabled) { background: var(--fill-2); color: var(--text-1); border-color: transparent; }
.btn.danger { background: transparent; border-color: rgb(var(--error-rgb) / .4); color: var(--error); box-shadow: none; }
.btn.danger:hover:not(:disabled) { background: rgb(var(--error-rgb) / .10); border-color: rgb(var(--error-rgb) / .6); color: var(--error); }
.btn.sm { min-height: 30px; padding: var(--space-1) var(--space-3); font-size: var(--fs-sm); border-radius: var(--radius-sm); }
.btn.on, .btn[aria-pressed="true"] { background: rgb(var(--accent-rgb) / .24); border-color: var(--accent-edge); color: var(--white); }
.btn.on:hover:not(:disabled), .btn[aria-pressed="true"]:hover:not(:disabled) { background: rgb(var(--accent-rgb) / .32); border-color: var(--accent); }
.btn.big {
  width: 100%; min-height: 52px; padding: var(--space-3) var(--space-6); border-radius: var(--radius-lg);
  font-size: var(--fs-base); font-weight: var(--fw-heavy); letter-spacing: var(--tracking-caps); text-transform: uppercase;
}
.btn.big.primary { box-shadow: var(--highlight), 0 10px 28px rgb(var(--accent-rgb) / .28); }
.btn.big.primary:hover:not(:disabled) { box-shadow: var(--highlight), 0 12px 34px rgb(var(--accent-rgb) / .40); transform: translateY(-1px); }
.btn.big.primary:disabled { box-shadow: none; }
.btn-row { display: flex; gap: var(--space-2); flex-wrap: wrap; align-items: center; }
/* Buttons in a row keep their label on one line and wrap as whole buttons when the panel is narrow. */
.btn-row > .btn { flex: 1 1 auto; }
.btn-row + .hint { margin-top: var(--space-2); }
/* Stop while a mix runs: a normal secondary button, not the hero. */
.btn.stop { width: 100%; min-height: 40px; }
.feedback .btn, .transport .btn { white-space: normal; text-align: center; min-width: 0; }
.glyph { font-size: 12px; line-height: 1; opacity: .9; }

/* Segmented control: one choice of 2-5. Selected is violet, never white. */
.segmented {
  display: flex; gap: var(--space-0); padding: var(--space-0);
  background: var(--bg-2); border: 1px solid var(--line-1); border-radius: var(--radius-md);
}
.seg {
  flex: 1; border: 0; background: none; padding: var(--space-2) var(--space-3); min-height: 32px;
  border-radius: var(--radius-sm); color: var(--text-2); font-size: var(--fs-md); font-weight: var(--fw-semibold); white-space: nowrap;
  transition: background-color var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
.seg:hover:not(:disabled):not([aria-pressed="true"]) { color: var(--text-1); background: var(--fill-2); }
.seg[aria-pressed="true"] { background: rgb(var(--accent-rgb) / .24); color: var(--white); box-shadow: inset 0 0 0 1px var(--accent-edge); }
.seg:disabled { color: var(--text-4); }
.seg:disabled[aria-pressed="true"] { background: var(--fill-1); color: var(--text-3); box-shadow: none; }
.segmented.compact { display: inline-flex; }
.segmented.compact .seg { flex: 0 0 auto; min-width: 52px; }

/* Inputs */
.input {
  width: 100%; min-width: 0; min-height: 36px; background: var(--bg-2); border: 1px solid var(--line-2); border-radius: var(--radius-md);
  padding: var(--space-2) var(--space-3); color: var(--text-1); font-size: var(--fs-md);
  transition: border-color var(--dur-fast) var(--ease-out), background-color var(--dur-fast) var(--ease-out);
}
.input:hover:not(:disabled) { border-color: var(--line-3); }
.input:focus { border-color: var(--accent); background: var(--bg-3); outline: none; }
.input:focus-visible { outline: 2px solid var(--focus-color); outline-offset: 0; }
.input::placeholder { color: var(--text-3); }
.input:disabled { opacity: .5; }
select.input { cursor: pointer; padding-right: var(--space-2); }
select.input option { background: var(--bg-2); color: var(--text-1); }
textarea.input { resize: vertical; font-family: var(--font-mono); font-size: var(--fs-xs); line-height: var(--lh-body); }

/* Slider: the filled part follows --fill (set by syncRange() in h.js); Firefox fills natively. */
input[type="range"] {
  -webkit-appearance: none; appearance: none; display: block; width: 100%; height: 24px; background: transparent; margin: 0; cursor: pointer;
  --track: var(--bg-4); --fill-color: var(--accent);
}
input[type="range"]::-webkit-slider-runnable-track {
  height: 4px; border-radius: var(--radius-pill);
  background: linear-gradient(90deg, var(--fill-color) 0 var(--fill, 0%), var(--track) var(--fill, 0%) 100%);
}
/* Bipolar ranges (EQ ±12 dB): the fill grows from the centre. */
input[type="range"].bipolar::-webkit-slider-runnable-track {
  background: linear-gradient(90deg, var(--track) 0 min(50%, var(--fill, 50%)), var(--fill-color) min(50%, var(--fill, 50%)) max(50%, var(--fill, 50%)), var(--track) max(50%, var(--fill, 50%)) 100%);
}
input[type="range"]::-moz-range-track { height: 4px; border-radius: var(--radius-pill); background: var(--track); }
input[type="range"]::-moz-range-progress { height: 4px; border-radius: var(--radius-pill); background: var(--fill-color); }
input[type="range"]::-webkit-slider-thumb {
  -webkit-appearance: none; width: 16px; height: 16px; margin-top: -6px; border: 0; border-radius: 50%;
  background: var(--text-1); box-shadow: 0 0 0 3px rgb(var(--accent-rgb) / .28), var(--shadow-1);
  transition: transform var(--dur-fast) var(--ease-out);
}
input[type="range"]::-moz-range-thumb {
  width: 16px; height: 16px; border: 0; border-radius: 50%;
  background: var(--text-1); box-shadow: 0 0 0 3px rgb(var(--accent-rgb) / .28), var(--shadow-1);
}
input[type="range"]:hover:not(:disabled)::-webkit-slider-thumb { transform: scale(1.12); }
input[type="range"]:focus-visible { outline: none; }
input[type="range"]:focus-visible::-webkit-slider-thumb { box-shadow: 0 0 0 2px var(--bg-0), 0 0 0 4px var(--focus-color); }
input[type="range"]:focus-visible::-moz-range-thumb { box-shadow: 0 0 0 2px var(--bg-0), 0 0 0 4px var(--focus-color); }
input[type="range"]:disabled { opacity: .4; cursor: not-allowed; }

/* Toggle switch (every checkbox in the panel is an on/off setting that applies at once). */
input[type="checkbox"] {
  -webkit-appearance: none; appearance: none; flex: none; position: relative; margin: 0; cursor: pointer;
  width: 36px; height: 20px; border-radius: var(--radius-pill); background: var(--bg-4);
  box-shadow: inset 0 0 0 1px var(--line-2); transition: background-color var(--dur-base) var(--ease-out);
}
input[type="checkbox"]::after {
  content: ""; position: absolute; top: 3px; left: 3px; width: 14px; height: 14px; border-radius: 50%;
  background: var(--text-2); box-shadow: var(--shadow-1); transition: transform var(--dur-base) var(--ease-out);
}
input[type="checkbox"]:checked { background: var(--accent-strong); box-shadow: none; }
input[type="checkbox"]:checked::after { transform: translateX(16px); background: var(--white); }
input[type="checkbox"]:disabled { opacity: .4; cursor: not-allowed; }
.switch-row { display: flex; align-items: center; gap: var(--space-3); cursor: pointer; font-size: var(--fs-md); color: var(--text-1); }

/* Radio (source cards) */
input[type="radio"] {
  -webkit-appearance: none; appearance: none; flex: none; margin: 0; width: 18px; height: 18px; border-radius: 50%; cursor: pointer;
  background: var(--bg-2); box-shadow: inset 0 0 0 1.5px var(--line-3);
}
input[type="radio"]:checked { background: var(--white); box-shadow: inset 0 0 0 5px var(--accent-strong); }
input[type="radio"]:disabled { opacity: .4; cursor: not-allowed; }

/* Progress and meters */
.bar { position: relative; height: 4px; border-radius: var(--radius-xs); background: var(--fill-3); overflow: hidden; margin-top: var(--space-3); }
.bar > i { display: block; height: 100%; width: 0; border-radius: inherit; background: linear-gradient(90deg, var(--violet-700), var(--violet-400)); }

/* Keys */
kbd {
  display: inline-block; min-width: 22px; text-align: center; font-family: var(--font-sans); font-size: var(--fs-xs); font-weight: var(--fw-semibold);
  border: 1px solid var(--line-2); border-bottom-width: 2px; border-radius: var(--radius-sm); padding: 1px 6px;
  color: var(--text-1); background: var(--bg-2);
}

/* ================================================================ mix tab */
.moods { display: grid; grid-template-columns: repeat(auto-fill, minmax(92px, 1fr)); gap: 6px; }
.mood {
  position: relative; border-radius: var(--radius-md); border: 1px solid var(--line-1); padding: var(--space-2) 6px; min-height: 52px;
  font-size: var(--fs-sm); font-weight: var(--fw-semibold); line-height: var(--lh-snug); text-align: center; color: var(--text-1);
  overflow-wrap: break-word; hyphens: auto; box-shadow: var(--highlight);
  /* Neutral tile; the mood colour (--mood, set per tile) is only a faint corner wash, like the web app. */
  background: radial-gradient(120% 90% at 0% 0%, color-mix(in srgb, var(--mood, transparent) 16%, transparent), transparent 62%), var(--bg-2);
  transition: border-color var(--dur-fast) var(--ease-out), transform var(--dur-instant) var(--ease-out);
}
.mood:hover { border-color: var(--line-3); }
.mood:active { transform: translateY(1px); }
.mood[aria-pressed="true"] { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent), 0 0 0 1px rgb(var(--accent-rgb) / .35), 0 6px 18px rgb(var(--accent-rgb) / .22); }
.mood { isolation: isolate; }
.mood[aria-pressed="true"]::before {
  content: ""; position: absolute; inset: 0; z-index: -1; border-radius: inherit; pointer-events: none;
  background: linear-gradient(160deg, rgb(var(--accent-rgb) / .34), rgb(var(--accent-rgb) / .12));
}
.mood[aria-pressed="true"]::after {
  content: ""; position: absolute; top: 6px; right: 6px; width: 6px; height: 6px; border-radius: 50%; background: var(--violet-300);
}
/* Focus on violet-selected controls is a light ring, so focus never looks like "selected". */
.mood:focus-visible, .seg:focus-visible, .source input:focus-visible { outline: 2px solid var(--text-1); outline-offset: 2px; }
.mood[data-mood="custom"] { border-style: dashed; border-color: var(--line-3); color: var(--text-2); }
.mood[data-mood="custom"][aria-pressed="true"] { border-style: solid; color: var(--text-1); }
.custom { margin-top: var(--space-2); }
.custom[hidden] { display: none; }
.start { margin-bottom: var(--space-5); }

.onair { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); margin-bottom: var(--space-3); }
.onair .label { margin: 0; color: var(--accent-text); display: inline-flex; align-items: center; gap: var(--space-2); }
.onair .label::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--text-4); }
.onair.live .label::before { background: var(--live); box-shadow: 0 0 8px rgb(var(--live-rgb) / .7); }
.now { display: flex; gap: var(--space-3); align-items: center; }
.art { width: 72px; height: 72px; border-radius: var(--radius-md); background: var(--accent-gradient); object-fit: cover; flex: 0 0 72px; box-shadow: var(--shadow-2); }
.art:not([src]) { background: linear-gradient(160deg, var(--violet-900), var(--violet-950)); box-shadow: inset 0 0 0 1px var(--line-1); }
.title { font-size: var(--fs-lg); font-weight: var(--fw-bold); letter-spacing: var(--tracking-tight); line-height: var(--lh-snug); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.artist { color: var(--text-2); font-size: var(--fs-md); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.times { display: flex; justify-content: space-between; font-size: var(--fs-xs); color: var(--text-3); margin-top: 6px; font-variant-numeric: tabular-nums; }
.energy { display: flex; align-items: center; gap: var(--space-3); font-size: var(--fs-xs); color: var(--text-3); margin-top: var(--space-3); }
.energy > span:first-child { font-weight: var(--fw-semibold); letter-spacing: var(--tracking-caps); text-transform: uppercase; }
.energy > span:last-child { min-width: 36px; text-align: right; color: var(--text-1); font-variant-numeric: tabular-nums; }
.energy .bar { flex: 1; margin: 0; }
.transport { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-2); margin-top: var(--space-4); }
.upnext .label { color: var(--next); display: inline-flex; align-items: center; gap: var(--space-2); }
.upnext .label::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--next); }
.next { font-weight: var(--fw-semibold); font-size: var(--fs-md); color: var(--text-1); line-height: var(--lh-snug); }
.next.empty { font-weight: var(--fw-regular, 400); color: var(--text-3); }
.nowcard.idle .bar, .nowcard.idle .times, .nowcard.idle .energy { display: none; }
.ahead { margin-top: var(--space-3); font-size: var(--fs-sm); }
.ahead[hidden], .ahead .bar[hidden] { display: none; }
.ahead .ahead-t { color: var(--text-2); font-variant-numeric: tabular-nums; }
.ahead.busy .ahead-t { color: var(--accent-text); }
.ahead .bar { margin-top: 6px; }
.feedback { display: grid; grid-template-columns: repeat(3, 1fr); gap: var(--space-2); }
.undo { margin-top: var(--space-2); font-size: var(--fs-sm); background: var(--bg-2); border-radius: var(--radius-md); padding: var(--space-2) var(--space-2) var(--space-2) var(--space-3); }
.undo[hidden] { display: none; }
.undo .grow { color: var(--text-2); }
.toggle { margin-top: var(--space-4); }
.keyhint { margin-top: var(--space-3); }
.deckrow { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-2); }
.deck { min-width: 0; background: var(--bg-1); border: 1px solid var(--line-1); border-radius: var(--radius-md); padding: var(--space-3); }
.deck .label { display: flex; align-items: center; gap: 6px; margin-bottom: var(--space-1); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; letter-spacing: .06em; }
.deck .label::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--text-4); flex: none; }
.deck[data-state="live"] { border-color: rgb(var(--live-rgb) / .35); }
.deck[data-state="live"] .label { color: var(--live); }
.deck[data-state="live"] .label::before { background: var(--live); box-shadow: 0 0 8px rgb(var(--live-rgb) / .7); }
.deck[data-state="next"] .label { color: var(--next); }
.deck[data-state="next"] .label::before { background: var(--next); }
.deck[data-state="analysing"] .label { color: var(--accent-text); }
.deck[data-state="analysing"] .label::before { background: var(--accent); }
.deck .t { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: var(--fw-semibold); font-size: var(--fs-md); }
.deck .muted { font-size: var(--fs-xs); font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 2px; }
.value { margin-left: auto; color: var(--text-1); font-size: var(--fs-sm); font-weight: var(--fw-semibold); font-variant-numeric: tabular-nums; }
.ends { display: flex; justify-content: space-between; font-size: var(--fs-xs); color: var(--text-3); }
.confirm { margin-top: var(--space-3); display: flex; flex-direction: column; gap: var(--space-2); }
.confirm .label { margin: 0; }
.confirm .hint { margin: 0; color: var(--text-2); }
.save-out { margin-top: var(--space-2); }
.save-out:empty { margin: 0; }
.save-link { display: inline-block; margin-top: var(--space-1); font-size: var(--fs-sm); font-weight: var(--fw-semibold); }
.fallback { margin-top: var(--space-2); }

/* AI planner (collapsible) */
.more { border: 1px solid var(--line-1); border-radius: var(--radius-lg); background: var(--bg-1); }
.more > summary {
  display: flex; align-items: center; gap: var(--space-3); cursor: pointer; list-style: none; padding: var(--space-3) var(--space-4);
  border-radius: var(--radius-lg); transition: background-color var(--dur-fast) var(--ease-out);
}
.more > summary:hover { background: var(--fill-1); }
.more > summary:focus-visible { outline-offset: -2px; }
.more > summary::-webkit-details-marker { display: none; }
.more > summary::after {
  content: ""; margin-left: auto; flex: none; width: 7px; height: 7px; border-right: 1.5px solid var(--text-3); border-bottom: 1.5px solid var(--text-3);
  transform: translateY(-2px) rotate(45deg); transition: transform var(--dur-base) var(--ease-out);
}
.more[open] > summary::after { transform: translateY(2px) rotate(225deg); }
.more > summary .label { margin-bottom: 0; flex: none; }
.more-state { font-size: var(--fs-sm); color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.more > .ai { margin: 0; border: 0; border-top: 1px solid var(--line-1); border-radius: 0 0 var(--radius-lg) var(--radius-lg); background: transparent; box-shadow: none; padding: var(--space-4); }
.ai .ai-free { font-size: var(--fs-sm); color: var(--accent-text); margin-bottom: var(--space-2); }
.ai > .input { margin-bottom: var(--space-3); }
.ai-local { font-size: var(--fs-sm); display: flex; flex-direction: column; gap: var(--space-2); }
.ai-local[hidden], .ai-local [hidden] { display: none; }
.ai-local .muted { color: var(--text-2); }
.ai-row .input { margin-bottom: 0; }
.ai-setup { display: flex; flex-direction: column; gap: var(--space-2); }
.ai-setup .btn.primary { width: 100%; }
.ai-setup .hint { margin: 0; }
.ai-setup .ai-link { font-size: var(--fs-sm); font-weight: var(--fw-semibold); }

/* ================================================================ music tab */
.sources { display: flex; flex-direction: column; gap: var(--space-2); }
.source {
  display: block; background: var(--bg-1); border: 1px solid var(--line-1); border-radius: var(--radius-lg); padding: var(--space-3) var(--space-4);
  transition: border-color var(--dur-fast) var(--ease-out), background-color var(--dur-fast) var(--ease-out);
}
.source:hover { border-color: var(--line-2); }
.source.selected { border-color: var(--accent-edge); background: linear-gradient(160deg, rgb(var(--accent-rgb) / .14), rgb(var(--accent-rgb) / .04) 70%), var(--bg-1); }
.source > label { cursor: pointer; gap: var(--space-3); align-items: flex-start; }
.source > label input { margin-top: 2px; }
.source .name { font-weight: var(--fw-semibold); font-size: var(--fs-md); }
.source .desc { color: var(--text-3); font-size: var(--fs-sm); line-height: var(--lh-snug); margin-top: 2px; }
.source .extra { margin-top: var(--space-3); padding-left: 30px; }
.source .extra .hint { margin-top: var(--space-2); }
.source .extra .row > .btn { flex: none; padding-inline: var(--space-3); }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: var(--space-2); }
.chips:empty { display: none; }
.chip {
  display: inline-flex; align-items: center; gap: 2px; border-radius: var(--radius-sm); padding: 2px 2px 2px var(--space-2);
  font-size: var(--fs-sm); font-weight: var(--fw-semibold); background: rgb(var(--accent-rgb) / .18); color: var(--text-1);
  box-shadow: inset 0 0 0 1px rgb(var(--accent-rgb) / .35);
}
.chip button { border: 0; background: transparent; color: var(--text-2); padding: 0 6px; min-height: 22px; border-radius: var(--radius-xs); font-size: 15px; line-height: 1; }
.chip button:hover { color: var(--text-1); background: var(--fill-3); }
.summary { font-size: var(--fs-md); color: var(--text-1); padding: var(--space-3) var(--space-4); }
.learned { color: var(--text-1); font-size: var(--fs-md); }
.learned + .hint { margin-bottom: var(--space-3); }
.banned { display: flex; flex-direction: column; gap: var(--space-1); margin-top: var(--space-2); }
.banned:empty { display: none; }
.banned-item { background: var(--bg-2); border-radius: var(--radius-md); padding: var(--space-2) var(--space-2) var(--space-2) var(--space-3); font-size: var(--fs-sm); }
.banned-item .t { font-weight: var(--fw-semibold); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.banned-item .muted { font-size: var(--fs-xs); }

/* ================================================================ sound tab */
.slider { margin-bottom: var(--space-2); }
.slider .row { justify-content: space-between; font-size: var(--fs-md); color: var(--text-2); font-weight: var(--fw-medium); }
.slider .val { color: var(--text-1); font-variant-numeric: tabular-nums; font-size: var(--fs-sm); font-weight: var(--fw-semibold); }
.fx { display: flex; flex-direction: column; gap: var(--space-2); }
.fx-row { display: grid; grid-template-columns: minmax(120px, 42%) 1fr; gap: var(--space-4); align-items: center; }
.fx-row > label { gap: var(--space-3); font-weight: var(--fw-medium); }
.fx-row input[type="range"] { transition: opacity var(--dur-fast) var(--ease-out); }
.fx-row.off input[type="range"] { opacity: .45; }
.notice {
  border: 1px solid rgb(var(--accent-rgb) / .35); background: var(--accent-wash); border-radius: var(--radius-md);
  padding: var(--space-3) var(--space-4); color: var(--accent-text); font-size: var(--fs-sm); margin-bottom: var(--space-5);
}
.notice[hidden] { display: none; }
.boost-row { margin-bottom: var(--space-3); }
.keys { font-size: var(--fs-sm); color: var(--text-2); }
.keys .keyline { display: flex; align-items: center; gap: var(--space-3); padding: 3px 0; }
.keys .keyline kbd { flex: none; min-width: 92px; }
.keys .hint { margin: var(--space-3) 0 var(--space-2); }

@media (prefers-reduced-motion: reduce) {
  .panel, .panel.open, .launcher, .tab::after, .btn, .seg, .mood, .fx-row input[type="range"], input[type="checkbox"], input[type="checkbox"]::after, .more > summary::after { transition: none; }
  .launcher.mixing::after { animation: none; opacity: .7; transform: none; }
  .launcher:hover, .btn.big.primary:hover:not(:disabled) { transform: none; }
}
@media (prefers-contrast: more) {
  :host { --text-2: #d4d2e2; --text-3: #b4b2c6; --line-1: rgb(var(--white-rgb) / .14); --line-2: rgb(var(--white-rgb) / .24); }
}
`;
}
