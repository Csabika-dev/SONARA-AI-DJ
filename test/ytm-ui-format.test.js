import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  tempoPct, clock, bpmText, keyText, pctText, transitionLine, deckCaption, sourceSummary, intensityLabel, moodTint,
  matchShortcut, isTypingTarget, SHORTCUTS,
} from '../extension-ytm/src/ui/format.js';
import { MOODS } from '../src/engine/moods.js';

describe('ytm format: numbers', () => {
  test('tempoPct', () => {
    assert.equal(tempoPct(1.024), '+2.4 %');
    assert.equal(tempoPct(0.97), '−3.0 %');
    assert.equal(tempoPct(1), '0.0 %');
    assert.equal(tempoPct(1.0004), '0.0 %');
    assert.equal(tempoPct(1.08), '+8.0 %');
    assert.equal(tempoPct(2), '+100.0 %');
    assert.equal(tempoPct(NaN), '');
    assert.equal(tempoPct(0), '');
    assert.equal(tempoPct(undefined), '');
  });

  test('clock', () => {
    assert.equal(clock(187), '3:07');
    assert.equal(clock(0), '0:00');
    assert.equal(clock(59.9), '0:59');
    assert.equal(clock(3723), '1:02:03');
    assert.equal(clock(-5), '0:00');
    assert.equal(clock(NaN), '0:00');
    assert.equal(clock('12'), '0:00');
  });

  test('bpmText, keyText, pctText', () => {
    assert.equal(bpmText(124.4), '124 BPM');
    assert.equal(bpmText(124.6, true), '~125 BPM');
    assert.equal(bpmText(0), '');
    assert.equal(bpmText(null), '');
    assert.equal(keyText(' 8A '), '8A');
    assert.equal(keyText(null), '');
    assert.equal(pctText(0.623), '62 %');
    assert.equal(pctText(2), '100 %');
    assert.equal(pctText(-1), '0 %');
    assert.equal(pctText(undefined), '0 %');
  });
});

describe('ytm format: sentences', () => {
  test('transitionLine uses the label and a countdown', () => {
    const tr = { inSeconds: 42, style: 'blend', label: 'Smooth blend into Strobe' };
    assert.equal(transitionLine(tr, { title: 'Strobe' }), 'Smooth blend into Strobe in 0:42');
    assert.equal(transitionLine({ ...tr, inSeconds: 41.2 }, { title: 'Strobe' }), 'Smooth blend into Strobe in 0:42');
    assert.equal(transitionLine({ ...tr, inSeconds: 0 }, { title: 'Strobe' }), 'Smooth blend into Strobe now');
    assert.equal(transitionLine({ ...tr, inSeconds: 125 }, null), 'Smooth blend into Strobe in 2:05');
  });

  test('transitionLine without label, without transition, when stopped', () => {
    assert.equal(transitionLine({ inSeconds: 10, style: 'echoOut' }, { title: 'Opus' }), 'Echo out into Opus in 0:10');
    assert.equal(transitionLine({ inSeconds: undefined, style: 'cut' }, null), 'Cut into the next track');
    assert.equal(transitionLine(null, null), 'Choosing the next track');
    assert.equal(transitionLine(null, { title: 'Opus' }), 'Next: Opus');
    assert.equal(transitionLine(null, null, { running: false }), '');
  });

  test('deckCaption roles and details', () => {
    const live = deckCaption({ title: 'Strobe', artist: 'deadmau5', bpm: 128, key: '8A', rate: 1.024, live: true });
    assert.deepEqual(live, { role: 'LIVE', kind: 'live', title: 'Strobe · deadmau5', detail: '128 BPM · 8A · +2.4 %' });
    const next = deckCaption({ title: 'Opus', bpm: 126, estimated: true, rate: 1, next: true });
    assert.equal(next.role, 'NEXT');
    assert.equal(next.detail, '~126 BPM · 0.0 %');
    const an = deckCaption({ title: 'Opus', analysing: true, progress: 0.62, rate: 2 });
    assert.equal(an.role, 'Analysing ×2');
    assert.equal(an.detail, 'Listening at double speed, 62 %');
    assert.equal(deckCaption({}).role, 'IDLE');
    assert.equal(deckCaption({}).title, 'Empty');
    assert.equal(deckCaption({ ad: true, live: true }).role, 'AD');
    assert.equal(deckCaption({ blocked: true, live: true }).role, 'TAP TO CONNECT');
    assert.equal(deckCaption().role, 'IDLE');
  });

  test('sourceSummary', () => {
    assert.equal(sourceSummary({ kind: 'playlist', title: 'Running Mix', count: 87, analysed: 31 }), 'Running Mix, 87 songs, 31 analysed');
    assert.equal(sourceSummary({ kind: 'liked', count: 1 }), 'Liked songs, 1 song');
    assert.equal(sourceSummary({ kind: 'playlist', title: 'Run', loading: true }), 'Loading Run…');
    assert.equal(sourceSummary({ kind: 'link', error: 'not found' }), "Couldn't load Pasted playlist: not found");
    assert.equal(sourceSummary({ kind: 'link', error: new Error('boom') }), "Couldn't load Pasted playlist: boom");
    assert.match(sourceSummary({ kind: 'mood' }), /Mood search/);
    assert.equal(sourceSummary({ kind: 'mood', count: 40 }), 'Mood search, 40 songs');
    assert.equal(sourceSummary(null), 'No source chosen yet');
  });

  test('intensityLabel', () => {
    assert.equal(intensityLabel(0), 'Chill');
    assert.equal(intensityLabel(0.3), 'Relaxed');
    assert.equal(intensityLabel(0.5), 'As planned');
    assert.equal(intensityLabel(0.7), 'Lifted');
    assert.equal(intensityLabel(1), 'Peak');
    assert.equal(intensityLabel(NaN), 'As planned');
  });
});

