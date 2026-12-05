import React, { useEffect, useRef } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';
import { useRemote } from '../remote';
import { colors, glass, motion, radius, space } from '../theme';

export function Toast({ bottom = 90 }) {
  const { toast } = useRemote();
  const opacity = useRef(new Animated.Value(0)).current;
  const lift = useRef(new Animated.Value(12)).current;

  useEffect(() => {
    Animated.timing(opacity, { toValue: toast ? 1 : 0, duration: motion.fadeMs, useNativeDriver: true }).start();
    Animated.spring(lift, { toValue: toast ? 0 : 12, useNativeDriver: true, ...motion.grab }).start();
  }, [toast, opacity, lift]);

  if (!toast) return null;
  const c = toast.tone === 'ok' ? colors.ok : toast.tone === 'info' ? colors.primary : colors.danger;
  return (
    <Animated.View
      pointerEvents="none"
      accessibilityLiveRegion="polite"
      style={[styles.toast, { bottom, opacity, borderColor: c + '66', transform: [{ translateY: lift }] }]}
    >
      <View style={[styles.dot, { backgroundColor: c }]} />
      <Text style={styles.text}>{toast.text}</Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  toast: {
    position: 'absolute',
    left: space(5),
    right: space(5),
    flexDirection: 'row',
    alignItems: 'center',
    // Nearly opaque: a toast over the aurora must stay readable without a backdrop blur.
    backgroundColor: 'rgba(18,18,26,0.94)',
    borderRadius: radius.lg,
    borderWidth: 1,
    borderTopColor: glass.strokeTop,
    paddingVertical: space(3),
    paddingHorizontal: space(4),
  },
  dot: { width: 8, height: 8, borderRadius: 4, marginRight: space(3) },
  text: { color: colors.text, fontSize: 14, lineHeight: 19, flex: 1 },
});
