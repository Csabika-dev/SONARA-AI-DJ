// Slowly drifting purple aurora behind every screen (docs/PHONE-GLASS.md §3.4). Only transforms are animated, on
// the native driver; blur is static and only used where Android can draw it (API 31+). The loops stop while the
// app is in the background and do not run at all while the system asks for reduced motion.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, AppState, Easing, StyleSheet, View, useWindowDimensions } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { aurora, motion } from '../theme';
import { hexToRgba } from '../glass';
import { CAPS } from './Glass';

// Where each orb sits (fractions of the screen), its size, opacity and drift reach.
const ORBS = [
  { x: -0.25, y: -0.08, size: 420, opacity: 0.75, dx: 40, dy: 30 },
  { x: 0.55, y: 0.18, size: 340, opacity: 0.6, dx: -36, dy: 44 },
  { x: -0.15, y: 0.58, size: 380, opacity: 0.55, dx: 48, dy: -32 },
  { x: 0.5, y: 0.78, size: 300, opacity: 0.8, dx: -30, dy: -40 },
];

/** True while the system asks for less motion (Android "Remove animations"). */
export function useReduceMotion() {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((on) => {
        if (alive) setReduce(!!on);
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', (on) => setReduce(!!on));
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);
  return reduce;
}

function makeDriftLoop(v, i) {
  const half = motion.drift[i % motion.drift.length] / 2;
  const ease = Easing.inOut(Easing.sin);
  return Animated.loop(
    Animated.sequence([
      Animated.timing(v, { toValue: 1, duration: half, easing: ease, useNativeDriver: true }),
      Animated.timing(v, { toValue: 0, duration: half, easing: ease, useNativeDriver: true }),
    ])
  );
}

function useDriftLoops(values, reduceMotion) {
  useEffect(() => {
    // Reduced motion: the orbs stay where they are.
    if (reduceMotion) return undefined;
    // A stopped Animated.loop never starts again (stop() marks it finished), so every start builds new loops.
    let loops = [];
    let running = false;
    const start = () => {
      if (running) return;
      running = true;
      loops = values.map(makeDriftLoop);
      loops.forEach((l) => l.start());
    };
    const stop = () => {
      if (!running) return;
      running = false;
      loops.forEach((l) => l.stop());
      loops = [];
    };
    if (AppState.currentState === 'active' || AppState.currentState == null) start();
    const sub = AppState.addEventListener('change', (s) => (s === 'active' ? start() : stop()));
    return () => {
      sub.remove();
      stop();
    };
  }, [values, reduceMotion]);
}

/** level: optional Animated.Value 0..1 (volume); the orbs swell up to 1.12x with it. */
export const LiquidBackdrop = React.memo(function LiquidBackdrop({ level }) {
  const { width, height } = useWindowDimensions();
  // Staggered phases: each orb starts at a different point of its loop.
  const values = useRef(ORBS.map((_, i) => new Animated.Value((i * 0.27) % 1))).current;
  useDriftLoops(values, useReduceMotion());

  // Animated nodes are built once (per level source), not on every render.
  const transforms = useMemo(() => {
    const swell = level ? level.interpolate({ inputRange: [0, 1], outputRange: [1, 1.12], extrapolate: 'clamp' }) : null;
    return ORBS.map((o, i) => {
      const v = values[i];
      const drift = v.interpolate({ inputRange: [0, 1], outputRange: [1, i % 2 ? 1.08 : 0.94] });
      return [
        { translateX: v.interpolate({ inputRange: [0, 1], outputRange: [0, o.dx] }) },
        { translateY: v.interpolate({ inputRange: [0, 1], outputRange: [0, o.dy] }) },
        { scale: swell ? Animated.multiply(drift, swell) : drift },
      ];
    });
  }, [level, values]);

  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.base]}>
      {ORBS.map((o, i) => {
        const color = aurora.orbs[i % aurora.orbs.length];
        return (
          <Animated.View
            key={i}
            style={[
              styles.orb,
              {
                left: o.x * width,
                top: o.y * height,
                width: o.size,
                height: o.size,
                borderRadius: o.size / 2,
                opacity: o.opacity,
                backgroundColor: hexToRgba(color, CAPS.blur ? 0.55 : 0.16),
                experimental_backgroundImage: `radial-gradient(circle at center, ${hexToRgba(color, 0.9)} 0%, transparent 70%)`,
                transform: transforms[i],
              },
              CAPS.blur ? styles.blur : null,
            ]}
          />
        );
      })}
      <LinearGradient
        colors={['rgba(0,0,0,0)', 'rgba(0,0,0,0.6)']}
        start={{ x: 0, y: 0.45 }}
        end={{ x: 0, y: 1 }}
        style={StyleSheet.absoluteFill}
      />
    </View>
  );
});

const styles = StyleSheet.create({
  base: { backgroundColor: aurora.base, overflow: 'hidden' },
  orb: { position: 'absolute' },
  blur: { filter: [{ blur: 60 }] },
});
