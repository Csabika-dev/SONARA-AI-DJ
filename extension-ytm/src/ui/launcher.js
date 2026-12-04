// Floating launcher: a 52 px round gradient button with a waveform glyph, bottom-right, 96 px above the bottom so it
// clears YouTube Music's player bar. A pulsing ring shows while SONARA is mixing.

import { setAttr, setClass } from './h.js';
import { t, tr } from '../i18n/index.js';

/** Waveform glyph (five rounded bars), built with createElementNS. */
export function waveGlyph(b) {
  const bars = [[3, 9, 6], [8, 5, 14], [13, 2, 20], [18, 6, 12], [23, 9, 6]];
  return b.svg('svg', { viewBox: '0 0 26 24', 'aria-hidden': 'true', focusable: 'false' },
    ...bars.map(([x, y, hgt]) => b.svg('rect', { x, y, width: 2.6, height: hgt, rx: 1.3, fill: 'currentColor' })));
}

export function createLauncher(b, { onClick }) {
  const el = b.h('button', {
    class: 'launcher', type: 'button', title: tr('launcher.title'), 'aria-label': t('launcher.open'), 'aria-expanded': 'false',
    onClick: (e) => { e.preventDefault(); onClick?.(); },
  }, waveGlyph(b));

  function update({ running = false, open = false } = {}) {
    setClass(el, 'mixing', running);
    setClass(el, 'open', open);
    setAttr(el, 'aria-expanded', open ? 'true' : 'false');
    setAttr(el, 'aria-label', t(open ? 'launcher.close' : running ? 'launcher.openMixing' : 'launcher.open'));
  }
  return { el, update };
}
