// Run: node --test mobile/test/
// Second liquid-glass pass (iOS 26 look): pure helpers, new tokens and the source wiring of the floating chrome.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  concentric,
  floatShadow,
  fromFraction,
  glassBody,
  glassCaps,
  scrollCompact,
  sliderNudge,
  toFraction,
} from '../src/glass.js';
import { chrome, glass, ink, motion } from '../src/theme.js';
import en from '../src/i18n/en.js';
import hu from '../src/i18n/hu.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');

describe('material helpers', () => {
  test('glassBody maps variants and the solid preference', () => {
    assert.equal(glassBody('clear'), glass.bodyClear);
    assert.equal(glassBody('regular'), glass.bodyRegular);
    assert.equal(glassBody('thick'), glass.bodyThick);
    assert.equal(glassBody('weird'), glass.bodyRegular);
    assert.equal(glassBody('clear', true), glass.bodySolid);
  });

  test('thicker glass is more opaque', () => {
    const alpha = (c) => Number(/,([\d.]+)\)$/.exec(c)[1]);
    for (const i of [0, 1]) {
      assert.ok(alpha(glass.bodyClear[i]) < alpha(glass.bodyRegular[i]));
      assert.ok(alpha(glass.bodyRegular[i]) < alpha(glass.bodyThick[i]));
      assert.equal(alpha(glass.bodySolid[i]), 1);
    }
  });

  test('concentric radius = outer - padding, with a floor', () => {
    assert.equal(concentric(32, 8), 24);
    assert.equal(concentric(16, 20), 4);
    assert.equal(concentric(16, 20, 0), 0);
    assert.equal(concentric(NaN, 4), 4);
  });

  test('floating shadow only where Android draws coloured outer shadows', () => {
    assert.equal(floatShadow(glassCaps(27)), undefined);
    assert.equal(floatShadow(null), undefined);
    const f = floatShadow(glassCaps(28));
    assert.equal(f.length, 2);
    assert.equal(f[1].color, glass.halo);
    assert.ok(f.every((s) => !s.inset));
    assert.equal(floatShadow(glassCaps(31), false).length, 1);
  });
});

describe('shrink-on-scroll', () => {
  const T = chrome.scrollThreshold;

  test('scrolling down past the threshold compacts, scrolling up restores', () => {
    let s = { anchor: 0, compact: false };
    s = scrollCompact(s.anchor, 4, s.compact, T);
    assert.equal(s.compact, false);
    s = scrollCompact(s.anchor, 40, s.compact, T);
    assert.equal(s.compact, true);
    s = scrollCompact(s.anchor, 120, s.compact, T);
    assert.equal(s.compact, true);
    s = scrollCompact(s.anchor, 115, s.compact, T); // small jitter up
    assert.equal(s.compact, true);
    s = scrollCompact(s.anchor, 100, s.compact, T);
    assert.equal(s.compact, false);
  });

  test('a slow scroll in one direction still adds up', () => {
    let s = { anchor: 50, compact: false };
    for (let y = 52; y <= 70; y += 2) s = scrollCompact(s.anchor, y, s.compact, T);
    assert.equal(s.compact, true);
  });

  test('near the top the bar is always full size', () => {
    assert.deepEqual(scrollCompact(200, 0, true, T), { compact: false, anchor: 0 });
    assert.equal(scrollCompact(0, -30, true, T).compact, false); // overscroll bounce
    assert.equal(scrollCompact(undefined, NaN, true, T).compact, false);
  });
});

describe('slider maths', () => {
  test('toFraction clamps and handles empty ranges', () => {
    assert.equal(toFraction(0, -12, 12), 0.5);
    assert.equal(toFraction(30, -12, 12), 1);
    assert.equal(toFraction(-30, -12, 12), 0);
    assert.equal(toFraction(5, 3, 3), 0);
    assert.equal(toFraction(NaN, 0, 1), 0);
  });

  test('fromFraction snaps to the step without float noise', () => {
    assert.equal(fromFraction(0.5, -12, 12, 1), 0);
    assert.equal(fromFraction(0.52, -12, 12, 1), 0);
    assert.equal(fromFraction(0.55, -12, 12, 1), 1);
    assert.equal(fromFraction(1.4, -12, 12, 1), 12);
    assert.equal(fromFraction(0.3, 0, 1, 0.1), 0.3);
    assert.equal(fromFraction(0.333, 0, 1, 0), 0.333);
  });

  test('accessibility nudges use the step, else 5 % of the range', () => {
    assert.equal(sliderNudge(0, -12, 12, 1, 1), 1);
    assert.equal(sliderNudge(-12, -12, 12, 1, -1), -12);
    assert.equal(sliderNudge(0.5, 0, 1, 0, 1), 0.55);
    assert.equal(sliderNudge(1, 0, 1, 0, 1), 1);
  });
});

