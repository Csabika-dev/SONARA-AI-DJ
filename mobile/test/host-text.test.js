import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import en from '../src/i18n/en.js';
import hu from '../src/i18n/hu.js';
import { setLocale } from '../src/i18n/index.js';
import { HOST_TEXT_KEYS, hostText, profileLabel } from '../src/i18n/host.js';
import { isUnknownCommandError } from '../src/live.js';
import { moodLabel } from '../src/moods.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');

afterEach(() => setLocale('en'));

describe('hostText (English text from the computer)', () => {
  test('every key it can produce exists in both languages', () => {
    for (const k of HOST_TEXT_KEYS) {
      assert.ok(k in en, `en misses ${k}`);
      assert.ok(k in hu, `hu misses ${k}`);
    }
  });

  test('English: unchanged', () => {
    assert.equal(hostText('Planning the journey'), 'Planning the journey');
    assert.equal(hostText('Smooth blend into Song A'), 'Smooth blend into Song A');
  });

  test('status line in Hungarian', () => {
    setLocale('hu');
    assert.equal(hostText('Planning the journey'), 'Tervezzük a szett ívét');
    assert.equal(hostText('Finding music'), 'Zenét keresünk');
    assert.equal(hostText('Ready'), 'Kész');
    assert.equal(hostText('Picking the first track…'), 'Választjuk az első számot…');
    assert.equal(hostText('Playing Song A'), 'Most szól: Song A');
    // A transition inside a status line is translated too.
    assert.equal(hostText('Skipping: Straight cut into Song B'), 'Ugrás: Éles vágás ide: Song B');
  });

  test('transition sentences keep the title', () => {
    setLocale('hu');
    assert.equal(hostText('Smooth blend into Song A (Remix)'), 'Lágy átkeverés ide: Song A (Remix)');
    assert.equal(hostText('Bass swap into the next track'), 'Bass swap ide: a következő szám');
    assert.equal(hostText('Echo out, then X'), 'Echo out, utána: X');
  });

  test('command errors', () => {
    setLocale('hu');
    assert.equal(hostText('Nothing is playing — start a session first'), 'Most nem szól semmi – előbb indíts egy szettet');
    assert.equal(hostText("Couldn't skip: Nothing is playing"), 'Sikertelen ugrás: Most nem szól semmi');
    assert.equal(hostText('Host not connected'), 'A DJ-gép nincs csatlakozva');
  });

  test('unknown text, empty and non-strings come back unchanged', () => {
    setLocale('hu');
    assert.equal(hostText('Something new from a newer host'), 'Something new from a newer host');
    assert.equal(hostText('Unknown command: like'), 'Unknown command: like');
    assert.equal(hostText(''), '');
    assert.equal(hostText(null), null);
    assert.equal(hostText(undefined), undefined);
    // Already translated text is left alone.
    assert.equal(hostText('Nincs kapcsolat a gépeddel.'), 'Nincs kapcsolat a gépeddel.');
  });

  test('isUnknownCommandError still matches the raw English message', () => {
    setLocale('hu');
    assert.equal(isUnknownCommandError({ message: 'Unknown command: like' }), true);
  });

  test('Play screen and toasts use it', () => {
    const play = read('src/screens/PlayScreen.js');
    assert.match(play, /hostText\(s\.status\)/);
    assert.match(play, /hostText\(s\.transition\.label\)/);
    assert.match(read('src/remote.js'), /text: hostText\(text\)/);
  });
});

describe('sound profile names', () => {
  test('built-in ids are translated, custom profiles keep their names', () => {
    setLocale('hu');
    assert.equal(profileLabel({ id: 'balanced', name: 'Balanced' }), 'Kiegyensúlyozott');
    assert.equal(profileLabel({ id: 'night', name: 'Night Mode' }), 'Éjszakai mód');
    assert.equal(profileLabel({ id: 'festival', name: 'Festival' }), 'Fesztivál');
    assert.equal(profileLabel({ id: 'balanced', name: 'My balanced', custom: true }), 'My balanced');
    assert.equal(profileLabel({ id: 'custom-123', name: 'Party' }), 'Party');
    assert.equal(profileLabel({ id: 'toString', name: 'X' }), 'X');
    assert.equal(profileLabel(null), '');
    setLocale('en');
    assert.equal(profileLabel({ id: 'night', name: 'Night Mode' }), 'Night Mode');
  });

  test('all 8 built-in ids have keys in both languages', () => {
    for (const id of ['club', 'hard-bass', 'subwoofer', 'techno', 'festival', 'studio', 'balanced', 'night']) {
      assert.ok(`profile.${id}` in en && `profile.${id}` in hu, id);
    }
    assert.match(read('src/screens/SoundScreen.js'), /profileLabel\(p\)/);
  });
});

describe('engine placeholder mood labels', () => {
  test('"Custom" and "Saved journey" are translated; real custom words stay', () => {
    setLocale('hu');
    assert.equal(moodLabel({ id: 'custom', label: 'Custom' }), 'Egyéni');
    assert.equal(moodLabel({ id: 'custom' }), 'Egyéni');
    assert.equal(moodLabel({ id: 'custom', label: 'Saved journey' }), 'Mentett ív');
    assert.equal(moodLabel({ id: 'custom', label: 'start chill, build up' }), 'start chill, build up');
    setLocale('en');
    assert.equal(moodLabel({ id: 'custom', label: 'Custom' }), 'Custom');
    assert.equal(moodLabel({ id: 'custom' }), 'Custom');
  });
});

describe('Hungarian wording', () => {
  test('Like / Dislike use the desktop "Tetszik" vocabulary', () => {
    for (const k of Object.keys(hu).filter((k) => k.startsWith('feedback.') || k.startsWith('taste.'))) {
      assert.doesNotMatch(hu[k], /Elutasít|Kedvel/, k);
    }
    assert.equal(hu['taste.dislikedSkipped'], 'Nem tetszik, átugorva. A DJ kevesebb ilyet fog játszani.');
    assert.doesNotMatch(hu['feedback.dislikeA11y'], /ugorj/);
  });

  test('too-many-phones banner says what to close', () => {
    assert.match(hu['banner.tooMany'], /Zárd be az alkalmazást/);
  });
});

describe('slider head layout', () => {
  test('a long value cannot run past the card edge', () => {
    const ui = read('src/components/ui.js');
    assert.match(ui, /sliderHead: \{[^}]*flexWrap: 'wrap'/);
    assert.match(ui, /sliderHeadLabel: \{[^}]*flexShrink: 1/);
    assert.match(ui, /sliderValue: \{[^}]*flexShrink: 0/);
  });
});
