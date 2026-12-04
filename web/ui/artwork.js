// Artwork tile: the real cover when there is one, otherwise generated gradient art from the title.

import { h, setText } from './dom.js';
import { gradientArt, initials } from './format.js';

/** Returns { el, update(track) }. `className` sizes the tile (e.g. "art art-xl"). */
export function createArtwork(className = 'art') {
  const label = h('span.art-initials', { 'aria-hidden': 'true' });
  const img = h('img', { alt: '', decoding: 'async', loading: 'lazy', draggable: false });
  const el = h(`div.${className.split(' ').join('.')}`, { role: 'img' }, label, img);
  let currentKey = null;
  let failedSrc = null;

  img.addEventListener('load', () => el.classList.add('has-image'));
  img.addEventListener('error', () => { failedSrc = img.getAttribute('src'); el.classList.remove('has-image'); });

  function update(track) {
    const key = track ? `${track.title}|${track.artist}|${track.artwork}` : '';
    if (key === currentKey) return;
    currentKey = key;
    el.style.background = track ? gradientArt(track.title, track.artist) : '';
    el.setAttribute('aria-label', track ? `Artwork for ${track.title} by ${track.artist}` : 'No track');
    setText(label, track ? initials(track.title) : '');
    el.classList.remove('has-image');
    if (track?.artwork && track.artwork !== failedSrc) img.src = track.artwork;
    else img.removeAttribute('src');
  }

  return { el, update };
}
