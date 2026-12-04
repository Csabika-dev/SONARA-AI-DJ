import React, { useEffect, useRef } from 'react';
import { Animated, StyleSheet, Text } from 'react-native';
import { useRemote } from '../remote';
import { colors, radius, space } from '../theme';

export function Toast({ bottom = 90 }) {
  const { toast } = useRemote();
  const opacity = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    Animated.timing(opacity, { toValue: toast ? 1 : 0, duration: 180, useNativeDriver: true }).start();
  }, [toast, opacity]);

  if (!toast) return null;
  const c = toast.tone === 'ok' ? colors.ok : toast.tone === 'info' ? colors.primary : colors.danger;
  return (
    <Animated.View
      pointerEvents="none"
      accessibilityLiveRegion="polite"
      style={[styles.toast, { bottom, opacity, borderColor: c + '66' }]}
    >
      <Text style={styles.text}>{toast.text}</Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  toast: {
    position: 'absolute',
    left: space(5),
    right: space(5),
    backgroundColor: colors.surfaceHi,
    borderRadius: radius.md,
    borderWidth: 1,
    paddingVertical: space(3),
    paddingHorizontal: space(4),
  },
  text: { color: colors.text, fontSize: 14, textAlign: 'center' },
});
