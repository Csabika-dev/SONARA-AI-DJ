// i18n for SONARA for YouTube Music (extension-ytm/src/i18n): the dictionaries are complete and consistent, t()
// falls back and interpolates, plurals, language detection, the engine's English status/transition sentences are
// recognised, the welcome page is translatable and the deck overlay follows the browser language.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EN, HU, DICTS } from '../extension-ytm/src/i18n/strings.js';
import {
  t, tOr, tr, isTr, renderTr, setLang, getLang, onLangChange, detectLang, resolveLang, normalizeLangPref, interpolate,
  pluralCategory, moodLabel, moodDescription, localizeStatus, localizeTransition, LANGS, LANG_PREFS,
} from '../extension-ytm/src/i18n/index.js';
import { MOODS } from '../src/engine/moods.js';
import { describeTransition, STYLES } from '../src/engine/transitions.js';
import { transitionLine, sourceSummary, learnedText, intensityLabel, aheadText, deckCaption } from '../extension-ytm/src/ui/format.js';
import { confirmText } from '../extension-ytm/src/ui/saveSet.js';
import { aiErrorText } from '../extension-ytm/src/ai/planner.js';
import { sourceFromLink, SETTINGS_KEY } from '../extension-ytm/src/app/settings.js';
import { localizePage, welcomeLang, viewFor, browserTip, detectedLines, startWelcomePage, WELCOME_SETTINGS_KEY } from '../extension-ytm/src/pages/welcome.js';
import { showConnectOverlay } from '../extension-ytm/src/deck/overlay.js';
import { createFakeDocument, createFakeExt, YTM_SRC_DIR } from './ytm-helpers.js';

afterEach(() => setLang('en'));

const placeholders = (v) => {
  const forms = v && typeof v === 'object' ? Object.values(v) : [v];
  return [...new Set(forms.flatMap((s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1])))].sort();
};

