// Live view: the DJ screen. Two decks (on air and next), the transition between them, the transport, the set's energy
// journey, what the AI DJ is doing and how the next track fits, and the queue.
//
// Every number shown comes from DJState (docs/ARCHITECTURE.md §4) or from the journey the session plays; nothing is
// invented. Updates arrive about 4×/s: each write goes through setText / setFlag (they skip unchanged values), lists
// are keyed, style properties are written only when they change, and the curve redraws at most once per frame.

import { h, run, setFlag, setSlider, setText, trackDragging, frameThrottle, cssVar, toast } from './dom.js';
import { createArtwork } from './artwork.js';
import { formatTime, sessionSeconds, trackMeta, hexToRgbTriplet, analysisLabel } from './format.js';
import { sampleJourney, drawJourney, playedOnJourney } from './journeyCurve.js';
import { harmonicScore, parseCamelot } from '../../src/engine/camelot.js';
import { createSaveSetButton } from './saveSetDialog.js'; // save-set hook
import { createRecordButton } from './recordButton.js'; // record hook
import { createCastButton } from './castButton.js'; // cast hook
import { createVisualizer } from './visualizer.js'; // visualizer hook

import { L, formatNumber, getLanguage, lm, moodName, t, trackText } from '../i18n/index.js'; // i18n

/** Transition style chip text (dictionary keys; DJ terms such as Bass swap stay as Hungarian DJs say them). */
const STYLE_KEYS = {
  blend: 'style.blend', bassSwap: 'style.bassSwap', filter: 'style.filter', echoOut: 'style.echoOut', cut: 'style.cut', crossfade: 'style.crossfade',
};

/** Seconds before a transition at which the crossfader rail starts to fill. */
export const XFADE_WINDOW_S = 60;
/** Stop needs a second press within this time. */
export const STOP_CONFIRM_MS = 4000;

// ---------------------------------------------------------------------------------------------------------------------
// Pure helpers (exported for tests; no DOM)
// ---------------------------------------------------------------------------------------------------------------------

/** Seconds left on a playing track (0 when unknown). */
export function remainingSeconds(track) {
  if (!track || !(track.duration > 0)) return 0;
  return Math.max(0, track.duration - (Number.isFinite(track.position) ? track.position : 0));
}

/**
 * Where the set is between the two decks: 'idle' (nothing planned), 'waiting' (a transition is planned),
 * 'soon' (within XFADE_WINDOW_S) or 'mixing' (both decks audible). `approach` is 0..1 over the last window.
 */
export function transitionPhase(transition, running = true) {
  if (!running || !transition) return { phase: 'idle', approach: 0 };
  const s = Number.isFinite(transition.inSeconds) ? Math.max(0, transition.inSeconds) : 0;
  if (s <= 0) return { phase: 'mixing', approach: 1 };
  const approach = Math.max(0, Math.min(1, 1 - s / XFADE_WINDOW_S));
  return { phase: s <= XFADE_WINDOW_S ? 'soon' : 'waiting', approach };
}

/** Camelot relation between two keys: 'same' | 'neighbour' | 'relative' | 'boost' | 'shift' | 'change' | null. */
export function keyRelation(a, b) {
  if (!parseCamelot(a) || !parseCamelot(b)) return null;
  const s = harmonicScore(a, b, -1);
  if (s === 1) return 'same';
  if (s >= 0.9) return 'neighbour';
  if (s >= 0.85) return 'relative';
  if (s >= 0.6) return 'boost';
  if (s >= 0.5) return 'shift';
  return 'change';
}

const validBpm = (v) => (Number.isFinite(v) && v > 0 ? v : null);

/**
 * How the next track fits the playing one and the journey's plan, from facts in DJState only:
 * [{ key, vars, tone: 'good' | 'neutral' | 'warn' }] as dictionary keys (live.fit.*). [] when nothing is known.
 * `target` is engine/journey.js targetAt() for now ({ bpm: [lo, hi] }) or null.
 */
