// "Cast" on the Play screen (On this phone, Your music): plays the live mix on a Chromecast or Google/Nest speaker on
// the same Wi-Fi. Search lists the devices; a tap starts casting; the phone goes quiet while the speaker plays (a few
// seconds behind). Logic: ../standalone/phoneCast.js; native side: modules/sonara-cast.
import React, { useEffect, useRef, useSyncExternalStore } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { useStandalone } from '../standalone/StandaloneProvider';
import { castMessageKey } from '../standalone/phoneCast';
import { useRemote } from '../remote';
import { GhostButton } from './ui';
import { GlassSurface, PressableScale } from './Glass';
import { colors, glass, ink, radius, space } from '../theme';
import { useT } from '../i18n/react';

const noop = () => () => {};
const none = () => null;

export function CastCard() {
  const standalone = useStandalone();
  const cast = standalone?.cast || null;
  const state = useSyncExternalStore(cast ? cast.subscribe : noop, cast ? cast.getState : none);
  const { notify } = useRemote();
  const t = useT();
  const lastError = useRef(null);

  useEffect(() => {
    const code = state?.error || null;
    if (code && code !== lastError.current) {
      const key = castMessageKey(code);
      if (key) notify(t(key), code === 'ended' || code === 'set-ended' ? 'info' : 'error');
    }
    lastError.current = code;
  }, [state?.error, notify, t]);

  if (!cast || !state?.available || standalone.source !== 'local' || !standalone.running) return null;
  const { phase, devices, device } = state;

  return (
    <GlassSurface variant="thick" tint={phase === 'casting' ? glass.tint : undefined} style={styles.box}>
      <Text style={styles.title}>{t('cast.title')}</Text>
      {phase === 'casting' ? (
        <View style={styles.onAir}>
          <Text style={styles.onAirText} numberOfLines={2}>{t('cast.on', { device: device || 'Chromecast' })}</Text>
          <GhostButton title={t('cast.stop')} onPress={() => cast.stop()} danger />
        </View>
      ) : phase === 'connecting' ? (
        <View style={styles.onAir}>
          <ActivityIndicator color={colors.accentLight} />
          <Text style={[styles.hint, styles.connecting]} numberOfLines={2}>{t('cast.connecting', { device: device || 'Chromecast' })}</Text>
          <GhostButton title={t('common.cancel')} onPress={() => cast.stop()} />
        </View>
      ) : phase === 'searching' ? (
        <View>
          <Text style={styles.hint}>{devices.length ? t('cast.pick') : t('cast.searching')}</Text>
          {devices.map((d) => (
            <PressableScale
              key={d.id}
              onPress={() => cast.castTo(d)}
              accessibilityRole="button"
              accessibilityLabel={t('cast.toA11y', { device: d.name })}
              contentStyle={styles.row}
            >
              <Text style={styles.rowTitle} numberOfLines={1}>{d.name}</Text>
              <Text style={styles.rowAction}>{t('cast.play')}</Text>
            </PressableScale>
          ))}
          <View style={styles.actions}>
            <GhostButton title={t('common.cancel')} onPress={() => cast.endSearch()} />
          </View>
        </View>
      ) : (
        <View>
          <Text style={styles.hint}>{t('cast.hint')}</Text>
          <View style={styles.actions}>
            <GhostButton title={t('cast.find')} onPress={() => cast.search()} />
          </View>
        </View>
      )}
    </GlassSurface>
  );
}

const styles = StyleSheet.create({
  box: { marginTop: space(5) },
  title: { color: colors.text, fontSize: 18, fontWeight: '700' },
  hint: { color: ink.secondary, fontSize: 12, marginTop: 3, lineHeight: 16 },
  connecting: { flex: 1, marginHorizontal: space(3), marginTop: 0 },
  onAir: { marginTop: space(3), flexDirection: 'row', alignItems: 'center' },
  onAirText: { color: colors.accentLight, fontSize: 15, fontWeight: '700', flex: 1, marginRight: space(3) },
  actions: { marginTop: space(3), flexDirection: 'row' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 52,
    paddingHorizontal: space(3),
    marginTop: space(2),
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: glass.stroke,
    backgroundColor: glass.fill,
  },
  rowTitle: { color: colors.text, fontSize: 15, fontWeight: '600', flex: 1, marginRight: space(3) },
  rowAction: { color: colors.accentLight, fontSize: 13, fontWeight: '700' },
});
