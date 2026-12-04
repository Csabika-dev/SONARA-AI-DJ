import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  formatTime, transitionSentence, trackMeta, formatDb, formatHz, gradientArt, initials, hashString,
  sliderToFreq, freqToSlider, meterFill, analysisStatus, hexToRgbTriplet, sessionSeconds,
} from '../web/ui/format.js';
import { sampleJourney, makeScale, energyAt, drawJourney, journeyClockOffset, playedOnJourney } from '../web/ui/journeyCurve.js';
import { moodAfterVibeInput } from '../web/ui/startView.js';
import { artworkSrc, setArtworkResolver } from '../web/ui/artwork.js';

describe('journey clock', () => {
  test('the offset may be negative after a mid-set mood change', () => {
    assert.equal(journeyClockOffset(0, 40 * 60), -40, 'new journey at minute 0, 40 min into the set');
    assert.equal(journeyClockOffset(25, 5 * 60), 20, 'restored session runs ahead');
    assert.equal(journeyClockOffset(undefined, 600), 0);
  });

  test('played dots shift with the offset and never fall before the journey start', () => {
    assert.deepEqual(playedOnJourney([{ elapsed: 2390, energy: 0.5 }, { elapsed: 2500, energy: 0.6 }], -40),
      [{ elapsed: 0, energy: 0.5 }, { elapsed: 100, energy: 0.6 }]);
    assert.deepEqual(playedOnJourney([{ elapsed: 60 }], 20), [{ elapsed: 1260 }]);
    assert.deepEqual(playedOnJourney(null, 1), []);
  });
});

describe('start view mood selection', () => {
  test('clearing the vibe text returns to the tile the user picked, not the saved mood', () => {
    assert.equal(moodAfterVibeInput({ text: 'warehouse', selected: 'techno', lastTileId: 'techno' }), 'custom');
    assert.equal(moodAfterVibeInput({ text: '', selected: 'custom', lastTileId: 'techno' }), 'techno');
    assert.equal(moodAfterVibeInput({ text: '   ', selected: 'custom', lastTileId: null }), 'club');
    assert.equal(moodAfterVibeInput({ text: '', selected: 'house', lastTileId: 'techno' }), 'house');
  });
});

describe('artwork src', () => {
  test('the host resolver adds its token at render time only', () => {
    assert.equal(artworkSrc('/api/artwork/a'), '/api/artwork/a');
    setArtworkResolver((src) => (src.startsWith('/api/') ? `${src}?token=t` : src));
    try {
      assert.equal(artworkSrc('/api/artwork/a'), '/api/artwork/a?token=t');
      assert.equal(artworkSrc('https://i.ytimg.com/x.jpg'), 'https://i.ytimg.com/x.jpg');
      assert.equal(artworkSrc(null), null);
    } finally { setArtworkResolver(null); }
  });
});

