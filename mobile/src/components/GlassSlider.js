// iOS 26-style slider and switch in liquid glass, replacing the Material slider and Switch so every control on a
// card shares one material. Slider: a 6 dp capsule track with a purple gradient fill and a glass thumb that grows
// to 1.15x and lights up while held. Switch: a capsule track that fills purple, with a glass knob that stretches
// while pressed. Transforms and opacity only, all on the native driver.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Animated, PanResponder, Pressable, StyleSheet, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { colors, glass, gradient, motion, radius } from '../theme';
import { fromFraction, sliderNudge, toFraction } from '../glass';
import { GlassGlowContext, GlassLayers, useGlassPrefs } from './Glass';

const THUMB_W = 34;
const THUMB_H = 26;
const TRACK_H = 6;
const HEIGHT = 44;
const GRAB_SCALE = 1.15;

/**
 * Value slider from `min` to `max` (snapped to `step` when > 0). Tap the track to jump, drag sideways to move.
 * The slider only claims the touch once the finger moves sideways, so a vertical swipe that starts on it still
 * scrolls the page; once it has the drag it keeps it (a scroll view cannot steal it halfway).
 * accessibilityValueText: what a screen reader says for the value (e.g. "+3 dB"); defaults to a percentage.
 */
export function GlassSlider({
  value,
  min = 0,
  max = 1,
  step = 0,
  onChange,
  onCommit,
  disabled,
  accessibilityLabel,
  accessibilityValueText,
  style,
}) {
  const { reduceMotion } = useGlassPrefs();
  const [width, setWidth] = useState(0);
  const travel = Math.max(0, width - THUMB_W);
  const v = Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
  const frac = useRef(new Animated.Value(toFraction(v, min, max))).current;
  const grab = useRef(new Animated.Value(1)).current;

  const live = useRef({});
  Object.assign(live.current, { v, min, max, step, travel, disabled, onChange, onCommit, reduceMotion });

  // Follow the computer while the finger is up.
  useEffect(() => {
    if (live.current.dragging) return;
    const to = toFraction(v, min, max);
    if (reduceMotion) frac.setValue(to);
    else Animated.spring(frac, { toValue: to, useNativeDriver: true, ...motion.grab }).start();
  }, [v, min, max, frac, reduceMotion]);

  const handlers = useMemo(() => {
    const valueAt = (f) => {
      const l = live.current;
      return fromFraction(f, l.min, l.max, l.step);
    };
    const show = (f) => {
      const l = live.current;
      // Stepped sliders snap visibly, like iOS; free ones follow the finger.
      frac.setValue(l.step > 0 ? toFraction(valueAt(f), l.min, l.max) : Math.min(1, Math.max(0, f)));
    };
    const grabTo = (to) => {
      if (live.current.reduceMotion) grab.setValue(to);
      else Animated.spring(grab, { toValue: to, useNativeDriver: true, ...motion.grab }).start();
    };
    // Track fraction under a touch (locationX is relative to the slider: the visuals ignore touches).
    const fractionAt = (x) => {
      const l = live.current;
      return l.travel > 0 ? (x - THUMB_W / 2) / l.travel : toFraction(l.v, l.min, l.max);
    };
    // End of a drag, whether the finger lifted or the system took the gesture: the value shown is the value
    // sent, and the caller always hears the end of a drag it saw start (useControl unlocks on commit).
    const finish = () => {
      const l = live.current;
      if (!l.dragging) return;
      l.dragging = false;
      grabTo(1);
      if (l.changed) {
        if (l.onCommit) l.onCommit(l.current);
      } else {
        // Nothing changed: settle the thumb back on the value.
        frac.setValue(toFraction(l.v, l.min, l.max));
      }
    };

    const pan = PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (_, g) => !live.current.disabled && Math.abs(g.dx) > Math.abs(g.dy),
      // Once the slider has the drag, a scroll view moving along its own axis must not take it away.
      onPanResponderTerminationRequest: () => false,
      onShouldBlockNativeResponder: () => true,
      onPanResponderGrant: (e) => {
        const l = live.current;
        l.dragging = true;
        l.changed = false;
        l.current = l.v;
        frac.stopAnimation();
        const here = toFraction(l.v, l.min, l.max);
        const touched = fractionAt(e.nativeEvent.locationX ?? 0);
        // Grabbing the thumb moves it from where it is; dragging elsewhere on the track jumps there first.
        l.start = l.travel > 0 && Math.abs(touched - here) * l.travel > THUMB_W * 0.75 ? touched : here;
        show(l.start);
        const first = valueAt(l.start);
        if (first !== l.v) {
          l.current = first;
          l.changed = true;
          if (l.onChange) l.onChange(first);
        }
        grabTo(GRAB_SCALE);
      },
      onPanResponderMove: (_, g) => {
        const l = live.current;
        if (!(l.travel > 0)) return;
        const f = l.start + g.dx / l.travel;
        show(f);
        const next = valueAt(f);
        if (next !== l.current) {
          l.current = next;
          l.changed = true;
          if (l.onChange) l.onChange(next);
        }
      },
      onPanResponderRelease: finish,
      onPanResponderTerminate: finish,
    });

    // A tap (no drag) jumps to the touched spot and commits at once.
    const onTap = (e) => {
      const l = live.current;
      if (l.disabled || l.dragging) return;
      const f = fractionAt(e.nativeEvent.locationX ?? 0);
      const next = valueAt(f);
      if (next === l.v) return;
      const to = toFraction(next, l.min, l.max);
      if (l.reduceMotion) frac.setValue(to);
      else Animated.spring(frac, { toValue: to, useNativeDriver: true, ...motion.grab }).start();
      if (l.onChange) l.onChange(next);
      if (l.onCommit) l.onCommit(next);
    };
    return { pan: pan.panHandlers, onTap };
  }, [frac, grab]);

  const anim = useMemo(
    () => ({
      thumbX: frac.interpolate({ inputRange: [0, 1], outputRange: [0, travel], extrapolate: 'clamp' }),
      glow: grab.interpolate({ inputRange: [1, GRAB_SCALE], outputRange: [0, 1], extrapolate: 'clamp' }),
      // At rest the thumb is a bright pearl; held, it turns into clear glass over the fill (iOS 26).
      pearl: grab.interpolate({ inputRange: [1, GRAB_SCALE], outputRange: [1, 0.3], extrapolate: 'clamp' }),
    }),
    [frac, grab, travel]
  );

  const onAccessibilityAction = (e) => {
    if (disabled) return;
    const name = e.nativeEvent.actionName;
    if (name !== 'increment' && name !== 'decrement') return;
    const next = sliderNudge(v, min, max, step, name === 'increment' ? 1 : -1);
    if (onChange) onChange(next);
    if (onCommit) onCommit(next);
  };

  const pct = Math.round(toFraction(v, min, max) * 100);
  const a11yValue = accessibilityValueText ? { text: accessibilityValueText } : { min: 0, max: 100, now: pct };
  return (
    <View
      {...handlers.pan}
      onLayout={(e) => setWidth(Math.round(e.nativeEvent.layout.width))}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: !!disabled }}
      accessibilityValue={a11yValue}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={onAccessibilityAction}
      style={[styles.slider, style]}
    >
      {/* Tap target under the visuals. A sideways move hands the touch to the slider's pan responder above. */}
      <Pressable
        onPress={handlers.onTap}
        disabled={disabled}
        accessible={false}
        importantForAccessibility="no"
        style={StyleSheet.absoluteFill}
      />
      <View pointerEvents="none" style={styles.track}>
        <Animated.View style={[StyleSheet.absoluteFill, styles.fillOrigin, { transform: [{ scaleX: frac }] }]}>
          <LinearGradient colors={[colors.accentDeep, colors.gradientStart]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={StyleSheet.absoluteFill} />
        </Animated.View>
      </View>
      {width > 0 ? (
        <Animated.View
          pointerEvents="none"
          style={[styles.thumbWrap, { transform: [{ translateX: anim.thumbX }, { scale: grab }] }]}
        >
          <GlassGlowContext.Provider value={anim.glow}>
            <View style={styles.thumb}>
              <Animated.View style={[StyleSheet.absoluteFill, styles.pearl, { opacity: anim.pearl }]} />
              <GlassLayers caustic={false} specularInset={8} rounded={radius.pill} lite />
            </View>
          </GlassGlowContext.Provider>
        </Animated.View>
      ) : null}
    </View>
  );
}

