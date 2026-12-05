// Run: node --test mobile/test/
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRESS_SCALE, glassCaps, glassFill, hexToRgba, insetShadow, outerShadow, pressSpring } from '../src/glass.js';
import { aurora, colors, glass, motion, radius } from '../src/theme.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');

describe('glassCaps', () => {
  test('API 24: nothing fancy', () => {
    assert.deepEqual({ ...glassCaps(24) }, { blur: false, insetShadow: false, outerShadow: false, blend: false });
  });
  test('API 28: outer shadow only', () => {
    assert.deepEqual({ ...glassCaps(28) }, { blur: false, insetShadow: false, outerShadow: true, blend: false });
  });
  test('API 29: shadows and blend, no blur', () => {
    assert.deepEqual({ ...glassCaps(29) }, { blur: false, insetShadow: true, outerShadow: true, blend: true });
  });
  test('API 31 and 36: everything', () => {
    for (const v of [31, 36]) {
      assert.deepEqual({ ...glassCaps(v) }, { blur: true, insetShadow: true, outerShadow: true, blend: true });
    }
  });
  test('not a number: all false', () => {
    for (const v of [undefined, null, '17.0', NaN]) {
      assert.deepEqual({ ...glassCaps(v) }, { blur: false, insetShadow: false, outerShadow: false, blend: false });
    }
  });
});

describe('glass helpers', () => {
  test('press spring uses the motion tokens', () => {
    assert.equal(PRESS_SCALE, 0.96);
    assert.equal(pressSpring.in.toValue, 0.96);
    assert.equal(pressSpring.out.toValue, 1);
    assert.equal(pressSpring.in.speed, motion.press.speed);
    assert.equal(pressSpring.in.bounciness, motion.press.bounciness);
  });

  test('variant fills', () => {
    assert.equal(glassFill('regular'), glass.fill);
    assert.equal(glassFill('thick'), glass.fillHi);
    assert.equal(glassFill('clear'), glass.fillClear);
    assert.equal(glassFill('weird'), glass.fill);
  });

  test('shadows only where the platform draws them', () => {
    assert.equal(outerShadow(glassCaps(24)), undefined);
    assert.equal(insetShadow(glassCaps(28)), undefined);
    const o = outerShadow(glassCaps(28));
    assert.deepEqual(o, [{ offsetX: 0, offsetY: 18, blurRadius: 40, spreadDistance: -12, color: glass.shadow }]);
    const i = insetShadow(glassCaps(29));
    assert.equal(i.length, 2);
    assert.ok(i.every((s) => s.inset === true));
    assert.equal(i[1].color, glass.innerGlow);
    assert.equal(outerShadow(null), undefined);
  });

  test('hexToRgba', () => {
    assert.equal(hexToRgba('#7C3AED', 0.5), 'rgba(124,58,237,0.5)');
    assert.equal(hexToRgba('a855f7'), 'rgba(168,85,247,1)');
    assert.equal(hexToRgba('#A855F7', 4), 'rgba(168,85,247,1)');
    assert.equal(hexToRgba('nope', 0.5), 'rgba(0,0,0,0)');
    assert.equal(hexToRgba(null), 'rgba(0,0,0,0)');
  });
});

describe('glass tokens', () => {
  test('radius gains xl, the old values stay', () => {
    assert.deepEqual({ ...radius }, { sm: 10, md: 16, lg: 24, xl: 32, pill: 999 });
  });

  test('tokens are frozen and shaped as the spec says', () => {
    for (const o of [glass, aurora, motion]) assert.ok(Object.isFrozen(o));
    assert.equal(glass.sheen.length, glass.sheenLocations.length);
    assert.equal(aurora.orbs.length, 4);
    assert.equal(motion.drift.length, aurora.orbs.length);
    assert.equal(aurora.base, '#05030A');
  });

  test('rgba glass colours are white, black or violet (no hue outside the brand range)', () => {
    const rgba = Object.values(glass).flat().filter((v) => typeof v === 'string');
    for (const c of rgba) {
      const m = /^rgba\((\d+),(\d+),(\d+),([\d.]+)\)$/.exec(c);
      assert.ok(m, `${c} is rgba()`);
      const [r, g, b] = m.slice(1, 4).map(Number);
      // Violet: blue is the strongest channel. Neutral: all equal.
      assert.ok((r === g && g === b) || (b >= r && b >= g), `${c} is not white/black/violet`);
    }
  });

  test('colours used by the existing theme are untouched', () => {
    assert.equal(colors.primary, '#8B5CF6');
  });
});

