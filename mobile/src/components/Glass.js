// Liquid-glass building blocks (docs/PHONE-GLASS.md §3.4): translucent panels with a lit top rim, a soft sheen,
// a specular hairline and a violet caustic, plus springy press feedback. Effects that older Android versions
// cannot draw (inset shadows, blend modes) are simply left out; the hairline border and sheen still read as glass.
import React, { useCallback, useRef } from 'react';
import { Animated, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { colors, glass, gradient, radius, space } from '../theme';
import { glassCaps, glassFill, insetShadow, outerShadow, pressSpring } from '../glass';

/** What this device can draw; read once. */
export const CAPS = glassCaps(Platform.OS === 'android' ? Platform.Version : undefined);
const OUTER = outerShadow(CAPS);
const INSET = insetShadow(CAPS);

/** Sheen + specular rim + corner caustic, absolutely positioned inside a rounded, clipped parent. */
export function GlassLayers({ caustic = true, specularInset = 16 }) {
  return (
    <>
      <LinearGradient
        pointerEvents="none"
        colors={glass.sheen}
        locations={glass.sheenLocations}
        start={{ x: 0.2, y: 0 }}
        end={{ x: 0.5, y: 0.6 }}
        style={[StyleSheet.absoluteFill, CAPS.blend ? styles.screenBlend : null]}
      />
      <LinearGradient
        pointerEvents="none"
        colors={glass.specular}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 0 }}
        style={[styles.specular, { left: specularInset, right: specularInset }]}
      />
      {caustic ? <View pointerEvents="none" style={styles.caustic} /> : null}
    </>
  );
}

/**
 * A glass panel. variant: 'regular' | 'thick' | 'clear'. The outer shadow lives on the wrapper and the clipping on
 * the inner view (a View with overflow hidden cannot show its own shadow).
 */
export function GlassSurface({ variant = 'regular', style, contentStyle, children, rounded = radius.xl, tint, pointerEvents }) {
  return (
    <View pointerEvents={pointerEvents} style={[{ borderRadius: rounded }, OUTER ? { boxShadow: OUTER } : null, style]}>
      <View
        style={[
          styles.panel,
          {
            borderRadius: rounded,
            backgroundColor: glassFill(variant),
          },
          INSET ? { boxShadow: INSET } : null,
        ]}
      >
        {tint ? <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: tint }]} /> : null}
        <GlassLayers caustic={variant !== 'clear'} />
        <View style={[styles.content, contentStyle]}>{children}</View>
      </View>
    </View>
  );
}

/**
 * Pressable that springs to 0.96 while held (native driver). `style` lays out the touch area; `contentStyle`
 * styles the scaled body.
 */
export function PressableScale({ children, style, contentStyle, disabled, onPressIn, onPressOut, ...rest }) {
  const scale = useRef(new Animated.Value(1)).current;
  const pressIn = useCallback(
    (e) => {
      Animated.spring(scale, { ...pressSpring.in, useNativeDriver: true }).start();
      if (onPressIn) onPressIn(e);
    },
    [scale, onPressIn]
  );
  const pressOut = useCallback(
    (e) => {
      Animated.spring(scale, { ...pressSpring.out, useNativeDriver: true }).start();
      if (onPressOut) onPressOut(e);
    },
    [scale, onPressOut]
  );
  return (
    <Pressable
      {...rest}
      disabled={disabled}
      onPressIn={pressIn}
      onPressOut={pressOut}
      style={[disabled ? styles.disabled : null, style]}
    >
      <Animated.View style={[{ transform: [{ scale }] }, contentStyle]}>{children}</Animated.View>
    </Pressable>
  );
}

