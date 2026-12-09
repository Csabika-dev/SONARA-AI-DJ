// "Radio from a song" on the Start view: search YouTube Music for a seed song and start YouTube Music's radio for it
// (radio.search / radio.start / radio.stop through the controller, like a phone). SONARA still orders and mixes the
// tracks; no AI plan is made. With "Your music" as the source it switches to YouTube Music first (only while stopped).

import { h, run, setText } from './dom.js';
import { L, t } from '../i18n/index.js';

export const RADIO_RESULTS = 8;

/** "Title · Artist" (or whichever part is known) for a seed or a search result. */
export function radioLabel(song) {
  if (!song || typeof song !== 'object') return '';
  const title = typeof song.title === 'string' ? song.title.trim() : '';
  const artist = typeof song.artist === 'string' ? song.artist.trim() : '';
  return [title, artist].filter(Boolean).join(' · ') || (typeof song.id === 'string' ? song.id : '');
}

/**
 * createRadioPanel({ controller, getSource, setSource })
 *  - getSource() -> 'local'|'youtube'|'youtube-capture'; setSource(id) -> Promise<boolean> (refused while running)
 * -> { el, update(state) }
 */
export function createRadioPanel({ controller, getSource = () => 'youtube', setSource = async () => false }) {
  let busy = false;
  let lastState = null;

  const input = h('input#radio-query.text-input.radio-input', {
    type: 'search', maxlength: '200', autocomplete: 'off', placeholder: L('radio.placeholder'),
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); search(); } },
  });
  const searchBtn = h('button.btn-secondary.btn-sm.radio-search-btn', { type: 'button', onclick: () => search() }, L('radio.search'));
  const results = h('ul.radio-results', { 'aria-label': L('radio.resultsLabel') });
  const empty = h('p.hint', { hidden: true }, L('radio.noResults'));
  const onAirText = h('span.radio-onair-text');
  const stopBtn = h('button.btn-ghost.btn-sm.radio-stop-btn', { type: 'button', onclick: () => stop() }, L('radio.stop'));
  const onAir = h('div.radio-onair', { hidden: true, role: 'status' }, onAirText, stopBtn);

  const el = h('section.radio-panel', { 'aria-labelledby': 'radio-title' },
    h('h2#radio-title.radio-title', {}, L('radio.title')),
    h('p.hint', {}, L('radio.hint')),
    onAir,
    h('div.radio-search', {}, h('label.visually-hidden', { for: 'radio-query' }, L('radio.searchA11y')), input, searchBtn),
    empty,
    results);

  async function search() {
    const q = input.value.trim();
    if (!q || busy) return;
    busy = true;
    searchBtn.disabled = true;
    try {
      const out = await run(controller, 'radio.search', { q, limit: RADIO_RESULTS });
      if (out.ok) renderResults(Array.isArray(out.result?.results) ? out.result.results : []);
    } finally {
      busy = false;
      searchBtn.disabled = false;
    }
  }

  function renderResults(list) {
    results.replaceChildren(...list.map((song) => h('li', {},
      h('button.radio-result', {
        type: 'button', 'aria-label': t('radio.startA11y', { title: radioLabel(song) }), onclick: () => start(song),
      },
      h('span.radio-result-title', {}, song.title || song.id),
      song.artist ? h('span.radio-result-artist', {}, song.artist) : null,
      h('span.radio-result-action', {}, L('radio.play'))))));
    empty.hidden = list.length > 0;
  }

  async function start(song) {
    if (busy) return;
    busy = true;
    try {
      // Radio needs YouTube Music: switch from "Your music" first (allowed only while stopped; setSource says why not).
      if (getSource() === 'local' && !lastState?.running && !(await setSource('youtube'))) return;
      const out = await run(controller, 'radio.start', { id: song.id, title: song.title || '', artist: song.artist || '' });
      if (out.ok) { results.replaceChildren(); input.value = ''; empty.hidden = true; }
    } finally { busy = false; }
  }

  async function stop() {
    stopBtn.disabled = true;
    try { await run(controller, 'radio.stop', {}); } finally { stopBtn.disabled = false; }
  }

  function update(state) {
    lastState = state;
    const seed = state?.running ? state.radio : null;
    if (onAir.hidden !== !seed) onAir.hidden = !seed;
    if (seed) setText(onAirText, t('radio.on', { title: radioLabel(seed) }));
  }

  return { el, update };
}