describe('dictionaries', () => {
  test('every English key exists in Hungarian (no missing keys) and Hungarian has no unknown keys', () => {
    const missing = Object.keys(EN).filter((k) => !Object.hasOwn(HU, k));
    assert.deepEqual(missing, [], `missing in hu: ${missing.join(', ')}`);
    const extra = Object.keys(HU).filter((k) => !Object.hasOwn(EN, k));
    assert.deepEqual(extra, [], `unknown keys in hu: ${extra.join(', ')}`);
    assert.deepEqual(Object.keys(DICTS).sort(), [...LANGS].sort());
  });

  test('no placeholder mismatch: the same {vars} in every language and every plural form', () => {
    const bad = [];
    for (const k of Object.keys(EN)) {
      const en = placeholders(EN[k]);
      const hu = placeholders(HU[k]);
      if (JSON.stringify(en) !== JSON.stringify(hu)) bad.push(`${k}: en {${en}} vs hu {${hu}}`);
      for (const v of [EN[k], HU[k]]) {
        if (v && typeof v === 'object') {
          if (typeof v.one !== 'string' || typeof v.other !== 'string') bad.push(`${k}: plural needs one + other`);
          if (JSON.stringify(placeholders(v.one)) !== JSON.stringify(placeholders(v.other))) bad.push(`${k}: plural forms differ in {vars}`);
        }
      }
    }
    assert.deepEqual(bad, []);
  });

  test('values are non-empty strings or plural objects; braces are balanced', () => {
    for (const [lang, dict] of Object.entries(DICTS)) {
      for (const [k, v] of Object.entries(dict)) {
        const forms = v && typeof v === 'object' ? Object.values(v) : [v];
        for (const s of forms) {
          assert.equal(typeof s, 'string', `${lang} ${k}`);
          assert.ok(s.length > 0, `${lang} ${k} is empty`);
          assert.equal((s.match(/\{/g) || []).length, (s.match(/\}/g) || []).length, `${lang} ${k} braces`);
        }
      }
    }
  });

  test('Hungarian is really translated (not English copies), keeps brand, genre and DJ terms', () => {
    // 'Deck A · Live' → 'Deck A · Élő': Hungarian DJs keep 'Deck A' (an 'A deck' reads as 'the deck').
    const SAME_OK = new Set(['mix.deckRole']);
    const same = Object.keys(EN).filter((k) => !SAME_OK.has(k) && typeof EN[k] === 'string' && EN[k] === HU[k] && EN[k].split(' ').length > 3);
    assert.deepEqual(same, [], 'long sentences left in English');
    assert.equal(HU['tab.music'], 'Zene');
    assert.equal(HU['mood.techno'], 'Techno');
    assert.equal(HU['mood.house'], 'House');
    assert.equal(HU['mood.edm'], 'EDM');
    assert.equal(HU['mood.rnb'], 'R&B');
    assert.equal(HU['mood.hiphop'], 'Hip-Hop');
    assert.equal(HU['mood.chill'], 'Chill');
    assert.equal(HU['mood.late-night'], 'Késő este');
    assert.equal(HU['mood.summer'], 'Nyár');
    assert.equal(HU['mood.melancholic'], 'Melankolikus');
    assert.equal(HU['mood.high-energy'], 'Pörgős');
    assert.equal(HU['mood.focus'], 'Fókusz');
    assert.equal(HU['mood.custom'], 'Egyéni');
    assert.equal(HU['transition.style.bassSwap'], 'Bass swap');
    assert.match(HU['sound.boost'], /Bass boost/);
    assert.match(HU['notice.safeMode'], /EQ/);
    // friendly "te" form, not the formal "Ön"
    for (const [k, v] of Object.entries(HU)) {
      for (const s of typeof v === 'object' ? Object.values(v) : [v]) assert.doesNotMatch(s, /\bÖn\b|\bÖnnek\b|\bÖnt\b/, k);
    }
  });

  test('every engine mood has a name and a description in both languages', () => {
    for (const m of MOODS) {
      for (const lang of LANGS) {
        assert.ok(Object.hasOwn(DICTS[lang], `mood.${m.id}`), `${lang}: mood.${m.id}`);
        assert.ok(Object.hasOwn(DICTS[lang], `moodDesc.${m.id}`), `${lang}: moodDesc.${m.id}`);
      }
      assert.equal(EN[`mood.${m.id}`], m.label, 'English mood names match the engine');
      assert.equal(EN[`moodDesc.${m.id}`], m.description);
    }
  });
});

describe('t()', () => {
  test('English by default, Hungarian after setLang, unknown languages fall back to English', () => {
    assert.equal(getLang(), 'en');
    assert.equal(t('tab.music'), 'Music');
    setLang('hu');
    assert.equal(t('tab.music'), 'Zene');
    assert.equal(t('tab.music', null, 'en'), 'Music');
    assert.equal(t('tab.music', null, 'xx'), 'Music');
    assert.equal(setLang('de'), 'en');
  });

  test('missing keys fall back to English, then to the key; tOr uses the given fallback', () => {
    setLang('hu');
    assert.equal(t('no.such.key'), 'no.such.key');
    assert.equal(tOr('mood.nope', 'Nope'), 'Nope');
    assert.equal(tOr('mood.summer', 'Summer'), 'Nyár');
  });

  test('{var} interpolation; missing values stay visible; no HTML is produced', () => {
    assert.equal(t('mix.deckRole', { deck: 'A', role: 'Live' }), 'Deck A · Live');
    setLang('hu');
    assert.equal(t('mix.deckRole', { deck: 'A', role: 'Élő' }), 'Deck A · Élő');
    assert.equal(interpolate('{a} and {b}', { a: 1 }), '1 and {b}');
    assert.equal(interpolate('{a}', { a: '<b>x</b>' }), '<b>x</b>', 'text only: the DOM gets it via textContent');
  });

  test('plurals: English one/other, Hungarian keeps the noun singular after numbers', () => {
    assert.equal(t('source.songs', { count: 1 }), '1 song');
    assert.equal(t('source.songs', { count: 2 }), '2 songs');
    assert.equal(t('source.songs', { count: 0 }), '0 songs');
    assert.equal(t('save.tracks', { count: 1 }), '1 track');
    setLang('hu');
    assert.equal(t('source.songs', { count: 1 }), '1 dal');
    assert.equal(t('source.songs', { count: 5 }), '5 dal');
    assert.equal(t('save.copied', { count: 3 }), '3 szám kimásolva');
    assert.equal(pluralCategory('en', 1), 'one');
    assert.equal(pluralCategory('en', 3), 'other');
    assert.equal(pluralCategory('hu', 1), 'one');
  });

  test('onLangChange fires on a real change only', () => {
    const seen = [];
    const off = onLangChange((l) => seen.push(l));
    setLang('en');
    setLang('hu');
    setLang('hu');
    setLang('en');
    off();
    setLang('hu');
    assert.deepEqual(seen, ['hu', 'en']);
  });

  test('tr() markers render lazily (vars may be a function)', () => {
    const m = tr('sound.fxAmount', () => ({ fx: t('fx.reverb') }));
    assert.ok(isTr(m));
    assert.ok(!isTr({ key: 'x' }));
    assert.equal(renderTr(m), 'Reverb amount');
    setLang('hu');
    assert.equal(renderTr(m), 'Reverb erőssége');
  });
});

