// Music tab: where SONARA takes its music from (mood search, one of your playlists, Liked songs, a pasted playlist
// link, artists you like), "Stick to the source" vs "Source + similar", the source summary, what SONARA learned
// (with the "Never play" list and "Play again") and resetting taste.

import { setText, setAttr, setClass, setProp, clear } from './h.js';
import { sourceSummary, learnedText } from './format.js';
import { cleanArtists, sourceFromLink, MAX_ARTISTS } from '../app/settings.js';

export function createMusicTab(b, { dispatch, parseSourceUrl, isFocused = () => false }) {
  const { h } = b;
  let source = { kind: 'mood', mode: 'similar', artists: [] };
  let library = { items: [], loading: false, error: null, loaded: false };
  let signedIn = false;
  let artists = [];
  let resetArmed = 0;

  const send = (next) => dispatch('setSource', { source: { ...source, ...next } });

  // --- Mood search
  const moodCard = card('mood', 'Mood search', 'SONARA searches YouTube Music for songs that fit the mood you pick.', null,
    () => send({ kind: 'mood' }));

  // --- My playlist
  const select = h('select', {
    class: 'input', 'aria-label': 'Your playlist',
    onChange: () => {
      const id = select.value;
      if (!id) return;
      const item = library.items.find((p) => p.id === id);
      send({ kind: 'playlist', playlistId: id, playlistTitle: item?.title || null });
    },
  });
  const libHint = h('div', { class: 'hint' }, '');
  const libReload = h('button', { class: 'btn', type: 'button', onClick: () => dispatch('loadLibrary', { force: true }) }, 'Refresh list');
  const playlistCard = card('playlist', 'My playlist', 'Mix from one of your own playlists.',
    h('div', null, h('div', { class: 'row' }, h('div', { class: 'grow' }, select), libReload), libHint),
    () => {
      if (source.playlistId && select.value === source.playlistId) send({ kind: 'playlist' });
      else if (!library.loaded && !library.loading) dispatch('loadLibrary', {});
    });

  // --- Liked songs
  const likedHint = h('div', { class: 'hint' }, '');
  const likedCard = card('liked', 'Liked songs', 'Mix from the songs you liked on YouTube Music.', likedHint, () => {
    if (signedIn) send({ kind: 'liked' });
  });

  // --- Paste a link
  const linkInput = h('input', {
    class: 'input grow', type: 'url', placeholder: 'https://music.youtube.com/playlist?list=…', 'aria-label': 'Playlist link',
    onKeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); useLink(); } },
    onInput: () => { setText(linkHint, ''); setClass(linkHint, 'error', false); },
  });
  const linkHint = h('div', { class: 'hint' }, '');
  const linkCard = card('link', 'Paste playlist link', 'Any public playlist or album link from YouTube Music or YouTube.',
    h('div', null, h('div', { class: 'row' }, linkInput, h('button', { class: 'btn', type: 'button', onClick: () => useLink() }, 'Use')), linkHint),
    () => { if (source.playlistId && source.link) send({ kind: 'link' }); else linkInput.focus?.(); });

  function useLink() {
    const res = sourceFromLink(linkInput.value, parseSourceUrl, source);
    if (res.error) {
      setText(linkHint, res.error);
      setClass(linkHint, 'error', true);
      return;
    }
    setClass(linkHint, 'error', false);
    setText(linkHint, res.source.kind === 'liked' ? 'That is your Liked songs: using them.' : 'Playlist found. Loading it…');
    dispatch('setSource', { source: res.source });
  }

  // --- Artists
  const artistInput = h('input', {
    class: 'input grow', type: 'text', placeholder: 'Add an artist and press Enter', 'aria-label': 'Add an artist', maxlength: '80',
    onKeydown: (e) => {
      if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addArtist(); }
      else if (e.key === 'Backspace' && !artistInput.value && artists.length) removeArtist(artists[artists.length - 1]);
    },
  });
  const chips = h('div', { class: 'chips', 'aria-label': 'Artists' });
  const artistHint = h('div', { class: 'hint' }, '');
  const artistsCard = card('artists', 'Artists I like', 'Songs by these artists (and, with "similar", songs like theirs).',
    h('div', null, h('div', { class: 'row' }, artistInput, h('button', { class: 'btn', type: 'button', onClick: () => addArtist() }, 'Add')), chips, artistHint),
    () => { if (artists.length) send({ kind: 'artists', artists }); else artistInput.focus?.(); });

  function addArtist() {
    const name = artistInput.value.trim();
    if (!name) return;
    if (artists.length >= MAX_ARTISTS) { setText(artistHint, `Up to ${MAX_ARTISTS} artists.`); return; }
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
        h('button', { type: 'button', 'aria-label': `Remove ${a}`, onClick: () => removeArtist(a) }, '×')));
    }
    setText(artistHint, artists.length ? '' : 'No artists yet.');
  }

  // --- Mode
  const stickBtn = h('button', { class: 'btn', type: 'button', 'aria-pressed': 'false', onClick: () => send({ mode: 'stick' }) }, 'Stick to the source');
  const similarBtn = h('button', { class: 'btn', type: 'button', 'aria-pressed': 'false', onClick: () => send({ mode: 'similar' }) }, 'Source + similar');
  const modeHint = h('div', { class: 'hint' }, '');

  const summary = h('div', { class: 'card' }, '');
  const resetBtn = h('button', {
    class: 'btn', type: 'button',
    onClick: () => {
      const now = Date.now();
      if (now - resetArmed < 5000) {
        resetArmed = 0;
        setText(resetBtn, 'Reset what SONARA learned');
        dispatch('resetTaste', {});
      } else {
        resetArmed = now;
        setText(resetBtn, 'Click again to forget your likes and skips');
      }
    },
  }, 'Reset what SONARA learned');

  const learnedLine = h('div', { class: 'muted' }, '');
  const bannedHint = h('div', { class: 'hint' }, 'Tracks you marked "Never play" show up here.');
  const bannedBox = h('div', { class: 'banned', role: 'list', 'aria-label': 'Never play list' });
  let bannedKey = '';
  function renderBanned(list) {
    clear(bannedBox);
    for (const b of list) {
      bannedBox.appendChild(h('div', { class: 'row banned-item', role: 'listitem' },
        h('div', { class: 'grow' }, h('div', { class: 't' }, b.title), b.artist ? h('div', { class: 'muted' }, b.artist) : null),
        h('button', { class: 'btn', type: 'button', 'aria-label': `Play "${b.title}" again`, onClick: () => dispatch('unban', { id: b.id }) }, 'Play again')));
    }
    setText(bannedHint, list.length ? 'These never play. "Play again" takes a track off the list.' : 'Tracks you marked "Never play" show up here.');
  }

  const cards = { mood: moodCard, playlist: playlistCard, liked: likedCard, link: linkCard, artists: artistsCard };
  const el = h('div', { class: 'view', dataset: { view: 'music' }, hidden: true },
    h('div', { class: 'section' }, h('div', { class: 'label' }, 'Play music from'),
      h('div', { class: 'sources', role: 'radiogroup', 'aria-label': 'Music source' }, Object.values(cards).map((c) => c.el))),
    h('div', { class: 'section' }, h('div', { class: 'label' }, 'How closely'), h('div', { class: 'seg' }, stickBtn, similarBtn), modeHint),
    h('div', { class: 'section' }, h('div', { class: 'label' }, 'Your source'), summary),
    h('div', { class: 'section' }, h('div', { class: 'label' }, 'What SONARA learned'),
      learnedLine,
      h('div', { class: 'hint' }, 'Likes, dislikes and skips shape what plays next. Resetting forgets them.'), resetBtn),
    h('div', { class: 'section' }, h('div', { class: 'label' }, 'Never play'), bannedHint, bannedBox),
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
    select.appendChild(h('option', { value: '' }, library.loading ? 'Loading your playlists…' : 'Choose a playlist'));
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
    const key = JSON.stringify([nextLib.items.map((p) => p.id), nextLib.loading, source.playlistId]);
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
    setText(libHint, !signedIn ? 'Sign in to YouTube Music to use your playlists.'
      : library.error ? library.error
        : library.loaded && !library.items.length ? 'No playlists found in your library.' : '');
    setClass(libHint, 'error', Boolean(signedIn && library.error));
    setText(likedHint, signedIn ? '' : 'Sign in to YouTube Music to use your Liked songs.');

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
    setText(modeHint, moodKind ? 'Mood search always finds new songs for the mood.'
      : source.mode === 'stick' ? 'Only songs from your source.' : 'Mostly your source, plus up to 40 % songs like them.');
    setText(summary, sourceSummary(s.source));

    const tv = s.taste || {};
    setText(learnedLine, learnedText(tv.counts));
    const banned = Array.isArray(tv.banned) ? tv.banned : [];
    const bk = JSON.stringify(banned.map((b) => [b.id, b.title, b.artist]));
    if (bk !== bannedKey) { bannedKey = bk; renderBanned(banned); }
  }

  return { el, update, cards, select, linkInput, linkHint, artistInput, chips, stickBtn, similarBtn, resetBtn, summary, bannedBox, learnedLine };
}