export function fitReasons(track, next, target = null) {
  const out = [];
  if (!track || !next) return out;
  const rel = keyRelation(track.key, next.key);
  if (rel) {
    const a = parseCamelot(track.key);
    const b = parseCamelot(next.key);
    out.push({
      key: `live.fit.key.${rel}`,
      vars: { from: `${a.number}${a.letter}`, to: `${b.number}${b.letter}` },
      tone: rel === 'change' ? 'warn' : rel === 'shift' ? 'neutral' : 'good',
    });
  }
  const from = validBpm(track.bpm);
  const to = validBpm(next.bpm);
  if (from && to) {
    const r = Math.round(((to - from) / from) * 1000) / 10;
    if (Math.abs(r) < 0.5) out.push({ key: 'live.fit.tempoSame', vars: { bpm: Math.round(to) }, tone: 'good' });
    else {
      out.push({
        key: 'live.fit.tempo',
        vars: { from: Math.round(from), to: Math.round(to), delta: `${r > 0 ? '+' : '−'}${formatNumber(Math.abs(r))}%` },
        tone: Math.abs(r) <= 6 ? 'good' : 'neutral',
      });
    }
  }
  const lo = validBpm(target?.bpm?.[0]);
  const hi = validBpm(target?.bpm?.[1]);
  if (to && lo && hi && hi >= lo) {
    const inside = to >= lo - 0.5 && to <= hi + 0.5;
    out.push({ key: inside ? 'live.fit.planIn' : 'live.fit.planOut', vars: { lo: Math.round(lo), hi: Math.round(hi) }, tone: inside ? 'good' : 'neutral' });
  }
  return out;
}

/**
 * The part of the journey the set is in: { index, count, trend: 'build'|'peak'|'hold'|'cool', target, genres, bpm }
 * from targetAt() and the journey's segments; null without a journey.
 */
export function journeyPhase(journey, target) {
  const segs = Array.isArray(journey?.segments) ? journey.segments : [];
  if (!segs.length || !target) return null;
  const index = Math.min(segs.length - 1, Math.max(0, Number.isFinite(target.segmentIndex) ? target.segmentIndex : 0));
  const pair = (s) => (Array.isArray(s?.energy) && s.energy.length >= 2 ? s.energy : [0.5, 0.5]);
  const [e0, e1] = pair(segs[index]);
  const peakEnergy = Math.max(...segs.map((s) => Math.max(...pair(s))));
  let trend = 'hold';
  if (e1 - e0 > 0.05) trend = 'build';
  else if (e0 - e1 > 0.05) trend = 'cool';
  else if (Math.max(e0, e1) >= peakEnergy - 0.02 && peakEnergy >= 0.7) trend = 'peak';
  return {
    index, count: segs.length, trend,
    target: Number.isFinite(target.energy) ? target.energy : null,
    genres: Array.isArray(target.genres) ? target.genres.slice(0, 3) : [],
    bpm: Array.isArray(target.bpm) && target.bpm.length >= 2 ? [target.bpm[0], target.bpm[1]] : null,
  };
}

/**
 * Is the playing track a Remix Studio asset? Remixes and mashups have `rx-` ids (ARCHITECTURE §3); a mashup's
 * title ends in "(Mashup)" (src/remix/mashupPlan.js mashupTitle). → 'mashup' | 'remix' | null
 */
export function remixKind(state) {
  const id = state?.current?.trackId;
  if (typeof id !== 'string' || !id.startsWith('rx-')) return null;
  return /\(Mashup\)\s*$/.test(state?.track?.title || '') ? 'mashup' : 'remix';
}

/**
 * The AI DJ's background work worth a line on the Live screen, from DJState.remix and DJState.queue:
 * [{ key, vars, progress? }] (dictionary keys live.ai.*).
 */
export function aiActivity(state) {
  const out = [];
  const remix = state?.remix;
  const job = remix?.pending?.[0];
  if (job) {
    const kinds = { 'vocal-remix': 'live.ai.making.vocal', 'stem-edit': 'live.ai.making.edit', mashup: 'live.ai.making.mashup' };
    const pct = Math.round(Number.isFinite(job.percent) ? Math.min(100, Math.max(0, job.percent)) : 0);
    out.push({ key: kinds[job.action] || 'live.ai.making.remix', vars: { percent: pct }, progress: pct / 100 });
  }
  const prepared = Array.isArray(remix?.prepared) ? remix.prepared.length : 0;
  if (prepared) out.push({ key: 'live.ai.remixReady', vars: { count: prepared } });
  const ideas = Array.isArray(remix?.suggestions) ? remix.suggestions.length : 0;
  if (ideas && remix?.auto === 'suggest') out.push({ key: 'live.ai.remixIdeas', vars: { count: ideas } });
  const queued = Array.isArray(state?.queue) ? state.queue.length : 0;
  if (queued) out.push({ key: 'live.ai.queued', vars: { count: queued } });
  return out;
}