describe('language detection', () => {
  test('hu* → Hungarian, anything else → English; first supported language wins', () => {
    assert.equal(detectLang({ language: 'hu' }), 'hu');
    assert.equal(detectLang({ language: 'hu-HU' }), 'hu');
    assert.equal(detectLang({ languages: ['HU-hu'] }), 'hu');
    assert.equal(detectLang({ languages: ['de-DE', 'hu'], language: 'de-DE' }), 'hu');
    assert.equal(detectLang({ languages: ['en-US', 'hu'], language: 'en-US' }), 'en');
    assert.equal(detectLang({ language: 'de' }), 'en');
    assert.equal(detectLang({ language: 'hun' }), 'en');
    assert.equal(detectLang(null), 'en');
    assert.equal(detectLang({ get languages() { throw new Error('no'); } }), 'en');
  });

  test('a saved preference beats the browser; auto follows it', () => {
    assert.equal(resolveLang('en', { language: 'hu' }), 'en');
    assert.equal(resolveLang('hu', { language: 'en' }), 'hu');
    assert.equal(resolveLang('auto', { language: 'hu-HU' }), 'hu');
    assert.equal(resolveLang('nope', { language: 'hu-HU' }), 'hu');
    assert.deepEqual([...LANG_PREFS], ['auto', 'en', 'hu']);
    assert.equal(normalizeLangPref('hu'), 'hu');
    assert.equal(normalizeLangPref('xx'), 'auto');
  });
});

