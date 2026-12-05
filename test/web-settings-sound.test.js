// Settings dialog (section navigation, links to the Sound panel / Remix Studio), the Sound drawer as a modal audio
// panel (dialog semantics, opener state, bipolar EQ sliders, meters that only write on change), the YouTube Music
// checklist's progress badge and the Save set dialog's styles (in web/styles/settings.css, not injected).

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeDocument, FakeElement } from './ytm-helpers.js';
import { setLanguage } from '../web/i18n/index.js';
import { fakeProfiles } from './web-fakes.js';

const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');

let saved;
let doc;
beforeEach(() => {
  saved = { document: globalThis.document, Node: globalThis.Node, raf: globalThis.requestAnimationFrame, location: globalThis.location };
  globalThis.location = { port: '4870', protocol: 'http:' };
  doc = createFakeDocument();
  const make = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = make(tag);
    if (el.style && typeof el.style.setProperty !== 'function') el.style.setProperty = (k, v) => { el.style[k] = v; };
    if (typeof el.toggleAttribute !== 'function') {
      el.toggleAttribute = (name, on) => { if (on) el.setAttribute(name, ''); else el.removeAttribute(name); return on; };
    }
    if (tag === 'dialog') {
      el.open = false;
      el.showModal = () => { el.open = true; };
      el.close = () => { el.open = false; el.dispatchEvent(new Event('close')); };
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
  if (saved.location === undefined) delete globalThis.location; else globalThis.location = saved.location;
  for (const d of opened.splice(0)) if (d.open) d.close(); // stops the dialog's pollers
});
const opened = [];

const services = (extra = {}) => ({
  health: async () => ({ musicDir: '' }), hostInfo: async () => ({ pairingCode: '123456' }),
  libraryProgress: () => ({ total: 4, analysed: 3 }), ...extra,
});

describe('Settings dialog', () => {
  test('sections in a fixed order, one nav entry per section, the first one current', async () => {
    const { createSettingsPanel } = await import('../web/ui/settingsPanel.js');
    const panel = createSettingsPanel({ services: services(), languageSwitch: doc.createElement('div') });
    opened.push(panel.el);
    await panel.open();
    const ids = panel.el.querySelectorAll('section').map((s) => s.id);
    assert.deepEqual(ids, ['settings-sec-library', 'settings-sec-ai', 'settings-sec-audio', 'settings-sec-phone', 'settings-sec-remix', 'settings-sec-language']);
    const items = panel.el.querySelectorAll('a.settings-nav-item');
    assert.deepEqual(items.map((a) => a.textContent), ['Music library', 'AI & local models', 'Audio output', 'Phone remote', 'Remix engine', 'Language']);
    assert.deepEqual(items.map((a) => a.getAttribute('href')), ids.map((id) => `#${id}`));
    assert.equal(items[0].getAttribute('aria-current'), 'true');
    assert.equal(panel.el.querySelector('nav').getAttribute('aria-label'), 'Settings sections');
    for (const s of panel.el.querySelectorAll('section')) assert.ok(s.getAttribute('aria-labelledby'), `${s.id} is labelled by its heading`);
    // The library line carries a percent next to the sentence.
    assert.equal(panel.el.querySelector('.settings-lib-pct').textContent, '75%');
    // Ids other modules focus (welcome guide → openSettings('ai-provider')) are still there.
    for (const id of ['ai-provider', 'ai-model', 'music-dir', 'output-device']) assert.ok(panel.el.querySelector(`#${id}`), id);
  });

  test('a click on a nav entry marks it current and focuses its section heading', async () => {
    const { createSettingsPanel } = await import('../web/ui/settingsPanel.js');
    const panel = createSettingsPanel({ services: services() });
    opened.push(panel.el);
    await panel.open();
    const phone = panel.el.querySelectorAll('a.settings-nav-item').find((a) => a.textContent === 'Phone remote');
    phone.dispatchEvent(Object.assign(new Event('click'), { preventDefault() {} }));
    assert.equal(phone.getAttribute('aria-current'), 'true');
    assert.equal(panel.el.querySelectorAll('a.settings-nav-item[aria-current]').length, 1);
    assert.equal(doc.activeElement, panel.el.querySelector('#settings-sec-phone').querySelector('h3'));
  });

  test('blocks other modules append (the welcome guide) get a nav entry when the dialog opens', async () => {
    const { createSettingsPanel } = await import('../web/ui/settingsPanel.js');
    const { mountWelcomeButton } = await import('../web/ui/onboarding.js');
    const panel = createSettingsPanel({ services: services() });
    mountWelcomeButton(panel.el, () => {});
    opened.push(panel.el);
    await panel.open();
    const labels = panel.el.querySelectorAll('a.settings-nav-item').map((a) => a.textContent);
    assert.equal(labels.at(-1), 'Welcome guide');
  });

  test('Open Sound panel / Open Remix Studio close Settings and use the services', async () => {
    const { createSettingsPanel } = await import('../web/ui/settingsPanel.js');
    const calls = [];
    const panel = createSettingsPanel({ services: services({ openSound: () => calls.push('sound'), openRemix: () => calls.push('remix') }) });
    opened.push(panel.el);
    await panel.open();
    const buttons = panel.el.querySelectorAll('button');
    buttons.find((b) => b.textContent === 'Open Sound panel').click();
    assert.equal(panel.el.open, false);
    opened.push(panel.el);
    await panel.open();
    buttons.find((b) => b.textContent === 'Open Remix Studio').click();
    assert.deepEqual(calls, ['sound', 'remix']);
  });

  test('without the services the links use the page’s own buttons', async () => {
    const { createSettingsPanel } = await import('../web/ui/settingsPanel.js');
    const clicks = [];
    const soundBtn = doc.createElement('button');
    soundBtn.setAttribute('aria-controls', 'sound-drawer');
    soundBtn.addEventListener('click', () => clicks.push('sound'));
    const remixTab = doc.createElement('button');
    remixTab.id = 'tab-remix';
    remixTab.addEventListener('click', () => clicks.push('remix'));
    doc.body.append(soundBtn, remixTab);
    const panel = createSettingsPanel({ services: services() });
    const buttons = panel.el.querySelectorAll('button');
    buttons.find((b) => b.textContent === 'Open Sound panel').click();
    buttons.find((b) => b.textContent === 'Open Remix Studio').click();
    assert.deepEqual(clicks, ['sound', 'remix']);
  });

  test('the Sound link leaves focus inside the opened Sound drawer (modal), not on the header button', async () => {
    const { createSettingsPanel } = await import('../web/ui/settingsPanel.js');
    const { createSoundDrawer } = await import('../web/ui/soundDrawer.js');
    const opener = doc.createElement('button');
    opener.setAttribute('aria-controls', 'sound-drawer');
    const overlays = doc.createElement('div');
    doc.body.append(opener, overlays);
    const drawer = createSoundDrawer({ controller: controller(), bands: fakeProfiles().GRAPHIC_BANDS });
    overlays.append(drawer.el);
    opener.addEventListener('click', () => drawer.open());
    const panel = createSettingsPanel({ services: services() });
    opened.push(panel.el);
    await panel.open();
    panel.el.querySelectorAll('button').find((b) => b.textContent === 'Open Sound panel').click();
    assert.equal(drawer.isOpen(), true);
    assert.notEqual(doc.activeElement, opener);
    assert.ok(drawer.el.contains(doc.activeElement), 'focus is inside #sound-drawer');
    drawer.close();
  });

  test('Remix Studio switched off: no Remix engine section or nav entry, and the link never opens the view', async () => {
    const { createSettingsPanel } = await import('../web/ui/settingsPanel.js');
    const calls = [];
    const panel = createSettingsPanel({ services: services({ remixAvailable: () => false, openRemix: () => calls.push('remix') }) });
    opened.push(panel.el);
    await panel.open();
    assert.equal(panel.el.querySelector('#settings-sec-remix').hidden, true);
    const labels = panel.el.querySelectorAll('a.settings-nav-item').map((a) => a.textContent);
    assert.equal(labels.includes('Remix engine'), false);

    // Fallback path (no services): a hidden Remix tab is never clicked.
    const clicks = [];
    const remixTab = doc.createElement('button');
    remixTab.id = 'tab-remix';
    remixTab.hidden = true;
    remixTab.addEventListener('click', () => clicks.push('remix'));
    doc.body.append(remixTab);
    const plain = createSettingsPanel({ services: services() });
    opened.push(plain.el);
    await plain.open();
    assert.equal(plain.el.querySelector('#settings-sec-remix').hidden, true);
    plain.el.querySelectorAll('button').find((b) => b.textContent === 'Open Remix Studio').click();
    assert.deepEqual(clicks, []);
  });

  test('status-dot tones for local backends and the planner', async () => {
    const { backendTone, plannerTone } = await import('../web/ui/settingsPanel.js');
    assert.equal(backendTone({ running: true, models: [{ id: 'qwen3:8b' }] }), 'ok');
    assert.equal(backendTone({ running: true, models: [] }), 'next');
    assert.equal(backendTone({ running: false }), '');
    assert.equal(backendTone({ running: false, error: 'forbidden (403)' }), 'error');
    assert.equal(backendTone(null), '');
    assert.equal(plannerTone({ active: 'local' }), 'ok');
    assert.equal(plannerTone({ active: 'claude' }), 'ok');
    assert.equal(plannerTone({ active: 'builtin', provider: 'builtin' }), '');
  });

  test('Hungarian: section names and links are translated', async () => {
    setLanguage('hu', { doc: null });
    const { createSettingsPanel } = await import('../web/ui/settingsPanel.js');
    const panel = createSettingsPanel({ services: services() });
    opened.push(panel.el);
    await panel.open();
    const labels = panel.el.querySelectorAll('a.settings-nav-item').map((a) => a.textContent);
    assert.deepEqual(labels.slice(0, 5), ['Zenegyűjtemény', 'AI és helyi modellek', 'Hangkimenet', 'Telefonos távirányító', 'Remixmotor']);
    assert.match(panel.el.textContent, /Hangzás panel megnyitása/);
    assert.match(panel.el.textContent, /Remix Stúdió megnyitása/);
  });
});

const STATE = {
  capabilities: { eq: true }, profile: 'balanced', profiles: [{ id: 'balanced', name: 'Balanced', custom: false }],
  eq: { bass: 0, mid: 0, treble: 0 }, bassBoost: { enabled: false, amount: 0.5 },
  fx: Object.fromEntries(['reverb', 'delay', 'width', 'compressor', 'loudness', 'filter'].map((n) => [n, { enabled: n === 'reverb', amount: 0.3 }])),
  meters: { peakDb: -12, clipping: false, limiterReductionDb: -3 },
};
const controller = () => ({
  sound: { graphic: Array(10).fill(0), parametric: [{ freq: 100, gain: 0, q: 1 }, { freq: 5000, gain: 0, q: 1 }] },
  dispatch: async () => ({ ok: true }),
});

describe('Sound drawer', () => {
  test('is a modal dialog while open; the opener gets aria-expanded; focus returns on close', async () => {
    const { createSoundDrawer } = await import('../web/ui/soundDrawer.js');
    const opener = doc.createElement('button');
    opener.setAttribute('aria-controls', 'sound-drawer');
    const overlays = doc.createElement('div');
    doc.body.append(opener, overlays);
    const drawer = createSoundDrawer({ controller: controller(), bands: fakeProfiles().GRAPHIC_BANDS });
    overlays.append(drawer.el);
    assert.equal(drawer.el.getAttribute('role'), 'dialog');
    assert.equal(drawer.el.getAttribute('aria-labelledby'), 'sound-title');

    opener.focus();
    drawer.open();
    assert.equal(drawer.isOpen(), true);
    assert.equal(drawer.el.getAttribute('aria-modal'), 'true');
    assert.equal(opener.getAttribute('aria-expanded'), 'true');
    const scrim = overlays.querySelector('.drawer-scrim');
    assert.ok(scrim, 'a scrim is placed next to the panel');
    assert.notEqual(doc.activeElement, opener, 'focus moved into the panel');

    scrim.click();
    assert.equal(drawer.el.hasAttribute('aria-modal'), false);
    assert.equal(opener.getAttribute('aria-expanded'), 'false');
    assert.equal(doc.activeElement, opener, 'focus is back on the opener');
  });

  test('EQ sliders are bipolar; effects that are off are marked', async () => {
    const { createSoundDrawer } = await import('../web/ui/soundDrawer.js');
    const drawer = createSoundDrawer({ controller: controller(), bands: fakeProfiles().GRAPHIC_BANDS });
    drawer.el.hidden = false;
    drawer.update(STATE);
    const bipolar = drawer.el.querySelectorAll('input.bipolar');
    assert.equal(bipolar.length, 3 + 10 + 2, 'tone ×3, graphic ×10, parametric gain ×2');
    for (const i of bipolar) assert.equal(Number(i.getAttribute('min') ?? i.min), -12);
    const rows = drawer.el.querySelectorAll('.fx-row');
    assert.equal(rows.filter((r) => r.classList.contains('is-off')).length, rows.length - 1, 'only reverb is on');
  });

  test('meters: limiter gain reduction fill, and the styles are written only when a value changed', async () => {
    const { createSoundDrawer, grFill } = await import('../web/ui/soundDrawer.js');
    assert.equal(grFill(0), 0);
    assert.equal(grFill(-3), 0.25);
    assert.equal(grFill(-24), 1);
    assert.equal(grFill(Number.NaN), 0);

    const drawer = createSoundDrawer({ controller: controller(), bands: fakeProfiles().GRAPHIC_BANDS });
    drawer.el.hidden = false;
    const peak = drawer.el.querySelector('.sound-peak').querySelector('.meter-fill');
    const gr = drawer.el.querySelector('.sound-gr-fill');
    let writes = 0;
    for (const el of [peak, gr]) {
      let v = '';
      Object.defineProperty(el.style, 'transform', { get: () => v, set: (x) => { writes += 1; v = x; } });
    }
    drawer.update(STATE);
    assert.equal(peak.style.transform, 'scaleX(0.75)');
    assert.equal(gr.style.transform, 'scaleX(0.25)');
    assert.equal(writes, 2);
    drawer.update(STATE);
    drawer.update(STATE);
    assert.equal(writes, 2, 'an unchanged level writes nothing');
    drawer.update({ ...STATE, meters: { ...STATE.meters, peakDb: -6 } });
    assert.equal(writes, 3);
    assert.match(drawer.el.textContent, /Limiter −3 dB/);
  });
});

describe('YouTube Music (full mixing) checklist', () => {
  test('the header badge says which step of four, then Ready to mix', async () => {
    const { createCaptureSetupPanel } = await import('../web/ui/captureSetupPanel.js');
    const { initialSetupState } = await import('../web/captureSetup.js');
    const panel = createCaptureSetupPanel({ setup: { canFocus: () => true } });
    const badge = panel.el.querySelector('.setup-progress');
    panel.update(initialSetupState());
    assert.equal(badge.textContent, 'Step 1 of 4');
    const deck = { open: true, ready: true, connected: false };
    panel.update({ ...initialSetupState(), extension: 'found', decks: { A: deck, B: deck } });
    assert.equal(badge.textContent, 'Step 3 of 4');
    const on = { open: true, ready: true, connected: true };
    panel.update({ ...initialSetupState(), extension: 'found', decks: { A: on, B: on } });
    assert.equal(badge.textContent, 'Ready to mix');
    assert.ok(badge.classList.contains('badge-success'));
    assert.ok(!badge.classList.contains('badge-accent'));
  });
});

describe('Save set dialog styles', () => {
  test('live in settings.css; the module injects no <style>', async () => {
    const { createSaveSetButton } = await import('../web/ui/saveSetDialog.js');
    createSaveSetButton({ getSetlist: () => null });
    assert.equal(doc.head.querySelectorAll('style').length, 0);
    const js = read('web/ui/saveSetDialog.js');
    assert.doesNotMatch(js, /createElement\('style'\)|textContent = CSS/);
    const css = read('web/styles/settings.css');
    for (const sel of ['.save-set-list', '.save-set-links', '.save-set-btn', '.save-set-last-set']) assert.ok(css.includes(sel), sel);
  });
});
