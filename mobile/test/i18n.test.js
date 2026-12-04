import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import en from '../src/i18n/en.js';
import hu from '../src/i18n/hu.js';
import {
  DEFAULT_LOCALE,
  LOCALES,
  getLocale,
  pickDeviceLocale,
  placeholders,
  pluralCategory,
  resolveLocale,
  setLocale,
  subscribe,
  t,
  translate,
} from '../src/i18n/index.js';
import { describeConnection, pair, PairingError, createRemoteClient } from '../src/client.js';
import { providerLabel, soundNote } from '../src/provider.js';
import { listeningAhead, plannerLabel, tasteToast } from '../src/live.js';
import { MOODS, MOOD_IDS, moodLabel } from '../src/moods.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const forms = (v) => (typeof v === 'string' ? [v] : Object.values(v));
const placeholderSet = (v) => [...new Set(forms(v).flatMap(placeholders))].sort();

afterEach(() => setLocale('en'));

describe('dictionaries', () => {
  test('English is the default and both languages are offered', () => {
    assert.equal(DEFAULT_LOCALE, 'en');
    assert.deepEqual([...LOCALES], ['en', 'hu']);
    assert.equal(getLocale(), 'en');
  });

  test('every English key exists in Hungarian (no missing keys)', () => {
    const missing = Object.keys(en).filter((k) => !Object.prototype.hasOwnProperty.call(hu, k));
    assert.deepEqual(missing, []);
  });

  test('Hungarian has no keys English does not know', () => {
    const extra = Object.keys(hu).filter((k) => !Object.prototype.hasOwnProperty.call(en, k));
    assert.deepEqual(extra, []);
  });

  test('placeholders match between English and Hungarian', () => {
    for (const k of Object.keys(en)) {
      assert.deepEqual(placeholderSet(hu[k]), placeholderSet(en[k]), `placeholder mismatch in ${k}`);
    }
  });

  test('plural entries have the same shape and every form keeps {count}', () => {
    for (const k of Object.keys(en)) {
      assert.equal(typeof hu[k], typeof en[k], `${k}: string vs plural object`);
      if (typeof en[k] === 'object') {
        for (const d of [en, hu]) {
          assert.equal(typeof d[k].one, 'string', `${k}.one`);
          assert.equal(typeof d[k].other, 'string', `${k}.other`);
          for (const f of forms(d[k])) assert.match(f, /\{count\}/, `${k} form without {count}`);
        }
      }
    }
  });

  test('no empty strings, no untranslated copy of long English sentences', () => {
    for (const d of [en, hu]) {
      for (const [k, v] of Object.entries(d)) for (const f of forms(v)) assert.ok(f.trim(), `${k} is empty`);
    }
    // Long sentences must be translated; short ones may legitimately match (genre names, BPM, EQ, START).
    const same = Object.keys(en).filter((k) => typeof en[k] === 'string' && en[k].split(' ').length > 3 && en[k] === hu[k]);
    assert.deepEqual(same, []);
  });

  test('mood names follow the agreed Hungarian wording', () => {
    const label = (id) => translate('hu', `mood.${id}.label`);
    for (const genre of ['techno', 'house', 'edm', 'rnb', 'hiphop', 'chill']) {
      assert.equal(label(genre), en[`mood.${genre}.label`], `${genre} stays a genre name`);
    }
    assert.equal(label('late-night'), 'Késő este');
    assert.equal(label('summer'), 'Nyár');
    assert.equal(label('melancholic'), 'Melankolikus');
    assert.equal(label('high-energy'), 'Pörgős');
    assert.equal(label('focus'), 'Fókusz');
    assert.equal(label('custom'), 'Egyéni');
  });

  test('DJ terms stay as Hungarian DJs use them', () => {
    assert.match(hu['play.quickEq'], /EQ/);
    assert.match(hu['ctl.bassBoost'], /Bass boost/);
  });

  test('every mood, tab, band, effect and phase key used dynamically exists', () => {
    const keys = [
      ...MOOD_IDS.flatMap((id) => [`mood.${id}.label`, `mood.${id}.hint`]),
      ...['play', 'mood', 'sound'].map((id) => `tab.${id}`),
      ...['bass', 'mid', 'treble'].map((b) => `ctl.${b}`),
      ...['reverb', 'delay', 'width', 'compressor', 'loudness', 'filter'].flatMap((f) => [`fx.${f}`, `fx.${f}.hint`]),
      ...['loading', 'listening', 'analysing'].map((p) => `ahead.phase.${p}`),
      ...LOCALES.map((l) => `language.${l}`),
    ];
    for (const k of keys) assert.ok(k in en, `missing ${k}`);
  });

  test("every t('…') key used in the app exists in English", () => {
    const files = [join(root, 'App.js')];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.js')) files.push(p);
      }
    };
    walk(join(root, 'src'));
    let used = 0;
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const m of text.matchAll(/\bt\(\s*'([^']+)'/g)) {
        used += 1;
        assert.ok(m[1] in en, `${f} uses unknown key ${m[1]}`);
      }
    }
    assert.ok(used > 100, `expected the UI to use t() widely, saw ${used}`);
  });

  test('screens and components take their text from i18n', () => {
    for (const f of [
      'App.js',
      'src/screens/ConnectScreen.js',
      'src/screens/PlayScreen.js',
      'src/screens/MoodScreen.js',
      'src/screens/SoundScreen.js',
      'src/components/Header.js',
      'src/components/Controls.js',
      'src/components/LiveExtras.js',
    ]) {
      assert.match(readFileSync(join(root, f), 'utf8'), /useT\(\)/, `${f} does not use useT()`);
    }
  });

  test('the language switch is on the Connect screen and in settings (Sound tab)', () => {
    assert.match(readFileSync(join(root, 'src/screens/ConnectScreen.js'), 'utf8'), /<LanguageSwitch /);
    const sound = readFileSync(join(root, 'src/screens/SoundScreen.js'), 'utf8');
    assert.match(sound, /<LanguageSwitch /);
    assert.match(sound, /t\('sound\.settings'\)/);
    const sw = readFileSync(join(root, 'src/components/LanguageSwitch.js'), 'utf8');
    assert.match(sw, /chooseLocale\(id\)/);
  });

  test('no new native dependency for language detection', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.equal('expo-localization' in (pkg.dependencies || {}), false);
    assert.equal('react-native-localize' in (pkg.dependencies || {}), false);
    const react = readFileSync(join(root, 'src/i18n/react.js'), 'utf8');
    assert.doesNotMatch(react, /expo-localization|react-native-localize/);
  });
});