describe('second-pass tokens', () => {
  test('new tokens are frozen and shaped for the components', () => {
    for (const o of [ink, chrome]) assert.ok(Object.isFrozen(o));
    assert.ok(chrome.tabBarHeight >= 56, 'tab bar fits 48 dp targets');
    assert.ok(motion.squishX > 0.9 && motion.squishX < 1);
    assert.equal(glass.edgeFade.length, 3);
    for (const k of ['bodyClear', 'bodyRegular', 'bodyThick', 'bodySolid', 'rimLeft', 'bounce']) {
      assert.equal(glass[k].length, 2, k);
    }
  });

  test('ink is white with falling alpha', () => {
    const a = [ink.primary, ink.secondary, ink.tertiary].map((c) => {
      const m = /^rgba\(255,255,255,([\d.]+)\)$/.exec(c);
      assert.ok(m, c);
      return Number(m[1]);
    });
    assert.ok(a[0] > a[1] && a[1] > a[2]);
  });
});

describe('floating chrome and glass controls (source checks)', () => {
  test('the tab bar floats over the screens and shrinks on scroll', () => {
    const app = read('App.js');
    assert.match(app, /<ChromeContext\.Provider /);
    assert.match(app, /scrollCompact\(/);
    // The compact flag lives in a store only the bar listens to: shrinking never re-renders the screen.
    assert.match(app, /<TabBar tabs=\{tabs\} tab=\{tab\} onChange=\{onChange\} compactStore=\{compactStore\} \/>/);
    assert.doesNotMatch(app, /const \[compact, setCompact\] = useState\(false\)/);
    // The bar steps aside while the keyboard is up.
    assert.match(app, /keyboardDidShow/);
    assert.match(app, /keyboardDidHide/);
    assert.match(app, /tabBarWrap: \{ position: 'absolute'/);
    assert.match(app, /<GlassPrefsProvider>/);
    assert.match(app, /accessibilityRole="tab"/);
    for (const f of ['src/screens/PlayScreen.js', 'src/screens/MoodScreen.js', 'src/screens/SoundScreen.js', 'src/screens/LibraryScreen.js', 'src/screens/AiSetupScreen.js']) {
      const s = read(f);
      assert.match(s, /useChromeScroll\(/, f);
      assert.match(s, /\{\.\.\.scrollProps\}/, f);
    }
  });

  test('cards use glass sliders and switches, not the Material ones', () => {
    const ui = read('src/components/ui.js');
    assert.doesNotMatch(ui, /@react-native-community\/slider/);
    assert.doesNotMatch(ui, /\bSwitch\b/);
    assert.match(ui, /<GlassSlider/);
    assert.match(ui, /<GlassToggle /);
    for (const name of ['Card', 'SectionLabel', 'Note', 'GradientButton', 'GhostButton', 'LabeledSlider', 'ToggleRow', 'Banner']) {
      assert.match(ui, new RegExp(`export function ${name}\\(`), name);
    }
  });

  test('glass slider and switch are accessible, native-driven and silent', () => {
    const s = read('src/components/GlassSlider.js');
    assert.match(s, /accessibilityRole="adjustable"/);
    assert.match(s, /accessibilityRole="switch"/);
    assert.match(s, /accessibilityActions=/);
    // Sideways drags only, and once the slider has a drag no scroll view can steal it.
    assert.match(s, /onStartShouldSetPanResponder: \(\) => false/);
    assert.match(s, /onShouldBlockNativeResponder: \(\) => true/);
    assert.match(s, /onPanResponderTerminationRequest: \(\) => false/);
    assert.match(s, /onPanResponderTerminate: finish/);
    assert.match(s, /accessibilityValueText/);
    assert.match(s, /useNativeDriver: true/);
    assert.doesNotMatch(s, /useNativeDriver: false/);
    for (const f of ['src/components/GlassSlider.js', 'src/components/Glyphs.js', 'App.js', 'src/components/Toast.js']) {
      assert.doesNotMatch(read(f), /Vibration|Haptics/, f);
    }
  });

  test('nothing animates filter, boxShadow or colours', () => {
    for (const f of [
      'App.js',
      'src/components/Glass.js',
      'src/components/GlassSlider.js',
      'src/components/Toast.js',
      'src/screens/PlayScreen.js',
    ]) {
      const s = read(f);
      assert.doesNotMatch(s, /toValue:[^\n]*(filter|boxShadow|Color)/, f);
      assert.doesNotMatch(s, /useNativeDriver: false/, f);
    }
  });

  test('a View never clips and casts the outer shadow at once', () => {
    const g = read('src/components/Glass.js');
    // The panel style clips; the outer shadow goes on the wrapper only.
    assert.match(g, /panel: \{\s*overflow: 'hidden'/);
    assert.doesNotMatch(g, /styles\.panel,[^\n]*OUTER/);
  });

  test('Pause and Skip share one glass capsule on Play', () => {
    const play = read('src/screens/PlayScreen.js');
    assert.match(play, /<GlassButtonGroup/);
    assert.match(play, /send\(s\.paused \? 'resume' : 'pause'\)/);
    assert.match(play, /send\('skip'\)/);
  });

  test('the Solid surfaces setting is translated and stored', () => {
    for (const k of ['glass.solid', 'glass.solidHint']) {
      assert.ok(en[k] && hu[k], k);
      assert.notEqual(en[k], hu[k], k);
    }
    assert.match(read('src/screens/SoundScreen.js'), /t\('glass\.solid'\)/);
    assert.match(read('src/storage.js'), /export async function saveGlassPrefs\(/);
    assert.match(read('src/components/GlassPrefs.js'), /loadGlassPrefs\(\)/);
  });
});
