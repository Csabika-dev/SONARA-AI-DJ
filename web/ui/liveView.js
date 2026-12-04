// Live view: what's playing, where the set is going, and the big transport controls.

import { h, run, setFlag, setSlider, setText, trackDragging, frameThrottle, cssVar, toast } from './dom.js';
import { createArtwork } from './artwork.js';
import { formatTime, sessionSeconds, trackMeta, transitionSentence, hexToRgbTriplet, analysisLabel } from './format.js';
import { sampleJourney, drawJourney, playedOnJourney } from './journeyCurve.js';
import { createSaveSetButton } from './saveSetDialog.js'; // save-set hook
import { createRecordButton } from './recordButton.js'; // record hook
import { createVisualizer } from './visualizer.js'; // visualizer hook

import { L, getLanguage, lm, moodName, t, trackText } from '../i18n/index.js'; // i18n

/** Transition style chip text (dictionary keys; DJ terms such as Bass swap stay as Hungarian DJs say them). */
const STYLE_KEYS = {
  blend: 'style.blend', bassSwap: 'style.bassSwap', filter: 'style.filter', echoOut: 'style.echoOut', cut: 'style.cut', crossfade: 'style.crossfade',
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
  const progress = h('div.progress', { role: 'progressbar', 'aria-label': L('live.trackPosition'), 'aria-valuemin': 0, 'aria-valuemax': 100 }, progressFill);

  const timer = h('span.stat-value', { 'aria-live': 'off' });
  const tracksPlayed = h('span.stat-value');
  const energyFill = h('div.energy-fill');
  const energyValue = h('span.stat-value');
  const energyMeter = h('div.energy', { role: 'meter', 'aria-label': L('live.currentEnergy'), 'aria-valuemin': 0, 'aria-valuemax': 100 }, energyFill);

  const canvas = h('canvas.journey-canvas', { 'aria-hidden': 'true' });
  const journeyLabel = h('span.journey-label');

  const nextStyle = h('span.chip.style-chip');
  const nextLine = h('p.next-line');
  // "Listening ahead": how far the analysis of the next track is (DJState.next.analysis). The visible text carries
  // the percentage; screen readers get the status only (a percentage every second would flood the live region).
  const analysisFill = h('div.analysis-fill');
  const analysisBar = h('div.analysis-bar', { role: 'progressbar', 'aria-label': L('live.nextAnalysis'), 'aria-valuemin': 0, 'aria-valuemax': 100 }, analysisFill);
  const analysisText = h('span.analysis-text', { 'aria-hidden': 'true' });
  const analysisSr = h('span.visually-hidden');
  const analysisRow = h('div.next-analysis', { hidden: true }, analysisBar, analysisText, analysisSr);
  const nextCard = h('div.card.next-card', { 'aria-live': 'polite' }, h('span.eyebrow', {}, L('live.upNext')), nextLine, analysisRow, nextStyle);
  const upcomingList = h('ol.upcoming');

  const pauseBtn = h('button.btn-round.btn-pause', { type: 'button', 'aria-keyshortcuts': 'Space', onclick: togglePause });
  const skipBtn = h('button.btn-round', { type: 'button', 'aria-label': L('live.skipLabel'), 'aria-keyshortcuts': 'ArrowRight', title: L('live.skipTitle'), onclick: () => run(controller, 'skip') }, icon('skip'));
  const stopBtn = h('button.btn-round.btn-stop', { type: 'button', 'aria-label': L('live.stopLabel'), title: L('live.stopTitle'), onclick: () => run(controller, 'stop') }, icon('stop'));
  const sendVolume = frameThrottle((v) => run(controller, 'setVolume', { value: v }));
  const volume = trackDragging(h('input.slider.volume', {
    type: 'range', min: 0, max: 1, step: 0.01, 'aria-label': L('live.volume'), oninput: () => sendVolume(+volume.value),
  }));
  const changeMood = h('button.btn-ghost', { type: 'button', onclick: onChangeMood }, L('start.changeMood'));

  // Taste: Like (L) / Dislike (D, also skips) / Never play (removes the track for good and skips). The pressed state
  // follows DJState.current.liked; pressing a pressed Like/Dislike again clears the rating (undo).
  const likeBtn = h('button.btn-round.btn-taste.btn-like', {
    type: 'button', 'aria-pressed': 'false', 'aria-keyshortcuts': 'L', 'aria-label': t('live.like'), title: L('live.likeTitle'), onclick: like,
  }, icon('like'));
  const dislikeBtn = h('button.btn-round.btn-taste.btn-dislike', {
    type: 'button', 'aria-pressed': 'false', 'aria-keyshortcuts': 'D', 'aria-label': t('live.dislike'), title: L('live.dislikeTitle'), onclick: dislike,
  }, icon('dislike'));
  const banBtn = h('button.btn-round.btn-taste.btn-ban', {
    type: 'button', 'aria-label': L('live.banLabel'), title: L('live.banTitle'), onclick: () => ban(),
  }, icon('ban'));
  const tasteBtns = h('div.taste-btns', { role: 'group', 'aria-label': L('live.taste') }, likeBtn, dislikeBtn, banBtn);

  const el = h('section.view.view-live', { 'aria-label': L('live.nowPlaying') },
    h('div.live-hero', {},
      art.el,
      h('div.live-info', {},
        h('div.live-tags', {}, moodChip, changeMood),
        title, artist, meta,
        h('div.progress-row', {}, posNow, progress, posEnd),
        h('div.transport', {},
          stopBtn, pauseBtn, skipBtn, tasteBtns,
          h('label.volume-wrap', {}, icon('volume'), volume)))),
    h('div.live-grid', {},
      h('div.card.journey-card', {},
        h('div.card-head', {}, h('span.eyebrow', {}, L('live.journey')), journeyLabel),
        h('div.journey-wrap', {}, canvas),
        h('div.stats', {},
          h('div.stat', {}, h('span.stat-label', {}, L('live.session')), timer),
          h('div.stat', {}, h('span.stat-label', {}, L('live.tracks')), tracksPlayed),
          h('div.stat.stat-energy', {}, h('span.stat-label', {}, L('live.energy')), energyMeter, energyValue))),
      h('div.live-side', {}, nextCard, h('div.card.upcoming-card', {}, h('span.eyebrow', {}, L('live.comingUp')), upcomingList))));

  el.querySelector('.live-tags')?.append(createSaveSetButton({ controller }).el); // save-set hook
  el.querySelector('.live-tags')?.append(createRecordButton({ controller }).el); // record hook
  el.querySelector('.live-tags')?.append(createVisualizer({ controller, art: art.el }).toggle); // visualizer hook

  let lastState = null;
  let upcomingKey = '';
  let drawQueued = false;

  function togglePause() {
    if (!lastState?.running) return;
    run(controller, lastState.paused ? 'resume' : 'pause');
  }

  /** Like the playing track; a second press removes the like. */
  function like() {
    const cmd = tasteCommand('like', lastState);
    if (cmd) run(controller, cmd.cmd, cmd.args);
  }

  /** Dislike (and skip) the playing track; on an already disliked track it clears the dislike. */
  function dislike() {
    rateWithUndo('dislike');
  }

  /** Never play the playing track again (and skip it). A toast offers Undo, since the track is gone at once. */
  function ban() {
    rateWithUndo('ban');
  }

  /** Dislike / Ban pinned to the playing track; once it took effect, a toast with "Undo" can take it back. */
  async function rateWithUndo(kind) {
    const cmd = tasteCommand(kind, lastState);
    if (!cmd) return;
    const result = await run(controller, cmd.cmd, cmd.args);
    const undo = undoCommand(cmd.cmd, cmd.args, result);
    if (undo) toast(undo.message, { action: { label: t('common.undo'), onClick: () => run(controller, undo.cmd, undo.args) } });
  }

  function renderTaste(state) {
    const liked = state.running ? state.current?.liked ?? null : null;
    const enabled = state.running && !!state.track;
    setPressed(likeBtn, liked === true, t('live.like'), t('live.unlike'));
    setPressed(dislikeBtn, liked === false, t('live.dislike'), t('live.undislike'));
    for (const b of [likeBtn, dislikeBtn, banBtn]) b.disabled = !enabled;
  }

  function update(state) {
    lastState = state;
    const tr = state.track;
    art.update(tr);
    setText(title, tr ? trackText(tr.title, 'title') : (state.running ? t('live.findingFirst') : t('live.nothingPlaying')));
    setText(artist, tr ? trackText(tr.artist, 'artist') : '');
    setText(meta, trackMeta(tr));
    setText(posNow, formatTime(tr?.position));
    setText(posEnd, formatTime(tr?.duration));
    const pct = tr && tr.duration > 0 ? Math.min(100, (tr.position / tr.duration) * 100) : 0;
    progressFill.style.transform = `scaleX(${pct / 100})`;
    progress.setAttribute('aria-valuenow', String(Math.round(pct)));

    const color = moodColor(state.mood.id);
    el.style.setProperty('--mood', color);
    el.style.setProperty('--mood-rgb', hexToRgbTriplet(color));
    const moodLabel = moodName(state.mood) || t('mood.custom');
    setText(moodChip, state.mood.text ? t('live.moodWithText', { mood: moodLabel, text: truncate(state.mood.text, 48) }) : moodName(state.mood));

    setText(timer, formatTime(sessionSeconds(state.session)));
    setText(tracksPlayed, String(state.session.tracksPlayed));
    const energyPct = Math.round(state.energy * 100);
    energyFill.style.transform = `scaleX(${state.energy})`;
    energyMeter.setAttribute('aria-valuenow', String(energyPct));
    setText(energyValue, `${energyPct}%`);

    // DJState.next without an upcoming track is only a prepare in flight; a finished one names a dropped track.
    const inFlight = state.next && (state.next.analysis?.status === 'pending' || state.next.analysis?.status === 'running');
    const upNext = state.upcoming[0] || (inFlight ? state.next : null);
    setText(nextLine, transitionSentence(state.transition) || (upNext ? t('live.next', { title: trackText(upNext.title, 'title') }) : t('live.choosingNext')));
    setText(nextStyle, state.transition ? (STYLE_KEYS[state.transition.style] ? t(STYLE_KEYS[state.transition.style]) : state.transition.style) : '');
    setFlag(nextStyle, 'hidden', !state.transition);
    renderAnalysis(state.next?.analysis);
    renderUpcoming(state.upcoming);

    const pausedKey = `${state.paused}|${getLanguage()}`;
    if (pauseBtn.dataset.paused !== pausedKey) {
      pauseBtn.dataset.paused = pausedKey;
      pauseBtn.replaceChildren(icon(state.paused ? 'play' : 'pause'));
      pauseBtn.setAttribute('aria-label', state.paused ? t('live.resume') : t('live.pause'));
      pauseBtn.title = state.paused ? t('live.resumeTitle') : t('live.pauseTitle');
    }
    for (const b of [pauseBtn, skipBtn, stopBtn]) b.disabled = !state.running;
    renderTaste(state);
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
    setText(analysisSr, status === 'running' ? t('analysis.sr') : label);
    const known = Number.isFinite(analysis.progress);
    const pct = status === 'ready' || status === 'estimated' ? 100 : known ? Math.round(analysis.progress * 100) : 0;
    setFlag(analysisBar, '.indeterminate', (status === 'running' || status === 'pending') && !known);
    analysisFill.style.transform = `scaleX(${pct / 100})`;
    if (known || status === 'ready' || status === 'estimated') analysisBar.setAttribute('aria-valuenow', String(pct));
    else analysisBar.removeAttribute('aria-valuenow');
    analysisBar.setAttribute('aria-valuetext', label);
  }

  function renderUpcoming(list) {
    const key = `${getLanguage()}\n${list.map((x) => `${x.title}|${x.artist}`).join('\n')}`;
    if (key === upcomingKey) return;
    upcomingKey = key;
    upcomingList.replaceChildren(...(list.length ? list.slice(0, 5).map((t) => {
      const a = createArtwork('art art-sm');
      a.update(t);
      return h('li.upcoming-item', {}, a.el, h('div.upcoming-text', {}, h('span.u-title', {}, trackText(t.title, 'title')), h('span.u-artist', {}, trackText(t.artist, 'artist'))),
        h('span.u-meta', {}, trackMeta(t)));
    }) : [h('li.upcoming-empty', {}, t('live.liningUp'))]));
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
    setText(journeyLabel, journeyName(source?.journey, state));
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
  return { el, update, togglePause, like, dislike, ban };
}

/**
 * The command a Like / Dislike press sends for DJState `state` (pure; exported for tests): the rating for the playing
 * track (`trackId` from DJState.current, so a press that races a track change can't rate the next track), or the
 * undo when that rating is already set. null when nothing is playing.
 */
export function tasteCommand(kind, state) {
  if (!state?.running || !state.track) return null;
  const trackId = typeof state.current?.trackId === 'string' ? state.current.trackId : undefined;
  const liked = state.current?.liked ?? null;
  // Ban has no pressed state (a banned track is skipped at once); its undo is the toast's "Undo" (undoCommand).
  const pressed = kind === 'ban' ? false : kind === 'like' ? liked === true : liked === false;
  const args = {};
  if (trackId) args.trackId = trackId;
  if (pressed) args.undo = true;
  return { cmd: kind, args };
}

/**
 * The "Undo" a toast offers after a Dislike or Ban that took effect (pure; exported for tests): the same command with
 * `undo: true`, pinned to the rated track (it has usually been skipped by then, so DJState.current is another one).
 * null for anything else (likes undo with a second press; an undo needs no undo).
 */
export function undoCommand(cmd, args, result) {
  if ((cmd !== 'dislike' && cmd !== 'ban') || args?.undo || !result?.ok) return null;
  const trackId = typeof result.result?.trackId === 'string' && result.result.trackId ? result.result.trackId : args?.trackId;
  if (!trackId) return null;
  const title = typeof result.result?.title === 'string' ? result.result.title : '';
  const key = cmd === 'ban' ? (title ? 'live.bannedTitle' : 'live.banned') : (title ? 'live.dislikedTitle' : 'live.disliked');
  return {
    message: t(key, { title }),
    cmd, args: { trackId, undo: true },
  };
}

function setPressed(btn, pressed, label, pressedLabel) {
  const value = String(pressed);
  const key = `${value}|${getLanguage()}`; // a language switch re-labels the button too
  if (btn.getAttribute('aria-pressed') === value && btn.dataset.labelKey === key) return;
  btn.dataset.labelKey = key;
  btn.setAttribute('aria-pressed', value);
  btn.setAttribute('aria-label', pressed ? pressedLabel : label);
}

/** The journey's name on the curve card: a preset mood's journey by its translated mood name. */
function journeyName(journey, state) {
  const label = journey?.label || '';
  if (!label) return '';
  const id = journey.moodId || state?.mood?.id;
  if (id && id !== 'custom' && label === state?.mood?.label) return moodName({ id, label });
  if (journey.moodId && journey.moodId !== 'custom') return moodName({ id: journey.moodId, label });
  return lm(label);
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
  // Taste (stroked, see .btn-taste .icon)
  like: 'M12 19.5s-7.5-4.4-7.5-10A4 4 0 0 1 12 7.3a4 4 0 0 1 7.5 2.2c0 5.6-7.5 10-7.5 10z',
  dislike: 'M7.5 4.5v9.5M7.5 14l3.4 5.3a1.6 1.6 0 0 0 2.9-1.2l-.7-3.6h4.5a2 2 0 0 0 2-2.4l-1.2-5.6a2 2 0 0 0-2-1.5H7.5zM4 4.5h3.5V14H4z',
  ban: 'M12 3.5a8.5 8.5 0 1 0 0 17a8.5 8.5 0 1 0 0-17zM6 6l12 12',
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