describe('t()', () => {
  test('interpolates {vars}, leaves unknown placeholders alone', () => {
    assert.equal(t('pair.serverError', { status: 500 }), 'The computer answered with an error (500). Try again.');
    assert.equal(translate('hu', 'pair.serverError', { status: 503 }), 'A gép hibával válaszolt (503). Próbáld újra.');
    assert.equal(t('play.nextIn', { label: 'Bass swap' }), 'Bass swap in {time}');
    assert.equal(t('sound.saved', { name: '{x}' }), 'Saved “{x}”.');
  });

  test('falls back to English, then to the key', () => {
    const dicts = { en: { a: 'Hello {who}', p: { one: '{count} song', other: '{count} songs' } }, hu: {} };
    assert.equal(translate('hu', 'a', { who: 'DJ' }, dicts), 'Hello DJ');
    assert.equal(translate('hu', 'p', { count: 2 }, dicts), '2 songs');
    assert.equal(translate('hu', 'nope', null, dicts), 'nope');
    assert.equal(translate('xx', 'a', { who: 'x' }, dicts), 'Hello x');
    assert.equal(t('no.such.key'), 'no.such.key');
  });

  test('plural forms', () => {
    assert.equal(pluralCategory('en', 1), 'one');
    assert.equal(pluralCategory('en', 2), 'other');
    assert.equal(pluralCategory('hu', 1), 'one');
    assert.equal(pluralCategory('hu', 5), 'other');
    assert.equal(t('play.songsA11y', { count: 1 }), '1 song played');
    assert.equal(t('play.songsA11y', { count: 0 }), '0 songs played');
    assert.equal(t('play.songsA11y', { count: 12 }), '12 songs played');
    // Hungarian keeps the noun singular after a number.
    assert.equal(translate('hu', 'play.songsA11y', { count: 1 }), '1 dal szólt eddig');
    assert.equal(translate('hu', 'play.songsA11y', { count: 12 }), '12 dal szólt eddig');
    // No count: the "other" form.
    assert.equal(t('play.songsA11y'), '{count} songs played');
  });
});

describe('locale detection and switching', () => {
  test('hu* tags map to Hungarian, everything else to English', () => {
    for (const tag of ['hu', 'HU', 'hu-HU', 'hu_HU', 'hu-RO', ' hu-hu ']) assert.equal(resolveLocale(tag), 'hu', tag);
    for (const tag of ['en', 'en-US', 'de-DE', 'hun', 'chu', '', null, undefined, 42]) assert.equal(resolveLocale(tag), 'en', String(tag));
  });

  test('pickDeviceLocale uses the first usable candidate', () => {
    assert.equal(pickDeviceLocale([null, '', 'hu_HU', 'en-US']), 'hu');
    assert.equal(pickDeviceLocale(['en-GB', 'hu-HU']), 'en');
    assert.equal(pickDeviceLocale([]), 'en');
    assert.equal(pickDeviceLocale('hu-HU'), 'hu');
  });

  test('setLocale notifies only on a real change; unknown → English', () => {
    const seen = [];
    const off = subscribe((l) => seen.push(l));
    setLocale('hu');
    setLocale('hu');
    setLocale('hu-HU');
    setLocale('fr');
    off();
    setLocale('hu');
    assert.deepEqual(seen, ['hu', 'en']);
    assert.equal(getLocale(), 'hu');
  });
});