const SW_W = 54;
const SW_H = 32;
const KNOB = 26;
const KNOB_PAD = (SW_H - KNOB) / 2;

/** iOS-style switch in glass. Same contract as React Native's Switch: value + onValueChange-like onChange. */
export function GlassToggle({ value, onChange, disabled, accessibilityLabel }) {
  const { reduceMotion } = useGlassPrefs();
  const on = useRef(new Animated.Value(value ? 1 : 0)).current;
  const press = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (reduceMotion) on.setValue(value ? 1 : 0);
    else Animated.spring(on, { toValue: value ? 1 : 0, useNativeDriver: true, ...motion.morph }).start();
  }, [value, on, reduceMotion]);

  const anim = useMemo(() => {
    const stretch = press.interpolate({ inputRange: [0, 1], outputRange: [1, 1.22] });
    const knobX = on.interpolate({ inputRange: [0, 1], outputRange: [0, SW_W - KNOB - KNOB_PAD * 2] });
    // Stretching grows the knob towards the middle of the track, not out of it.
    const shift = Animated.multiply(
      Animated.add(stretch, -1),
      on.interpolate({ inputRange: [0, 1], outputRange: [KNOB / 2, -KNOB / 2] })
    );
    return { x: Animated.add(knobX, shift), stretch, glow: press };
  }, [on, press]);

  const pressTo = (to) => {
    if (reduceMotion) press.setValue(to);
    else Animated.spring(press, { toValue: to, useNativeDriver: true, ...motion.morph }).start();
  };

  return (
    <Pressable
      onPress={() => onChange && onChange(!value)}
      onPressIn={() => pressTo(1)}
      onPressOut={() => pressTo(0)}
      disabled={disabled}
      hitSlop={8}
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked: !!value, disabled: !!disabled }}
      style={styles.switchHit}
    >
      <View style={styles.switchTrack}>
        <Animated.View style={[StyleSheet.absoluteFill, { opacity: on }]}>
          <LinearGradient colors={gradient} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={StyleSheet.absoluteFill} />
        </Animated.View>
        <View pointerEvents="none" style={styles.switchSheen} />
      </View>
      <Animated.View
        pointerEvents="none"
        style={[
          styles.knobWrap,
          { transform: [{ translateX: anim.x }, { scaleX: anim.stretch }] },
        ]}
      >
        <GlassGlowContext.Provider value={anim.glow}>
          <View style={styles.knob}>
            <GlassLayers caustic={false} specularInset={6} rounded={radius.pill} lite />
          </View>
        </GlassGlowContext.Provider>
      </Animated.View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  slider: { height: HEIGHT, justifyContent: 'center' },
  track: {
    position: 'absolute',
    left: THUMB_W / 2,
    right: THUMB_W / 2,
    top: (HEIGHT - TRACK_H) / 2,
    height: TRACK_H,
    borderRadius: TRACK_H / 2,
    overflow: 'hidden',
    backgroundColor: glass.track,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: glass.trackInset,
  },
  fillOrigin: { transformOrigin: 'left' },
  thumbWrap: {
    position: 'absolute',
    left: 0,
    top: (HEIGHT - THUMB_H) / 2,
    width: THUMB_W,
    height: THUMB_H,
    borderRadius: THUMB_H / 2,
  },
  thumb: {
    flex: 1,
    borderRadius: THUMB_H / 2,
    overflow: 'hidden',
    backgroundColor: glass.fillHi,
    borderWidth: 1,
    borderColor: glass.strokeTop,
    borderBottomColor: glass.stroke,
  },
  pearl: { backgroundColor: 'rgba(236,232,255,0.92)' },
  switchHit: { width: SW_W, height: SW_H, justifyContent: 'center' },
  switchTrack: {
    ...StyleSheet.absoluteFillObject,
    borderRadius: SW_H / 2,
    overflow: 'hidden',
    backgroundColor: glass.track,
    borderWidth: 1,
    borderColor: glass.stroke,
    borderTopColor: glass.trackInset,
  },
  switchSheen: { position: 'absolute', left: 8, right: 8, bottom: 0, height: 1, backgroundColor: glass.stroke },
  knobWrap: { position: 'absolute', left: KNOB_PAD, top: KNOB_PAD, width: KNOB, height: KNOB, borderRadius: KNOB / 2 },
  knob: {
    flex: 1,
    borderRadius: KNOB / 2,
    overflow: 'hidden',
    backgroundColor: 'rgba(245,243,255,0.96)',
    borderWidth: 1,
    borderColor: glass.strokeTop,
  },
});
