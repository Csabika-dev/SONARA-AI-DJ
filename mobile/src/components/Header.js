import React, { useEffect, useState } from 'react';
import { Alert, StyleSheet, Text, View } from 'react-native';
import { describeConnection } from '../client';
import { useRemote } from '../remote';
import { colors, glass, ink, radius, space } from '../theme';
import { GlassLayers, PressableScale } from './Glass';
import { useT } from '../i18n/react';

/** Output level: green when fine, amber when loud, red when clipping. */
export function LevelDot({ meters }) {
  const t = useT();
  if (!meters || typeof meters.peakDb !== 'number') return null;
  const clipping = !!meters.clipping;
  const c = clipping ? colors.danger : meters.peakDb > -3 ? colors.warn : colors.ok;
  const label = clipping ? t('header.tooLoud') : t('header.output');
  return (
    <View style={styles.level} accessibilityLabel={t(clipping ? 'header.levelA11yClipping' : 'header.levelA11y', { db: Math.round(meters.peakDb) })}>
      <GlassLayers body="clear" caustic={false} specularInset={10} rounded={radius.pill} lite />
      <View style={[styles.dot, { backgroundColor: c }]} />
      <Text style={[styles.levelText, clipping && { color: colors.danger }]}>{label}</Text>
    </View>
  );
}

/** `onDrive` (optional) shows the Drive button, which opens the big-button screen for the car. */
export function Header({ onDrive }) {
  const { snapshot, forget, pairing } = useRemote();
  const [, setTick] = useState(0);
  const t = useT();

  // Refresh the "trying again in Ns" countdown.
  useEffect(() => {
    if (snapshot.status !== 'reconnecting') return undefined;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [snapshot.status]);

  const ok = snapshot.status === 'connected' && snapshot.hostConnected !== false;
  const dotColor = ok ? colors.ok : snapshot.status === 'connected' ? colors.warn : colors.danger;

  // "On this phone" mode: no computer to forget; the button goes back to the remote mode instead.
  const local = !!pairing?.local;
  const onForget = () =>
    local
      ? Alert.alert(t('phone.leaveTitle'), t('phone.leaveBody'), [
        { text: t('common.cancel'), style: 'cancel' },
        { text: t('phone.leave'), onPress: () => forget() },
      ])
      : Alert.alert(t('header.forgetTitle'), t('header.forgetBody'), [
        { text: t('common.cancel'), style: 'cancel' },
        { text: t('header.forget'), style: 'destructive', onPress: () => forget() },
      ]);

  return (
    <View style={styles.wrap}>
      <View style={styles.left}>
        <Text style={styles.brand}>SONARA</Text>
        <View style={styles.row}>
          <View style={[styles.dot, styles.statusDot, { backgroundColor: dotColor }]} />
          <Text style={styles.status} numberOfLines={1}>
            {local ? t('phone.status') : describeConnection(snapshot)}
            {pairing?.host ? ` · ${pairing.host}` : ''}
          </Text>
        </View>
      </View>
      <LevelDot meters={snapshot.state?.meters} />
      {onDrive ? (
        <PressableScale
          onPress={onDrive}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={t('drive.openA11y')}
          style={styles.driveWrap}
          contentStyle={[styles.forget, styles.drive]}
        >
          <GlassLayers caustic={false} specularInset={10} rounded={radius.pill} lite />
          <Text style={styles.driveText}>{t('drive.open')}</Text>
        </PressableScale>
      ) : null}
      <PressableScale onPress={onForget} hitSlop={6} accessibilityRole="button" contentStyle={styles.forget}>
        <GlassLayers body="regular" caustic={false} specularInset={10} rounded={radius.pill} lite />
        <Text style={styles.forgetText}>{local ? t('phone.leaveShort') : t('header.forget')}</Text>
      </PressableScale>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: space(5), paddingTop: space(2), paddingBottom: space(3) },
  left: { flex: 1, marginRight: space(2) },
  brand: {
    color: colors.text,
    fontSize: 15,
    fontWeight: '800',
    letterSpacing: 4,
    textShadowColor: colors.accentStrong,
    textShadowRadius: 14,
  },
  row: { flexDirection: 'row', alignItems: 'center', marginTop: 4 },
  dot: { width: 8, height: 8, borderRadius: 4, marginRight: 6 },
  statusDot: { borderWidth: 1, borderColor: glass.strokeTop },
  status: { color: ink.secondary, fontSize: 12, flexShrink: 1 },
  level: {
    flexDirection: 'row',
    alignItems: 'center',
    marginRight: space(2),
    minHeight: 36,
    paddingHorizontal: space(3),
    borderRadius: radius.pill,
    overflow: 'hidden',
    backgroundColor: glass.fillClear,
    borderWidth: 1,
    borderColor: glass.stroke,
    borderTopColor: glass.strokeTop,
  },
  levelText: { color: ink.secondary, fontSize: 12, fontWeight: '600' },
  forget: {
    minHeight: 36,
    justifyContent: 'center',
    paddingHorizontal: space(4),
    borderRadius: radius.pill,
    overflow: 'hidden',
    backgroundColor: glass.fill,
    borderWidth: 1,
    borderColor: glass.stroke,
    borderTopColor: glass.strokeTop,
    borderBottomColor: glass.strokeBottom,
  },
  forgetText: { color: ink.secondary, fontSize: 12, fontWeight: '600' },
  driveWrap: { marginRight: space(2) },
  drive: { backgroundColor: glass.selectFill, borderColor: glass.selectStroke, borderTopColor: colors.accentLight },
  driveText: { color: colors.text, fontSize: 13, fontWeight: '800', letterSpacing: 0.5 },
});