describe('pure modules follow the language', () => {
  test('connection line', () => {
    setLocale('hu');
    assert.equal(describeConnection({ status: 'connected', hostConnected: true }), 'Csatlakozva');
    assert.equal(describeConnection({ status: 'reconnecting', nextRetryAt: 5000 }, 2100), 'Megszakadt a kapcsolat — újrapróbálom 3 mp múlva');
    assert.equal(describeConnection({ status: 'idle' }), 'Nincs kapcsolat');
    setLocale('en');
    assert.equal(describeConnection({ status: 'reconnecting', nextRetryAt: 5000 }, 2100), 'Connection lost — trying again in 3s');
  });

  test('pairing errors carry their key and are translated', async () => {
    setLocale('hu');
    await assert.rejects(pair('', '123456'), (err) => {
      assert.ok(err instanceof PairingError);
      assert.equal(err.kind, 'bad-input');
      assert.equal(err.key, 'pair.noAddress');
      assert.equal(err.message, 'Írd be a gépeden látható címet.');
      return true;
    });
    const fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
    await assert.rejects(pair('192.168.1.20', '123456', { fetch }), (err) => {
      assert.equal(err.key, 'pair.serverError');
      assert.deepEqual(err.vars, { status: 503 });
      assert.equal(err.message, 'A gép hibával válaszolt (503). Próbáld újra.');
      // The screen can show it again in English after a switch.
      assert.equal(translate('en', err.key, err.vars), 'The computer answered with an error (503). Try again.');
      return true;
    });
    const down = async () => {
      throw new Error('net');
    };
    await assert.rejects(pair('192.168.1.20', '123456', { fetch: down }), (err) => {
      assert.equal(err.message, 'Ezen a címen nem érem el a SONARA alkalmazást: 192.168.1.20:4870. Ellenőrizd a címet, és hogy a telefonod ugyanazon a Wi-Fi-n van-e.');
      return true;
    });
  });

  test('command errors (offline) are translated', async () => {
    setLocale('hu');
    const client = createRemoteClient({ WebSocket: class {} });
    await assert.rejects(client.send('skip'), (err) => {
      assert.equal(err.kind, 'offline');
      assert.equal(err.message, 'Nincs kapcsolat a gépeddel.');
      return true;
    });
  });

  test('provider, sound notes, taste toasts, listening ahead, planner', () => {
    setLocale('hu');
    assert.equal(providerLabel('local'), 'Saját zenéid');
    assert.equal(providerLabel('youtube'), 'YouTube Music');
    assert.equal(providerLabel('toString'), null);
    assert.match(soundNote({ provider: 'local', capabilities: {} }), /nem érhetők el/);
    assert.equal(tasteToast('like', false, { ok: true, result: { liked: true } }), 'Tetszik. A DJ több ilyet fog játszani.');
    const v = listeningAhead({ next: { title: 'X', analysis: { status: 'running', progress: 0.4, phase: 'analysing' } } });
    assert.equal(v.label, 'Elemzés · 40%');
    assert.equal(listeningAhead({ next: { analysis: { status: 'ready' } } }).title, 'Ismeretlen cím');
    assert.equal(plannerLabel({ running: true, journey: { source: 'local' } }), 'Helyi AI');
    assert.equal(plannerLabel({ running: true, journey: { source: 'constructor' } }), null);
  });

  test('moods: ids stay, labels follow the language', () => {
    setLocale('hu');
    assert.deepEqual(
      MOODS.map((m) => m.id),
      [...MOOD_IDS]
    );
    assert.equal(MOODS.find((m) => m.id === 'late-night').label, 'Késő este');
    assert.equal(MOODS.find((m) => m.id === 'techno').label, 'Techno');
    assert.equal(moodLabel({ id: 'summer', label: 'Summer' }), 'Nyár');
    assert.equal(moodLabel({ id: 'custom', label: 'start chill, build up' }), 'start chill, build up');
    setLocale('en');
    assert.equal(MOODS.find((m) => m.id === 'late-night').label, 'Late Night');
    assert.equal(moodLabel({ id: 'summer', label: 'Summer vibes' }), 'Summer vibes');
    assert.equal(moodLabel({ id: 'summer' }), 'Summer');
    assert.equal(moodLabel(null), null);
  });
});