/** Is the AI DJ busy with something the listener waits for (first track, a step in progress, analysis)? */
export function aiBusy(state) {
  if (!state?.running) return false;
  if (!state.track) return true;
  const a = state.next?.analysis?.status;
  return a === 'pending' || a === 'running' || /(…|\.\.\.)\s*$/.test(state.status || '');
}

// ---------------------------------------------------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------------------------------------------------

/**
 * createLiveView({ controller, moodColor(id) -> '#hex', journeyFor(state) -> { journey, targetAt, offsetMin? } | null, onChangeMood, api? })
 * `api` (the page's server API) enables the Cast button.
 */
export function createLiveView({ controller, moodColor, journeyFor, onChangeMood, api = null }) {
  // ---- top bar: mood, state, set actions
  const moodChip = h('span.chip.mood-chip');
  const pausedBadge = h('span.badge.badge-warning.live-paused', { hidden: true }, L('live.paused'));
  const changeMood = h('button.btn-ghost', { type: 'button', onclick: onChangeMood }, L('start.changeMood'));
  const actions = h('div.live-actions', {}, changeMood);
  const bar = h('div.live-bar', {}, h('div.live-bar-mood', {}, moodChip, pausedBadge), actions);

  // ---- deck: on air
  const art = createArtwork('art art-deck');
  const liveTagText = h('span');
  const liveTag = h('span.deck-tag.deck-tag-live', {}, h('span.dot', { 'data-tone': 'live', 'aria-hidden': 'true' }), liveTagText);
  const kindBadge = h('span.badge.badge-accent.deck-kind', { hidden: true });
  const title = h('h1.track-title');
  const artist = h('p.track-artist');
  const bpmA = deckStat(L('live.bpm'));
  const keyA = deckStat(L('live.key'));
  const energyFill = h('div.meter-fill');
  const energyMeter = h('div.meter.deck-energy', { role: 'meter', 'aria-label': L('live.currentEnergy'), 'aria-valuemin': 0, 'aria-valuemax': 100 }, energyFill);
  const energyValue = h('span.deck-stat-value.num');
  const energyStat = h('div.deck-stat.deck-stat-energy', {},
    h('span.deck-stat-label', {}, L('live.energy')), h('div.deck-energy-row', {}, energyMeter, energyValue));
  const posNow = h('span.time.num');
  const posLeft = h('span.time.time-left.num');
  const played = h('div.wave-played');
  const wave = h('div.deck-wave', { role: 'progressbar', 'aria-label': L('live.trackPosition'), 'aria-valuemin': 0, 'aria-valuemax': 100 }, played);
  const deckA = h('article.deck.deck-live', { 'aria-label': L('live.deckLive') },
    h('div.deck-head', {}, liveTag, kindBadge),
    h('div.deck-main', {},
      art.el,
      h('div.deck-info', {}, title, artist, h('div.deck-stats', {}, bpmA.el, keyA.el, energyStat))),
    wave,
    h('div.deck-time', {}, posNow, posLeft));

  // ---- deck: next
  const artB = createArtwork('art art-deck-sm');
  const nextTagText = h('span');
  // A heading (level 2) like the other Live cards, so screen-reader users can jump to the next deck.
  const nextTag = h('span.deck-tag.deck-tag-next', { role: 'heading', 'aria-level': 2, 'aria-live': 'polite' }, h('span.dot', { 'data-tone': 'next', 'aria-hidden': 'true' }), nextTagText);
  const nextTitle = h('p.deck-next-title');
  const nextArtist = h('p.deck-next-artist');
  const bpmB = deckStat(L('live.bpm'));
  const keyB = deckStat(L('live.key'));
  // "Listening ahead": how far the analysis of the next track is (DJState.next.analysis). The visible text carries
  // the percentage; screen readers get the status only (a percentage every second would flood the live region).
  const analysisFill = h('div.analysis-fill');
  const analysisBar = h('div.analysis-bar', { role: 'progressbar', 'aria-label': L('live.nextAnalysis'), 'aria-valuemin': 0, 'aria-valuemax': 100 }, analysisFill);
  const analysisText = h('span.analysis-text', { 'aria-hidden': 'true' });
  const analysisSr = h('span.visually-hidden');
  const analysisRow = h('div.next-analysis', { hidden: true, 'aria-live': 'polite' }, analysisBar, analysisText, analysisSr);
  const fitList = h('ul.fit-list');
  const fitBlock = h('div.fit', { hidden: true }, h('span.fit-title', {}, L('live.fit.title')), fitList);
  const deckB = h('article.deck.deck-next', { 'aria-label': L('live.deckNext') },
    h('div.deck-head', {}, nextTag),
    h('div.deck-main', {},
      artB.el,
      h('div.deck-info', {}, nextTitle, nextArtist, h('div.deck-stats', {}, bpmB.el, keyB.el))),
    analysisRow,
    fitBlock);

  // ---- crossfader: which transition comes and when
  const xStyle = h('span.xfade-style');
  const xWhen = h('span.xfade-when.num');
  const xApproach = h('div.xfade-approach');
  const xKnob = h('div.xfade-knob');
  // Rate the mix itself: the DJ uses its moves more (or less) often. Stays up until the next mix; a second press undoes.
  const mixButton = (good) => h(`button.btn-mix.${good ? 'btn-mix-good' : 'btn-mix-bad'}`, { type: 'button', 'aria-pressed': 'false', onclick: () => rateMix(good) },
    icon(good ? 'like' : 'dislike'), h('span', {}, L(good ? 'live.mixGood' : 'live.mixBad')));
  const mixGood = mixButton(true);
  const mixBad = mixButton(false);
  const mixRate = h('div.mix-rate', { role: 'group', 'aria-label': L('live.mixRate'), hidden: true }, h('span.mix-rate-label', {}, L('live.mixRate')), mixGood, mixBad);
  // Techno style: the playing song, and every one after it, gets club speed, drums and a bass on its own beat.
  const styleText = h('span.style-state', { role: 'status' });
  const styleBtn = h('button.btn-mix.btn-techno', { type: 'button', 'aria-pressed': 'false', title: L('live.technoHint'), onclick: toggleStyle }, L('live.techno'));
  const styleRow = h('div.mix-rate.style-row', { hidden: true }, styleText, styleBtn);
  const xfade = h('div.xfade', { 'data-phase': 'idle' },
    // No live region here: the countdown changes every second. The next deck's tag announces "Mixing in".
    h('div.xfade-text', {}, h('span.xfade-label', {}, L('live.xfade')), xStyle, xWhen),
    h('div.xfade-rail', { 'aria-hidden': 'true' },
      h('span.xfade-end', {}, 'A'), h('div.xfade-track', {}, xApproach, xKnob), h('span.xfade-end', {}, 'B')),
    mixRate,
    styleRow);

  // ---- transport
  const pauseBtn = h('button.btn-round.btn-pause', { type: 'button', 'aria-keyshortcuts': 'Space', onclick: togglePause });
  const skipBtn = h('button.btn-round', { type: 'button', 'aria-label': L('live.skipLabel'), 'aria-keyshortcuts': 'ArrowRight', title: L('live.skipTitle'), onclick: () => run(controller, 'skip') }, icon('skip'));
  const stopText = h('span.stop-text');
  const stopBtn = h('button.btn-stop', { type: 'button', title: L('live.stopConfirmTitle'), onclick: stopPressed }, icon('stop'), stopText);
  const sendVolume = frameThrottle((v) => run(controller, 'setVolume', { value: v }));
  const volume = trackDragging(h('input.slider.volume', {
    type: 'range', min: 0, max: 1, step: 0.01, 'aria-label': L('live.volume'), oninput: () => sendVolume(+volume.value),
  }));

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
  const consoleRow = h('div.console', {},
    h('div.transport', { role: 'group', 'aria-label': L('live.transport') }, pauseBtn, skipBtn),
    xfade,
    tasteBtns,
    h('label.volume-wrap', {}, icon('volume'), volume),
    stopBtn);

  // ---- journey
  const canvas = h('canvas.journey-canvas', { 'aria-hidden': 'true' });
  const journeyLabel = h('span.journey-label');
  const journeyNow = h('span.journey-now.num');
  const axisEnd = h('span.num');
  const timer = h('span.stat-value.num', { 'aria-live': 'off' });
  const tracksPlayed = h('span.stat-value.num');
  const targetValue = h('span.stat-value.num');
  const journeyCard = h('section.card.journey-card', { 'aria-label': L('live.journey') },
    h('div.card-head', {}, h('h2.eyebrow', {}, L('live.journey')), journeyLabel),
    h('div.journey-wrap', {}, canvas, h('span.journey-axis-y', { 'aria-hidden': 'true' }, L('live.energy')), journeyNow),
    h('div.journey-axis', { 'aria-hidden': 'true' }, h('span.num', {}, '0'), axisEnd),
    h('div.stats', {},
      h('div.stat', {}, h('span.stat-label', {}, L('live.session')), timer),
      h('div.stat', {}, h('span.stat-label', {}, L('live.tracks')), tracksPlayed),
      h('div.stat', {}, h('span.stat-label', {}, L('live.target')), targetValue)));

  // ---- AI DJ: what it does now, the plan it follows, its background work
  const aiStatus = h('p.ai-now-text');
  const aiDot = h('span.dot', { 'aria-hidden': 'true' });
  const aiPlan = h('p.ai-plan', { hidden: true });
  const aiGenres = h('div.ai-genres', { hidden: true });
  const aiList = h('ul.ai-activity', { hidden: true });
  const aiCard = h('section.card.ai-card', { 'aria-label': L('live.ai.title') },
    h('div.card-head', {}, h('h2.eyebrow', {}, L('live.ai.title'))),
    // Not a live region: the header #status already announces the same engine status line.
    h('div.ai-now', {}, aiDot, aiStatus),
    aiPlan, aiGenres, aiList);

  // ---- queue (upcoming[0] is on the next deck)
  const upcomingList = h('ol.upcoming');
  const queueCard = h('section.card.upcoming-card', { 'aria-label': L('live.comingUp') },
    h('div.card-head', {}, h('h2.eyebrow', {}, L('live.comingUp'))), upcomingList);

  const el = h('section.view.view-live', { 'aria-label': L('live.nowPlaying') },
    bar,
    h('div.decks', {}, deckA, deckB),
    consoleRow,
    h('div.live-grid', {}, journeyCard, h('div.live-side', {}, aiCard, queueCard)));

  actions.append(createSaveSetButton({ controller }).el); // save-set hook
  actions.append(createRecordButton({ controller }).el); // record hook
  if (api) actions.append(createCastButton({ controller, api }).el); // cast hook
  actions.append(createVisualizer({ controller, host: wave }).toggle); // visualizer hook

  let lastState = null;
  let upcomingKey = '';
  let fitKey = '';
  let aiKey = '';
  let genresKey = '';
  let drawQueued = false;
  let lastMood = '';
  let stopArmed = null; // timer while Stop waits for its confirming second press
  let target = null;    // the journey's plan for now (targetAt), refreshed on every update

  function togglePause() {
    if (!lastState?.running) return;
    run(controller, lastState.paused ? 'resume' : 'pause');
  }

  /** Stop needs a second press within STOP_CONFIRM_MS: one stray click must not end a party. */
  function stopPressed() {
    if (!lastState?.running) return;
    if (stopArmed) {
      disarmStop();
      run(controller, 'stop');
      return;
    }
    stopArmed = setTimeout(disarmStop, STOP_CONFIRM_MS);
    renderStop();
  }

  function disarmStop() {
    if (stopArmed) clearTimeout(stopArmed);
    stopArmed = null;
    renderStop();
  }

  function renderStop() {
    const armed = !!stopArmed;
    setFlag(stopBtn, '.is-armed', armed);
    const key = `${armed}|${getLanguage()}`;
    if (stopBtn.dataset.key === key) return;
    stopBtn.dataset.key = key;
    setText(stopText, armed ? t('live.stopConfirm') : t('live.stopTitle'));
    stopBtn.setAttribute('aria-label', armed ? t('live.stopConfirmLabel') : t('live.stopLabel'));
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

  function rateMix(good) {
    const cmd = mixCommand(good, lastState);
    if (cmd) run(controller, cmd.cmd, cmd.args);
  }

  function toggleStyle() {
    const cmd = styleCommand(lastState);
    if (cmd) run(controller, cmd.cmd, cmd.args);
  }

  function renderStyle(state) {
    const show = Boolean(styleCommand(state));
    if (styleRow.hasAttribute('hidden') === show) {
      if (show) styleRow.removeAttribute('hidden'); else styleRow.setAttribute('hidden', '');
    }
    if (!show) return;
    const { style, state: phase, bpm } = state.restyle;
    const pressed = String(style !== null);
    if (styleBtn.getAttribute('aria-pressed') !== pressed) styleBtn.setAttribute('aria-pressed', pressed);
    const text = phase === 'on' ? t('live.technoOn', { bpm }) : phase === 'waiting' ? t('live.technoWaiting') : phase === 'unfit' ? t('live.technoUnfit') : t('live.technoOff');
    if (styleText.textContent !== text) styleText.textContent = text;
  }

  function renderMix(state) {
    const mix = state.running ? state.mix : null;
    if (mixRate.hasAttribute('hidden') === Boolean(mix)) {
      if (mix) mixRate.removeAttribute('hidden'); else mixRate.setAttribute('hidden', '');
    }
    if (!mix) return;
    for (const [btn, good] of [[mixGood, true], [mixBad, false]]) {
      const pressed = String(mix.good === good);
      if (btn.getAttribute('aria-pressed') !== pressed) btn.setAttribute('aria-pressed', pressed);
    }
    if (mixRate.title !== mix.label) mixRate.title = mix.label;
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
    const source = journeyFor(state);
    target = currentTarget(source, state);
    const xf = transitionPhase(state.transition, state.running);

    // mood: a style write invalidates the view's styles, so only when the mood colour changes
    const color = moodColor(state.mood.id);
    if (color !== lastMood) {
      lastMood = color;
      el.style.setProperty('--mood', color);
      el.style.setProperty('--mood-rgb', hexToRgbTriplet(color));
    }
    const moodLabel = moodName(state.mood) || t('mood.custom');
    const sourceLabel = t(state.provider === 'youtube-capture' ? 'source.capture' : state.provider === 'youtube' ? 'source.youtubeSimple' : 'source.local');
    const moodText = state.mood.text ? t('live.moodWithText', { mood: moodLabel, text: truncate(state.mood.text, 48) }) : moodLabel;
    setText(moodChip, `${moodText} · ${sourceLabel}`);
    setFlag(pausedBadge, 'hidden', !(state.running && state.paused));

    // deck: on air
    art.update(tr);
    setText(liveTagText, xf.phase === 'mixing' ? t('live.mixingOut') : t('live.onAir'));
    setFlag(deckA, '.is-empty', !tr);
    setFlag(deckA, '.is-mixing', xf.phase === 'mixing');
    const kind = remixKind(state);
    setFlag(kindBadge, 'hidden', !kind);
    setText(kindBadge, kind ? t(kind === 'mashup' ? 'live.badge.mashup' : 'live.badge.remix') : '');
    setText(title, tr ? trackText(tr.title, 'title') : (state.running ? t('live.findingFirst') : t('live.nothingPlaying')));
    setText(artist, tr ? trackText(tr.artist, 'artist') : '');
    bpmA.set(validBpm(tr?.bpm) ? String(Math.round(tr.bpm)) : '');
    keyA.set(tr?.key || '');
    const energyPct = Math.round(Math.min(1, Math.max(0, Number(state.energy) || 0)) * 100);
    energyFill.style.transform = `scaleX(${energyPct / 100})`;
    energyMeter.setAttribute('aria-valuenow', String(energyPct));
    setText(energyValue, state.running ? String(energyPct) : '–');
    setText(posNow, formatTime(tr?.position));
    setText(posLeft, tr ? `−${formatTime(remainingSeconds(tr))}` : '');
    const pct = tr && tr.duration > 0 ? Math.min(100, Math.max(0, (tr.position / tr.duration) * 100)) : 0;
    played.style.transform = `translateX(${(pct - 100).toFixed(2)}%)`;
    wave.setAttribute('aria-valuenow', String(Math.round(pct)));
    wave.setAttribute('aria-valuetext', tr ? t('live.positionText', { now: formatTime(tr.position), total: formatTime(tr.duration) }) : t('live.nothingPlaying'));

    // deck: next. DJState.next without an upcoming track is only a prepare in flight.
    const inFlight = state.next && (state.next.analysis?.status === 'pending' || state.next.analysis?.status === 'running');
    const upNext = state.upcoming[0] || (inFlight ? state.next : null);
    const nb = upNext ? nextFacts(upNext, state.next) : null;
    artB.update(upNext);
    setFlag(deckB, '.is-empty', !upNext);
    setFlag(deckB, '.is-mixing', xf.phase === 'mixing');
    setText(nextTagText, xf.phase === 'mixing' ? t('live.mixingIn') : t('live.nextTag'));
    setText(nextTitle, upNext ? trackText(upNext.title, 'title') : (state.running ? t('live.choosingNext') : t('live.nothingNext')));
    setText(nextArtist, upNext ? trackText(upNext.artist, 'artist') : '');
    bpmB.set(nb?.bpm ? String(Math.round(nb.bpm)) : '');
    keyB.set(nb?.key || '');
    renderAnalysis(state.running ? state.next?.analysis : null);
    renderFit(tr, nb);

    // crossfader
    if (xfade.dataset.phase !== xf.phase) xfade.dataset.phase = xf.phase;
    const style = state.transition?.style;
    setText(xStyle, style ? (STYLE_KEYS[style] ? t(STYLE_KEYS[style]) : style) : '');
    let when = '';
    if (xf.phase === 'mixing') when = t('live.xfadeNow');
    else if (xf.phase !== 'idle') when = t('live.xfadeIn', { time: formatTime(Math.round(state.transition.inSeconds)) });
    else if (state.running) when = t('live.xfadeNone');
    setText(xWhen, when);
    const approach = `scaleX(${xf.approach.toFixed(3)})`;
    if (xApproach.style.transform !== approach) xApproach.style.transform = approach;
    // DJState has no transition progress: the knob rests on A and moves between the decks while both play.
    setFlag(xKnob, '.is-center', xf.phase === 'mixing');

    // transport
    const pausedKey = `${state.paused}|${getLanguage()}`;
    if (pauseBtn.dataset.paused !== pausedKey) {
      pauseBtn.dataset.paused = pausedKey;
      pauseBtn.replaceChildren(icon(state.paused ? 'play' : 'pause'));
      pauseBtn.setAttribute('aria-label', state.paused ? t('live.resume') : t('live.pause'));
      pauseBtn.title = state.paused ? t('live.resumeTitle') : t('live.pauseTitle');
    }
    for (const b of [pauseBtn, skipBtn, stopBtn]) b.disabled = !state.running;
    if (!state.running && stopArmed) disarmStop();
    renderStop();
    renderTaste(state);
    renderMix(state);
    renderStyle(state);
    setSlider(volume, state.volume);
    setFlag(el, '.is-paused', state.paused);
    setFlag(el, '.is-running', state.running);

    // journey + AI + queue
    setText(timer, formatTime(sessionSeconds(state.session)));
    setText(tracksPlayed, String(state.session.tracksPlayed));
    setText(targetValue, state.running && Number.isFinite(target?.energy) ? `${Math.round(target.energy * 100)}%` : '–');
    renderAi(state, source);
    renderUpcoming(state.upcoming.slice(1), state.running);
    queueDraw();
  }

  /** BPM and key of the next track: the upcoming entry's, or the listening-ahead result once it is known. */
  function nextFacts(up, next) {
    const a = next?.analysis;
    const same = !!next && next.title === up.title && next.artist === up.artist;
    const known = same && (a?.status === 'ready' || a?.status === 'estimated');
    return {
      bpm: validBpm(up.bpm) || (known ? validBpm(a.bpm) : null),
      key: up.key || (known ? a.key : null) || null,
    };
  }

  function renderFit(track, next) {
    const reasons = fitReasons(track, next, target);
    const key = `${getLanguage()}\n${reasons.map((r) => `${r.key}|${JSON.stringify(r.vars)}`).join('\n')}`;
    if (key === fitKey) return;
    fitKey = key;
    setFlag(fitBlock, 'hidden', !reasons.length);
    fitList.replaceChildren(...reasons.map((r) => h('li.fit-item', { 'data-tone': r.tone }, t(r.key, r.vars))));
  }

  function renderAi(state, source) {
    const phase = state.running ? journeyPhase(source?.journey, target) : null;
    setText(aiStatus, state.running ? (lm(state.status) || t('live.ai.playing')) : t('live.ai.idle'));
    const tone = !state.running ? 'idle' : aiBusy(state) ? 'wait' : 'live';
    if (aiDot.dataset.tone !== tone) aiDot.dataset.tone = tone;
    let plan = '';
    if (phase) {
      const parts = [t('live.ai.part', { n: phase.index + 1, count: phase.count }), t(`live.ai.trend.${phase.trend}`)];
      if (Number.isFinite(phase.target)) parts.push(t('live.ai.aim', { energy: Math.round(phase.target * 100) }));
      if (phase.bpm && phase.bpm[1] > 0) parts.push(`${Math.round(phase.bpm[0])}–${Math.round(phase.bpm[1])} BPM`);
      plan = parts.join(' · ');
    }
    setText(aiPlan, plan);
    setFlag(aiPlan, 'hidden', !plan);
    const genres = phase ? phase.genres : [];
    const gk = `${getLanguage()}|${genres.join('|')}`;
    if (gk !== genresKey) {
      genresKey = gk;
      aiGenres.replaceChildren(...genres.map((g) => h('span.chip.ai-genre', {}, lm(g))));
    }
    setFlag(aiGenres, 'hidden', !genres.length);
    const items = state.running ? aiActivity(state) : [];
    const key = `${getLanguage()}\n${items.map((i) => `${i.key}|${JSON.stringify(i.vars)}`).join('\n')}`;
    if (key !== aiKey) {
      aiKey = key;
      aiList.replaceChildren(...items.map((i) => {
        const text = t(i.key, i.vars);
        const li = h('li.ai-item', {}, h('span.ai-item-text', {}, text));
        if (Number.isFinite(i.progress)) {
          const fill = h('div.progress-fill', { style: { transform: `scaleX(${Math.min(1, Math.max(0, i.progress))})` } });
          li.append(h('div.progress.ai-progress', {
            role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': String(Math.round(i.progress * 100)), 'aria-label': text,
          }, fill));
        }
        return li;
      }));
    }
    setFlag(aiList, 'hidden', !items.length);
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

  function renderUpcoming(list, running) {
    const key = `${getLanguage()}|${running}\n${list.map((x) => `${x.title}|${x.artist}|${x.bpm}|${x.key}`).join('\n')}`;
    if (key === upcomingKey) return;
    upcomingKey = key;
    upcomingList.replaceChildren(...(list.length ? list.slice(0, 5).map((tr, i) => {
      const a = createArtwork('art art-sm');
      a.update(tr);
      return h('li.upcoming-item', {}, h('span.u-index.num', { 'aria-hidden': 'true' }, String(i + 2)), a.el,
        h('div.upcoming-text', {}, h('span.u-title', {}, trackText(tr.title, 'title')), h('span.u-artist', {}, trackText(tr.artist, 'artist'))),
        h('span.u-meta.num', {}, trackMeta(tr)));
    }) : [h('li.upcoming-empty', {}, running ? t('live.liningUp') : t('live.queueIdle'))]));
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
    setText(axisEnd, t('live.minutes', { n: Math.round(sample.spanMin) }));
    const energyPct = Math.round(Math.min(1, Math.max(0, Number(state.energy) || 0)) * 100);
    setText(journeyNow, state.running ? t('live.journeyNow', { min: Math.floor(elapsedMin), energy: energyPct }) : '');
    drawJourney(ctx, {
      width: rect.width, height: rect.height, sample,
      played: playedOnJourney(controller.playedLog, offsetMin),
      now: state.running ? { elapsedMin, energy: state.energy } : null,
      colors: {
        accentA: cssVar('--violet-400') || '#a78bfa', accentB: cssVar('--violet-700') || '#6d28d9',
        grid: 'rgba(255,255,255,0.06)', dot: 'rgba(255,255,255,0.7)', text: '#ffffff',
      },
    });
  }

  renderStop();
  window.addEventListener('resize', queueDraw);
  return { el, update, togglePause, like, dislike, ban };
}

/** The journey's plan for now (engine/journey.js targetAt), or null. */
function currentTarget(source, state) {
  if (!source?.journey || typeof source.targetAt !== 'function') return null;
  const elapsedMin = Math.max(0, sessionSeconds(state.session) / 60 + (source.offsetMin || 0));
  try { return source.targetAt(source.journey, elapsedMin, state.intensity); } catch { return null; }
}

/** A labelled number on a deck (BPM, key). `set('')` shows a dash. */
function deckStat(label) {
  const value = h('span.deck-stat-value.num');
  const el = h('div.deck-stat', {}, h('span.deck-stat-label', {}, label), value);
  return { el, set: (v) => { setText(value, v || '–'); setFlag(el, '.is-unknown', !v); } };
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

/** The command the techno button sends; null when this music source cannot do it (pure; for tests). */
export function styleCommand(state) {
  if (!state?.running || !(state.restyle?.available || state.restyle?.style)) return null;
  return { cmd: 'setStyle', args: { style: state.restyle.style ? null : 'techno' } };
}

/** The command a "Good mix" / "Bad mix" press sends, pinned to the mix on screen; null without one (pure; for tests). */
export function mixCommand(good, state) {
  if (!state?.running || !state.mix) return null;
  return { cmd: 'rateMix', args: state.mix.good === good ? { mix: state.mix.id, undo: true } : { mix: state.mix.id, good } };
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
