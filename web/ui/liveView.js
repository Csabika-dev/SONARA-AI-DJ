// Live view: what's playing, where the set is going, and the big transport controls.

import { h, run, setFlag, setSlider, setText, trackDragging, frameThrottle, cssVar } from './dom.js';
import { createArtwork } from './artwork.js';
import { formatTime, sessionSeconds, trackMeta, transitionSentence, hexToRgbTriplet, analysisLabel } from './format.js';
import { sampleJourney, drawJourney, playedOnJourney } from './journeyCurve.js';
import { createSaveSetButton } from './saveSetDialog.js'; // save-set hook

const STYLE_NAMES = {
  blend: 'Blend', bassSwap: 'Bass swap', filter: 'Filter sweep', echoOut: 'Echo out', cut: 'Cut', crossfade: 'Crossfade',
};

/**
 * createLiveView({ controller, moodColor(id) -> '#hex', journeyFor(state) -> { journey, targetAt, offsetMin? } | null, onChangeMood })
 */
export function createLiveView({ controller, moodColor, journeyFor, onChangeMood }) {
  const art = createArtwork('art art-xl');
  const moodChip = h('span.chip.mood-chip');
  const title = h('h1.track-title');
  const artist = h('p.track-artist');
  const meta = h('p.track-meta');
  const posNow = h('span.time');
  const posEnd = h('span.time');
  const progressFill = h('div.progress-fill');
  const progress = h('div.progress', { role: 'progressbar', 'aria-label': 'Track position', 'aria-valuemin': 0, 'aria-valuemax': 100 }, progressFill);

  const timer = h('span.stat-value', { 'aria-live': 'off' });
  const tracksPlayed = h('span.stat-value');
  const energyFill = h('div.energy-fill');
  const energyValue = h('span.stat-value');
  const energyMeter = h('div.energy', { role: 'meter', 'aria-label': 'Current energy', 'aria-valuemin': 0, 'aria-valuemax': 100 }, energyFill);

  const canvas = h('canvas.journey-canvas', { 'aria-hidden': 'true' });
  const journeyLabel = h('span.journey-label');

  const nextStyle = h('span.chip.style-chip');
  const nextLine = h('p.next-line');
  // "Listening ahead": how far the analysis of the next track is (DJState.next.analysis). The visible text carries
  // the percentage; screen readers get the status only (a percentage every second would flood the live region).
  const analysisFill = h('div.analysis-fill');
  const analysisBar = h('div.analysis-bar', { role: 'progressbar', 'aria-label': 'Next track analysis', 'aria-valuemin': 0, 'aria-valuemax': 100 }, analysisFill);
  const analysisText = h('span.analysis-text', { 'aria-hidden': 'true' });
  const analysisSr = h('span.visually-hidden');
  const analysisRow = h('div.next-analysis', { hidden: true }, analysisBar, analysisText, analysisSr);
  const nextCard = h('div.card.next-card', { 'aria-live': 'polite' }, h('span.eyebrow', {}, 'Up next'), nextLine, analysisRow, nextStyle);
  const upcomingList = h('ol.upcoming');

  const pauseBtn = h('button.btn-round.btn-pause', { type: 'button', 'aria-keyshortcuts': 'Space', onclick: togglePause });
  const skipBtn = h('button.btn-round', { type: 'button', 'aria-label': 'Skip to next track', 'aria-keyshortcuts': 'ArrowRight', title: 'Skip (→)', onclick: () => run(controller, 'skip') }, icon('skip'));
  const stopBtn = h('button.btn-round.btn-stop', { type: 'button', 'aria-label': 'Stop the set', title: 'Stop', onclick: () => run(controller, 'stop') }, icon('stop'));
  const sendVolume = frameThrottle((v) => run(controller, 'setVolume', { value: v }));
  const volume = trackDragging(h('input.slider.volume', {
    type: 'range', min: 0, max: 1, step: 0.01, 'aria-label': 'Volume', oninput: () => sendVolume(+volume.value),
  }));
  const changeMood = h('button.btn-ghost', { type: 'button', onclick: onChangeMood }, 'Change mood');

  const el = h('section.view.view-live', { 'aria-label': 'Now playing' },
    h('div.live-hero', {},
      art.el,
      h('div.live-info', {},
        h('div.live-tags', {}, moodChip, changeMood),
        title, artist, meta,
        h('div.progress-row', {}, posNow, progress, posEnd),
        h('div.transport', {},
          stopBtn, pauseBtn, skipBtn,
          h('label.volume-wrap', {}, icon('volume'), volume)))),
    h('div.live-grid', {},
      h('div.card.journey-card', {},
        h('div.card-head', {}, h('span.eyebrow', {}, 'Journey'), journeyLabel),
        h('div.journey-wrap', {}, canvas),
        h('div.stats', {},
          h('div.stat', {}, h('span.stat-label', {}, 'Session'), timer),
          h('div.stat', {}, h('span.stat-label', {}, 'Tracks'), tracksPlayed),
          h('div.stat.stat-energy', {}, h('span.stat-label', {}, 'Energy'), energyMeter, energyValue))),
      h('div.live-side', {}, nextCard, h('div.card.upcoming-card', {}, h('span.eyebrow', {}, 'Coming up'), upcomingList))));

  el.querySelector('.live-tags')?.append(createSaveSetButton({ controller }).el); // save-set hook

  let lastState = null;
  let upcomingKey = '';
  let drawQueued = false;

  function togglePause() {
    if (!lastState?.running) return;
    run(controller, lastState.paused ? 'resume' : 'pause');
  }

  function update(state) {
    lastState = state;
    const t = state.track;
    art.update(t);
    setText(title, t ? t.title : (state.running ? 'Finding the first track…' : 'Nothing playing'));
    setText(artist, t ? t.artist : '');
    setText(meta, trackMeta(t));
    setText(posNow, formatTime(t?.position));
    setText(posEnd, formatTime(t?.duration));
    const pct = t && t.duration > 0 ? Math.min(100, (t.position / t.duration) * 100) : 0;
    progressFill.style.transform = `scaleX(${pct / 100})`;
    progress.setAttribute('aria-valuenow', String(Math.round(pct)));

    const color = moodColor(state.mood.id);
    el.style.setProperty('--mood', color);
    el.style.setProperty('--mood-rgb', hexToRgbTriplet(color));
    setText(moodChip, state.mood.text ? `${state.mood.label || 'Custom'}: “${truncate(state.mood.text, 48)}”` : state.mood.label);

    setText(timer, formatTime(sessionSeconds(state.session)));
    setText(tracksPlayed, String(state.session.tracksPlayed));
    const energyPct = Math.round(state.energy * 100);
    energyFill.style.transform = `scaleX(${state.energy})`;
    energyMeter.setAttribute('aria-valuenow', String(energyPct));
    setText(energyValue, `${energyPct}%`);

    // DJState.next without an upcoming track is only a prepare in flight; a finished one names a dropped track.
    const inFlight = state.next && (state.next.analysis?.status === 'pending' || state.next.analysis?.status === 'running');
    const upNext = state.upcoming[0] || (inFlight ? state.next : null);
    setText(nextLine, transitionSentence(state.transition) || (upNext ? `Next: ${upNext.title}` : 'Choosing what comes next…'));
    setText(nextStyle, state.transition ? STYLE_NAMES[state.transition.style] || state.transition.style : '');
    setFlag(nextStyle, 'hidden', !state.transition);
    renderAnalysis(state.next?.analysis);
    renderUpcoming(state.upcoming);

    if (pauseBtn.dataset.paused !== String(state.paused)) {
      pauseBtn.dataset.paused = String(state.paused);
      pauseBtn.replaceChildren(icon(state.paused ? 'play' : 'pause'));
      pauseBtn.setAttribute('aria-label', state.paused ? 'Resume' : 'Pause');
      pauseBtn.title = state.paused ? 'Resume (Space)' : 'Pause (Space)';
    }
    for (const b of [pauseBtn, skipBtn, stopBtn]) b.disabled = !state.running;
    setSlider(volume, state.volume);
    setFlag(el, '.is-paused', state.paused);
    queueDraw();
  }

  function renderAnalysis(analysis) {
    const label = analysisLabel(analysis);
    setFlag(analysisRow, 'hidden', !label);
    if (!label) return;
    const status = analysis.status;
    analysisRow.dataset.status = status;
    setText(analysisText, label);
    // Status changes only (no percentage), so the polite live region speaks once per step.
    setText(analysisSr, status === 'running' ? 'Analysing the next track' : label);
    const known = Number.isFinite(analysis.progress);
    const pct = status === 'ready' || status === 'estimated' ? 100 : known ? Math.round(analysis.progress * 100) : 0;
    setFlag(analysisBar, '.indeterminate', (status === 'running' || status === 'pending') && !known);
    analysisFill.style.transform = `scaleX(${pct / 100})`;
    if (known || status === 'ready' || status === 'estimated') analysisBar.setAttribute('aria-valuenow', String(pct));
    else analysisBar.removeAttribute('aria-valuenow');
    analysisBar.setAttribute('aria-valuetext', label);
  }

  function renderUpcoming(list) {
    const key = list.map((t) => `${t.title}|${t.artist}`).join('\n');
    if (key === upcomingKey) return;
    upcomingKey = key;
    upcomingList.replaceChildren(...(list.length ? list.slice(0, 5).map((t) => {
      const a = createArtwork('art art-sm');
      a.update(t);
      return h('li.upcoming-item', {}, a.el, h('div.upcoming-text', {}, h('span.u-title', {}, t.title), h('span.u-artist', {}, t.artist)),
        h('span.u-meta', {}, trackMeta(t)));
    }) : [h('li.upcoming-empty', {}, 'The DJ is lining up tracks…')]));
  }

  function queueDraw() {
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(() => { drawQueued = false; drawCurve(); });
  }

  function drawCurve() {
    const state = lastState;
    const rect = canvas.getBoundingClientRect();
    if (!state || rect.width === 0) return;
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(rect.width * dpr);
    const hgt = Math.round(rect.height * dpr);
    if (canvas.width !== w || canvas.height !== hgt) { canvas.width = w; canvas.height = hgt; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const source = journeyFor(state);
    setText(journeyLabel, source?.journey?.label || '');
    const offsetMin = source?.offsetMin || 0; // journey clock minus session clock (+ restored set, − after a mood change)
    const elapsedMin = Math.max(0, sessionSeconds(state.session) / 60 + offsetMin);
    const sample = source
      ? sampleJourney(source.journey, source.targetAt, { elapsedMin, intensity: state.intensity })
      : { spanMin: Math.max(60, elapsedMin * 1.15), points: [] };
    drawJourney(ctx, {
      width: rect.width, height: rect.height, sample,
      played: playedOnJourney(controller.playedLog, offsetMin),
      now: state.running ? { elapsedMin, energy: state.energy } : null,
      colors: {
        accentA: cssVar('--accent-a') || '#a855f7', accentB: cssVar('--accent-b') || '#6d28d9',
        grid: 'rgba(255,255,255,0.06)', dot: 'rgba(255,255,255,0.7)', text: '#ffffff',
      },
    });
  }

  window.addEventListener('resize', queueDraw);
  return { el, update, togglePause };
}

function truncate(text, n) {
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
}

const ICONS = {
  play: 'M8 5.5v13l11-6.5z',
  pause: 'M7 5h3.5v14H7zM13.5 5H17v14h-3.5z',
  skip: 'M6 5.5v13l9-6.5zM16 5h2.5v14H16z',
  stop: 'M6.5 6.5h11v11h-11z',
  volume: 'M4 9.5h3.5L12 5.5v13l-4.5-4H4zM15 8.5a5 5 0 0 1 0 7M17.5 6a8.5 8.5 0 0 1 0 12',
};

/** Inline SVG icon (decorative; the button carries the accessible name). */
export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', `icon icon-${name}`);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}
