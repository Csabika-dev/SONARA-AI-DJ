// App shell + Moods view (design overhaul, agent A): view tabs with roving focus, header readouts, mood tint and
// energy bars, the on-air row and the AI step of the welcome guide. Built on the shared fake DOM.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeDocument, FakeElement } from './ytm-helpers.js';
import { setLanguage } from '../web/i18n/index.js';
import { MOODS } from '../src/engine/moods.js';
import { journeyFromMood } from '../src/engine/journey.js';
import { rovingIndex, enterDirection, createViewTabs, engineTone, aiPlannerName, aiTone } from '../web/ui/shellNav.js';
import { moodTint, energyProfile } from '../web/ui/startView.js';
import { aiReadyText } from '../web/ui/onboarding.js';

let saved;
beforeEach(() => {
  saved = { document: globalThis.document, Node: globalThis.Node };
  const doc = createFakeDocument();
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
});
afterEach(() => {
  setLanguage('en', { doc: null });
  globalThis.document = saved.document;
  globalThis.Node = saved.Node;
});

/** Hue (0-360) of a #rrggbb colour. */
function hueOf(hex) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (!d) return 0;
  let hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (hue * 60 + 360) % 360;
}

describe('view tabs (web/ui/shellNav.js)', () => {
  test('rovingIndex: arrows wrap and skip hidden tabs, Home/End jump, other keys are ignored', () => {
    assert.equal(rovingIndex(0, 'ArrowRight', [true, true, true]), 1);
    assert.equal(rovingIndex(2, 'ArrowRight', [true, true, true]), 0);
    assert.equal(rovingIndex(0, 'ArrowLeft', [true, true, true]), 2);
    assert.equal(rovingIndex(1, 'ArrowRight', [true, true, false]), 0, 'hidden Remix tab is skipped');
    assert.equal(rovingIndex(1, 'Home', [false, true, true]), 1);
    assert.equal(rovingIndex(0, 'End', [true, true, false]), 1);
    assert.equal(rovingIndex(0, 'Enter', [true, true, true]), -1);
    assert.equal(rovingIndex(0, 'ArrowRight', []), -1);
  });

  test('enterDirection follows the tab order', () => {
    const order = ['start', 'live', 'remix'];
    assert.equal(enterDirection(order, 'start', 'remix'), 'fwd');
    assert.equal(enterDirection(order, 'remix', 'live'), 'back');
    assert.equal(enterDirection(order, null, 'start'), '');
    assert.equal(enterDirection(order, 'live', 'live'), '');
  });

  function setup() {
    const tablist = document.createElement('nav');
    const views = ['start', 'live', 'remix'].map((name) => {
      const tab = document.createElement('button');
      tab.id = `tab-${name}`;
      const panel = document.createElement('section');
      tablist.append(tab);
      return { name, tab, panel };
    });
    const selected = [];
    const tabs = createViewTabs({ tablist, views, onSelect: (n) => selected.push(n) });
    return { tablist, views, tabs, selected };
  }

  test('wires tabpanels, one tab in the Tab order, and the incoming view gets a direction', () => {
    const { views, tabs, selected } = setup();
    tabs.select('start');
    const [start, live, remix] = views;
    assert.equal(start.panel.getAttribute('role'), 'tabpanel');
    assert.equal(start.panel.id, 'view-start');
    assert.equal(start.tab.getAttribute('aria-controls'), 'view-start');
    assert.equal(remix.panel.getAttribute('aria-labelledby'), 'tab-remix');
    assert.deepEqual(views.map((v) => v.tab.getAttribute('tabindex')), ['0', '-1', '-1']);
    assert.equal(start.panel.hidden, false);
    assert.equal(live.panel.hidden, true);
    tabs.select('remix');
    assert.equal(remix.panel.dataset.enter, 'fwd');
    assert.equal(remix.tab.getAttribute('aria-selected'), 'true');
    tabs.select('start');
    assert.equal(start.panel.dataset.enter, 'back');
    tabs.select('start'); // no change: no second onSelect
    assert.deepEqual(selected, ['start', 'remix', 'start']);
    assert.equal(tabs.current, 'start');
  });

  test('an aria-disabled tab takes focus from the arrow keys but is never activated', () => {
    const { tablist, views, tabs } = setup();
    tabs.select('start');
    tabs.setDisabled('live', true);
    const [start, live, remix] = views;
    assert.equal(live.tab.getAttribute('aria-disabled'), 'true');
    start.tab.focus();
    const key = (k) => tablist.dispatchEvent(Object.assign(new Event('keydown'), { key: k }));
    key('ArrowRight');
    assert.equal(document.activeElement, live.tab);
    assert.equal(tabs.current, 'start', 'disabled Live is focused, not opened');
    live.tab.dispatchEvent(new Event('click'));
    assert.equal(tabs.current, 'start');
    key('ArrowRight');
    assert.equal(document.activeElement, remix.tab);
    assert.equal(tabs.current, 'remix');
    tabs.setDisabled('live', false);
    assert.equal(live.tab.hasAttribute('aria-disabled'), false);
    live.tab.dispatchEvent(new Event('click'));
    assert.equal(tabs.current, 'live');
  });

  test('the disabled-tab hint is described only while the tab is disabled', () => {
    const { views, tabs } = setup();
    const live = views[1];
    live.tab.setAttribute('aria-describedby', 'tab-live-hint');
    tabs.select('start');
    tabs.setDisabled('live', true);
    assert.equal(live.tab.getAttribute('aria-describedby'), 'tab-live-hint');
    tabs.setDisabled('live', false);
    assert.equal(live.tab.hasAttribute('aria-describedby'), false, 'a playing set is not "opens when a set is playing"');
    tabs.setDisabled('live', true);
    assert.equal(live.tab.getAttribute('aria-describedby'), 'tab-live-hint');
  });

  test('a hidden tab (feature switched off) never opens, by click or select()', () => {
    const { views, tabs } = setup();
    tabs.select('start');
    const remix = views[2];
    remix.tab.hidden = true;
    remix.tab.dispatchEvent(new Event('click'));
    assert.equal(tabs.current, 'start');
    tabs.select('remix');
    assert.equal(tabs.current, 'start');
    assert.equal(remix.panel.hidden, true);
  });
});