/** Pill button. variant 'primary' = purple gradient under the sheen; 'secondary' = clear glass. */
export function GlassButton({
  title,
  onPress,
  disabled,
  busy,
  variant = 'primary',
  danger,
  style,
  textStyle,
  accessibilityLabel,
  compact,
}) {
  const primary = variant === 'primary';
  const off = !!(disabled || busy);
  const body = (
    <>
      <GlassLayers caustic={false} specularInset={20} />
      <Text
        style={[
          primary ? styles.btnTextPrimary : styles.btnText,
          danger ? { color: colors.danger } : null,
          textStyle,
        ]}
        numberOfLines={1}
      >
        {busy ? '…' : title}
      </Text>
    </>
  );
  return (
    <PressableScale
      onPress={onPress}
      disabled={off}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: off, busy: !!busy }}
      style={style}
    >
      {primary ? (
        <LinearGradient
          colors={gradient}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={[styles.btn, compact ? styles.btnCompact : styles.btnLarge, styles.btnPrimary]}
        >
          {body}
        </LinearGradient>
      ) : (
        <View style={[styles.btn, compact ? styles.btnCompact : null, styles.btnSecondary]}>{body}</View>
      )}
    </PressableScale>
  );
}

/** Round glass icon button, 48 dp minimum. */
export function GlassIconButton({ onPress, children, size = 52, disabled, selected, accessibilityLabel, accessibilityHint, style }) {
  const s = Math.max(48, size);
  return (
    <PressableScale
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: !!disabled, selected: !!selected }}
      hitSlop={4}
      style={style}
    >
      <View
        style={[
          styles.icon,
          { width: s, height: s, borderRadius: s / 2 },
          selected ? styles.selected : null,
        ]}
      >
        <GlassLayers caustic={false} specularInset={s / 4} />
        {children}
      </View>
    </PressableScale>
  );
}

/** Pill chip; selected chips glow violet. 44 dp tall. */
export function GlassChip({ label, selected, onPress, disabled, accessibilityLabel, accessibilityRole = 'button', left, style }) {
  return (
    <PressableScale
      onPress={onPress}
      disabled={disabled}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel || label}
      accessibilityState={{ disabled: !!disabled, selected: !!selected }}
      style={style}
    >
      <View style={[styles.chip, selected ? styles.selected : null]}>
        <GlassLayers caustic={false} specularInset={14} />
        {left || null}
        <Text style={[styles.chipText, selected ? styles.chipTextOn : null]} numberOfLines={1}>
          {label}
        </Text>
      </View>
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  panel: {
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: glass.stroke,
    borderTopColor: glass.strokeTop,
    borderBottomColor: glass.strokeBottom,
    isolation: 'isolate',
  },
  screenBlend: { mixBlendMode: 'screen' },
  specular: { position: 'absolute', top: 0, height: 1 },
  caustic: {
    position: 'absolute',
    right: -36,
    bottom: -36,
    width: 120,
    height: 120,
    borderRadius: 60,
    backgroundColor: glass.caustic,
    opacity: 0.55,
  },
  content: { padding: space(5) },
  disabled: { opacity: 0.4 },
  btn: {
    minHeight: 48,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: space(5),
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: glass.stroke,
    borderTopColor: glass.strokeTop,
    borderBottomColor: glass.strokeBottom,
  },
  btnLarge: { minHeight: 56, paddingHorizontal: space(6) },
  btnCompact: { minHeight: 44, paddingHorizontal: space(4) },
  btnPrimary: { borderColor: 'rgba(255,255,255,0.22)' },
  btnSecondary: { backgroundColor: glass.fill },
  btnTextPrimary: { color: colors.text, fontSize: 17, fontWeight: '700', letterSpacing: 0.5 },
  btnText: { color: colors.text, fontSize: 15, fontWeight: '600' },
  icon: {
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    backgroundColor: glass.fillHi,
    borderWidth: 1,
    borderColor: glass.stroke,
    borderTopColor: glass.strokeTop,
    borderBottomColor: glass.strokeBottom,
  },
  selected: { backgroundColor: glass.tintStrong, borderColor: colors.accentLight },
  chip: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: space(4),
    borderRadius: radius.pill,
    overflow: 'hidden',
    backgroundColor: glass.fill,
    borderWidth: 1,
    borderColor: glass.stroke,
    borderTopColor: glass.strokeTop,
  },
  chipText: { color: colors.muted, fontSize: 14, fontWeight: '700', letterSpacing: 0.3 },
  chipTextOn: { color: colors.text },
});
