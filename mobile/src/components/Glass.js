// Liquid-glass building blocks (docs/PHONE-GLASS.md §3.4), second pass after iOS 26 Liquid Glass. Android has no
// backdrop blur without a native library, so each panel stacks translucent layers over the drifting aurora:
//   body (frosted purple gradient) -> sheen -> bounce light -> lens edge -> inner hairline -> edge lights
//   (top specular, top-left rim, bottom answer) -> press glow.
// Controls flatten slightly and light up under the finger. Effects that older Android versions cannot draw (inset
// shadows, blend modes, coloured outer shadows) are left out; the layered gradients and hairlines still read as glass.
import React, { createContext, useCallback, useContext, useMemo, useRef } from 'react';
import { Animated, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { colors, glass, gradient, ink, motion, radius, space } from '../theme';
import { PRESS_SCALE, floatShadow, glassBody, glassCaps, glassFill, insetShadow, outerShadow, pressSpring } from '../glass';

/** What this device can draw; read once. */
export const CAPS = glassCaps(Platform.OS === 'android' ? Platform.Version : undefined);
const OUTER = outerShadow(CAPS);
const INSET = insetShadow(CAPS);
const FLOAT = floatShadow(CAPS);
const FLOAT_PLAIN = floatShadow(CAPS, false);

/**
 * App-wide glass preferences: `solid` swaps the translucent bodies for opaque ones (the app's "Solid surfaces"
 * setting; Android has no system Reduce Transparency), `reduceMotion` mirrors the system setting.
 * The provider lives in GlassPrefs.js; the default keeps everything working without it.
 */
export const GlassPrefsContext = createContext({ solid: false, reduceMotion: false, setSolid: () => {} });
export const useGlassPrefs = () => useContext(GlassPrefsContext);

/** Animated 0..1 "lit" value of the nearest pressable glass (PressableScale, sliders); null when not interactive. */
export const GlassGlowContext = createContext(null);

const CAPSULE_MIN = 100; // a radius this large means "capsule": skip the corner rim, it would poke out

/** Soft light that blooms inside the nearest pressed glass. Renders nothing outside a pressable. */
export function PressGlow({ style }) {
  const glow = useContext(GlassGlowContext);
  if (!glow) return null;
  return (
    <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: glow }, style]}>
      <LinearGradient
        colors={glass.pressGlow}
        locations={[0, 0.5, 1]}
        start={{ x: 0.5, y: 0 }}
        end={{ x: 0.5, y: 1 }}
        style={StyleSheet.absoluteFill}
      />
    </Animated.View>
  );
}

/**
 * The glass layers, absolutely positioned inside a rounded, clipped parent.
 * - body: 'clear' | 'regular' | 'thick' draws the frosted body gradient (leave out on gradient-filled controls).
 * - rounded: the parent's corner radius; enables the lens edge, inner hairline and corner rim.
 * - caustic: the purple bounce light along the bottom (kept under its old name).
 * - round: the parent is a circle. Its top light is drawn as an arc that follows the curve (a straight line at
 *   the top would be clipped away to a few dp), and the left rim as an arc too. Capsules get the arc on their
 *   ends automatically.
 * - lite: body + sheen + top light only, for small glass (slider thumbs, switch knobs, header pills) so a screen
 *   full of controls stays light on low-end phones.
 */