describe('header readouts', () => {
  test('engineTone: idle, preparing, live, paused', () => {
    assert.equal(engineTone({ running: false }), 'idle');
    assert.equal(engineTone({ running: true, paused: false, track: null }), 'wait');
    assert.equal(engineTone({ running: true, paused: false, track: { id: 'a' } }), 'live');
    assert.equal(engineTone({ running: true, paused: true, track: { id: 'a' } }), 'paused');
    assert.equal(engineTone(null), 'idle');
  });

  test('aiPlannerName / aiTone read /api/health `ai` and follow the language', () => {
    assert.equal(aiPlannerName(null), '');
    assert.equal(aiTone(null), '');
    assert.equal(aiPlannerName({ active: 'local', backend: 'ollama', model: 'llama3.2:3b' }), 'llama3.2:3b');
    assert.equal(aiPlannerName({ active: 'local' }), 'Local model');
    assert.equal(aiPlannerName({ active: 'claude' }), 'Claude');
    assert.equal(aiPlannerName({ provider: 'auto', active: 'builtin' }), 'Built-in planner');
    assert.equal(aiTone({ active: 'claude' }), 'ok');
    assert.equal(aiTone({ active: 'builtin' }), 'idle');
    setLanguage('hu', { doc: null });
    assert.equal(aiPlannerName({ active: 'builtin' }), 'Beépített tervező');
  });

  test('index.html: tabs carry translatable labels, the Live tab explains itself, Sound reports its drawer state', () => {
    const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
    assert.match(html, /id="tab-live"[^>]*aria-disabled="true"[^>]*aria-describedby="tab-live-hint"/);
    assert.match(html, /id="tab-live-hint" class="visually-hidden" data-i18n="app.tabLiveHint"/);
    assert.match(html, /id="btn-sound"[^>]*aria-expanded="false"/);
    assert.match(html, /id="tab-start"[^>]*tabindex="0"/);
    assert.match(html, /id="engine-dot"/);
    assert.match(html, /id="btn-ai"[^>]*hidden/);
    assert.doesNotMatch(html, /aria-controls="views"/, 'tabs point at their own panels (set in app.js)');
  });
});

