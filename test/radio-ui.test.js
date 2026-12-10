// "Radio from a song" UI wiring: the desktop Start view's panel (web/ui/radioPanel.js, on a fake DOM) and the phone's
// Mood screen card (mobile/src/components/RadioCard.js, checked as source plus its pure helpers in mobile/src/radio.js).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRadioPanel, radioLabel } from '../web/ui/radioPanel.js';
import { setLanguage } from '../web/i18n/index.js';
import { radioLabel as phoneLabel, radioResults, radioSearchArgs, radioStartArgs } from '../mobile/src/radio.js';
import webEn from '../web/i18n/en.js';
import webHu from '../web/i18n/hu.js';
import { createFakeDocument, FakeElement } from './ytm-helpers.js';

const SEED = 'dQw4w9WgXcQ';
const flush = async (rounds = 10) => { for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r)); };
// The fake DOM keeps a `hidden` set by h() as an attribute; the panel later sets the property.
const isHidden = (el) => (el.hidden === undefined ? el.hasAttribute('hidden') : el.hidden === true);
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

function withDom(fn) {
  return async () => {
    const doc = createFakeDocument();
    const saved = [globalThis.document, globalThis.Node];
    globalThis.document = doc;
    globalThis.Node = FakeElement;
    try { await fn(doc); } finally { [globalThis.document, globalThis.Node] = saved; }
  };
}

function fakeController() {
  const sent = [];
  return {
    sent,
    async dispatch(cmd, args) {
      sent.push([cmd, args]);
      if (cmd === 'radio.search') return { ok: true, result: { results: [{ id: SEED, title: 'Never Gonna Give You Up', artist: 'Rick Astley' }] } };
      return { ok: true, result: {} };
    },
  };
}

describe('desktop radio panel', () => {
  test('search, tap a result to start, then show "Radio: <song>" with Stop', withDom(async (doc) => {
    setLanguage('en');
    const controller = fakeController();
    const sources = [];
    let source = 'local';
    const panel = createRadioPanel({ controller, getSource: () => source, setSource: async (id) => { sources.push(id); source = id; return true; } });
    doc.body.append(panel.el);
    const input = panel.el.querySelector('.radio-input');
    input.value = 'rick astley';
    panel.el.querySelector('.radio-search-btn').click();
    await flush();
    assert.deepEqual(controller.sent[0], ['radio.search', { q: 'rick astley', limit: 8 }]);
    const results = panel.el.querySelectorAll('.radio-result');
    assert.equal(results.length, 1);
    results[0].click();
    await flush();
    assert.deepEqual(sources, ['youtube'], 'radio needs YouTube Music: switched from Your music while stopped');
    assert.deepEqual(controller.sent[1], ['radio.start', { id: SEED, title: 'Never Gonna Give You Up', artist: 'Rick Astley' }]);

    const onAir = panel.el.querySelector('.radio-onair');
    assert.equal(isHidden(onAir), true);
    panel.update({ running: true, radio: { id: SEED, title: 'Never Gonna Give You Up', artist: 'Rick Astley' } });
    assert.equal(isHidden(onAir), false);
    assert.equal(panel.el.querySelector('.radio-onair-text').textContent, 'Radio: Never Gonna Give You Up · Rick Astley');
    onAir.querySelector('.radio-stop-btn').click();
    await flush();
    assert.deepEqual(controller.sent[2], ['radio.stop', {}]);
    panel.update({ running: false, radio: null });
    assert.equal(isHidden(onAir), true);
  }));

  test('the Start view mounts the panel and app.js gives it the controller and the source switch', () => {
    const start = read('web/ui/startView.js');
    assert.match(start, /radioPanel\?\.el/);
    assert.match(start, /radioPanel\?\.update\(state\)/);
    const app = read('web/app.js');
    assert.match(app, /radioPanel: createRadioPanel\(\{ controller, getSource: \(\) => source, setSource \}\)/);
    assert.match(app, /youtube: \{ search: \(q, limit\) => api\.get\(`\/api\/yt\/search/);
  });

  test('labels and every radio string in English and Hungarian', () => {
    assert.equal(radioLabel({ title: 'T', artist: 'A' }), 'T · A');
    assert.equal(radioLabel({ id: SEED }), SEED);
    for (const key of Object.keys(webEn).filter((k) => k.startsWith('radio.') || k.startsWith('msg.radio') || k.startsWith('msg.cmd.radio'))) {
      assert.ok(webHu[key] && webHu[key] !== webEn[key], key);
    }
  });
});

describe('phone radio card', () => {
  test('pure helpers build the commands', () => {
    assert.deepEqual(radioSearchArgs('  daft punk '), { q: 'daft punk', limit: 8 });
    assert.equal(radioSearchArgs('   '), null);
    assert.deepEqual(radioStartArgs({ id: SEED, title: 'T' }), { id: SEED, title: 'T', artist: '' });
    assert.deepEqual(radioResults({ results: [{ id: SEED }, { id: 3 }, null] }), [{ id: SEED }]);
    assert.deepEqual(radioResults(null), []);
    assert.equal(phoneLabel({ title: 'T', artist: 'A' }), radioLabel({ title: 'T', artist: 'A' }));
  });

  test('the Mood screen shows the card; it searches, starts and stops through the host commands', () => {
    assert.match(read('mobile/src/screens/MoodScreen.js'), /<RadioCard onStarted=\{onDone\} \/>/);
    const card = read('mobile/src/components/RadioCard.js');
    for (const cmd of ["command('radio.search'", "command('radio.start'", "command('radio.stop'"]) assert.ok(card.includes(cmd), cmd);
    assert.match(card, /useT\(\)/);
    assert.match(card, /GlassSurface/);
    assert.match(read('mobile/src/screens/PlayScreen.js'), /t\('radio\.on'/);
  });

  test('the phone client waits long enough for radio commands', async () => {
    const { isLongCommand } = await import('../mobile/src/client.js');
    for (const c of ['radio.start', 'radio.stop', 'radio.search']) assert.ok(isLongCommand(c), c);
  });
});