export const GlassLayers = React.memo(function GlassLayers({ caustic = true, specularInset = 16, body, rounded, round, lite }) {
  const { solid } = useGlassPrefs();
  const hasRadius = typeof rounded === 'number';
  const capsule = hasRadius && rounded >= CAPSULE_MIN;
  const arc = hasRadius && (round || capsule);
  const bodyLayer = body ? (
    <LinearGradient
      pointerEvents="none"
      colors={glassBody(body, solid)}
      start={{ x: 0, y: 0 }}
      end={{ x: 0.45, y: 1 }}
      style={StyleSheet.absoluteFill}
    />
  ) : null;
  const sheen = (
    <LinearGradient
      pointerEvents="none"
      colors={glass.sheen}
      locations={glass.sheenLocations}
      start={{ x: 0.2, y: 0 }}
      end={{ x: 0.5, y: 0.6 }}
      style={[StyleSheet.absoluteFill, CAPS.blend ? styles.screenBlend : null]}
    />
  );
  const straightSpecular = (
    <LinearGradient
      pointerEvents="none"
      colors={glass.specular}
      start={{ x: 0, y: 0 }}
      end={{ x: 1, y: 0 }}
      style={[styles.specular, { left: specularInset, right: specularInset }]}
    />
  );
  // Curved top light: only the top border is drawn, so it tapers off round the corners like light on a lens.
  const arcLight = arc ? (
    <View pointerEvents="none" style={[round ? styles.arcRound : styles.arcCapsule, { borderRadius: rounded }]} />
  ) : null;
  if (lite) {
    return (
      <>
        {bodyLayer}
        {sheen}
        {arc ? arcLight : straightSpecular}
        <PressGlow />
      </>
    );
  }
  return (
    <>
      {bodyLayer}
      {sheen}
      {caustic ? (
        <LinearGradient pointerEvents="none" colors={glass.bounce} start={{ x: 0, y: 0 }} end={{ x: 0, y: 1 }} style={styles.bounce} />
      ) : null}
      {hasRadius ? (
        <>
          <View pointerEvents="none" style={[styles.lensEdge, { borderRadius: rounded }]} />
          <View pointerEvents="none" style={[styles.edgeInner, { borderRadius: Math.max(0, rounded - 1) }]} />
        </>
      ) : null}
      {round ? null : straightSpecular}
      {arcLight}
      {hasRadius && round ? <View pointerEvents="none" style={[styles.rimArc, { borderRadius: rounded }]} /> : null}
      {hasRadius && !capsule && !round ? (
        <LinearGradient
          pointerEvents="none"
          colors={glass.rimLeft}
          start={{ x: 0, y: 0 }}
          end={{ x: 0, y: 1 }}
          style={[styles.rimLeft, { top: Math.max(8, rounded * 0.7) }]}
        />
      ) : null}
      <LinearGradient
        pointerEvents="none"
        colors={glass.rimBottom}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 0 }}
        style={[styles.rimBottom, { left: specularInset * 1.5, right: specularInset * 0.5 }]}
      />
      <PressGlow />
    </>
  );
});

/**
 * A glass panel. variant: 'regular' | 'thick' | 'clear'. The outer shadow lives on the wrapper and the clipping on
 * the inner view (a View with overflow hidden cannot show its own shadow). shadow: 'panel' (default) | 'float'
 * (purple halo, for controls that hover over the content) | 'none'.
 */
export function GlassSurface({
  variant = 'regular',
  style,
  contentStyle,
  children,
  rounded = radius.xl,
  tint,
  pointerEvents,
  shadow = 'panel',
}) {
  const { solid } = useGlassPrefs();
  const outer = shadow === 'float' ? FLOAT : shadow === 'none' ? undefined : OUTER;
  return (
    <View pointerEvents={pointerEvents} style={[{ borderRadius: rounded }, outer ? { boxShadow: outer } : null, style]}>
      <View
        style={[
          styles.panel,
          { borderRadius: rounded, backgroundColor: solid ? glass.bodySolid[1] : glassFill(variant) },
          INSET ? { boxShadow: INSET } : null,
        ]}
      >
        <GlassLayers body={variant} rounded={rounded} caustic={variant !== 'clear'} specularInset={Math.min(rounded, 28)} />
        {tint ? <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: tint }]} /> : null}
        <View style={[styles.content, contentStyle]}>{children}</View>
      </View>
    </View>
  );
}

/**
 * Pressable that squishes while held (native driver): it flattens to 0.96 high and 0.985 wide, the glass inside
 * lights up (GlassGlowContext), and on release it springs back with a small wobble. `style` lays out the touch
 * area; `contentStyle` styles the scaled body.
 */
