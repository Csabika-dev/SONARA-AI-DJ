// The desktop views in Hungarian: built on a fake DOM, they show Hungarian text (no English UI sentence left over)
// and switch back to English in place.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDocument, FakeElement } from './ytm-helpers.js';
import { setLanguage } from '../web/i18n/index.js';
import { MOODS } from '../src/engine/moods.js';
import { fakeProfiles } from './web-fakes.js';

let saved;
beforeEach(() => {
  saved = { document: globalThis.document, Node: globalThis.Node, raf: globalThis.requestAnimationFrame };
  const doc = createFakeDocument();
  // The views use a few DOM calls the shared fake lacks: add them to every element it makes.
  const make = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = make(tag);
    if (el.style && typeof el.style.setProperty !== 'function') el.style.setProperty = (k, v) => { el.style[k] = v; };
    if (typeof el.toggleAttribute !== 'function') {
      el.toggleAttribute = (name, on) => { if (on) el.setAttribute(name, ''); else el.removeAttribute(name); return on; };
    }
    return el;
  };
  globalThis.document = doc;
  globalThis.Node = FakeElement;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
});
afterEach(() => {
  setLanguage('en', { doc: null });
  globalThis.document = saved.document;
  globalThis.Node = saved.Node;
  globalThis.requestAnimationFrame = saved.raf;
});

const BASE_STATE = {
  running: false, paused: false, provider: 'local', capabilities: { eq: true, fx: true, tempo: true },
  mood: { id: 'late-night', label: 'Late Night' }, intensity: 0.5, energy: 0, track: null, upcoming: [], next: null,
  transition: null, session: { startedAt: null, elapsed: 0, tracksPlayed: 0 }, volume: 0.8,
  eq: { bass: 0, mid: 0, treble: 0 }, bassBoost: { enabled: false, amount: 0.5 }, profile: 'balanced',
  profiles: [{ id: 'balanced', name: 'Balanced', custom: false }, { id: 'night', name: 'Night Mode', custom: false }, { id: 'custom-x', name: 'My room', custom: true }],
  fx: Object.fromEntries(['reverb', 'delay', 'width', 'compressor', 'loudness', 'filter'].map((n) => [n, { enabled: false, amount: 0.3 }])),
  meters: { peakDb: -6, clipping: false, limiterReductionDb: 0 }, output: { deviceId: '', label: 'System default' }, status: 'Ready',
};

function fakeController() {
  return {
    prefs: { moodId: 'late-night', text: '', intensity: 0.5 },
    sound: { graphic: Array(10).fill(0), parametric: [{ freq: 100, gain: 0, q: 1 }, { freq: 5000, gain: 0, q: 1 }] },
    dispatch: async () => ({ ok: true }),
    subscribe: () => () => {},
    getState: () => BASE_STATE,
  };
}

// English UI words that must not survive in Hungarian (track titles, brand and DJ terms are allowed).
const ENGLISH = /\b(Settings|Choose|Pick a mood|Source|Intensity|Your music|Profile|Tone|Effects|Flatten|Save current|Music folder|Library|Audio output|Phone remote|Refresh|Forget|Check again|Open decks|Connect decks|Ready to mix|Stopped responding|What’s the vibe)\b/;

describe('views in Hungarian', () => {
  test('Start view: title, mood names, sources, START', async () => {
    setLanguage('hu', { doc: null });
    const { createStartView } = await import('../web/ui/startView.js');
    const view = createStartView({ controller: fakeController(), moods: MOODS, getSource: () => 'local', setSource: async () => {} });
    view.update(BASE_STATE);
    const text = view.el.textContent;
    assert.match(text, /Milyen hangulat legyen ma este\?/);
    assert.match(text, /Késő este/);
    assert.match(text, /Pörgős/);
    assert.match(text, /Techno/, 'genre names stay');
    assert.match(text, /Saját zenéd/);
    assert.match(text, /INDÍTÁS/);
    assert.doesNotMatch(text, ENGLISH);
    setLanguage('en', { doc: null });
    view.update(BASE_STATE);
    assert.match(view.el.textContent, /What’s the vibe tonight\?/);
    assert.match(view.el.textContent, /Late Night/);
    assert.match(view.el.textContent, /START/);
  });

  test('Sound drawer: sections, built-in profile names, meter', async () => {
    setLanguage('hu', { doc: null });
    const { createSoundDrawer } = await import('../web/ui/soundDrawer.js');
    const drawer = createSoundDrawer({ controller: fakeController(), bands: fakeProfiles().GRAPHIC_BANDS });
    drawer.el.hidden = false;
    drawer.update(BASE_STATE);
    const text = drawer.el.textContent;
    for (const s of ['Hangzás', 'Hangszín', 'Basszuskiemelés', 'Grafikus EQ', 'Effektek', 'Kiegyensúlyozott', 'Éjszakai mód', 'My room', 'Limiter pihen']) {
      assert.ok(text.includes(s), s);
    }
    assert.doesNotMatch(text, ENGLISH);
  });

  test('Settings dialog: blocks and language switch', async () => {
    setLanguage('hu', { doc: null });
    const { createSettingsPanel } = await import('../web/ui/settingsPanel.js');
    const { createLanguageSwitch } = await import('../web/ui/languageSwitch.js');
    const panel = createSettingsPanel({
      languageSwitch: createLanguageSwitch({ doc: null }).el,
      services: { health: async () => ({}), hostInfo: async () => ({}), libraryProgress: () => ({ total: 0, analysed: 0 }) },
    });
    const text = panel.el.textContent;
    for (const s of ['Beállítások', 'Nyelv', 'English', 'Magyar', 'Zenemappa', 'Hangkimenet', 'AI-tervező', 'Telefonos távirányító', 'Párosított telefonok elfelejtése']) {
      assert.ok(text.includes(s), s);
    }
    assert.doesNotMatch(text.replace(/Control SONARA from Claude/, ''), ENGLISH);
  });

  test('YouTube Music (full mixing) checklist', async () => {
    setLanguage('hu', { doc: null });
    const { createCaptureSetupPanel } = await import('../web/ui/captureSetupPanel.js');
    const { initialSetupState } = await import('../web/captureSetup.js');
    const panel = createCaptureSetupPanel({ setup: { canFocus: () => true } });
    const state = { ...initialSetupState(), extension: 'found', decks: { A: { open: true, ready: true }, B: { open: false } } };
    panel.update(state);
    const text = panel.el.textContent;
    for (const s of ['YouTube Music (teljes keverés)', 'Megtaláltuk.', 'Deckek megnyitása', 'Deck A', 'Még nincs csatlakozva', 'A lap nincs nyitva']) {
      assert.ok(text.includes(s), s);
    }
    assert.doesNotMatch(text, ENGLISH);
    setLanguage('en', { doc: null });
    assert.ok(panel.el.textContent.includes('Not connected yet'), 'the checklist re-renders on a switch');
  });
});
