// Mix tab: mood grid (+ "Describe a vibe"), Start/Stop, now playing, the next transition in plain words with a
// countdown and the "Listening ahead" progress, Pause / Skip, taste (Like / Dislike / Never play, Undo, the opt-in
// "Also like it on YouTube Music"), both decks, the intensity slider, "Save this set" and the collapsible AI planner.

import { MOODS } from '../../../src/engine/moods.js';
import { setText, setAttr, setClass, setProp, syncRange } from './h.js';
import { clock, bpmText, keyText, tempoPct, transitionLine, intensityLabel, moodTint, pctText, aheadText } from './format.js';
import { createAiSection, aiSummary } from './aiSection.js';
import { createSaveSetSection } from './saveSet.js';
import { t, tr, moodLabel, moodDescription, localizeStatus } from '../i18n/index.js';

/** `request(cmd, args)` resolves the command's result (Save set needs it); `dispatch` fires and forgets. */
export function createMixTab(b, { dispatch, isFocused = () => false, request = null, clipboard = null }) {
  const { h } = b;
  const tiles = new Map();

  const customInput = h('input', {
    class: 'input grow', type: 'text', placeholder: tr('mix.vibePlaceholder'), maxlength: '300',
    'aria-label': tr('mix.vibeAria'),
    onKeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); useCustom(); } },
  });
  const customBox = h('div', { class: 'custom', hidden: true },
    h('div', { class: 'row' }, customInput, h('button', { class: 'btn primary', type: 'button', onClick: () => useCustom() }, tr('mix.useVibe'))));

  function useCustom() {
    const text = customInput.value.trim();
    if (!text) { customInput.focus?.(); return; }
    dispatch('setMood', { mood: 'custom', text });
  }

  const grid = h('div', { class: 'moods', role: 'group', 'aria-label': tr('mix.moodsAria') }, MOODS.map((m) => {
    const tint = moodTint(m.color);
    const tile = h('button', {
      class: 'mood', type: 'button', title: m.description, 'aria-pressed': 'false', dataset: { mood: m.id },
      style: { '--mood': tint.accent },
      onClick: () => {
        if (m.id === 'custom') {
          customBox.hidden = false;
          customInput.focus?.();
          return;
        }
        customBox.hidden = true;
        dispatch('setMood', { mood: m.id });
      },
    }, m.id === 'custom' ? tr('mix.describeTile') : m.label);
    tiles.set(m.id, tile);
    return tile;
  }));

  /** Mood tiles: translated name and description (moods without a translation keep the engine's English). */
  function renderTiles() {
    for (const m of MOODS) {
      const tile = tiles.get(m.id);
      if (!tile) continue;
      setAttr(tile, 'title', moodDescription(m));
      if (m.id !== 'custom') setText(tile, moodLabel(m));
    }
  }
  renderTiles();

  const startBtn = h('button', { class: 'btn primary big', type: 'button', onClick: () => dispatch(lastRunning ? 'stop' : 'start', {}) }, t('mix.start'));
  const pauseBtn = h('button', { class: 'btn', type: 'button', disabled: true, onClick: () => dispatch(lastPaused ? 'resume' : 'pause', {}) }, t('mix.pause'));
  const skipBtn = h('button', { class: 'btn', type: 'button', disabled: true, title: tr('mix.skipTitle'), onClick: () => dispatch('skip', {}) }, tr('mix.skip'));
  const likeBtn = h('button', { class: 'btn sm', type: 'button', disabled: true, title: tr('mix.likeTitle'), 'aria-pressed': 'false', onClick: () => dispatch('like', {}) }, t('mix.like'));
  const dislikeBtn = h('button', { class: 'btn sm', type: 'button', disabled: true, title: tr('mix.dislikeTitle'), onClick: () => dispatch('dislike', {}) }, tr('mix.dislike'));
  const banBtn = h('button', { class: 'btn sm', type: 'button', disabled: true, title: tr('mix.banTitle'), onClick: () => dispatch('ban', {}) }, tr('mix.ban'));
  const undoText = h('span', { class: 'grow muted' }, '');
  const undoBtn = h('button', { class: 'btn sm ghost', type: 'button', onClick: () => dispatch('unban', {}) }, tr('mix.undo'));
  const undoRow = h('div', { class: 'row undo', hidden: true }, undoText, undoBtn);
  const ytmLike = h('input', {
    type: 'checkbox', role: 'switch', 'aria-label': tr('mix.ytmLike'),
    onChange: () => dispatch('setTasteOptions', { likeOnYtm: Boolean(ytmLike.checked) }),
  });
  const ytmLikeHint = h('div', { class: 'hint' }, '');
  const keysHint = h('div', { class: 'hint keyhint' }, tr('mix.keysHint'));

  const art = h('img', { class: 'art', alt: '', referrerpolicy: 'no-referrer' });
  const title = h('div', { class: 'title' }, t('mix.nothing'));
  const artist = h('div', { class: 'artist' }, t('mix.pickMood'));
  const progress = h('i');
  const elapsed = h('span', null, '0:00');
  const total = h('span', null, '0:00');
  const energyFill = h('i');
  const energyVal = h('span', null, '');

  const deckCards = {};
  const deckRow = h('div', { class: 'deckrow' }, ['A', 'B'].map((d) => {
    const role = h('div', { class: 'label' }, t('mix.deck', { deck: d }));
    const name = h('div', { class: 't' }, '—');
    const detail = h('div', { class: 'muted' }, '');
    const card = h('div', { class: 'deck', dataset: { deck: d, state: 'idle' } }, role, name, detail);
    deckCards[d] = { role, name, detail, card };
    return card;
  }));

  const nextLine = h('div', { class: 'next' }, '');
  const nextWhy = h('div', { class: 'hint' }, '');
  const aheadLabel = h('div', { class: 'ahead-t' }, '');
  const aheadFill = h('i');
  const aheadBar = h('div', { class: 'bar', role: 'progressbar', 'aria-label': tr('mix.aheadAria'), 'aria-valuemin': '0', 'aria-valuemax': '100' }, aheadFill);
  const ahead = h('div', { class: 'ahead', hidden: true }, aheadLabel, aheadBar);

  const intensity = h('input', {
    type: 'range', min: '0', max: '100', step: '1', value: '50', 'aria-label': tr('mix.intensity'),
    onInput: () => { syncRange(intensity); setText(intensityVal, intensityLabel(Number(intensity.value) / 100)); },
    onChange: () => dispatch('setIntensity', { value: Number(intensity.value) / 100 }),
  });
  const intensityVal = h('span', { class: 'value' }, intensityLabel(0.5));
  syncRange(intensity);

  const aiSection = createAiSection(b, { dispatch });
  const ask = request || (async (cmd, args) => {
    try { return (await dispatch(cmd, args)) || { ok: false, error: t('common.noAnswer') }; } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  });
  const saveSet = createSaveSetSection(b, { request: ask, clipboard });
  const aiState = h('span', { class: 'muted more-state' }, '');
  const aiMore = h('details', { class: 'section more' },
    h('summary', null, h('span', { class: 'label' }, tr('ai.title')), aiState),
    aiSection.el);

  const onAir = h('div', { class: 'onair' }, h('div', { class: 'label' }, tr('mix.nowPlaying')));
  const nowCard = h('div', { class: 'section card nowcard idle' },
    onAir,
    h('div', { class: 'now' }, art, h('div', { class: 'grow' }, title, artist)),
    h('div', { class: 'bar' }, progress),
    h('div', { class: 'times' }, elapsed, total),
    h('div', { class: 'energy' }, h('span', null, tr('mix.energy')), h('div', { class: 'bar' }, energyFill), energyVal),
    h('div', { class: 'transport controls' }, pauseBtn, skipBtn));
  const el = h('div', { class: 'view', dataset: { view: 'mix' } },
    h('div', { class: 'section' }, h('div', { class: 'label' }, tr('mix.section.mood')), grid, customBox),
    h('div', { class: 'start' }, startBtn),
    nowCard,
    h('div', { class: 'section card upnext' }, h('div', { class: 'label' }, tr('mix.upNext')), nextLine, nextWhy, ahead),
    h('div', { class: 'section taste', role: 'group', 'aria-label': tr('mix.taste') },
      h('div', { class: 'label' }, tr('mix.taste')),
      h('div', { class: 'feedback' }, likeBtn, dislikeBtn, banBtn),
      undoRow,
      h('label', { class: 'switch-row toggle' }, h('span', { class: 'grow' }, tr('mix.ytmLike')), ytmLike),
      ytmLikeHint, keysHint),
    h('div', { class: 'section' }, h('div', { class: 'label' }, tr('mix.decks')), deckRow),
    h('div', { class: 'section' },
      h('div', { class: 'label-row' }, h('div', { class: 'label' }, tr('mix.intensity')), intensityVal),
      intensity,
      h('div', { class: 'ends' }, h('span', null, tr('mix.endChill')), h('span', null, tr('mix.endPeak')))),
    saveSet.el,
    aiMore,
  );

  let lastRunning = false;
  let lastPaused = false;

  function update(s) {
    const running = Boolean(s.running);
    lastRunning = running;
    lastPaused = Boolean(s.paused);
    const selected = running ? s.mood?.id : s.settings?.mood;
    for (const [id, tile] of tiles) setAttr(tile, 'aria-pressed', id === selected ? 'true' : 'false');
    if (selected === 'custom' && customBox.hidden) customBox.hidden = false;
    if (!isFocused(customInput) && !customInput.value && s.settings?.text) customInput.value = s.settings.text;

    setText(startBtn, s.starting && !running ? t('mix.starting') : running ? t('mix.stop') : t('mix.start'));
    setClass(startBtn, 'primary', !running);
    // Start is the hero action; once a mix runs, Stop is a normal secondary button.
    setClass(startBtn, 'big', !running);
    setClass(startBtn, 'stop', running);
    setClass(nowCard, 'accent', running);
    setClass(nowCard, 'idle', !running);
    setProp(startBtn, 'disabled', Boolean(s.starting && !running));
    setText(pauseBtn, lastPaused ? t('mix.resume') : t('mix.pause'));
    setProp(pauseBtn, 'disabled', !running);
    const hasTrack = running && Boolean(s.track);
    setProp(skipBtn, 'disabled', !hasTrack);
    setProp(likeBtn, 'disabled', !hasTrack);
    setProp(dislikeBtn, 'disabled', !hasTrack);
    setProp(banBtn, 'disabled', !hasTrack);
    const tv = s.taste || {};
    const lb = tv.lastBanned;
    undoRow.hidden = !lb;
    setText(undoText, lb ? t('mix.undoText', { title: lb.title }) : '');
    setProp(ytmLike, 'checked', Boolean(tv.likeOnYtm));
    // Turning it off always works; turning it on needs a signed-in YouTube Music.
    setProp(ytmLike, 'disabled', !s.signedIn && !tv.likeOnYtm);
    setText(ytmLikeHint, !s.signedIn ? t('mix.ytmSignIn') : tv.likeOnYtm ? t('mix.ytmOn') : t('mix.ytmOff'));
    setText(likeBtn, s.liked ? t('mix.liked') : t('mix.like'));
    setAttr(likeBtn, 'aria-pressed', s.liked ? 'true' : 'false');
    setClass(likeBtn, 'on', Boolean(s.liked));

    const tk = s.track;
    setClass(onAir, 'live', running && Boolean(tk) && !lastPaused);
    if (tk) {
      setText(title, tk.title || t('mix.unknownTitle'));
      setText(artist, tk.artist || '');
      if (tk.artwork && art.getAttribute('src') !== tk.artwork) art.setAttribute('src', tk.artwork);
      const dur = Number(tk.duration) || 0;
      const pos = Math.min(dur || Infinity, Number(tk.position) || 0);
      progress.style.setProperty('width', dur > 0 ? `${(pos / dur) * 100}%` : '0%');
      setText(elapsed, clock(pos));
      setText(total, clock(dur));
    } else {
      setText(title, running ? t('mix.firstTrack') : t('mix.nothing'));
      setText(artist, running ? localizeStatus(s.status || '') : t('mix.pickMood'));
      if (art.getAttribute('src')) art.removeAttribute('src');
      progress.style.setProperty('width', '0%');
      setText(elapsed, '0:00');
      setText(total, '0:00');
    }
    const energy = Number.isFinite(s.energy) ? s.energy : 0;
    energyFill.style.setProperty('width', `${Math.round(energy * 100)}%`);
    setText(energyVal, running ? pctText(energy) : '');

    const nextTrack = s.upcoming?.[0];
    setText(nextLine, running ? transitionLine(s.transition, nextTrack, { running }) : t('mix.startToSee'));
    setClass(nextLine, 'empty', !running);
    setText(nextWhy, running && nextTrack ? [nextTrack.artist, bpmText(nextTrack.bpm), keyText(nextTrack.key)].filter(Boolean).join(' · ') : '');
    const av = aheadText(running ? s.ahead : null);
    ahead.hidden = !av.text;
    setText(aheadLabel, av.text);
    setClass(ahead, 'busy', av.busy);
    aheadBar.hidden = av.fraction === null;
    const pct = av.fraction === null ? 0 : Math.round(av.fraction * 100);
    aheadFill.style.setProperty('width', `${pct}%`);
    setAttr(aheadBar, 'aria-valuenow', String(pct));

    for (const d of ['A', 'B']) {
      const ds = s.decks?.[d] || {};
      const c = deckCards[d];
      const role = ds.analysing ? t('mix.role.analysing') : ds.live ? t('mix.role.live') : ds.next ? t('mix.role.next') : t('mix.role.idle');
      setText(c.role, t('mix.deckRole', { deck: d, role }));
      setAttr(c.card, 'data-state', ds.analysing ? 'analysing' : ds.live ? 'live' : ds.next ? 'next' : 'idle');
      setText(c.name, ds.title || '—');
      setText(c.detail, ds.analysing ? pctText(ds.progress || 0)
        : [bpmText(ds.bpm, ds.estimated), keyText(ds.key), ds.title ? tempoPct(ds.rate) : ''].filter(Boolean).join(' · '));
    }

    aiSection.update(s);
    setText(aiState, aiSummary(s.ai));
    saveSet.update(s);

    const iv = Number.isFinite(s.intensity) ? s.intensity : s.settings?.intensity ?? 0.5;
    if (!isFocused(intensity)) {
      const v = String(Math.round(iv * 100));
      if (intensity.value !== v) intensity.value = v;
      syncRange(intensity);
      setText(intensityVal, intensityLabel(iv));
    }
  }

  /** After a language switch: texts that are not tr() markers (mood tiles, select options). */
  function relocalize() {
    renderTiles();
    aiSection.relocalize?.();
    saveSet.relocalize?.();
  }

  return {
    el, update, relocalize, tiles, startBtn, pauseBtn, skipBtn, likeBtn, dislikeBtn, banBtn, undoBtn, undoRow, ytmLike, ytmLikeHint, intensity, customInput,
    ahead, aheadLabel, aheadBar, aheadFill, ai: aiSection, aiMore, saveSet,
  };
}
