// Small shared building blocks, drawn in liquid glass (src/components/Glass.js). Export names and props are a
// contract with the rest of the app and with MediaSettings (docs/PHONE-GLASS.md §3.5).
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { colors, glass, ink, radius, space, type } from '../theme';
import { GlassButton, GlassSurface } from './Glass';
import { GlassSlider, GlassToggle } from './GlassSlider';

export function Card({ children, style, variant = 'regular' }) {
  return (
    <GlassSurface variant={variant} style={[styles.card, style]}>
      {children}
    </GlassSurface>
  );
}

export function SectionLabel({ children, style }) {
  return <Text style={[type.label, styles.sectionLabel, style]}>{children}</Text>;
}

export function Note({ children, style }) {
  return <Text style={[styles.note, style]}>{children}</Text>;
}

export function GradientButton({ title, onPress, disabled, style, textStyle, busy }) {
  return (
    <GlassButton
      variant="primary"
      title={title}
      onPress={onPress}
      disabled={disabled}
      busy={busy}
      style={style}
      textStyle={textStyle}
    />
  );
}

export function GhostButton({ title, onPress, disabled, style, danger }) {
  return (
    <GlassButton
      variant="secondary"
      compact
      title={title}
      onPress={onPress}
      disabled={disabled}
      danger={danger}
      style={style}
    />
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
      <GlassSlider
        style={styles.slider}
        value={v}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onChange={onChange}
        onCommit={onCommit}
        accessibilityLabel={label}
        accessibilityValueText={format ? format(v) : undefined}
      />
    </View>
  );
}

export function ToggleRow({ label, value, onChange, disabled, hint }) {
  return (
    <View style={[styles.toggleRow, disabled && { opacity: 0.4 }]}>
      <View style={{ flex: 1 }}>
        <Text style={styles.sliderLabel}>{label}</Text>
        {hint ? <Text style={styles.hint}>{hint}</Text> : null}
      </View>
      <GlassToggle value={!!value} onChange={onChange} disabled={disabled} accessibilityLabel={label} />
    </View>
  );
}

/** Hairline between groups inside one glass card (instead of stacking another card). */
export function Divider({ style }) {
  return <View style={[styles.divider, style]} />;
}

export function Banner({ text, tone = 'warn', action }) {
  const c = tone === 'error' ? colors.danger : tone === 'ok' ? colors.ok : colors.warn;
  return (
    <GlassSurface
      variant="clear"
      rounded={radius.md}
      tint={c + '1A'}
      style={styles.bannerWrap}
      contentStyle={styles.banner}
    >
      <View style={[styles.dot, { backgroundColor: c }]} />
      <Text style={styles.bannerText}>{text}</Text>
      {action || null}
    </GlassSurface>
  );
}

const styles = StyleSheet.create({
  card: { marginBottom: space(4) },
  sectionLabel: { marginBottom: space(3) },
  note: { ...type.small, color: ink.secondary, lineHeight: 19, marginBottom: space(3) },
  sliderRow: { marginBottom: space(3) },
  // Wraps: a long value (e.g. Hungarian 'Kiegyensúlyozott · 50%' at a large font size) moves under the label instead of
  // running past the card edge.
  sliderHead: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'baseline' },
  sliderHeadLabel: { flexShrink: 1, marginRight: space(2) },
  sliderLabel: { color: colors.text, fontSize: 16, fontWeight: '500' },
  sliderValue: { color: colors.accentLight, fontSize: 14, fontVariant: ['tabular-nums'], flexShrink: 0, marginLeft: 'auto' },
  slider: { width: '100%', height: 44 },
  toggleRow: { flexDirection: 'row', alignItems: 'center', minHeight: 52, paddingVertical: space(2), marginBottom: space(1) },
  hint: { ...type.small, color: ink.secondary, marginRight: space(3), marginTop: 2 },
  divider: { height: StyleSheet.hairlineWidth * 2, backgroundColor: glass.divider, marginVertical: space(4) },
  bannerWrap: { marginBottom: space(4) },
  banner: { flexDirection: 'row', alignItems: 'center', paddingVertical: space(3), paddingHorizontal: space(4) },
  bannerText: { color: colors.text, fontSize: 14, flex: 1, lineHeight: 19 },
  dot: { width: 8, height: 8, borderRadius: 4, marginRight: space(3) },
});