describe('engine text and formatted strings in Hungarian', () => {
  test('every transition sentence the engine produces is translated', () => {
    setLang('hu');
    for (const style of [...STYLES, 'unknown-style']) {
      const en = describeTransition({ style }, { title: 'Strobe' });
      const hu = localizeTransition(en);
      assert.notEqual(hu, en, `${style}: "${en}" is recognised`);
      assert.match(hu, /Strobe/);
    }
    assert.equal(localizeTransition(describeTransition({ style: 'blend' }, {})), 'Lágy átkeverés: a következő szám');
    assert.equal(localizeTransition('Something else'), 'Something else');
  });

  test('engine status lines are translated; titles and unknown text pass through', () => {
    setLang('hu');
    assert.equal(localizeStatus('Ready'), 'Kész');
    assert.equal(localizeStatus('Planning the journey'), 'Tervezem a szettet');
    assert.equal(localizeStatus('Finding music'), 'Zenét keresek');
    assert.equal(localizeStatus('Paused'), 'Szünetel');
    assert.equal(localizeStatus('Playing Strobe – deadmau5'), 'Most szól: Strobe – deadmau5');
    assert.equal(localizeStatus('Skipping: Bass swap into Opus'), 'Léptetés: Bass swap: Opus');
    assert.equal(localizeStatus('Waiting for an ad to finish before Crossfade into Opus'), 'Megvárom a reklám végét, aztán: Crossfade: Opus');
    assert.equal(localizeStatus('DECK_NOT_READY: deck B is not ready'), 'DECK_NOT_READY: deck B is not ready');
    setLang('en');
    assert.equal(localizeStatus('Playing Strobe'), 'Playing Strobe', 'English passes through untouched');
  });

  test('format helpers speak Hungarian', () => {
    setLang('hu');
    assert.equal(transitionLine({ inSeconds: 42, label: 'Smooth blend into Strobe' }, { title: 'Strobe' }), 'Lágy átkeverés: Strobe – 0:42 múlva');
    assert.equal(transitionLine({ inSeconds: 0.2, style: 'bassSwap' }, { title: 'Opus' }), 'Bass swap: Opus – most');
    assert.equal(transitionLine(null, { title: 'Opus' }), 'Következik: Opus');
    assert.equal(sourceSummary({ kind: 'playlist', title: 'Running Mix', count: 87, analysed: 31 }), 'Running Mix, 87 dal, 31 elemezve');
    assert.equal(sourceSummary(null), 'Még nem választottál forrást');
    assert.equal(learnedText({ liked: 3, banned: 1 }), '3 kedvelt · 1 soha többé');
    assert.equal(intensityLabel(0.9), 'Csúcs');
    assert.equal(aheadText({ phase: 'listening', fraction: 0.42, title: 'Opus' }).text, 'Előre belehallgatok: „Opus” · 42 %');
    const cap = deckCaption({ live: true, title: 'X' });
    assert.deepEqual([cap.role, cap.kind], ['ÉLŐ', 'live']);
    assert.equal(confirmText({ youtube: 12, count: 13, repeats: 1, missing: 0 }),
      'Létrehozzak egy privát listát a YouTube Music-könyvtáradban? Tartalma: 12 szám (az újra lejátszott 1 szám csak egyszer kerül bele).');
    assert.match(aiErrorText('timeout', { backend: 'ollama' }), /^Ollama túl lassan válaszolt/);
    assert.equal(sourceFromLink('', null).error, 'Előbb illessz be egy lista linket.');
    assert.equal(moodLabel(MOODS.find((m) => m.id === 'high-energy')), 'Pörgős');
    assert.equal(moodDescription({ id: 'brand-new', description: 'New mood' }), 'New mood', 'unknown moods keep the engine text');
  });

  test('English output is unchanged (regression guard for the existing strings)', () => {
    assert.equal(transitionLine({ inSeconds: 42, label: 'Smooth blend into Strobe' }, { title: 'Strobe' }), 'Smooth blend into Strobe in 0:42');
    assert.equal(sourceSummary({ kind: 'liked', count: 1 }), 'Liked songs, 1 song');
    assert.equal(confirmText({ youtube: 2 }), 'Create a private playlist with 2 tracks in your YouTube Music library?');
  });
});