export function PressableScale({ children, style, contentStyle, disabled, onPressIn, onPressOut, ...rest }) {
  const { reduceMotion } = useGlassPrefs();
  const scale = useRef(new Animated.Value(1)).current;
  const pressIn = useCallback(
    (e) => {
      if (reduceMotion) scale.setValue(PRESS_SCALE);
      else Animated.spring(scale, { ...pressSpring.in, useNativeDriver: true }).start();
      if (onPressIn) onPressIn(e);
    },
    [scale, onPressIn, reduceMotion]
  );
  const pressOut = useCallback(
    (e) => {
      if (reduceMotion) scale.setValue(1);
      else Animated.spring(scale, { toValue: 1, ...motion.release, useNativeDriver: true }).start();
      if (onPressOut) onPressOut(e);
    },
    [scale, onPressOut, reduceMotion]
  );
  const anim = useMemo(
    () => ({
      scaleX: scale.interpolate({ inputRange: [PRESS_SCALE, 1], outputRange: [motion.squishX, 1] }),
      glow: scale.interpolate({ inputRange: [PRESS_SCALE, 1], outputRange: [1, 0], extrapolate: 'clamp' }),
    }),
    [scale]
  );
  return (
    <Pressable
      {...rest}
      disabled={disabled}
      onPressIn={pressIn}
      onPressOut={pressOut}
      style={[disabled ? styles.disabled : null, style]}
    >
      <GlassGlowContext.Provider value={anim.glow}>
        <Animated.View style={[{ transform: [{ scaleX: anim.scaleX }, { scaleY: scale }] }, contentStyle]}>{children}</Animated.View>
      </GlassGlowContext.Provider>
    </Pressable>
  );
}

/** Pill button. variant 'primary' = purple gradient under the glass layers; 'secondary' = regular glass. */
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
  const label = (
    <Text
      style={[primary ? styles.btnTextPrimary : styles.btnText, danger ? { color: colors.danger } : null, textStyle]}
      numberOfLines={1}
    >
      {busy ? '…' : title}
    </Text>
  );
  return (
    <PressableScale
      onPress={onPress}
      disabled={off}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: off, busy: !!busy }}
      style={style}
      contentStyle={[styles.btnShadowWrap, primary && FLOAT && !off ? { boxShadow: FLOAT } : null]}
    >
      {primary ? (
        <LinearGradient
          colors={gradient}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={[styles.btn, compact ? styles.btnCompact : styles.btnLarge, styles.btnPrimary]}
        >
          <GlassLayers caustic={false} specularInset={20} rounded={radius.pill} />
          {label}
        </LinearGradient>
      ) : (
        <View style={[styles.btn, compact ? styles.btnCompact : null, styles.btnSecondary]}>
          <GlassLayers body="regular" caustic={false} specularInset={20} rounded={radius.pill} />
          {label}
        </View>
      )}
    </PressableScale>
  );
}

/**
 * Several actions merged into one capsule of glass (iOS groups neighbouring glass into one shape). items:
 * [{ key, title, onPress, disabled, accessibilityLabel, icon }]. Each segment squishes and lights up on its own.
 */
export function GlassButtonGroup({ items, style }) {
  return (
    <View style={[styles.groupWrap, OUTER ? { boxShadow: OUTER } : null, style]}>
      <View style={styles.group}>
        <GlassLayers body="regular" caustic={false} specularInset={24} rounded={radius.pill} />
        {items.map((it, i) => (
          <React.Fragment key={it.key}>
            {i > 0 ? <View style={styles.groupDivider} /> : null}
            <PressableScale
              onPress={it.onPress}
              disabled={it.disabled}
              accessibilityRole="button"
              accessibilityLabel={it.accessibilityLabel}
              accessibilityState={{ disabled: !!it.disabled }}
              style={styles.groupItem}
              contentStyle={styles.groupItemBody}
            >
              <PressGlow />
              {it.icon || null}
              <Text style={styles.btnText} numberOfLines={1}>
                {it.title}
              </Text>
            </PressableScale>
          </React.Fragment>
        ))}
      </View>
    </View>
  );
}

/** Round glass icon button, 48 dp minimum. */
export function GlassIconButton({ onPress, children, size = 52, disabled, selected, accessibilityLabel, accessibilityHint, style }) {
  const { solid } = useGlassPrefs();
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
      <View style={[styles.icon, { width: s, height: s, borderRadius: s / 2 }, selected ? styles.selected : null]}>
        <GlassLayers body={selected && !solid ? undefined : 'clear'} caustic={false} specularInset={s / 4} rounded={s / 2} round />
        {selected && solid ? <View pointerEvents="none" style={styles.selectedTint} /> : null}
        {children}
      </View>
    </PressableScale>
  );
}