describe('Moods view', () => {
  test('moodTint keeps every mood colour in the violet family (no pink, red, orange, green)', () => {
    for (const m of MOODS) {
      const tint = moodTint(m.color);
      assert.match(tint, /^#[0-9a-f]{6}$/, m.id);
      const hue = hueOf(tint);
      assert.ok(hue >= 230 && hue <= 285, `${m.id}: ${m.color} -> ${tint} (hue ${hue.toFixed(0)})`);
    }
    assert.equal(moodTint('nope'), '#8b5cf6');
    assert.notEqual(moodTint('#3d7bff'), moodTint('#ff3d5a'), 'moods still differ a little');
  });

  test('energyProfile samples the planned journey (0..1) evenly', () => {
    const club = energyProfile(journeyFromMood('club'), 12);
    assert.equal(club.length, 12);
    for (const v of club) assert.ok(v >= 0 && v <= 1);
    assert.ok(club[club.length - 2] > club[0], 'Club builds up');
    const chill = energyProfile(journeyFromMood('chill'), 8);
    assert.equal(chill.length, 8);
    assert.deepEqual(energyProfile(null), []);
    assert.deepEqual(energyProfile({ segments: [] }), []);
  });

  const STATE = {
    running: false, paused: false, provider: 'local', mood: { id: 'club', label: 'Club' }, intensity: 0.5, status: 'Ready',
  };
  function fakeController() {
    return { prefs: { moodId: 'club', text: '', intensity: 0.5 }, dispatch: async () => ({ ok: true }), subscribe: () => () => {}, getState: () => STATE };
  }

  test('tiles show the energy bars and BPM window; a running set shows what is on air and the way back', async () => {
    const { createStartView } = await import('../web/ui/startView.js');
    let toLive = 0;
    const view = createStartView({
      controller: fakeController(), moods: MOODS, getSource: () => 'local', setSource: async () => {},
      journeyOf: (id) => journeyFromMood(id), onShowLive: () => { toLive += 1; },
    });
    view.update(STATE);
    const tiles = view.el.querySelectorAll('.mood-tile');
    assert.equal(tiles.length, MOODS.filter((m) => m.id !== 'custom').length);
    assert.equal(tiles[0].querySelectorAll('.mood-energy-bar').length, 12);
    assert.match(view.el.textContent, /122–130 BPM/);
    const onAir = view.el.querySelector('.start-onair');
    assert.equal(onAir.hidden, true);
    view.update({ ...STATE, running: true });
    assert.equal(onAir.hidden, false);
    assert.match(onAir.textContent, /On air: Club/);
    assert.match(view.el.textContent, /Change mood/);
    onAir.querySelector('button').dispatchEvent(new Event('click'));
    assert.equal(toLive, 1);
    setLanguage('hu', { doc: null });
    view.update({ ...STATE, running: true });
    assert.match(onAir.textContent, /Most szól: Klub|Most szól: Club/);
  });

  test('without a journey source the tiles simply have no bars; a blocked START offers the setup', async () => {
    const { createStartView } = await import('../web/ui/startView.js');
    const panel = { el: document.createElement('div'), show() {}, hide() {} };
    const view = createStartView({
      controller: fakeController(), moods: MOODS, getSource: () => 'youtube-capture', setSource: async () => {},
      capturePanel: panel, getStartBlock: () => 'Connect both decks first',
    });
    view.update(STATE);
    assert.equal(view.el.querySelectorAll('.mood-energy-bar').length, 0);
    const block = view.el.querySelector('.start-block');
    assert.equal(block.hidden, false);
    assert.match(block.textContent, /Connect both decks first/);
    const showSetup = view.el.querySelector('.start-show-setup');
    assert.equal(showSetup.hidden, false);
    // Only the reason is a live region; the button is not inside it.
    assert.equal(block.getAttribute('role'), null);
    const status = block.querySelector('[role="status"]');
    assert.ok(status);
    assert.match(status.textContent, /Connect both decks first/);
    assert.equal(status.contains(showSetup), false);
  });

  test('the source switch is one Tab stop and the arrow keys pick the next source (like every .segmented group)', async () => {
    const { createStartView } = await import('../web/ui/startView.js');
    let source = 'local';
    const picked = [];
    const view = createStartView({
      controller: fakeController(), moods: MOODS, getSource: () => source,
      setSource: async (s) => { picked.push(s); source = s; },
    });
    view.update(STATE);
    const group = view.el.querySelector('[role="radiogroup"]');
    const radios = [...group.querySelectorAll('[role="radio"]')];
    assert.ok(radios.length >= 2);
    assert.deepEqual(radios.map((r) => r.getAttribute('tabindex')), radios.map((r, i) => (i === 0 ? '0' : '-1')));
    group.dispatchEvent(Object.assign(new Event('keydown'), { key: 'ArrowRight', preventDefault() {} }));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(picked.length, 1);
    assert.equal(radios[1].getAttribute('aria-checked'), 'true');
    assert.equal(radios[1].getAttribute('tabindex'), '0');
    assert.equal(radios[0].getAttribute('tabindex'), '-1');
  });
});

describe('welcome guide: AI step', () => {
  test('aiReadyText says which planner is already set up, nothing for the built-in one', () => {
    assert.match(aiReadyText({ active: 'local', model: 'qwen3:4b' }), /qwen3:4b/);
    assert.match(aiReadyText({ active: 'claude' }), /Claude/);
    assert.equal(aiReadyText({ active: 'builtin' }), '');
    assert.equal(aiReadyText(null), '');
  });

  test('freeAiReady: the guide and Settings share one test (a cloud model via Ollama is not free local AI)', async () => {
    const { freeAiReady } = await import('../web/ui/settingsPanel.js');
    assert.equal(freeAiReady('local', { model: 'qwen3:4b' }), true);
    assert.equal(freeAiReady('local', { model: 'gpt-oss:120b-cloud' }), false);
    assert.equal(freeAiReady('local', { model: 'deepseek-v3.1:671b:cloud' }), false);
    assert.equal(freeAiReady('local', null), false);
    assert.equal(freeAiReady('claude', { model: 'qwen3:4b' }), false);
    assert.equal(freeAiReady(undefined, null), false);
  });
});
