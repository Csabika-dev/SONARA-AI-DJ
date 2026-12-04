// Small shared building blocks.
import React from 'react';
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import Slider from '@react-native-community/slider';
import { colors, gradient, radius, space, type } from '../theme';

export function Card({ children, style }) {
  return <View style={[styles.card, style]}>{children}</View>;
}

export function SectionLabel({ children, style }) {
  return <Text style={[type.label, { marginBottom: space(3) }, style]}>{children}</Text>;
}

export function Note({ children, style }) {
  return <Text style={[styles.note, style]}>{children}</Text>;
}

export function GradientButton({ title, onPress, disabled, style, textStyle, busy }) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || busy}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!(disabled || busy), busy: !!busy }}
      style={({ pressed }) => [{ opacity: disabled ? 0.4 : pressed ? 0.85 : 1 }, style]}
    >
      <LinearGradient colors={gradient} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={styles.gradBtn}>
        <Text style={[styles.gradBtnText, textStyle]}>{busy ? '…' : title}</Text>
      </LinearGradient>
    </Pressable>
  );
}

export function GhostButton({ title, onPress, disabled, style, danger }) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      style={({ pressed }) => [styles.ghost, { opacity: disabled ? 0.4 : pressed ? 0.7 : 1 }, style]}
    >
      <Text style={[styles.ghostText, danger && { color: colors.danger }]}>{title}</Text>
    </Pressable>
  );
}

export function LabeledSlider({ label, value, onChange, onCommit, min = 0, max = 1, step = 0, format, disabled }) {
  const v = typeof value === 'number' && isFinite(value) ? value : min;
  return (
    <View style={[styles.sliderRow, disabled && { opacity: 0.4 }]}>
      <View style={styles.sliderHead}>
        <Text style={[styles.sliderLabel, styles.sliderHeadLabel]}>{label}</Text>
        <Text style={styles.sliderValue} numberOfLines={1}>
          {format ? format(v) : `${Math.round(v * 100)}%`}
        </Text>
      </View>
      <Slider
        style={styles.slider}
        value={v}
        minimumValue={min}
        maximumValue={max}
        step={step}
        disabled={disabled}
        onValueChange={onChange}
        onSlidingComplete={onCommit}
        minimumTrackTintColor={colors.primary}
        maximumTrackTintColor={colors.border}
        thumbTintColor={disabled ? colors.faint : colors.text}
        accessibilityLabel={label}
      />
    </View>
  );
}

export function ToggleRow({ label, value, onChange, disabled, hint }) {
  return (
    <View style={[styles.toggleRow, disabled && { opacity: 0.4 }]}>
      <View style={{ flex: 1 }}>
        <Text style={styles.sliderLabel}>{label}</Text>
        {hint ? <Text style={type.small}>{hint}</Text> : null}
      </View>
      <Switch
        value={!!value}
        onValueChange={onChange}
        disabled={disabled}
        trackColor={{ false: colors.border, true: colors.accentDeep }}
        thumbColor={value ? colors.accentLight : colors.muted}
        accessibilityLabel={label}
      />
    </View>
  );
}

export function Banner({ text, tone = 'warn', action }) {
  const c = tone === 'error' ? colors.danger : tone === 'ok' ? colors.ok : colors.warn;
  return (
    <View style={[styles.banner, { borderColor: c + '55', backgroundColor: c + '14' }]}>
      <View style={[styles.dot, { backgroundColor: c }]} />
      <Text style={styles.bannerText}>{text}</Text>
      {action || null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: space(5),
    marginBottom: space(4),
  },
  note: { ...type.small, lineHeight: 19, marginBottom: space(3) },
  gradBtn: { borderRadius: radius.pill, paddingVertical: space(4), paddingHorizontal: space(6), alignItems: 'center' },
  gradBtnText: { color: colors.text, fontSize: 17, fontWeight: '700', letterSpacing: 0.5 },
  ghost: {
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    paddingVertical: space(3),
    paddingHorizontal: space(5),
    alignItems: 'center',
    backgroundColor: colors.surfaceHi,
  },
  ghostText: { color: colors.text, fontSize: 15, fontWeight: '600' },
  sliderRow: { marginBottom: space(3) },
  // Wraps: a long value (e.g. Hungarian 'Kiegyensúlyozott · 50%' at a large font size) moves under the label instead of
  // running past the card edge.
  sliderHead: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'baseline' },
  sliderHeadLabel: { flexShrink: 1, marginRight: space(2) },
  sliderLabel: { color: colors.text, fontSize: 16, fontWeight: '500' },
  sliderValue: { color: colors.muted, fontSize: 14, fontVariant: ['tabular-nums'], flexShrink: 0, marginLeft: 'auto' },
  slider: { width: '100%', height: 40 },
  toggleRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: space(2), marginBottom: space(1) },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: radius.md,
    paddingVertical: space(3),
    paddingHorizontal: space(4),
    marginBottom: space(4),
  },
  bannerText: { color: colors.text, fontSize: 14, flex: 1, lineHeight: 19 },
  dot: { width: 8, height: 8, borderRadius: 4, marginRight: space(3) },
});
