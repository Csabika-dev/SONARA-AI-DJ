// web/i18n: English (default) + Hungarian dictionaries, t() / plural / fallback, language detection and memory,
// labels that follow a language switch, and translation of English messages from the engine / server.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import en from '../web/i18n/en.js';
import hu from '../web/i18n/hu.js';
import {
  LANGUAGES, LANG_KEY, L, Lx, applyDocumentLabels, detectLanguage, formatNumber, getLanguage, initLanguage, localizeMessage,
  moodDescription, moodName, onLanguageChange, placeholders, setLanguage, storedLanguage, t, tFor, trackText,
} from '../web/i18n/index.js';
import { VIZ_I18N_KEYS, VIZ_LABELS, vizLabelFn } from '../web/ui/visualizer.js';
import { memoryStorage } from './web-fakes.js';
import { createFakeDocument, FakeElement } from './ytm-helpers.js';
import { MOODS } from '../src/engine/moods.js';

const WEB = fileURLToPath(new URL('../web/', import.meta.url));

function webSources(dir = WEB) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== 'i18n') out.push(...webSources(p)); } else if (/\.(js|html)$/.test(name)) out.push(p);
  }
  return out;
}

// Every test leaves the module in English.
afterEach(() => setLanguage('en', { doc: null }));

describe('dictionaries', () => {
  test('every English key exists in Hungarian, and Hungarian has no keys English lacks', () => {
    const missing = Object.keys(en).filter((k) => !Object.hasOwn(hu, k));
    const extra = Object.keys(hu).filter((k) => !Object.hasOwn(en, k));
    assert.deepEqual(missing, [], `missing in hu.js: ${missing.join(', ')}`);
    assert.deepEqual(extra, [], `only in hu.js: ${extra.join(', ')}`);
  });

  test('placeholders match between the languages (no {var} lost, renamed or invented)', () => {
    const mismatched = Object.keys(en)
      .filter((k) => Object.hasOwn(hu, k))
      .filter((k) => placeholders(en[k]).join(',') !== placeholders(hu[k]).join(','))
      .map((k) => `${k}: en {${placeholders(en[k])}} hu {${placeholders(hu[k])}}`);
    assert.deepEqual(mismatched, []);
  });

  test('entries are non-empty strings or plural forms with an "other" form', () => {
    for (const [lang, dict] of [['en', en], ['hu', hu]]) {
      for (const [k, v] of Object.entries(dict)) {
        if (typeof v === 'string') { assert.ok(v.length > 0 || k === 'common.and', `${lang} ${k} is empty`); continue; }
        assert.equal(typeof v, 'object', `${lang} ${k}`);
        assert.equal(typeof v.other, 'string', `${lang} ${k} needs an "other" form`);
        for (const form of Object.keys(v)) assert.ok(['zero', 'one', 'two', 'few', 'many', 'other'].includes(form), `${lang} ${k}.${form}`);
      }
    }
  });

  test('Hungarian text is really Hungarian where it should be (spot checks) and uses no pink-ish wording', () => {
    assert.equal(hu['mood.late-night'], 'Késő este');
    assert.equal(hu['mood.summer'], 'Nyár');
    assert.equal(hu['mood.melancholic'], 'Melankolikus');
    assert.equal(hu['mood.high-energy'], 'Pörgős');
    assert.equal(hu['mood.focus'], 'Fókusz');
    assert.equal(hu['mood.custom'], 'Egyéni');
    assert.equal(hu['mood.chill'], 'Chill');
    for (const genre of ['techno', 'house', 'edm', 'rnb', 'hiphop']) assert.equal(hu[`mood.${genre}`], en[`mood.${genre}`], 'genre names stay');
    assert.equal(hu['style.bassSwap'], 'Bass swap', 'DJ terms stay as Hungarian DJs say them');
    assert.equal(hu['settings.title'], 'Beállítások');
  });

  test('every key the web UI uses exists in English (static keys in t / L / tFor calls and data-i18n)', () => {
    const used = new Set();
    for (const file of webSources()) {
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(/\b(?:t|L)\(\s*'([a-zA-Z0-9_.-]+)'/g)) used.add(m[1]);
      for (const m of src.matchAll(/\btFor\(\s*'[a-z]+',\s*'([a-zA-Z0-9_.-]+)'/g)) used.add(m[1]);
      for (const m of src.matchAll(/data-i18n="([^"]+)"/g)) used.add(m[1]);
      for (const m of src.matchAll(/data-i18n-attr="([^"]+)"/g)) for (const pair of m[1].split(';')) used.add(pair.split(':')[1]);
    }
    assert.ok(used.size > 200, `found ${used.size} keys`);
    const unknown = [...used].filter((k) => !Object.hasOwn(en, k));
    assert.deepEqual(unknown, []);
  });

  test('every preset mood has a name and a description, and English matches src/engine/moods.js', () => {
    for (const m of MOODS) {
      assert.equal(en[`mood.${m.id}`], m.label, m.id);
      assert.equal(en[`mood.${m.id}.desc`], m.description, m.id);
      assert.ok(hu[`mood.${m.id}`] && hu[`mood.${m.id}.desc`], m.id);
    }
  });
});

describe('t()', () => {
  test('English by default, Hungarian after setLanguage', () => {
    assert.equal(getLanguage(), 'en');
    assert.equal(t('settings.title'), 'Settings');
    setLanguage('hu', { doc: null });
    assert.equal(t('settings.title'), 'Beállítások');
  });

  test('{var} interpolation; unknown vars stay visible; missing keys fall back to English, then to the key', () => {
    assert.equal(t('live.next', { title: 'Strobe' }), 'Next: Strobe');
    assert.equal(t('live.next'), 'Next: {title}');
    assert.equal(tFor('hu', 'live.next', { title: 'Strobe' }), 'Következik: Strobe');
    assert.equal(tFor('hu', 'no.such.key'), 'no.such.key');
    assert.equal(tFor('xx', 'settings.title'), 'Settings', 'unknown language uses English');
  });

  test('a key missing in Hungarian falls back to English', () => {
    const saved = hu['common.close'];
    delete hu['common.close'];
    try {
      assert.equal(tFor('hu', 'common.close'), 'Close');
    } finally { hu['common.close'] = saved; }
  });

  test('plurals: English one/other; Hungarian keeps the noun singular after a number', () => {
    assert.equal(tFor('en', 'save.tracks', { count: 1 }), '1 track');
    assert.equal(tFor('en', 'save.tracks', { count: 3 }), '3 tracks');
    assert.equal(tFor('en', 'save.tracks', { count: 0 }), '0 tracks');
    assert.equal(tFor('hu', 'save.tracks', { count: 1 }), '1 szám');
    assert.equal(tFor('hu', 'save.tracks', { count: 3 }), '3 szám');
    assert.equal(tFor('en', 'ai.backend.running', { name: 'Ollama', count: 1 }), 'Ollama: running, 1 model');
    assert.equal(tFor('en', 'ai.backend.running', { name: 'Ollama', count: 2 }), 'Ollama: running, 2 models');
  });

  test('numbers are formatted per language', () => {
    assert.equal(formatNumber(1234, 'en'), '1,234');
    assert.match(formatNumber(12345, 'hu'), /^12\s345$/u);
  });

  test('mood names: preset moods by id, translated where descriptive; custom labels stay as the listener wrote them', () => {
    setLanguage('hu', { doc: null });
    assert.equal(moodName({ id: 'late-night', label: 'Late Night' }), 'Késő este');
    assert.equal(moodName({ id: 'techno', label: 'Techno' }), 'Techno');
    assert.equal(moodName({ id: 'custom', label: 'Sunset on the roof' }), 'Sunset on the roof');
    assert.equal(moodName({ id: 'custom', label: 'Custom' }), 'Egyéni');
    assert.equal(moodDescription({ id: 'summer' }), 'Napfényes, vidám, jókedvű.');
    assert.equal(moodName(null), '');
  });
});

describe('language choice', () => {
  test('detectLanguage: hu* -> Hungarian, the first supported language wins, anything else -> English', () => {
    assert.equal(detectLanguage({ language: 'hu-HU' }), 'hu');
    assert.equal(detectLanguage({ language: 'HU' }), 'hu');
    assert.equal(detectLanguage({ languages: ['hu_HU'], language: 'en-US' }), 'hu');
    assert.equal(detectLanguage({ languages: ['de-DE', 'hu', 'en'] }), 'hu');
    assert.equal(detectLanguage({ languages: ['en-GB', 'hu-HU'] }), 'en');
    assert.equal(detectLanguage({ language: 'de-AT' }), 'en');
    assert.equal(detectLanguage({}), 'en');
    assert.equal(detectLanguage(null), 'en');
  });

  test('initLanguage: the remembered choice beats the browser language; setLanguage remembers it', () => {
    const storage = memoryStorage();
    assert.equal(initLanguage({ storage, navigator: { language: 'hu-HU' } }), 'hu', 'detected');
    assert.equal(storage.get(LANG_KEY), null, 'detection alone stores nothing');
    setLanguage('en', { storage, doc: null });
    assert.equal(storage.get(LANG_KEY), 'en');
    assert.equal(initLanguage({ storage, navigator: { language: 'hu-HU' } }), 'en', 'remembered choice');
    assert.equal(storedLanguage(memoryStorage({ [LANG_KEY]: 'xx' })), null);
    assert.equal(storedLanguage({ get() { throw new Error('disabled'); } }), null);
  });

  test('setLanguage ignores unknown languages, tells listeners once per real change and sets <html lang>', () => {
    const doc = { documentElement: { lang: 'en' } };
    const seen = [];
    const off = onLanguageChange((l) => seen.push(l));
    try {
      setLanguage('hu', { doc });
      setLanguage('hu', { doc });
      setLanguage('fr', { doc });
      setLanguage('en', { doc });
    } finally { off(); }
    assert.deepEqual(seen, ['hu', 'en']);
    assert.equal(doc.documentElement.lang, 'en');
    assert.deepEqual([...LANGUAGES], ['en', 'hu']);
  });
});

describe('labels that follow a language switch (h() + L markers)', () => {
  let saved;
  let doc;
  beforeEach(() => {
    saved = { document: globalThis.document, Node: globalThis.Node };
    doc = createFakeDocument();
    globalThis.document = doc;
    globalThis.Node = FakeElement;
  });
  afterEach(() => {
    globalThis.document = saved.document;
    globalThis.Node = saved.Node;
  });

  test('text children and attributes switch language in place', async () => {
    const { h } = await import('../web/ui/dom.js');
    const btn = h('button', { 'aria-label': L('settings.close'), title: L('live.next', { title: 'Strobe' }) }, L('settings.title'));
    const dyn = h('span', {}, Lx(() => moodName({ id: 'summer', label: 'Summer' })));
    assert.equal(btn.textContent, 'Settings');
    assert.equal(btn.getAttribute('aria-label'), 'Close settings');
    assert.equal(dyn.textContent, 'Summer');
    setLanguage('hu', { doc: null });
    assert.equal(btn.textContent, 'Beállítások');
    assert.equal(btn.getAttribute('aria-label'), 'Beállítások bezárása');
    assert.match(String(btn.title ?? btn.getAttribute('title')), /^Következik: Strobe$/);
    assert.equal(dyn.textContent, 'Nyár');
    setLanguage('en', { doc: null });
    assert.equal(btn.textContent, 'Settings');
  });

  test('index.html markers: data-i18n text and data-i18n-attr attributes', () => {
    const root = doc.createElement('div');
    const tab = doc.createElement('button');
    tab.setAttribute('data-i18n', 'app.tabMoods');
    const nav = doc.createElement('nav');
    nav.setAttribute('data-i18n-attr', 'aria-label:app.views');
    root.append(tab, nav);
    applyDocumentLabels(root);
    assert.equal(tab.textContent, 'Moods');
    setLanguage('hu', { doc: null });
    assert.equal(tab.textContent, 'Hangulatok');
    assert.equal(nav.getAttribute('aria-label'), 'Nézetek');
  });

  test('every static text in index.html is marked for translation', () => {
    const html = readFileSync(join(WEB, 'index.html'), 'utf8');
    for (const label of ['Moods', 'Live', 'Sound', 'Settings', 'Skip to content', 'Warming up the decks…']) {
      assert.match(html, new RegExp(`data-i18n="[^"]+">${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}<`), label);
    }
  });

  test('the language switch shows EN / HU, marks the current one and remembers a click', async () => {
    const { createLanguageSwitch } = await import('../web/ui/languageSwitch.js');
    const storage = memoryStorage();
    const sw = createLanguageSwitch({ storage, compact: true, doc: null });
    const [enBtn, huBtn] = sw.el.children;
    assert.equal(enBtn.textContent, 'EN');
    assert.equal(huBtn.textContent, 'HU');
    assert.equal(enBtn.getAttribute('aria-checked'), 'true');
    huBtn.dispatchEvent(new Event('click'));
    assert.equal(getLanguage(), 'hu');
    assert.equal(storage.get(LANG_KEY), 'hu');
    assert.equal(huBtn.getAttribute('aria-checked'), 'true');
    assert.equal(enBtn.getAttribute('aria-checked'), 'false');
    assert.equal(sw.el.getAttribute('aria-label'), 'Nyelv');
    sw.dispose();
  });
});

describe('localizeMessage: English text from the engine, controller, providers and server', () => {
  const hu = (m) => localizeMessage(m, 'hu');

  test('English stays exactly as it is', () => {
    for (const m of ['Planning the journey', 'Smooth blend into Strobe', 'whatever']) assert.equal(localizeMessage(m, 'en'), m);
  });

  test('session status lines and transitions keep track titles untouched', () => {
    assert.equal(hu('Planning the journey'), 'Tervezzük a szett ívét');
    assert.equal(hu('Paused'), 'Szünet');
    assert.equal(hu('Playing Strobe – deadmau5'), 'Most szól: Strobe – deadmau5');
    assert.equal(hu('Smooth blend into Into the Night'), 'Lágy átkeverés ide: Into the Night');
    assert.equal(hu('Echo out, then Nightcall'), 'Echo out, utána: Nightcall');
    assert.equal(hu('Skipping: Bass swap into Opus'), 'Ugrás \u2013 Bass swap ide: Opus');
    assert.equal(hu('Waiting for an ad to finish before Crossfade into the next track'),
      'Megvárjuk a reklám végét \u2013 Crossfade ide: a következő szám');
  });

  test('controller and server errors, with the variable part kept', () => {
    assert.equal(hu('Nothing is playing — start a session first'), 'Most nem szól semmi – előbb indíts egy szettet');
    assert.equal(hu('Folder not found or not readable'), 'A mappa nem létezik, vagy nem olvasható');
    assert.equal(hu("Couldn't start: Folder not found or not readable"), 'Sikertelen indítás: A mappa nem létezik, vagy nem olvasható');
    assert.equal(hu('Deck B stopped responding; the extension reloads it.'), 'Deck B: nem válaszol, a bővítmény újratölti.');
    assert.equal(hu('Chrome refused to capture “SONARA Deck A” (Permission denied). Click Connect to try again.'),
      'A Chrome nem engedte rögzíteni a „SONARA Deck A” lapot (Permission denied). Kattints a Csatlakoztatásra, és próbáld újra.');
    assert.equal(hu('Chrome refused to capture “SONARA Deck A”. Click Connect to try again.'),
      'A Chrome nem engedte rögzíteni a „SONARA Deck A” lapot. Kattints a Csatlakoztatásra, és próbáld újra.');
    assert.equal(hu('/api/library answered 503'), 'A szerver ezzel válaszolt: 503');
  });

  test('library status lines the host broadcasts in English come back in Hungarian (reverse dictionary lookup)', () => {
    assert.equal(hu(tFor('en', 'library.ready', { count: 340 })), 'Kész · 340 szám');
    assert.equal(hu(tFor('en', 'library.analysing', { done: 12, total: 340 })), 'Elemezzük a zenetáradat… 12/340');
    assert.equal(hu(tFor('en', 'library.addFolder')), hu('Add a music folder in Settings to play your own music'));
    assert.notEqual(hu(tFor('en', 'library.addFolder')), tFor('en', 'library.addFolder'));
  });

  test('unknown messages, titles and non-strings pass through', () => {
    assert.equal(hu('Some brand new error'), 'Some brand new error');
    assert.equal(hu(''), '');
    assert.equal(hu(null), null);
    assert.equal(hu('Next: Strobe'), 'Next: Strobe', 'only status / message groups are reverse-matched');
  });
});

describe('review fixes: Hungarian wording, visualizer and placeholder labels', () => {
  test('the visualizer toggle and its tooltips have dictionary entries, so Hungarian mode translates them', () => {
    for (const [name, key] of Object.entries(VIZ_I18N_KEYS)) {
      assert.equal(en[key], VIZ_LABELS[name], key);
      assert.ok(hu[key] && hu[key] !== en[key], key);
    }
    const i18n = { t, hasKey: (k, lang) => Object.hasOwn(lang === 'hu' ? hu : en, k) };
    setLanguage('hu', { doc: null });
    assert.equal(vizLabelFn(i18n)('toggle'), hu['viz.toggle']);
    assert.equal(vizLabelFn(i18n)('hide'), hu['viz.hide']);
  });

  test('skip / ad messages around a transition sentence have no double colon; version and Claude wording', () => {
    const msg = (m) => localizeMessage(m, 'hu');
    const skip = msg('Skipping: Smooth blend into Strobe');
    assert.match(skip, /^Ugrás \u2013 /);
    assert.equal((skip.match(/:/g) || []).length, 1, skip);
    const ad = msg('Waiting for an ad to finish before Smooth blend into Strobe');
    assert.match(ad, /^Megvárjuk a reklám végét \u2013 /);
    assert.equal((ad.match(/:/g) || []).length, 1, ad);
    assert.equal(tFor('hu', 'cap.ext.foundVersion', { version: '0.3.0' }), 'Megtaláltuk (verzió: 0.3.0).');
    assert.match(tFor('hu', 'ai.claude.connected'), /^A Claude csatlakoztatva van:/);
  });

  test('"Unknown title" / "Unknown artist" placeholders show in the UI language; real titles never change', () => {
    assert.equal(trackText('Unknown title', 'title', 'hu'), 'Ismeretlen cím');
    assert.equal(trackText('Unknown artist', 'artist', 'hu'), 'Ismeretlen előadó');
    assert.equal(trackText('Unknown title', 'title', 'en'), 'Unknown title');
    assert.equal(trackText('Unknown artist', 'title', 'hu'), 'Unknown artist', 'only the placeholder of that field');
    assert.equal(trackText('Stopped', 'title', 'hu'), 'Stopped', 'a song called "Stopped" is not a status message');
    assert.match(localizeMessage('Smooth blend into Unknown title', 'hu'), /Ismeretlen cím/);
  });
});
