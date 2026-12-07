// Small icons drawn with plain Views (the app ships no icon font or SVG library). Each is decorative: the control
// around it carries the accessibility label.
import React from 'react';
import { StyleSheet, View } from 'react-native';
import { colors } from '../theme';

/** Play triangle. */
export function PlayGlyph({ size = 20, color = colors.text }) {
  return (
    <View style={[styles.box, { width: size, height: size }]} importantForAccessibility="no-hide-descendants">
      <View
        style={{
          width: 0,
          height: 0,
          marginLeft: size * 0.12,
          borderTopWidth: size * 0.42,
          borderBottomWidth: size * 0.42,
          borderLeftWidth: size * 0.72,
          borderTopColor: 'transparent',
          borderBottomColor: 'transparent',
          borderLeftColor: color,
        }}
      />
    </View>
  );
}

/** Two pause bars. */
export function PauseGlyph({ size = 18, color = colors.text }) {
  const w = Math.max(3, size * 0.24);
  return (
    <View style={[styles.box, styles.row, { width: size, height: size }]} importantForAccessibility="no-hide-descendants">
      <View style={{ width: w, height: size * 0.8, borderRadius: w / 2, backgroundColor: color, marginRight: size * 0.18 }} />
      <View style={{ width: w, height: size * 0.8, borderRadius: w / 2, backgroundColor: color }} />
    </View>
  );
}

/** Skip: a triangle against a bar. */
export function SkipGlyph({ size = 18, color = colors.text }) {
  return (
    <View style={[styles.box, styles.row, { width: size, height: size }]} importantForAccessibility="no-hide-descendants">
      <View
        style={{
          width: 0,
          height: 0,
          borderTopWidth: size * 0.38,
          borderBottomWidth: size * 0.38,
          borderLeftWidth: size * 0.6,
          borderTopColor: 'transparent',
          borderBottomColor: 'transparent',
          borderLeftColor: color,
        }}
      />
      <View style={{ width: Math.max(2.5, size * 0.16), height: size * 0.76, borderRadius: 2, backgroundColor: color }} />
    </View>
  );
}

/** Mood: a four-point sparkle (two rotated diamonds) with a small companion. */
export function MoodGlyph({ size = 20, color = colors.text }) {
  const d = size * 0.5;
  return (
    <View style={[styles.box, { width: size, height: size }]} importantForAccessibility="no-hide-descendants">
      <View style={{ position: 'absolute', width: d * 0.42, height: d * 1.5, borderRadius: d, backgroundColor: color }} />
      <View style={{ position: 'absolute', width: d * 1.5, height: d * 0.42, borderRadius: d, backgroundColor: color }} />
      <View
        style={{
          position: 'absolute',
          right: 0,
          top: 0,
          width: size * 0.22,
          height: size * 0.22,
          borderRadius: size * 0.11,
          backgroundColor: color,
          opacity: 0.8,
        }}
      />
    </View>
  );
}

/** Sound: three equaliser bars. */
export function SoundGlyph({ size = 20, color = colors.text }) {
  const w = Math.max(3, size * 0.18);
  return (
    <View style={[styles.box, styles.row, styles.bottom, { width: size, height: size }]} importantForAccessibility="no-hide-descendants">
      {[0.55, 1, 0.75].map((h, i) => (
        <View
          key={i}
          style={{ width: w, height: size * 0.85 * h, borderRadius: w / 2, backgroundColor: color, marginHorizontal: size * 0.06 }}
        />
      ))}
    </View>
  );
}

/** Library: three stacked lines, like a list of songs. */
export function LibraryGlyph({ size = 20, color = colors.text }) {
  const h = Math.max(2.5, size * 0.13);
  return (
    <View style={[styles.box, { width: size, height: size }]} importantForAccessibility="no-hide-descendants">
      {[1, 0.8, 0.6].map((w, i) => (
        <View key={i} style={{ width: size * 0.85 * w, height: h, borderRadius: h / 2, backgroundColor: color, marginVertical: size * 0.07, alignSelf: 'flex-start', marginLeft: size * 0.08 }} />
      ))}
    </View>
  );
}

/** AI: a chip, a rounded square outline with a dot in the middle. */
export function AiGlyph({ size = 20, color = colors.text }) {
  const box = size * 0.72;
  return (
    <View style={[styles.box, { width: size, height: size }]} importantForAccessibility="no-hide-descendants">
      <View style={[styles.box, { width: box, height: box, borderRadius: size * 0.18, borderWidth: Math.max(2, size * 0.1), borderColor: color }]}>
        <View style={{ width: size * 0.2, height: size * 0.2, borderRadius: size * 0.1, backgroundColor: color }} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { alignItems: 'center', justifyContent: 'center' },
  row: { flexDirection: 'row' },
  bottom: { alignItems: 'flex-end', paddingBottom: 1 },
});
