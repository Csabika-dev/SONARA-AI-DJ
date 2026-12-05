// SONARA for YouTube Music: keys typed into the panel's text fields must not reach YouTube Music's shortcuts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROOT_ID, TYPING_ATTR, shouldShield, installKeyGuard } from '../extension-ytm/src/ui/keyGuard.js';

function host(typing) {
  const attrs = new Map(typing ? [[TYPING_ATTR, '1']] : []);
  return { id: ROOT_ID, getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null) };
}
const ev = (key, src, extra = {}) => ({ key, composedPath: () => [src, { id: 'body' }], target: src, ...extra });

test('keys typed in a SONARA field are shielded from the page', () => {
  for (const key of [' ', 'j', 'k', 'l', '/', 'f', 'a', 'Backspace', 'ArrowLeft', '?']) {
    assert.equal(shouldShield(ev(key, host(true))), true, key);
  }
});

test('Enter, Escape, Tab and modifier combos still pass', () => {
  for (const key of ['Enter', 'Escape', 'Tab']) assert.equal(shouldShield(ev(key, host(true))), false, key);
  assert.equal(shouldShield(ev('l', host(true), { altKey: true, shiftKey: true })), false);
  assert.equal(shouldShield(ev('v', host(true), { ctrlKey: true })), false);
  assert.equal(shouldShield(ev('c', host(true), { metaKey: true })), false);
});

test('nothing is shielded when no SONARA field has focus or the key came from the page', () => {
  assert.equal(shouldShield(ev(' ', host(false))), false);
  assert.equal(shouldShield(ev(' ', { id: 'search', getAttribute: () => '1' })), false);
  assert.equal(shouldShield(null), false);
});

test('installKeyGuard listens in the capture phase and stops shielded events immediately', () => {
  const added = [];
  const win = { addEventListener: (t, fn, cap) => added.push({ t, fn, cap }), removeEventListener: (t) => { const i = added.findIndex((a) => a.t === t); added.splice(i, 1); } };
  const remove = installKeyGuard({ win });
  assert.deepEqual(added.map((a) => [a.t, a.cap]), [['keydown', true], ['keypress', true], ['keyup', true]]);
  let stopped = 0;
  added[0].fn(ev(' ', host(true), { stopImmediatePropagation: () => { stopped++; } }));
  added[0].fn(ev(' ', host(false), { stopImmediatePropagation: () => { stopped++; } }));
  assert.equal(stopped, 1);
  remove();
  assert.equal(added.length, 0);
});
