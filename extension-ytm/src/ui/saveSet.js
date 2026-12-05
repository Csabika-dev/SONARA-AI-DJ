// Mix tab section "Save this set": copy the played tracklist as text, or save it as a PRIVATE playlist in the
// signed-in user's YouTube Music library. Saving needs two clicks: the button opens a confirmation that shows the
// playlist name (editable) and the track count; only "Create private playlist" sends the request.

import { setText, setProp } from './h.js';
import { t, tr } from '../i18n/index.js';

/** Confirmation sentence for the save step. Pure. */
export function confirmText({ youtube = 0, count = 0, repeats, missing } = {}) {
  const tracks = (k) => t('save.tracks', { count: k });
  const notes = [];
  if (Number.isFinite(repeats) || Number.isFinite(missing)) {
    if (repeats > 0) notes.push(t('save.noteRepeats', { tracks: tracks(repeats), count: repeats }));
    if (missing > 0) notes.push(t('save.noteMissing', { tracks: tracks(missing) }));
  } else if (count > youtube) {
    notes.push(t('save.noteNotAdded', { tracks: tracks(count - youtube) })); // older answer without the split
  }
  return notes.length
    ? t('save.questionNotes', { tracks: tracks(youtube), notes: notes.join('; ') })
    : t('save.question', { tracks: tracks(youtube) });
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

  const copyBtn = h('button', { class: 'btn', type: 'button', disabled: true, onClick: () => copy() }, tr('save.copy'));
  const saveBtn = h('button', { class: 'btn', type: 'button', disabled: true, onClick: () => askToSave() }, tr('save.save'));
  const hint = h('div', { class: 'hint' }, t('save.hintEmpty'));

  const nameInput = h('input', { class: 'input grow', type: 'text', maxlength: '150', 'aria-label': tr('save.nameAria') });
  const question = h('div', { class: 'hint' }, '');
  const createBtn = h('button', { class: 'btn primary', type: 'button', onClick: () => save() }, t('save.create'));
  const cancelBtn = h('button', { class: 'btn ghost', type: 'button', onClick: () => { confirmBox.hidden = true; } }, tr('save.cancel'));
  const confirmBox = h('div', { class: 'card accent confirm', hidden: true, role: 'group', 'aria-label': tr('save.confirmAria') },
    h('div', { class: 'label' }, tr('save.nameLabel')), nameInput, question, h('div', { class: 'btn-row' }, createBtn, cancelBtn));

  const result = h('div', { class: 'hint save-out', role: 'status' }, '');
  const link = h('a', { class: 'save-link', href: 'https://music.youtube.com/library/playlists', target: '_blank', rel: 'noopener noreferrer', hidden: true }, tr('save.open'));
  const fallback = h('textarea', { class: 'input fallback', readonly: true, rows: '8', 'aria-label': tr('save.fallbackAria'), hidden: true });

  const el = h('div', { class: 'section' },
    h('div', { class: 'label' }, tr('save.title')),
    h('div', { class: 'btn-row' }, copyBtn, saveBtn),
    hint, confirmBox, result, link, fallback);

  function say(text) {
    setText(result, text);
  }

  async function copy() {
    if (busy) return;
    const r = await request('setlistInfo', {});
    if (!r?.ok || !r.count) { say(r?.error || t('save.nothingYet')); return; }
    let ok = false;
    try {
      if (clipboard?.writeText) { await clipboard.writeText(r.text); ok = true; }
    } catch { ok = false; }
    if (ok) {
      fallback.hidden = true;
      say(t(r.running ? 'save.copiedSoFar' : 'save.copied', { count: r.count }));
    } else {
      fallback.value = r.text;
      fallback.hidden = false;
      try { fallback.focus?.(); fallback.select?.(); } catch { /* selection is a convenience */ }
      say(t('save.noClipboard'));
    }
  }

  async function askToSave() {
    if (busy) return;
    const r = await request('setlistInfo', {});
    if (!r?.ok) { say(r?.error || t('save.cantRead')); return; }
    if (!r.youtube) { say(t('save.nothingToSave')); return; }
    nameInput.value = r.title;
    confirmedCount = Number.isInteger(r.count) ? r.count : null; // save exactly what this box shows
    setText(question, confirmText(r) + (r.running ? ` ${t('save.notAddedLater')}` : ''));
    setText(createBtn, t('save.createN', { count: r.youtube }));
    link.hidden = true;
    say('');
    confirmBox.hidden = false;
    nameInput.focus?.();
  }

  async function save() {
    if (busy) return;
    busy = true;
    setProp(createBtn, 'disabled', true);
    say(t('save.saving'));
    try {
      const r = await request('saveSetToYtm', { title: nameInput.value, confirmed: true, ...(confirmedCount !== null ? { upTo: confirmedCount } : {}) });
      if (r?.ok) {
        confirmBox.hidden = true;
        say(t(r.failed ? 'save.savedFailed' : 'save.saved', { title: r.title, count: r.added, failed: r.failed }));
        if (typeof r.url === 'string' && r.url.startsWith('https://music.youtube.com/')) {
          link.setAttribute('href', r.url);
          link.hidden = false;
        }
      } else {
        say(r?.error || t('save.failed'));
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
    setText(hint, last.count === 0 ? t('save.hintEmpty')
      : !last.signedIn ? t('save.hintSignIn')
        : t('save.hintCount', { count: last.count }));
  }

  return { el, update, copyBtn, saveBtn, createBtn, cancelBtn, confirmBox, nameInput, question, result, link, fallback };
}
