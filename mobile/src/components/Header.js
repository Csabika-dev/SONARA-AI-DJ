import React, { useEffect, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { describeConnection } from '../client';
import { useRemote } from '../remote';
import { colors, radius, space } from '../theme';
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
      <View style={[styles.dot, { backgroundColor: c }]} />
      <Text style={[styles.levelText, clipping && { color: colors.danger }]}>{label}</Text>
    </View>
  );
}

export function Header() {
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

  const onForget = () =>
    Alert.alert(t('header.forgetTitle'), t('header.forgetBody'), [
      { text: t('common.cancel'), style: 'cancel' },
      { text: t('header.forget'), style: 'destructive', onPress: () => forget() },
    ]);

  return (
    <View style={styles.wrap}>
      <View style={{ flex: 1 }}>
        <Text style={styles.brand}>SONARA</Text>
        <View style={styles.row}>
          <View style={[styles.dot, { backgroundColor: dotColor }]} />
          <Text style={styles.status} numberOfLines={1}>
            {describeConnection(snapshot)}
            {pairing?.host ? ` · ${pairing.host}` : ''}
          </Text>
        </View>
      </View>
      <LevelDot meters={snapshot.state?.meters} />
      <Pressable onPress={onForget} hitSlop={10} style={styles.forget} accessibilityRole="button">
        <Text style={styles.forgetText}>{t('header.forget')}</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: space(5), paddingTop: space(2), paddingBottom: space(3) },
  brand: { color: colors.text, fontSize: 15, fontWeight: '800', letterSpacing: 4 },
  row: { flexDirection: 'row', alignItems: 'center', marginTop: 4 },
  dot: { width: 8, height: 8, borderRadius: 4, marginRight: 6 },
  status: { color: colors.muted, fontSize: 12, flexShrink: 1 },
  level: { flexDirection: 'row', alignItems: 'center', marginRight: space(3) },
  levelText: { color: colors.muted, fontSize: 12 },
  forget: { paddingVertical: 6, paddingHorizontal: 12, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.border },
  forgetText: { color: colors.muted, fontSize: 12, fontWeight: '600' },
});
