// Capsule volume slider in liquid glass (docs/PHONE-GLASS.md §3.4). The whole capsule is the handle: drag
// anywhere to move the level relative to where you started (no jump on touch). Past either end the capsule
// stretches elastically. Fill, grab and stretch all run on the native driver.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Animated, PanResponder, StyleSheet, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { glass, gradient, motion } from '../theme';
import { VOLUME_STEP, clamp01, rubberBand, stepFrom, toPercent } from '../volume';
import { GlassGlowContext, GlassLayers } from './Glass';

const STRETCH_K = 14; // max elastic overshoot in dp

export function GlassVolumeSlider({
  value,
  onChange,
  onCommit,
  orientation = 'horizontal',
  length,
  thickness,
  disabled,
  accessibilityLabel,
  accessibilityHint,
  style,
}) {
  const vertical = orientation === 'vertical';
  const thick = thickness || (vertical ? 96 : 44);
  const [measured, setMeasured] = useState(0);
  const span = length || measured;
  const v = clamp01(value);

  const fill = useRef(new Animated.Value(v)).current;
  const grab = useRef(new Animated.Value(1)).current;
  const stretch = useRef(new Animated.Value(0)).current;
  // The capsule lights up while held, like glass under a finger.
  const glow = useMemo(() => grab.interpolate({ inputRange: [1, 1.04], outputRange: [0, 1], extrapolate: 'clamp' }), [grab]);

  // Live refs for the responder (created once).
  const live = useRef({ value: v, span, disabled, onChange, onCommit, start: v, current: v, dragging: false, moved: false });
  live.current.value = v;
  live.current.span = span;
  live.current.disabled = disabled;
  live.current.onChange = onChange;
  live.current.onCommit = onCommit;

  // Follow the computer (other phone, hardware keys, desktop) while the finger is up.
  useEffect(() => {
    if (live.current.dragging) return;
    Animated.spring(fill, { toValue: v, useNativeDriver: true, ...motion.grab }).start();
  }, [v, fill]);


  const responder = useMemo(
    () =>
      PanResponder.create({
        // Vertical (hero): own the touch at once. Horizontal: claim it only for a sideways drag, so the page can
        // still scroll when a vertical swipe starts on the slider.
        onStartShouldSetPanResponder: () => !live.current.disabled && vertical,
        onMoveShouldSetPanResponder: (_, g) =>
          !live.current.disabled && (vertical || Math.abs(g.dx) > Math.abs(g.dy)),
        // Keep the gesture when the finger moves along a ScrollView's axis.
        onPanResponderTerminationRequest: () => false,
        onShouldBlockNativeResponder: () => true,
        onPanResponderGrant: () => {
          const l = live.current;
          l.dragging = true;
          l.moved = false;
          l.start = l.value;
          l.current = l.value;
          fill.stopAnimation();
          fill.setValue(l.value);
          Animated.spring(grab, { toValue: 1.04, useNativeDriver: true, ...motion.grab }).start();
        },
        onPanResponderMove: (_, g) => {
          const l = live.current;
          if (!(l.span > 0)) return;
          const delta = vertical ? -g.dy / l.span : g.dx / l.span;
          const raw = l.start + delta;
          const next = clamp01(raw);
          const overPx = raw > 1 ? (raw - 1) * l.span : raw < 0 ? raw * l.span : 0;
          // Overshoot pushes the capsule outwards: up / right for > 1, down / left for < 0.
          const r = rubberBand(overPx, STRETCH_K);
          stretch.setValue(vertical ? -r : r);
          fill.setValue(next);
          if (Math.abs(next - l.current) >= 0.001) {
            l.moved = true;
            l.current = next;
            // Not throttled here: the caller's useControl already throttles the send (SEND_INTERVAL_MS), and a
            // second timer out of phase with it would delay the level by up to two intervals.
            if (l.onChange) l.onChange(next);
          }
        },
        onPanResponderRelease: () => finish(),
        onPanResponderTerminate: () => finish(),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [vertical]
  );

  function finish() {
    const l = live.current;
    l.dragging = false;
    Animated.spring(grab, { toValue: 1, useNativeDriver: true, ...motion.grab }).start();
    Animated.spring(stretch, { toValue: 0, useNativeDriver: true, ...motion.grab }).start();
    // The final value always goes out at once (commit flushes the caller's throttle).
    if (l.moved && l.onCommit) l.onCommit(l.current);
  }

  const onAccessibilityAction = (e) => {
    if (disabled) return;
    const name = e.nativeEvent.actionName;
    if (name !== 'increment' && name !== 'decrement') return;
    const next = stepFrom(v, name === 'increment' ? VOLUME_STEP : -VOLUME_STEP);
    if (onChange) onChange(next);
    if (onCommit) onCommit(next);
  };

  const onLayout = (e) => {
    if (length) return;
    const { width, height } = e.nativeEvent.layout;
    const n = Math.round(vertical ? height : width);
    if (n && n !== measured) setMeasured(n);
  };

  const sizeStyle = vertical
    ? { width: thick, height: length || '100%' }
    : { height: thick, width: length || '100%' };
  const fillTransform = vertical ? [{ scaleY: fill }] : [{ scaleX: fill }];
  const moveTransform = vertical ? [{ translateY: stretch }] : [{ translateX: stretch }];

  return (
    <Animated.View
      {...responder.panHandlers}
      onLayout={onLayout}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: !!disabled }}
      accessibilityValue={{ min: 0, max: 100, now: toPercent(v), text: `${toPercent(v)}%` }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={onAccessibilityAction}
      style={[sizeStyle, { transform: [...moveTransform, { scale: grab }] }, disabled ? styles.disabled : null, style]}
    >
      <View style={[styles.capsule, { borderRadius: thick / 2 }]}>
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { transformOrigin: vertical ? 'bottom' : 'left', transform: fillTransform }]}
        >
          <LinearGradient
            colors={gradient}
            start={vertical ? { x: 0, y: 1 } : { x: 0, y: 0 }}
            end={vertical ? { x: 1, y: 0 } : { x: 1, y: 1 }}
            style={StyleSheet.absoluteFill}
          />
        </Animated.View>
        <GlassGlowContext.Provider value={glow}>
          <GlassLayers caustic={false} specularInset={thick / 3} rounded={thick / 2} />
        </GlassGlowContext.Provider>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  capsule: {
    flex: 1,
    overflow: 'hidden',
    backgroundColor: glass.fill,
    borderWidth: 1,
    borderColor: glass.stroke,
    borderTopColor: glass.strokeTop,
    borderBottomColor: glass.strokeBottom,
  },
  disabled: { opacity: 0.4 },
});