describe('glass UI wiring', () => {
  test('glass components exist', () => {
    for (const f of [
      'src/components/Glass.js',
      'src/components/LiquidBackdrop.js',
      'src/components/GlassVolumeSlider.js',
      'src/components/HeroVolume.js',
    ]) {
      assert.ok(existsSync(join(root, f)), f);
    }
  });

  test('volume slider is an accessible adjustable control without haptics', () => {
    const s = read('src/components/GlassVolumeSlider.js');
    assert.match(s, /accessibilityRole="adjustable"/);
    assert.match(s, /accessibilityValue=/);
    assert.match(s, /increment/);
    assert.match(s, /decrement/);
    assert.match(s, /PanResponder/);
    assert.match(s, /useNativeDriver: true/);
    for (const f of ['src/components/GlassVolumeSlider.js', 'src/components/HeroVolume.js', 'src/components/Glass.js']) {
      assert.doesNotMatch(read(f), /Vibration|Haptics/, f);
    }
  });

  test('hero volume sends setVolume through useControl at the agreed interval', () => {
    const h = read('src/components/HeroVolume.js');
    assert.match(h, /useControl\(/);
    assert.match(h, /command\('setVolume', \{ value: clamp01\(v\) \}\)/);
    assert.match(h, /interval: SEND_INTERVAL_MS/);
    assert.match(h, /toggleMute\(/);
    assert.match(h, /stepFrom\(/);
  });

  test('Play shows the hero volume; App mounts the backdrop and the media bridge', () => {
    assert.match(read('src/screens/PlayScreen.js'), /<HeroVolume /);
    const app = read('App.js');
    assert.match(app, /<LiquidBackdrop/);
    assert.match(app, /<MediaBridge \/>/);
    assert.match(app, /import \{ MediaBridge \} from '\.\/src\/media';/);
    const sound = read('src/screens/SoundScreen.js');
    assert.match(sound, /<MediaSettings \/>/);
    assert.match(sound, /<VolumeControl /);
  });

  test('backdrop never animates filter or boxShadow and pauses in the background', () => {
    const b = read('src/components/LiquidBackdrop.js');
    assert.match(b, /AppState/);
    assert.match(b, /useNativeDriver: true/);
    assert.doesNotMatch(b, /toValue:[^\n]*(filter|boxShadow)/);
  });

  test('backdrop builds fresh loops on every start (a stopped Animated.loop never restarts)', () => {
    const b = read('src/components/LiquidBackdrop.js');
    const start = b.match(/const start = \(\) => \{[\s\S]*?\n    \};/);
    assert.ok(start, 'start() exists');
    assert.match(start[0], /loops = values\.map\(makeDriftLoop\)/);
    assert.ok(start[0].indexOf('loops = values.map') < start[0].indexOf('.start()'), 'loops are built before start');
  });

  test('backdrop honours the system reduce-motion setting', () => {
    const b = read('src/components/LiquidBackdrop.js');
    assert.match(b, /AccessibilityInfo\.isReduceMotionEnabled\(\)/);
    assert.match(b, /addEventListener\('reduceMotionChanged'/);
    assert.match(b, /if \(reduceMotion\) return undefined;/);
    const app = read('App.js');
    assert.match(app, /useReduceMotion\(\)/);
    assert.match(app, /level\.setValue\(volume\)/);
  });
});
