// Artwork tile: the real cover when there is one, otherwise generated gradient art from the title.

import { h, setText } from './dom.js';
import { gradientArt, initials } from './format.js';
import { getLanguage, t, trackText } from '../i18n/index.js';

let resolveSrc = (src) => src;

/**
 * Sets how an artwork URL from DJState becomes an <img> src. DJState holds bare server paths (/api/artwork/<id>,
 * no token, because it is broadcast to phones); the host page installs a resolver that adds its own current token.
 */
export function setArtworkResolver(fn) {
  resolveSrc = typeof fn === 'function' ? fn : (src) => src;
}

/** The <img> src for an artwork URL (null when there is none or the resolver fails). */
export function artworkSrc(artwork) {
  if (typeof artwork !== 'string' || !artwork) return null;
  try { return resolveSrc(artwork) || null; } catch { return null; }
}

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
    const key = `${getLanguage()}|${track ? `${track.title}|${track.artist}|${track.artwork}` : ''}`;
    if (key === currentKey) return;
    currentKey = key;
    el.style.background = track ? gradientArt(track.title, track.artist) : '';
    el.setAttribute('aria-label', track ? t('art.label', { title: trackText(track.title, 'title'), artist: trackText(track.artist, 'artist') }) : t('art.none'));
    setText(label, track ? initials(track.title) : '');
    el.classList.remove('has-image');
    const src = artworkSrc(track?.artwork);
    if (src && src !== failedSrc) img.src = src;
    else img.removeAttribute('src');
  }

  return { el, update };
}