describe('welcome page', () => {
  const html = readFileSync(join(YTM_SRC_DIR, 'pages', 'welcome.html'), 'utf8');
  const keys = [...html.matchAll(/data-i18n="([^"]+)"[^>]*>([^<]*)</g)].map((m) => ({ key: m[1], text: m[2] }));

  test('every data-i18n key exists, and the HTML default text is the English text', () => {
    assert.ok(keys.length >= 25, `found ${keys.length} translatable elements`);
    for (const { key, text } of keys) {
      assert.ok(Object.hasOwn(EN, key), `${key} in EN`);
      assert.ok(Object.hasOwn(HU, key), `${key} in HU`);
      assert.equal(text, EN[key], `${key}: HTML text matches the dictionary`);
    }
  });

  test('localizePage swaps every marked element and <html lang>', () => {
    const doc = createFakeDocument();
    for (const { key, text } of keys.slice(0, 5)) {
      const el = doc.createElement('span');
      el.setAttribute('data-i18n', key);
      el.textContent = text;
      doc.body.appendChild(el);
    }
    setLang('hu');
    localizePage(doc);
    const els = doc.querySelectorAll('[data-i18n]');
    for (const el of els) assert.equal(el.textContent, HU[el.getAttribute('data-i18n')]);
    assert.equal(doc.documentElement.getAttribute('lang'), 'hu');
  });

  test('welcomeLang: the panel choice in extension storage wins, then the browser language', async () => {
    assert.equal(WELCOME_SETTINGS_KEY, SETTINGS_KEY, 'the welcome page reads the panel settings key');
    const api = createFakeExt();
    assert.equal(await welcomeLang({ api, nav: { language: 'hu-HU' } }), 'hu');
    assert.equal(await welcomeLang({ api, nav: { language: 'en-US' } }), 'en');
    await api.storage.local.set({ 'sonara.ytm.settings': JSON.stringify({ ui: { tab: 'mix', lang: 'hu' } }) });
    assert.equal(await welcomeLang({ api, nav: { language: 'en-US' } }), 'hu');
    await api.storage.local.set({ 'sonara.ytm.settings': '{broken' });
    assert.equal(await welcomeLang({ api, nav: { language: 'hu' } }), 'hu');
    assert.equal(await welcomeLang({ api: null, nav: { language: 'en' } }), 'en');
  });

  test('status texts, tip and detected lines in Hungarian', () => {
    setLang('hu');
    assert.equal(viewFor('granted').text, 'Hozzáférés megadva');
    assert.equal(viewFor('missing').grantLabel, 'Hozzáférés megadása');
    assert.match(browserTip('firefox'), /Kitűzés az eszköztárra/);
    assert.deepEqual(detectedLines({ ollama: { running: true, models: [{ id: 'qwen3:8b' }] }, lmstudio: { running: false } }),
      ['Ollama: fut, qwen3:8b', 'LM Studio: nem fut']);
  });

  test('startWelcomePage: Hungarian browser → the whole page and the live status switch to Hungarian', async () => {
    const doc = createFakeDocument();
    for (const [tag, id, key] of [['button', 'grant', 'welcome.grant'], ['span', 'access-status', 'welcome.status.checking'], ['button', 'open-ytm', 'welcome.s2.open'], ['p', 'browser-tip', 'welcome.footer.tip'], ['p', 'lead', 'welcome.lead']]) {
      const el = doc.createElement(tag);
      el.id = id;
      el.setAttribute('data-i18n', key);
      el.textContent = EN[key];
      doc.body.appendChild(el);
    }
    const [w] = await startWelcomePage({ doc, api: createFakeExt({ granted: true }), nav: { language: 'hu-HU' } });
    await w.ready;
    assert.equal(getLang(), 'hu');
    assert.equal(doc.getElementById('lead').textContent, HU['welcome.lead']);
    assert.equal(doc.getElementById('access-status').textContent, 'Hozzáférés megadva');
    assert.equal(doc.getElementById('grant').textContent, 'Hozzáférés megadva');
    assert.match(doc.getElementById('browser-tip').textContent, /^Tipp:/);
  });
});

test('deck overlay follows the frame browser language', () => {
  const doc = createFakeDocument();
  showConnectOverlay({ doc, deck: 'B', lang: 'hu', onTap: () => true });
  assert.match(doc.getElementById('sonara-connect').textContent, /^Kattints ide: Deck B csatlakoztatása/);
  const doc2 = createFakeDocument();
  showConnectOverlay({ doc: doc2, deck: 'A', onTap: () => true });
  assert.match(doc2.getElementById('sonara-connect').textContent, /^Tap to connect Deck A/);
});
