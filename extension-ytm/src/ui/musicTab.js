// Music tab: where SONARA takes its music from (mood search, one of your playlists, Liked songs, a pasted playlist
// link, artists you like), "Stick to the source" vs "Source + similar", the source summary, what SONARA learned
// (with the "Never play" list and "Play again") and resetting taste.

import { setText, setAttr, setClass, setProp, clear } from './h.js';
import { sourceSummary, learnedText } from './format.js';
import { cleanArtists, sourceFromLink, MAX_ARTISTS } from '../app/settings.js';
import { t, tr, getLang } from '../i18n/index.js';

export function createMusicTab(b, { dispatch, parseSourceUrl, isFocused = () => false }) {
  const { h } = b;
  let source = { kind: 'mood', mode: 'similar', artists: [] };
  let library = { items: [], loading: false, error: null, loaded: false };
  let signedIn = false;
  let artists = [];
  let resetArmed = 0;

  const send = (next) => dispatch('setSource', { source: { ...source, ...next } });

  // --- Mood search
  const moodCard = card('mood', tr('music.mood.name'), tr('music.mood.desc'), null,
    () => send({ kind: 'mood' }));

  // --- My playlist
  const select = h('select', {
    class: 'input', 'aria-label': tr('music.playlist.aria'),
    onChange: () => {
      const id = select.value;
      if (!id) return;
      const item = library.items.find((p) => p.id === id);
      send({ kind: 'playlist', playlistId: id, playlistTitle: item?.title || null });
    },
  });
  const libHint = h('div', { class: 'hint' }, '');
  const libReload = h('button', { class: 'btn', type: 'button', onClick: () => dispatch('loadLibrary', { force: true }) }, tr('music.playlist.refresh'));
  const playlistCard = card('playlist', tr('music.playlist.name'), tr('music.playlist.desc'),
    h('div', null, h('div', { class: 'row' }, h('div', { class: 'grow' }, select), libReload), libHint),
    () => {
      if (source.playlistId && select.value === source.playlistId) send({ kind: 'playlist' });
      else if (!library.loaded && !library.loading) dispatch('loadLibrary', {});
    });

  // --- Liked songs
  const likedHint = h('div', { class: 'hint' }, '');
  const likedCard = card('liked', tr('music.liked.name'), tr('music.liked.desc'), likedHint, () => {
    if (signedIn) send({ kind: 'liked' });
  });

  // --- Paste a link
  const linkInput = h('input', {
    class: 'input grow', type: 'url', placeholder: 'https://music.youtube.com/playlist?list=…', 'aria-label': tr('music.link.aria'),
    onKeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); useLink(); } },
    onInput: () => { setText(linkHint, ''); setClass(linkHint, 'error', false); },
  });
  const linkHint = h('div', { class: 'hint' }, '');
  const linkCard = card('link', tr('music.link.name'), tr('music.link.desc'),
    h('div', null, h('div', { class: 'row' }, linkInput, h('button', { class: 'btn', type: 'button', onClick: () => useLink() }, tr('music.link.use'))), linkHint),
    () => { if (source.playlistId && source.link) send({ kind: 'link' }); else linkInput.focus?.(); });

  function useLink() {
    const res = sourceFromLink(linkInput.value, parseSourceUrl, source);
    if (res.error) {
      setText(linkHint, res.error);
      setClass(linkHint, 'error', true);
      return;
    }
    setClass(linkHint, 'error', false);
    setText(linkHint, res.source.kind === 'liked' ? t('music.link.liked') : t('music.link.found'));
    dispatch('setSource', { source: res.source });
  }

  // --- Artists
  const artistInput = h('input', {
    class: 'input grow', type: 'text', placeholder: tr('music.artists.placeholder'), 'aria-label': tr('music.artists.aria'), maxlength: '80',
    onKeydown: (e) => {
      if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addArtist(); }
      else if (e.key === 'Backspace' && !artistInput.value && artists.length) removeArtist(artists[artists.length - 1]);
    },
  });
  const chips = h('div', { class: 'chips', 'aria-label': tr('music.artists.chipsAria') });
  const artistHint = h('div', { class: 'hint' }, '');
  const artistsCard = card('artists', tr('music.artists.name'), tr('music.artists.desc'),
    h('div', null, h('div', { class: 'row' }, artistInput, h('button', { class: 'btn', type: 'button', onClick: () => addArtist() }, tr('music.artists.add'))), chips, artistHint),
    () => { if (artists.length) send({ kind: 'artists', artists }); else artistInput.focus?.(); });

  function addArtist() {
    const name = artistInput.value.trim();
    if (!name) return;
    if (artists.length >= MAX_ARTISTS) { setText(artistHint, t('music.artists.max', { max: MAX_ARTISTS })); return; }
    artists = cleanArtists([...artists, name]);
    artistInput.value = '';
    renderChips();
    send({ kind: 'artists', artists });
  }
  function removeArtist(name) {
    artists = artists.filter((a) => a !== name);
    renderChips();
    send(artists.length ? { kind: 'artists', artists } : { kind: source.kind === 'artists' ? 'mood' : source.kind, artists });
  }
  function renderChips() {
    clear(chips);
    for (const a of artists) {
      chips.appendChild(h('span', { class: 'chip' }, a,
        h('button', { type: 'button', 'aria-label': t('music.artists.remove', { name: a }), onClick: () => removeArtist(a) }, '×')));
    }
    setText(artistHint, artists.length ? '' : t('music.artists.none'));
  }

  // --- Mode
  const stickBtn = h('button', { class: 'seg', type: 'button', 'aria-pressed': 'false', onClick: () => send({ mode: 'stick' }) }, tr('music.stick'));
  const similarBtn = h('button', { class: 'seg', type: 'button', 'aria-pressed': 'false', onClick: () => send({ mode: 'similar' }) }, tr('music.similar'));
  const modeHint = h('div', { class: 'hint' }, '');

  const summary = h('div', { class: 'card summary' }, '');
  const resetBtn = h('button', {
    class: 'btn sm danger', type: 'button',
    onClick: () => {
      const now = Date.now();
      if (now - resetArmed < 5000) {
        resetArmed = 0;
        setText(resetBtn, t('music.reset'));
        dispatch('resetTaste', {});
      } else {
        resetArmed = now;
        setText(resetBtn, t('music.resetConfirm'));
      }
    },
  }, t('music.reset'));

  const learnedLine = h('div', { class: 'learned' }, '');
  const bannedHint = h('div', { class: 'hint' }, t('music.neverEmpty'));
  const bannedBox = h('div', { class: 'banned', role: 'list', 'aria-label': tr('music.neverAria') });
  let bannedKey = '';
  function renderBanned(list) {
    clear(bannedBox);
    for (const item of list) {
      bannedBox.appendChild(h('div', { class: 'row banned-item', role: 'listitem' },
        h('div', { class: 'grow' }, h('div', { class: 't' }, item.title), item.artist ? h('div', { class: 'muted' }, item.artist) : null),
        h('button', { class: 'btn sm', type: 'button', 'aria-label': t('music.playAgainAria', { title: item.title }), onClick: () => dispatch('unban', { id: item.id }) }, t('music.playAgain'))));
    }
    setText(bannedHint, list.length ? t('music.neverHint') : t('music.neverEmpty'));
  }

  const cards = { mood: moodCard, playlist: playlistCard, liked: likedCard, link: linkCard, artists: artistsCard };
  const el = h('div', { class: 'view', dataset: { view: 'music' }, hidden: true },
    h('div', { class: 'section' }, h('div', { class: 'label' }, tr('music.playFrom')),
      h('div', { class: 'sources', role: 'radiogroup', 'aria-label': tr('music.sourceAria') }, Object.values(cards).map((c) => c.el))),
    h('div', { class: 'section' }, h('div', { class: 'label' }, tr('music.how')), h('div', { class: 'segmented', role: 'group', 'aria-label': tr('music.how') }, stickBtn, similarBtn), modeHint),
    h('div', { class: 'section' }, h('div', { class: 'label' }, tr('music.yourSource')), summary),
    h('div', { class: 'section' }, h('div', { class: 'label' }, tr('music.learned')),
      learnedLine,
      h('div', { class: 'hint' }, tr('music.learnedHint')), resetBtn),
    h('div', { class: 'section' }, h('div', { class: 'label' }, tr('music.never')), bannedHint, bannedBox),
  );

  function card(kind, name, desc, extra, onPick) {
    const radio = h('input', { type: 'radio', name: 'sonara-source', 'aria-label': name, onChange: () => onPick() });
    const cardEl = h('div', { class: 'source', dataset: { kind } },
      h('label', { class: 'row' }, radio, h('div', { class: 'grow' }, h('div', { class: 'name' }, name), h('div', { class: 'desc' }, desc))),
      extra ? h('div', { class: 'extra' }, extra) : null);
    return { el: cardEl, radio };
  }

  function renderLibrary() {
    const keep = source.playlistId;
    clear(select);
    select.appendChild(h('option', { value: '' }, library.loading ? t('music.playlist.loading') : t('music.playlist.choose')));
    for (const p of library.items) {
      select.appendChild(h('option', { value: p.id }, p.count ? `${p.title} (${p.count})` : p.title));
    }
    if (keep && library.items.some((p) => p.id === keep)) select.value = keep;
    else select.value = '';
  }

  let libKey = '';
  function update(s) {
    source = { ...source, ...(s.settings?.source || {}) };
    signedIn = Boolean(s.signedIn);
    const lib = s.library || {};
    const nextLib = { items: Array.isArray(lib.items) ? lib.items : [], loading: Boolean(lib.loading), error: lib.error || null, loaded: Boolean(lib.loaded) };
    const key = JSON.stringify([nextLib.items.map((p) => p.id), nextLib.loading, source.playlistId, getLang()]);
    library = nextLib;
    if (key !== libKey) { libKey = key; renderLibrary(); }

    for (const [kind, c] of Object.entries(cards)) {
      const on = source.kind === kind;
      setClass(c.el, 'selected', on);
      setProp(c.radio, 'checked', on);
      setAttr(c.radio, 'aria-checked', on ? 'true' : 'false');
    }
    setProp(select, 'disabled', !signedIn || library.loading);
    setProp(libReload, 'disabled', !signedIn || library.loading);
    setProp(playlistCard.radio, 'disabled', !signedIn);
    setProp(likedCard.radio, 'disabled', !signedIn);
    setText(libHint, !signedIn ? t('music.playlist.signIn')
      : library.error ? library.error
        : library.loaded && !library.items.length ? t('music.playlist.none') : '');
    setClass(libHint, 'error', Boolean(signedIn && library.error));
    setText(likedHint, signedIn ? '' : t('music.liked.signIn'));

    if (!isFocused(linkInput) && !linkInput.value && source.link) linkInput.value = source.link;
    const nextArtists = cleanArtists(source.artists);
    if (JSON.stringify(nextArtists) !== JSON.stringify(artists)) { artists = nextArtists; renderChips(); }

    const moodKind = source.kind === 'mood';
    setAttr(stickBtn, 'aria-pressed', source.mode === 'stick' ? 'true' : 'false');
    setAttr(similarBtn, 'aria-pressed', source.mode === 'similar' ? 'true' : 'false');
    setClass(stickBtn, 'on', source.mode === 'stick' && !moodKind);
    setClass(similarBtn, 'on', source.mode === 'similar' && !moodKind);
    setProp(stickBtn, 'disabled', moodKind);
    setProp(similarBtn, 'disabled', moodKind);
    setText(modeHint, moodKind ? t('music.modeMood')
      : source.mode === 'stick' ? t('music.modeStick') : t('music.modeSimilar'));
    setText(summary, sourceSummary(s.source));

    const tv = s.taste || {};
    setText(learnedLine, learnedText(tv.counts));
    const banned = Array.isArray(tv.banned) ? tv.banned : [];
    const bk = JSON.stringify([banned.map((x) => [x.id, x.title, x.artist]), getLang()]);
    if (bk !== bannedKey) { bannedKey = bk; renderBanned(banned); }
  }

  /** After a language switch: texts built outside tr() (chips, reset button). Lists re-render on the next update. */
  function relocalize() {
    renderChips();
    resetArmed = 0;
    setText(resetBtn, t('music.reset'));
  }

  return { el, update, relocalize, cards, select, linkInput, linkHint, artistInput, chips, stickBtn, similarBtn, resetBtn, summary, bannedBox, learnedLine };
}
