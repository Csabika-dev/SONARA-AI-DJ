// Shadow-root CSS for the SONARA panel. Visual identity per CONTRACTS §7: black + purple, no pink/magenta.

export const TOKENS = Object.freeze({
  bg: '#000000',
  surface: '#0b0b10',
  surface2: '#12121a',
  border: '#1f1f2b',
  text: '#f5f3ff',
  muted: '#a1a1b5',
  accentLight: '#c4b5fd',
  accent2: '#a78bfa',
  accent: '#8b5cf6',
  accentDeep1: '#7c3aed',
  accentDeep: '#6d28d9',
  gradient: 'linear-gradient(135deg, #a855f7, #6d28d9)',
  glow: '0 0 40px rgba(139, 92, 246, .35)',
  danger: '#f87171',
  ok: '#a78bfa',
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

export function css(t = TOKENS, L = LAYOUT) {
  return `
:host { all: initial; }
* { box-sizing: border-box; }
.root {
  font-family: Inter, Roboto, "Segoe UI", system-ui, -apple-system, sans-serif;
  color: ${t.text}; font-size: 13px; line-height: 1.4; -webkit-font-smoothing: antialiased;
}
button, input, select { font: inherit; color: inherit; }
button { cursor: pointer; }
button:disabled, input:disabled, select:disabled { cursor: not-allowed; opacity: .45; }
:focus-visible { outline: 2px solid ${t.accentLight}; outline-offset: 2px; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

/* Launcher */
.launcher {
  position: fixed; right: 24px; bottom: ${L.launcherBottom}px; width: ${L.launcherSize}px; height: ${L.launcherSize}px;
  border-radius: 50%; border: 0; background: ${t.gradient}; box-shadow: ${t.glow}; z-index: ${L.zPanel + 1};
  display: grid; place-items: center; color: #fff; padding: 0; transition: transform .15s ease;
}
.launcher:hover { transform: scale(1.06); }
.launcher svg { width: 26px; height: 26px; }
.launcher.mixing::after {
  content: ""; position: absolute; inset: -6px; border-radius: 50%; border: 2px solid ${t.accent2};
  animation: sonara-pulse 1.8s ease-out infinite; pointer-events: none;
}
.launcher.open { opacity: 0; pointer-events: none; }
@keyframes sonara-pulse { from { transform: scale(.9); opacity: .9; } to { transform: scale(1.35); opacity: 0; } }

/* Panel */
.panel {
  position: fixed; top: 0; right: 0; bottom: ${L.playerBar}px; width: ${L.panelWidth}px; max-width: 100vw;
  background: ${t.bg}; border-left: 1px solid ${t.border}; box-shadow: ${t.glow}; z-index: ${L.zPanel};
  display: flex; flex-direction: column; transform: translateX(105%); transition: transform .22s ease;
  visibility: hidden;
}
.panel.open { transform: none; visibility: visible; }
.head { display: flex; align-items: center; gap: 10px; padding: 14px 16px; border-bottom: 1px solid ${t.border}; }
.wordmark { font-weight: 700; letter-spacing: .42em; font-size: 15px; background: ${t.gradient}; -webkit-background-clip: text; background-clip: text; color: transparent; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: ${t.border}; }
.dot.on { background: ${t.accent2}; box-shadow: 0 0 10px ${t.accent}; }
.dot.warn { background: ${t.danger}; }
.head .spacer { flex: 1; }
.iconbtn { background: transparent; border: 1px solid ${t.border}; border-radius: 8px; width: 30px; height: 30px; display: grid; place-items: center; color: ${t.muted}; padding: 0; }
.iconbtn:hover { color: ${t.text}; border-color: ${t.accentDeep}; }
.tabs { display: flex; gap: 4px; padding: 8px 12px 0; border-bottom: 1px solid ${t.border}; }
.tab { flex: 1; background: transparent; border: 0; border-bottom: 2px solid transparent; padding: 8px 0 10px; color: ${t.muted}; font-weight: 600; letter-spacing: .04em; }
.tab[aria-selected="true"] { color: ${t.text}; border-bottom-color: ${t.accent}; }
.body { flex: 1; overflow-y: auto; padding: 14px 16px 18px; scrollbar-color: ${t.border} transparent; }
.view[hidden] { display: none; }
.dockspace { flex: 0 0 ${L.dockHeight}px; border-top: 1px solid ${t.border}; }
.dockspace[hidden] { display: none; }
.statusline { flex: 0 0 ${L.statusHeight}px; display: flex; align-items: center; gap: 8px; padding: 0 16px; border-top: 1px solid ${t.border}; color: ${t.muted}; font-size: 12px; background: ${t.surface}; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.statusline.error { color: ${t.danger}; }

/* Deck dock: one element that never moves in the DOM (moving an iframe reloads it). */
.dock {
  position: fixed; z-index: ${L.zPanel + 2}; width: ${L.panelWidth}px; max-width: 100vw; height: ${L.dockHeight}px; padding: 8px 8px 10px; overflow: hidden;
  background: ${t.surface}; display: flex; flex-direction: column; gap: 6px;
}
.dock.in-panel { right: 0; bottom: ${L.playerBar + L.statusHeight}px; border-top: 1px solid ${t.border}; }
.dock.floating { right: 16px; bottom: ${L.launcherBottom + L.launcherSize + 12}px; border: 1px solid ${t.border}; border-radius: 16px; box-shadow: ${t.glow}; }
.dock.hidden { visibility: hidden; pointer-events: none; }
.captions { flex: 0 0 auto; display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.cap { min-width: 0; }
.cap .role { font-size: 10px; font-weight: 700; letter-spacing: .12em; color: ${t.muted}; }
.cap .role.live { color: ${t.accentLight}; }
.cap .role.next { color: ${t.accent2}; }
.cap .role.busy { color: ${t.accent}; }
.cap .role.warn { color: ${t.danger}; }
.cap .t { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 600; font-size: 12px; }
.cap .d { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: ${t.muted}; font-size: 11px; font-variant-numeric: tabular-nums; }
.decks { flex: 0 0 auto; display: flex; gap: 8px; justify-content: space-between; }
.decks iframe { width: ${L.deckSize}px; height: ${L.deckSize}px; min-width: 200px; min-height: 200px; border: 1px solid ${t.border}; border-radius: 10px; background: ${t.bg}; }
.decks iframe.live { border-color: ${t.accent}; box-shadow: 0 0 18px rgba(139, 92, 246, .35); }
.hiddenmount { position: fixed; width: 1px; height: 1px; left: -10px; top: -10px; overflow: hidden; opacity: 0; pointer-events: none; }

/* Common blocks */
.section { margin-bottom: 18px; }
.label { font-size: 11px; letter-spacing: .12em; text-transform: uppercase; color: ${t.muted}; margin-bottom: 8px; font-weight: 600; }
.card { background: ${t.surface}; border: 1px solid ${t.border}; border-radius: 14px; padding: 12px; }
.row { display: flex; gap: 8px; align-items: center; }
.grow { flex: 1; min-width: 0; }
.muted { color: ${t.muted}; }
.btn { border-radius: 10px; border: 1px solid ${t.border}; background: ${t.surface2}; padding: 8px 12px; font-weight: 600; }
.btn:hover:not(:disabled) { border-color: ${t.accentDeep}; }
.btn.primary { background: ${t.gradient}; border: 0; color: #fff; box-shadow: ${t.glow}; }
.btn.big { width: 100%; padding: 14px; font-size: 15px; letter-spacing: .06em; }
.btn.on { border-color: ${t.accent}; color: ${t.accentLight}; }
.input { width: 100%; background: ${t.surface2}; border: 1px solid ${t.border}; border-radius: 10px; padding: 8px 10px; }
.input:focus { border-color: ${t.accent}; outline: none; }
.hint { font-size: 12px; color: ${t.muted}; margin-top: 6px; }
.hint.error { color: ${t.danger}; }
input[type="range"] { width: 100%; accent-color: ${t.accent}; }
input[type="checkbox"], input[type="radio"] { accent-color: ${t.accent}; }

/* Mix tab */
.moods { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
.mood { border-radius: 10px; border: 1px solid ${t.border}; padding: 10px 6px; min-height: 52px; font-size: 12px; font-weight: 600; text-align: center; color: ${t.text}; }
.mood[aria-pressed="true"] { border-color: ${t.accentLight}; box-shadow: 0 0 0 1px ${t.accentLight}, ${t.glow}; }
.custom { margin-top: 8px; }
.custom[hidden] { display: none; }
.ai .input { margin-bottom: 8px; }
.ai .ai-free { font-size: 11px; color: ${t.accent2}; margin-bottom: 8px; }
.ai-local { margin-top: 2px; font-size: 12px; }
.ai-local[hidden], .ai-local [hidden] { display: none; }
.ai-row { margin-top: 8px; }
.ai-row .input { margin-bottom: 0; }
.ai-setup .btn.primary { margin-top: 8px; width: 100%; }
.ai-setup .ai-link { display: inline-block; margin-top: 6px; font-size: 12px; color: ${t.accentLight}; text-decoration: underline; }
.now { display: flex; gap: 12px; align-items: center; }
.art { width: 64px; height: 64px; border-radius: 10px; background: ${t.surface2}; object-fit: cover; flex: 0 0 64px; }
.title { font-size: 15px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.artist { color: ${t.muted}; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bar { height: 4px; border-radius: 2px; background: ${t.border}; overflow: hidden; margin-top: 8px; }
.bar > i { display: block; height: 100%; width: 0; background: ${t.gradient}; }
.times { display: flex; justify-content: space-between; font-size: 11px; color: ${t.muted}; margin-top: 4px; font-variant-numeric: tabular-nums; }
.energy { display: flex; align-items: center; gap: 8px; font-size: 11px; color: ${t.muted}; margin-top: 8px; }
.energy .bar { flex: 1; margin: 0; }
.deckrow { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.deckrow .card { padding: 10px; }
.next { font-weight: 600; }
.controls { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; }
.ahead { margin-top: 8px; font-size: 12px; }
.ahead[hidden], .ahead .bar[hidden] { display: none; }
.ahead .ahead-t { color: ${t.muted}; font-variant-numeric: tabular-nums; }
.ahead.busy .ahead-t { color: ${t.accentLight}; }
.ahead .bar { margin-top: 4px; }
.feedback { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
.undo { margin-top: 8px; font-size: 12px; }
.undo[hidden] { display: none; }
.toggle { margin-top: 10px; font-size: 13px; cursor: pointer; }
.more > summary { display: flex; align-items: baseline; gap: 8px; cursor: pointer; list-style: none; padding: 6px 0; }
.more > summary::-webkit-details-marker { display: none; }
.more > summary::before { content: "\\25B8"; color: ${t.accent}; font-size: 11px; }
.more[open] > summary::before { content: "\\25BE"; }
.more > summary .label { margin-bottom: 0; }
.more-state { font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.more > .ai { margin-top: 8px; }
.ends { display: flex; justify-content: space-between; font-size: 11px; color: ${t.muted}; }

/* Music tab */
.sources { display: flex; flex-direction: column; gap: 8px; }
.source { display: block; background: ${t.surface}; border: 1px solid ${t.border}; border-radius: 14px; padding: 12px; }
.source.selected { border-color: ${t.accent}; box-shadow: 0 0 0 1px ${t.accent} inset; }
.source .name { font-weight: 700; }
.source .desc { color: ${t.muted}; font-size: 12px; }
.source .extra { margin-top: 8px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.chip { display: inline-flex; align-items: center; gap: 4px; border: 1px solid ${t.accentDeep}; border-radius: 999px; padding: 3px 4px 3px 10px; font-size: 12px; background: ${t.surface2}; }
.chip button { border: 0; background: transparent; color: ${t.muted}; padding: 0 6px; }
.seg { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.banned { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
.banned-item { background: ${t.surface}; border: 1px solid ${t.border}; border-radius: 10px; padding: 8px 10px; font-size: 12px; }
.banned-item .t { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* Sound tab */
.slider { margin-bottom: 12px; }
.slider .row { justify-content: space-between; font-size: 12px; }
.slider .val { color: ${t.muted}; font-variant-numeric: tabular-nums; }
.fx { display: grid; grid-template-columns: auto 1fr; gap: 8px 10px; align-items: center; }
.notice { border: 1px solid ${t.accentDeep}; background: ${t.surface2}; border-radius: 12px; padding: 10px 12px; color: ${t.accentLight}; margin-bottom: 14px; }
.notice[hidden] { display: none; }
.keys { font-size: 12px; color: ${t.muted}; }
.keys kbd { font-family: inherit; border: 1px solid ${t.border}; border-radius: 6px; padding: 1px 6px; color: ${t.text}; background: ${t.surface2}; }

@media (prefers-reduced-motion: reduce) {
  .panel { transition: none; }
  .launcher.mixing::after { animation: none; opacity: .7; }
}
`;
}
