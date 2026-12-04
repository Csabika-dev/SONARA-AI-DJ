// "Tap to connect" overlay inside a deck frame, shown when the deck's AudioContext stays suspended (autoplay
// blocked). A click inside the frame is a user gesture there, which lets the context start.
// Built with createElement/textContent only (the embed page enforces Trusted Types). The deck frame cannot see the
// panel's language choice, so the text follows this browser's language (hu* → Hungarian).

import { t, detectLang } from '../i18n/index.js';

const STYLE = {
  position: 'fixed',
  inset: '0',
  zIndex: '2147483647',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '8px',
  border: '0',
  margin: '0',
  padding: '12px',
  width: '100%',
  height: '100%',
  cursor: 'pointer',
  color: '#f5f3ff',
  background: 'radial-gradient(circle at 50% 40%, rgba(124,58,237,.55), rgba(0,0,0,.92) 70%)',
  font: '600 14px/1.3 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  letterSpacing: '0.02em',
  textAlign: 'center',
};

/**
 * Show the overlay. `onTap` runs inside the click (user gesture) and may return a promise; when it resolves
 * truthy the overlay removes itself. Returns { remove(), element }.
 */
export function showConnectOverlay({ doc = document, deck = 'A', onTap, lang = detectLang(doc?.defaultView?.navigator) }) {
  const existing = doc.getElementById('sonara-connect');
  if (existing) existing.remove();
  const btn = doc.createElement('button');
  btn.id = 'sonara-connect';
  btn.type = 'button';
  Object.assign(btn.style, STYLE);
  const ring = doc.createElement('span');
  Object.assign(ring.style, {
    width: '44px', height: '44px', borderRadius: '50%', display: 'block',
    background: 'linear-gradient(135deg, #a855f7, #6d28d9)', boxShadow: '0 0 40px rgba(139, 92, 246, .55)',
  });
  const title = doc.createElement('span');
  title.textContent = t('deck.overlayTitle', { deck }, lang);
  const sub = doc.createElement('span');
  sub.textContent = t('deck.overlaySub', null, lang);
  Object.assign(sub.style, { font: '400 11px/1.3 system-ui, sans-serif', color: '#a1a1b5', maxWidth: '180px' });
  btn.append(ring, title, sub);
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    btn.remove();
  };
  btn.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      const ok = await onTap?.();
      if (ok !== false) remove();
    } catch {
      /* keep the overlay; the next tap retries */
    }
  });
  (doc.body || doc.documentElement).appendChild(btn);
  return { remove, element: btn };
}
