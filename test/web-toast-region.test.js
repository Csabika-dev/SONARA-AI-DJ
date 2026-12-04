// web/ui/dom.js toastRegion(): toasts must land inside an open modal dialog (Save this set, Settings), otherwise they
// render blurred under the dialog's backdrop and are inert / hidden from screen readers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toastRegion } from '../web/ui/dom.js';

class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.attrs = {};
    this.className = '';
    this.open = false;
    this.modal = false;
  }
  get classList() { return { contains: (c) => this.className.split(/\s+/).includes(c) }; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  append(child) { this.children.push(child); }
  matches(sel) {
    if (sel === ':modal') return this.modal;
    throw new Error(`unsupported selector ${sel}`);
  }
}

function makeDoc() {
  const page = new El('div');
  page.id = 'toasts';
  const dialogs = [];
  return {
    page,
    dialogs,
    getElementById: (id) => (id === 'toasts' ? page : null),
    querySelectorAll: (sel) => (sel === 'dialog[open]' ? dialogs.filter((d) => d.open) : []),
    createElement: (tag) => new El(tag),
  };
}

test('without an open modal dialog toasts go to the page region', () => {
  const doc = makeDoc();
  assert.equal(toastRegion(doc), doc.page);
  const nonModal = new El('dialog');
  nonModal.open = true; // dialog.show(): not modal, the page stays interactive
  doc.dialogs.push(nonModal);
  assert.equal(toastRegion(doc), doc.page);
  assert.equal(nonModal.children.length, 0);
});

test('with an open modal dialog toasts go to one live region inside it', () => {
  const doc = makeDoc();
  const dialog = new El('dialog');
  dialog.open = true;
  dialog.modal = true;
  doc.dialogs.push(dialog);
  const region = toastRegion(doc);
  assert.notEqual(region, doc.page);
  assert.equal(dialog.children.length, 1);
  assert.equal(dialog.children[0], region);
  assert.ok(region.classList.contains('toasts'));
  assert.ok(region.classList.contains('dialog-toasts'));
  assert.equal(region.attrs['aria-live'], 'polite');
  assert.equal(toastRegion(doc), region, 'reused, not created again');
  assert.equal(dialog.children.length, 1);

  dialog.open = false;
  assert.equal(toastRegion(doc), doc.page, 'back to the page once the dialog closes');
});
