import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { VIZ_I18N_KEYS, VIZ_LABELS, vizLabelFn, createVisualizerCore } from '../web/ui/visualizer.js';
import * as i18n from '../web/i18n/index.js';
import en from '../web/i18n/en.js';
import hu from '../web/i18n/hu.js';

describe('visualizer labels in the i18n dictionaries', () => {
  test('every VIZ_I18N_KEYS key is in both dictionaries', () => {
    for (const [name, key] of Object.entries(VIZ_I18N_KEYS)) {
      assert.equal(typeof en[key], 'string', `en.js lacks ${key}`);
      assert.equal(typeof hu[key], 'string', `hu.js lacks ${key}`);
      assert.equal(en[key], VIZ_LABELS[name], `en ${key} matches the built-in English default`);
      assert.ok(hu[key].trim().length > 0);
    }
  });

  test('vizLabelFn follows the interface language (Hungarian is translated)', () => {
    const before = i18n.getLanguage();
    const label = vizLabelFn(i18n);
    try {
      i18n.setLanguage('hu', { doc: null });
      for (const [name, key] of Object.entries(VIZ_I18N_KEYS)) assert.equal(label(name), hu[key]);
      assert.notEqual(label('toggle'), VIZ_LABELS.toggle);
      i18n.setLanguage('en', { doc: null });
      for (const name of Object.keys(VIZ_I18N_KEYS)) assert.equal(label(name), VIZ_LABELS[name]);
    } finally {
      i18n.setLanguage(before, { doc: null });
    }
  });
});

function fakeRaf() {
  const queue = new Map();
  let id = 0;
  return {
    raf: (fn) => { id++; queue.set(id, fn); return id; },
    caf: (i) => queue.delete(i),
    step(ts) { const fns = [...queue.values()]; queue.clear(); for (const fn of fns) fn(ts); },
  };
}

function recordingRender() {
  const r = { draws: [], clears: 0 };
  r.draw = (levels, pulse, intensity) => r.draws.push({ levels: levels.slice(), pulse, intensity });
  r.clear = () => { r.clears++; };
  return r;
}

const playing = (patch = {}) => ({
  running: true, paused: false, provider: 'local',
  track: { title: 'T', artist: 'A', bpm: 120, position: 10, duration: 200 }, ...patch,
});

describe('visualizer while paused', () => {
  function pausedCore() {
    const f = fakeRaf();
    const render = recordingRender();
    const core = createVisualizerCore({ render, getEngine: () => null, raf: f.raf, caf: f.caf });
    core.setState(playing(), 0);
    f.step(16); f.step(32); f.step(48);
    const lastFrame = render.draws.at(-1);
    core.setState(playing({ paused: true }), 60);
    assert.equal(core.running(), false);
    return { core, render, lastFrame };
  }

  test('pausing keeps the last frame on the canvas', () => {
    const { core, render, lastFrame } = pausedCore();
    const d = render.draws.at(-1);
    assert.deepEqual([...d.levels], [...lastFrame.levels]);
    assert.equal(d.pulse, lastFrame.pulse);
    assert.equal(d.intensity, lastFrame.intensity);
    core.destroy();
  });

  test('a refresh while paused (after a resize cleared the bitmap) redraws the ring', () => {
    const { core, render, lastFrame } = pausedCore();
    const n = render.draws.length;
    core.refresh();
    assert.equal(render.draws.length, n + 1, 'refresh draws once');
    assert.deepEqual([...render.draws.at(-1).levels], [...lastFrame.levels]);
    assert.ok(render.draws.at(-1).levels.some((v) => v > 0), 'a visible ring, not an empty one');
    core.destroy();
  });

  test('turning it off and on while paused restores the same frame', () => {
    const { core, render, lastFrame } = pausedCore();
    const clears = render.clears;
    core.setEnabled(false);
    assert.ok(render.clears > clears, 'off clears the canvas');
    const n = render.draws.length;
    core.setEnabled(true);
    assert.equal(core.running(), false, 'still paused: no loop');
    assert.equal(render.draws.length, n + 1);
    assert.deepEqual([...render.draws.at(-1).levels], [...lastFrame.levels]);
    core.destroy();
  });

  test('stopping the set still clears the canvas and the levels', () => {
    const { core, render } = pausedCore();
    const n = render.draws.length;
    core.setState({ running: false, paused: false, track: null }, 100);
    assert.equal(render.draws.length, n, 'nothing drawn after stop');
    assert.ok(core.levels.every((v) => v === 0));
    core.destroy();
  });
});