describe('ytm format: mood tints stay dark and purple-leaning', () => {
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  test('every mood colour gives a dark tile whose blue is the strongest channel (no pink/magenta, no grey-green)', () => {
    for (const m of MOODS) {
      const { bg, edge } = moodTint(m.color);
      assert.match(bg, /^#[0-9a-f]{6}$/);
      assert.match(edge, /^#[0-9a-f]{6}$/);
      const [r, g, b] = rgb(bg);
      assert.ok(Math.max(r, g, b) <= 80, `${m.id} bg too bright: ${bg}`);
      assert.ok(b >= r && b >= g, `${m.id} bg not purple-leaning: ${bg}`);
      const [er, , eb] = rgb(edge);
      assert.ok(eb >= er, `${m.id} edge not purple-leaning: ${edge}`);
      const { accent } = moodTint(m.color);
      const [ar, ag, ab] = rgb(accent);
      assert.ok(ab >= ar && ab >= ag, `${m.id} accent not purple-leaning: ${accent}`);
    }
  });
  test('invalid colours fall back to the accent', () => {
    assert.deepEqual(moodTint('nope'), moodTint('#8b5cf6'));
    assert.deepEqual(moodTint('#abc'), moodTint('#aabbcc'));
  });
});

describe('ytm format: keyboard shortcuts', () => {
  const ev = (o) => ({ altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, repeat: false, ...o });
  test('Alt+Shift letters map to commands (by code, layout-stable)', () => {
    assert.equal(matchShortcut(ev({ key: 'D', code: 'KeyD' })), 'togglePanel');
    assert.equal(matchShortcut(ev({ key: '∂', code: 'KeyD' })), 'togglePanel');
    assert.equal(matchShortcut(ev({ key: 'S', code: 'KeyS' })), 'startStop');
    assert.equal(matchShortcut(ev({ key: 'P', code: 'KeyP' })), 'pauseResume');
    assert.equal(matchShortcut(ev({ key: 'N', code: 'KeyN' })), 'skip');
    assert.equal(matchShortcut(ev({ key: 'L', code: 'KeyL' })), 'like');
    assert.equal(matchShortcut(ev({ key: 'x' })), null);
    assert.equal(matchShortcut(ev({ key: 'd' })), 'togglePanel', 'falls back to key without code');
    assert.equal(SHORTCUTS.length, 5);
  });
  test('needs exactly Alt+Shift; ignores repeats; no shortcut while typing except none', () => {
    assert.equal(matchShortcut(ev({ key: 'd', code: 'KeyD', shiftKey: false })), null);
    assert.equal(matchShortcut(ev({ key: 'd', code: 'KeyD', ctrlKey: true })), null);
    assert.equal(matchShortcut(ev({ key: 'd', code: 'KeyD', metaKey: true })), null);
    assert.equal(matchShortcut(ev({ key: 'd', code: 'KeyD', repeat: true })), null);
    assert.equal(matchShortcut(null), null);
    assert.equal(matchShortcut(ev({ key: 'n', code: 'KeyN' }), { typing: true }), null);
  });
  test('Escape closes only an open panel and not while typing', () => {
    const esc = { key: 'Escape', altKey: false, shiftKey: false, ctrlKey: false, metaKey: false };
    assert.equal(matchShortcut(esc, { panelOpen: true }), 'closePanel');
    assert.equal(matchShortcut(esc, { panelOpen: false }), null);
    assert.equal(matchShortcut(esc, { panelOpen: true, typing: true }), null);
  });
  test('isTypingTarget', () => {
    assert.equal(isTypingTarget({ tagName: 'INPUT', type: 'text' }), true);
    assert.equal(isTypingTarget({ tagName: 'input' }), true);
    assert.equal(isTypingTarget({ tagName: 'INPUT', type: 'range' }), false);
    assert.equal(isTypingTarget({ tagName: 'INPUT', type: 'checkbox' }), false);
    assert.equal(isTypingTarget({ tagName: 'TEXTAREA' }), true);
    assert.equal(isTypingTarget({ tagName: 'SELECT' }), true);
    assert.equal(isTypingTarget({ tagName: 'DIV', isContentEditable: true }), true);
    assert.equal(isTypingTarget({ tagName: 'DIV' }), false);
    assert.equal(isTypingTarget(null), false);
  });
});