describe('format helpers', () => {
  test('formatTime', () => {
    assert.equal(formatTime(0), '0:00');
    assert.equal(formatTime(42), '0:42');
    assert.equal(formatTime(83.9), '1:23');
    assert.equal(formatTime(3725), '1:02:05');
    assert.equal(formatTime(-5), '0:00');
    assert.equal(formatTime(undefined), '0:00');
  });

  test('transitionSentence is plain language', () => {
    assert.equal(transitionSentence({ inSeconds: 42, style: 'blend', label: 'Smooth blend into Strobe' }), 'Smooth blend into Strobe in 0:42');
    assert.equal(transitionSentence({ inSeconds: 0, style: 'cut', label: 'Hard cut into Opus' }), 'Hard cut into Opus now');
    assert.equal(transitionSentence(null), '');
  });

  test('trackMeta, formatDb, formatHz, sessionSeconds', () => {
    assert.equal(trackMeta({ bpm: 127.6, key: '8A' }), '128 BPM · 8A');
    assert.equal(trackMeta({ bpm: null, key: null }), '');
    assert.equal(formatDb(3), '+3 dB');
    assert.equal(formatDb(-4.54), '−4.5 dB');
    assert.equal(formatDb(0), '0 dB');
    assert.equal(formatDb(-Infinity), '−∞ dB');
    assert.equal(formatHz(31), '31');
    assert.equal(formatHz(1000), '1k');
    assert.equal(formatHz(16000), '16k');
    assert.equal(sessionSeconds({ elapsed: 90 }), 90);
    assert.equal(sessionSeconds(null), 0);
  });

  test('generated artwork is deterministic and differs between titles', () => {
    assert.equal(gradientArt('Strobe', 'deadmau5'), gradientArt('Strobe', 'deadmau5'));
    assert.notEqual(gradientArt('Strobe', 'deadmau5'), gradientArt('Opus', 'Eric Prydz'));
    assert.match(gradientArt('x'), /linear-gradient\(\d+deg, hsl\(/);
    assert.equal(hashString('a'), hashString('a'));
    assert.equal(initials('Daft Punk Live'), 'DP');
    assert.equal(initials(''), '♪');
  });

  test('log frequency slider round-trips', () => {
    assert.equal(sliderToFreq(0), 20);
    assert.equal(sliderToFreq(1000), 20000);
    for (const hz of [20, 60, 250, 1000, 4000, 12000, 20000]) {
      assert.ok(Math.abs(sliderToFreq(freqToSlider(hz)) - hz) / hz < 0.01, `${hz}`);
    }
    assert.ok(freqToSlider(200) > 300 && freqToSlider(200) < 340, 'one decade per third of the travel');
  });

  test('meterFill, analysisStatus, hexToRgbTriplet', () => {
    assert.equal(meterFill(0), 1);
    assert.equal(meterFill(-24), 0.5);
    assert.equal(meterFill(-96), 0);
    assert.equal(meterFill(-Infinity), 0);
    assert.equal(analysisStatus(3, 10), 'Analysing your library… 3 of 10');
    assert.equal(analysisStatus(10, 10), 'All 10 tracks analysed');
    assert.equal(hexToRgbTriplet('#ff2d7a'), '255 45 122');
    assert.equal(hexToRgbTriplet('bad'), '139 92 246'); // falls back to the primary purple
  });
});

describe('journey curve geometry', () => {
  // A stand-in for engine/journey.js targetAt: linear build 0.3 -> 0.9 over the planned duration.
  const journey = { durationMin: 60, label: 'Build' };
  const targetAt = (j, min, intensity) => ({ energy: Math.min(1, 0.3 + (0.6 * Math.min(min, j.durationMin)) / j.durationMin + (intensity - 0.5) * 0.5) });

  test('samples the planned arc and extends the window past the plan', () => {
    const a = sampleJourney(journey, targetAt, { elapsedMin: 10, steps: 60 });
    assert.equal(a.spanMin, 60);
    assert.equal(a.points.length, 61);
    assert.ok(Math.abs(a.points[0].energy - 0.3) < 1e-9);
    assert.ok(Math.abs(a.points.at(-1).energy - 0.9) < 1e-9);
    const b = sampleJourney(journey, targetAt, { elapsedMin: 100 });
    assert.ok(b.spanMin > 100);
    const hot = sampleJourney(journey, targetAt, { intensity: 1 });
    assert.ok(hot.points[0].energy > a.points[0].energy, 'intensity lifts the curve');
  });

  test('scale maps energy upwards and clamps time', () => {
    const sc = makeScale(60, 400, 100, 10);
    assert.equal(sc.x(0), 10);
    assert.equal(sc.x(60), 390);
    assert.equal(sc.x(120), 390);
    assert.equal(sc.y(1), 10);
    assert.equal(sc.y(0), 90);
  });

  test('energyAt interpolates', () => {
    const pts = [{ min: 0, energy: 0 }, { min: 10, energy: 1 }];
    assert.equal(energyAt(pts, 5), 0.5);
    assert.equal(energyAt(pts, 20), 1);
    assert.equal(energyAt([], 3), 0.5);
  });

  test('a throwing targetAt degrades to a neutral line', () => {
    const s = sampleJourney(journey, () => { throw new Error('bad'); }, { steps: 4 });
    assert.deepEqual(s.points.map((p) => p.energy), [0.5, 0.5, 0.5, 0.5, 0.5]);
  });

  test('drawJourney issues drawing calls on a 2D context', () => {
    const ops = [];
    const ctx = new Proxy({}, {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop === 'createLinearGradient') return () => ({ addColorStop: () => ops.push('stop') });
        return (...args) => ops.push(prop, args.length);
      },
      set(target, prop, value) { target[prop] = value; return true; },
    });
    const sample = sampleJourney(journey, targetAt, { elapsedMin: 20, steps: 10 });
    drawJourney(ctx, {
      width: 300, height: 120, sample, played: [{ elapsed: 0, energy: 0.3 }, { elapsed: 600, energy: null }],
      now: { elapsedMin: 20, energy: 0.5 }, colors: { accentA: '#f00', accentB: '#00f', grid: '#111', dot: '#fff', text: '#fff' },
    });
    assert.ok(ops.filter((o) => o === 'arc').length >= 3, 'two played dots + the now marker');
    assert.ok(ops.includes('stroke') && ops.includes('fill'));
  });
});

describe('syntax', () => {
  const webDir = fileURLToPath(new URL('../web/', import.meta.url));
  const files = [];
  (function walk(dir) {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.js') && name !== 'analysis-worker.js') files.push(p); // the worker belongs to another area
    }
  })(webDir);

  test('there are web modules to check', () => assert.ok(files.length >= 9));
  for (const file of files) {
    test(`node --check ${file.slice(webDir.length)}`, () => {
      const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    });
  }
});
