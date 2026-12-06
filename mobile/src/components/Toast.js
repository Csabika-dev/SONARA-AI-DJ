// Transient messages float as a thick glass capsule above the tab bar (iOS 26 style). The body is kept almost
// opaque: without a backdrop blur a toast over the aurora must still be easy to read.
import React, { useEffect, useRef } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { useRemote } from '../remote';
import { colors, glass, ink, motion, space } from '../theme';
import { GLASS_SHADOW, GlassLayers, useGlassPrefs } from './Glass';
import { glassBody } from '../glass';

const TOAST_RADIUS = 26;

export function Toast({ bottom = 90 }) {
  const { toast } = useRemote();
  const { reduceMotion, solid } = useGlassPrefs();
  const opacity = useRef(new Animated.Value(0)).current;
  const lift = useRef(new Animated.Value(12)).current;

  useEffect(() => {
    if (reduceMotion) {
      opacity.setValue(toast ? 1 : 0);
      lift.setValue(0);
      return;
    }
    Animated.timing(opacity, { toValue: toast ? 1 : 0, duration: motion.fadeMs, useNativeDriver: true }).start();
    Animated.spring(lift, { toValue: toast ? 0 : 12, useNativeDriver: true, ...motion.grab }).start();
  }, [toast, opacity, lift, reduceMotion]);

  if (!toast) return null;
  const c = toast.tone === 'ok' ? colors.ok : toast.tone === 'info' ? colors.primary : colors.danger;
  const scale = lift.interpolate({ inputRange: [0, 12], outputRange: [1, 0.94] });
  return (
    <Animated.View
      pointerEvents="none"
      accessibilityLiveRegion="polite"
      style={[
        styles.wrap,
        GLASS_SHADOW.float ? { boxShadow: GLASS_SHADOW.float } : null,
        { bottom, opacity, transform: [{ translateY: lift }, { scale }] },
      ]}
    >
      <View style={styles.toast}>
        <LinearGradient colors={glassBody('thick', solid)} start={{ x: 0, y: 0 }} end={{ x: 0.45, y: 1 }} style={StyleSheet.absoluteFill} />
        <GlassLayers caustic={false} specularInset={TOAST_RADIUS} rounded={TOAST_RADIUS} />
        <View
          style={[
            styles.dot,
            { backgroundColor: c },
            GLASS_SHADOW.float ? { boxShadow: [{ offsetX: 0, offsetY: 0, blurRadius: 8, color: c }] } : null,
          ]}
        />
        <Text style={styles.text}>{toast.text}</Text>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: space(5), right: space(5), borderRadius: TOAST_RADIUS },
  toast: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 52,
    overflow: 'hidden',
    // Nearly opaque base under the glass body: readable without a backdrop blur.
    backgroundColor: 'rgba(12,8,24,0.86)',
    borderRadius: TOAST_RADIUS,
    borderWidth: 1,
    borderColor: glass.stroke,
    borderTopColor: glass.strokeTop,
    borderBottomColor: glass.strokeBottom,
    paddingVertical: space(3),
    paddingHorizontal: space(5),
  },
  dot: { width: 8, height: 8, borderRadius: 4, marginRight: space(3) },
  text: { color: ink.primary, fontSize: 14, lineHeight: 19, flex: 1, fontWeight: '500' },
});
