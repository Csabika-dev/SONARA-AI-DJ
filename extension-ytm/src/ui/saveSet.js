// Mix tab section "Save this set": copy the played tracklist as text, or save it as a PRIVATE playlist in the
// signed-in user's YouTube Music library. Saving needs two clicks: the button opens a confirmation that shows the
// playlist name (editable) and the track count; only "Create private playlist" sends the request.

import { setText, setProp } from './h.js';

/** Confirmation sentence for the save step. Pure. */
export function confirmText({ youtube = 0, count = 0, repeats, missing } = {}) {
  const plural = (k) => `${k} track${k === 1 ? '' : 's'}`;
  const notes = [];
  if (Number.isFinite(repeats) || Number.isFinite(missing)) {
    if (repeats > 0) notes.push(`${plural(repeats)} that played again ${repeats === 1 ? 'is' : 'are'} in it once`);
    if (missing > 0) notes.push(`${plural(missing)} without a YouTube Music id left out`);
  } else if (count > youtube) {
    notes.push(`${plural(count - youtube)} of the set not added`); // older answer without the split
  }
  return `Create a private playlist with ${plural(youtube)} in your YouTube Music library?`
    + (notes.length ? ` (${notes.join('; ')}.)` : '');
}

/**
 * @param b       builder from h.js
 * @param request async (cmd, args) => result ({ ok, ... }); never throws
 * @param clipboard navigator.clipboard (or null)
 */
export function createSaveSetSection(b, { request, clipboard = null } = {}) {
  const { h } = b;
  let busy = false;
  let last = { count: 0, signedIn: false, saving: false };
  let lastState = {};
  let confirmedCount = null; // setlistInfo().count when the confirmation opened

  const copyBtn = h('button', { class: 'btn', type: 'button', disabled: true, onClick: () => copy() }, 'Copy as text');
  const saveBtn = h('button', { class: 'btn', type: 'button', disabled: true, onClick: () => askToSave() }, 'Save set to YouTube Music');
  const hint = h('div', { class: 'hint' }, 'Play a few tracks, then save the set.');

  const nameInput = h('input', { class: 'input grow', type: 'text', maxlength: '150', 'aria-label': 'Playlist name' });
  const question = h('div', { class: 'hint' }, '');
  const createBtn = h('button', { class: 'btn primary', type: 'button', onClick: () => save() }, 'Create private playlist');
  const cancelBtn = h('button', { class: 'btn', type: 'button', onClick: () => { confirmBox.hidden = true; } }, 'Cancel');
  const confirmBox = h('div', { class: 'card', hidden: true, role: 'group', 'aria-label': 'Confirm saving the set' },
    h('div', { class: 'label' }, 'Playlist name'), nameInput, question, h('div', { class: 'row' }, createBtn, cancelBtn));

  const result = h('div', { class: 'hint', role: 'status' }, '');
  const link = h('a', { href: 'https://music.youtube.com/library/playlists', target: '_blank', rel: 'noopener noreferrer', hidden: true }, 'Open the playlist');
  const fallback = h('textarea', { class: 'input', readonly: true, rows: '8', 'aria-label': 'Tracklist to copy', hidden: true });

  const el = h('div', { class: 'section' },
    h('div', { class: 'label' }, 'Save this set'),
    h('div', { class: 'row' }, copyBtn, saveBtn),
    hint, confirmBox, result, link, fallback);

  function say(text) {
    setText(result, text);
  }

  async function copy() {
    if (busy) return;
    const r = await request('setlistInfo', {});
    if (!r?.ok || !r.count) { say(r?.error || 'Nothing has played yet'); return; }
    let ok = false;
    try {
      if (clipboard?.writeText) { await clipboard.writeText(r.text); ok = true; }
    } catch { ok = false; }
    if (ok) {
      fallback.hidden = true;
      say(`Copied ${r.count} track${r.count === 1 ? '' : 's'}${r.running ? ' (the set so far)' : ''}`);
    } else {
      fallback.value = r.text;
      fallback.hidden = false;
      try { fallback.focus?.(); fallback.select?.(); } catch { /* selection is a convenience */ }
      say('Couldn’t reach the clipboard: copy the list below.');
    }
  }

  async function askToSave() {
    if (busy) return;
    const r = await request('setlistInfo', {});
    if (!r?.ok) { say(r?.error || 'Couldn’t read the set'); return; }
    if (!r.youtube) { say('Nothing to save yet: play a few tracks first.'); return; }
    nameInput.value = r.title;
    confirmedCount = Number.isInteger(r.count) ? r.count : null; // save exactly what this box shows
    setText(question, confirmText(r) + (r.running ? ' Tracks that play from now on are not added.' : ''));
    setText(createBtn, `Create private playlist (${r.youtube})`);
    link.hidden = true;
    say('');
    confirmBox.hidden = false;
    nameInput.focus?.();
  }

  async function save() {
    if (busy) return;
    busy = true;
    setProp(createBtn, 'disabled', true);
    say('Saving the set to YouTube Music…');
    try {
      const r = await request('saveSetToYtm', { title: nameInput.value, confirmed: true, ...(confirmedCount !== null ? { upTo: confirmedCount } : {}) });
      if (r?.ok) {
        confirmBox.hidden = true;
        say(`Saved "${r.title}" (${r.added} tracks, private)${r.failed ? `; ${r.failed} could not be added` : ''}.`);
        if (typeof r.url === 'string' && r.url.startsWith('https://music.youtube.com/')) {
          link.setAttribute('href', r.url);
          link.hidden = false;
        }
      } else {
        say(r?.error || 'Saving failed');
      }
    } finally {
      busy = false;
      setProp(createBtn, 'disabled', false);
      update(lastState);
    }
  }

  function update(s = {}) {
    lastState = s;
    last = { count: Number(s.setlist?.count) || 0, signedIn: Boolean(s.signedIn), saving: Boolean(s.setlist?.saving) };
    setProp(copyBtn, 'disabled', last.count === 0);
    setProp(saveBtn, 'disabled', last.count === 0 || !last.signedIn || last.saving || busy);
    setText(hint, last.count === 0 ? 'Play a few tracks, then save the set.'
      : !last.signedIn ? 'Sign in to YouTube Music to save the set as a playlist. Copy works without.'
        : `${last.count} track${last.count === 1 ? '' : 's'} so far, with times from the start of the set.`);
  }

  return { el, update, copyBtn, saveBtn, createBtn, cancelBtn, confirmBox, nameInput, question, result, link, fallback };
}