/** Pill chip; selected chips glow violet. 44 dp tall. */
export function GlassChip({ label, selected, onPress, disabled, accessibilityLabel, accessibilityRole = 'button', left, style }) {
  const { solid } = useGlassPrefs();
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
        <GlassLayers body={selected && !solid ? undefined : 'clear'} caustic={false} specularInset={14} rounded={radius.pill} />
        {selected && solid ? <View pointerEvents="none" style={styles.selectedTint} /> : null}
        {left || null}
        <Text style={[styles.chipText, selected ? styles.chipTextOn : null]} numberOfLines={1}>
          {label}
        </Text>
      </View>
    </PressableScale>
  );
}

/** Shadow recipes for callers that build their own floating glass (tab bar, toast, play button). */
export const GLASS_SHADOW = Object.freeze({ panel: OUTER, float: FLOAT, floatPlain: FLOAT_PLAIN });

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
  bounce: { position: 'absolute', left: 0, right: 0, bottom: 0, height: '45%' },
  lensEdge: { ...StyleSheet.absoluteFillObject, borderWidth: 5, borderColor: glass.lensEdge },
  edgeInner: {
    position: 'absolute',
    top: 1,
    left: 1,
    right: 1,
    bottom: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: glass.edgeInner,
  },
  specular: { position: 'absolute', top: 0, height: 1 },
  rimLeft: { position: 'absolute', left: 0, width: 1, height: '42%' },
  rimBottom: { position: 'absolute', bottom: 0, height: 1 },
  arcRound: {
    ...StyleSheet.absoluteFillObject,
    borderTopWidth: 1.5,
    borderTopColor: glass.specularArc,
    borderLeftColor: 'transparent',
    borderRightColor: 'transparent',
    borderBottomColor: 'transparent',
  },
  arcCapsule: {
    ...StyleSheet.absoluteFillObject,
    borderTopWidth: 1,
    borderTopColor: glass.specularArcSoft,
    borderLeftColor: 'transparent',
    borderRightColor: 'transparent',
    borderBottomColor: 'transparent',
  },
  rimArc: {
    ...StyleSheet.absoluteFillObject,
    borderLeftWidth: 1,
    borderLeftColor: glass.rimArc,
    borderTopColor: 'transparent',
    borderRightColor: 'transparent',
    borderBottomColor: 'transparent',
  },
  content: { padding: space(5) },
  disabled: { opacity: 0.4 },
  btnShadowWrap: { borderRadius: radius.pill },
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
  btnPrimary: { borderColor: 'rgba(255,255,255,0.22)', borderTopColor: 'rgba(255,255,255,0.5)' },
  btnSecondary: { backgroundColor: glass.fill },
  btnTextPrimary: {
    color: colors.text,
    fontSize: 17,
    fontWeight: '700',
    letterSpacing: 0.5,
    textShadowColor: glass.textShadow,
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 3,
  },
  btnText: { color: ink.primary, fontSize: 15, fontWeight: '600' },
  groupWrap: { borderRadius: radius.pill },
  group: {
    flexDirection: 'row',
    alignItems: 'stretch',
    minHeight: 52,
    borderRadius: radius.pill,
    overflow: 'hidden',
    backgroundColor: glass.fill,
    borderWidth: 1,
    borderColor: glass.stroke,
    borderTopColor: glass.strokeTop,
    borderBottomColor: glass.strokeBottom,
  },
  groupItem: { flex: 1 },
  groupItemBody: {
    flex: 1,
    minHeight: 50,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: space(3),
  },
  groupDivider: { width: StyleSheet.hairlineWidth * 2, marginVertical: space(3), backgroundColor: glass.stroke },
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
  // Solid surfaces: the selection tint goes over the opaque body instead of under see-through glass.
  selectedTint: { ...StyleSheet.absoluteFillObject, backgroundColor: glass.selectFill },
  selected: { backgroundColor: glass.selectFill, borderColor: glass.selectStroke, borderTopColor: colors.accentLight },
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
  chipText: { color: ink.secondary, fontSize: 14, fontWeight: '700', letterSpacing: 0.3 },
  chipTextOn: { color: colors.text },
});
