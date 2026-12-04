// Mix tab: mood grid (+ "Describe a vibe"), Start/Stop, now playing, the next transition in plain words with a
// countdown and the "Listening ahead" progress, Pause / Skip, taste (Like / Dislike / Never play, Undo, the opt-in
// "Also like it on YouTube Music"), both decks, the intensity slider, "Save this set" and the collapsible AI planner.

import { MOODS } from '../../../src/engine/moods.js';
import { setText, setAttr, setClass, setProp } from './h.js';
import { clock, bpmText, keyText, tempoPct, transitionLine, intensityLabel, moodTint, pctText, aheadText } from './format.js';
import { createAiSection, aiSummary } from './aiSection.js';
import { createSaveSetSection } from './saveSet.js';

/** `request(cmd, args)` resolves the command's result (Save set needs it); `dispatch` fires and forgets. */
export function createMixTab(b, { dispatch, isFocused = () => false, request = null, clipboard = null }) {
  const { h } = b;
  const tiles = new Map();

  const customInput = h('input', {
    class: 'input grow', type: 'text', placeholder: 'e.g. start mellow, build into melodic techno', maxlength: '300',
    'aria-label': 'Describe a vibe',
    onKeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); useCustom(); } },
  });
  const customBox = h('div', { class: 'custom', hidden: true },
    h('div', { class: 'row' }, customInput, h('button', { class: 'btn', type: 'button', onClick: () => useCustom() }, 'Use this vibe')));

  function useCustom() {
    const text = customInput.value.trim();
    if (!text) { customInput.focus?.(); return; }
    dispatch('setMood', { mood: 'custom', text });
  }

  const grid = h('div', { class: 'moods', role: 'group', 'aria-label': 'Moods' }, MOODS.map((m) => {
    const tint = moodTint(m.color);
    const tile = h('button', {
      class: 'mood', type: 'button', title: m.description, 'aria-pressed': 'false', dataset: { mood: m.id },
      style: { background: `linear-gradient(160deg, ${tint.edge}, ${tint.bg} 70%)` },
      onClick: () => {
        if (m.id === 'custom') {
          customBox.hidden = false;
          customInput.focus?.();
          return;
        }
        customBox.hidden = true;
        dispatch('setMood', { mood: m.id });
      },
    }, m.id === 'custom' ? 'Describe a vibe' : m.label);
    tiles.set(m.id, tile);
    return tile;
  }));

  const startBtn = h('button', { class: 'btn primary big', type: 'button', onClick: () => dispatch(lastRunning ? 'stop' : 'start', {}) }, 'Start mix');
  const pauseBtn = h('button', { class: 'btn', type: 'button', disabled: true, onClick: () => dispatch(lastPaused ? 'resume' : 'pause', {}) }, 'Pause');
  const skipBtn = h('button', { class: 'btn', type: 'button', disabled: true, title: 'Skip (N, or Alt+Shift+N)', onClick: () => dispatch('skip', {}) }, 'Skip');
  const likeBtn = h('button', { class: 'btn', type: 'button', disabled: true, title: 'More like this (L, or Alt+Shift+L)', 'aria-pressed': 'false', onClick: () => dispatch('like', {}) }, 'Like');
  const dislikeBtn = h('button', { class: 'btn', type: 'button', disabled: true, title: 'Not this one: skips it and plays less like it (D)', onClick: () => dispatch('dislike', {}) }, 'Dislike');
  const banBtn = h('button', { class: 'btn', type: 'button', disabled: true, title: 'Never play this track again: skips it now (X)', onClick: () => dispatch('ban', {}) }, 'Never play');
  const undoText = h('span', { class: 'grow muted' }, '');
  const undoBtn = h('button', { class: 'btn', type: 'button', onClick: () => dispatch('unban', {}) }, 'Undo');
  const undoRow = h('div', { class: 'row undo', hidden: true }, undoText, undoBtn);
  const ytmLike = h('input', {
    type: 'checkbox', 'aria-label': 'Also like it on YouTube Music',
    onChange: () => dispatch('setTasteOptions', { likeOnYtm: Boolean(ytmLike.checked) }),
  });
  const ytmLikeHint = h('div', { class: 'hint' }, '');
  const keysHint = h('div', { class: 'hint' }, 'With the panel focused: L like · D dislike · X never play · N skip.');

  const art = h('img', { class: 'art', alt: '', referrerpolicy: 'no-referrer' });
  const title = h('div', { class: 'title' }, 'Nothing playing');
  const artist = h('div', { class: 'artist' }, 'Pick a mood and press Start');
  const progress = h('i');
  const elapsed = h('span', null, '0:00');
  const total = h('span', null, '0:00');
  const energyFill = h('i');
  const energyVal = h('span', null, '');

  const deckCards = {};
  const deckRow = h('div', { class: 'deckrow' }, ['A', 'B'].map((d) => {
    const role = h('div', { class: 'label' }, `Deck ${d}`);
    const name = h('div', { class: 'cap' }, h('div', { class: 't' }, '—'));
    const detail = h('div', { class: 'muted' }, '');
    deckCards[d] = { role, name, detail };
    return h('div', { class: 'card cap' }, role, name, detail);
  }));

  const nextLine = h('div', { class: 'next' }, '');
  const nextWhy = h('div', { class: 'hint' }, '');
  const aheadLabel = h('div', { class: 'ahead-t' }, '');
  const aheadFill = h('i');
  const aheadBar = h('div', { class: 'bar', role: 'progressbar', 'aria-label': 'Listening ahead', 'aria-valuemin': '0', 'aria-valuemax': '100' }, aheadFill);
  const ahead = h('div', { class: 'ahead', hidden: true }, aheadLabel, aheadBar);

  const intensity = h('input', {
    type: 'range', min: '0', max: '100', step: '1', value: '50', 'aria-label': 'Intensity',
    onInput: () => setText(intensityVal, intensityLabel(Number(intensity.value) / 100)),
    onChange: () => dispatch('setIntensity', { value: Number(intensity.value) / 100 }),
  });
  const intensityVal = h('span', { class: 'muted' }, 'As planned');

  const aiSection = createAiSection(b, { dispatch });
  const ask = request || (async (cmd, args) => {
    try { return (await dispatch(cmd, args)) || { ok: false, error: 'No answer' }; } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  });
  const saveSet = createSaveSetSection(b, { request: ask, clipboard });
  const aiState = h('span', { class: 'muted more-state' }, '');
  const aiMore = h('details', { class: 'section more' },
    h('summary', null, h('span', { class: 'label' }, 'AI planner'), aiState),
    aiSection.el);

  const el = h('div', { class: 'view', dataset: { view: 'mix' } },
    h('div', { class: 'section' }, h('div', { class: 'label' }, 'Mood'), grid, customBox),
    h('div', { class: 'section' }, startBtn),
    h('div', { class: 'section card' },
      h('div', { class: 'now' }, art, h('div', { class: 'grow' }, title, artist)),
      h('div', { class: 'bar' }, progress),
      h('div', { class: 'times' }, elapsed, total),
      h('div', { class: 'energy' }, h('span', null, 'Energy'), h('div', { class: 'bar' }, energyFill), energyVal)),
    h('div', { class: 'section' }, h('div', { class: 'label' }, 'Up next'), nextLine, nextWhy, ahead),
    h('div', { class: 'section controls' }, pauseBtn, skipBtn),
    h('div', { class: 'section taste', role: 'group', 'aria-label': 'Your taste' },
      h('div', { class: 'label' }, 'Your taste'),
      h('div', { class: 'feedback' }, likeBtn, dislikeBtn, banBtn),
      undoRow,
      h('label', { class: 'row toggle' }, ytmLike, h('span', null, 'Also like it on YouTube Music')),
      ytmLikeHint, keysHint),
    h('div', { class: 'section' }, h('div', { class: 'label' }, 'Decks'), deckRow),
    h('div', { class: 'section' },
      h('div', { class: 'row' }, h('div', { class: 'label grow' }, 'Intensity'), intensityVal),
      intensity,
      h('div', { class: 'ends' }, h('span', null, 'Chill'), h('span', null, 'Peak'))),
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

    setText(startBtn, s.starting && !running ? 'Starting…' : running ? 'Stop' : 'Start mix');
    setClass(startBtn, 'primary', !running);
    setProp(startBtn, 'disabled', Boolean(s.starting && !running));
    setText(pauseBtn, lastPaused ? 'Resume' : 'Pause');
    setProp(pauseBtn, 'disabled', !running);
    const hasTrack = running && Boolean(s.track);
    setProp(skipBtn, 'disabled', !hasTrack);
    setProp(likeBtn, 'disabled', !hasTrack);
    setProp(dislikeBtn, 'disabled', !hasTrack);
    setProp(banBtn, 'disabled', !hasTrack);
    const tv = s.taste || {};
    const lb = tv.lastBanned;
    undoRow.hidden = !lb;
    setText(undoText, lb ? `"${lb.title}" won't play again.` : '');
    setProp(ytmLike, 'checked', Boolean(tv.likeOnYtm));
    // Turning it off always works; turning it on needs a signed-in YouTube Music.
    setProp(ytmLike, 'disabled', !s.signedIn && !tv.likeOnYtm);
    setText(ytmLikeHint, !s.signedIn ? 'Sign in to YouTube Music to like songs there too.'
      : tv.likeOnYtm ? 'Like also adds the song to your Liked music on YouTube Music.' : 'Off: likes stay in SONARA.');
    setText(likeBtn, s.liked ? 'Liked' : 'Like');
    setAttr(likeBtn, 'aria-pressed', s.liked ? 'true' : 'false');
    setClass(likeBtn, 'on', Boolean(s.liked));

    const t = s.track;
    if (t) {
      setText(title, t.title || 'Unknown title');
      setText(artist, t.artist || '');
      if (t.artwork && art.getAttribute('src') !== t.artwork) art.setAttribute('src', t.artwork);
      const dur = Number(t.duration) || 0;
      const pos = Math.min(dur || Infinity, Number(t.position) || 0);
      progress.style.setProperty('width', dur > 0 ? `${(pos / dur) * 100}%` : '0%');
      setText(elapsed, clock(pos));
      setText(total, clock(dur));
    } else {
      setText(title, running ? 'Getting the first track ready' : 'Nothing playing');
      setText(artist, running ? s.status || '' : 'Pick a mood and press Start');
      if (art.getAttribute('src')) art.removeAttribute('src');
      progress.style.setProperty('width', '0%');
      setText(elapsed, '0:00');
      setText(total, '0:00');
    }
    const energy = Number.isFinite(s.energy) ? s.energy : 0;
    energyFill.style.setProperty('width', `${Math.round(energy * 100)}%`);
    setText(energyVal, running ? pctText(energy) : '');

    const nextTrack = s.upcoming?.[0];
    setText(nextLine, running ? transitionLine(s.transition, nextTrack, { running }) : 'Start a mix to see what comes next');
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
      const role = ds.analysing ? 'Analysing ×2' : ds.live ? 'Live' : ds.next ? 'Next' : 'Idle';
      setText(c.role, `Deck ${d} · ${role}`);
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
      setText(intensityVal, intensityLabel(iv));
    }
  }

  return {
    el, update, tiles, startBtn, pauseBtn, skipBtn, likeBtn, dislikeBtn, banBtn, undoBtn, undoRow, ytmLike, ytmLikeHint, intensity, customInput,
    ahead, aheadLabel, aheadBar, aheadFill, ai: aiSection, aiMore, saveSet,
  };
}
