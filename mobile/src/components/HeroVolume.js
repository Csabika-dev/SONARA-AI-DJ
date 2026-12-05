// The big volume block on the Play screen (docs/PHONE-GLASS.md §3.4): a tall glass capsule on the left, the live
// percentage, − / + in 5 % steps and a mute chip on the right. The computer owns the level (state.volume); every
// change goes out as setVolume through useControl, so this, the Sound tab slider and the phone's volume keys stay in
// step through the server state.
import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useControl, useRemote } from '../remote';
import { colors, glass, space, type } from '../theme';
import { SEND_INTERVAL_MS, VOLUME_STEP, clamp01, stepFrom, toPercent, toggleMute, volumeIconLevel } from '../volume';
import { GlassChip, GlassIconButton, GlassSurface } from './Glass';
import { GlassVolumeSlider } from './GlassVolumeSlider';
import { useT } from '../i18n/react';

const BARS = { mute: 0, low: 1, mid: 2, high: 3 };

/** Speaker with up to three level bars, drawn with Views (no icon font). */
export function SpeakerGlyph({ level, color = colors.text, size = 22 }) {
  const lit = BARS[level] ?? 0;
  const body = size * 0.32;
  return (
    <View style={[styles.glyph, { height: size }]} importantForAccessibility="no-hide-descendants">
      <View style={{ width: body, height: body, backgroundColor: color, borderRadius: 2 }} />
      <View
        style={{
          width: 0,
          height: 0,
          borderTopWidth: size * 0.36,
          borderBottomWidth: size * 0.36,
          borderRightWidth: size * 0.34,
          borderTopColor: 'transparent',
          borderBottomColor: 'transparent',
          borderRightColor: color,
          marginLeft: -1,
        }}
      />
      {level === 'mute' ? (
        <View style={[styles.muteX, { width: size * 0.6, height: size }]}>
          <View style={[styles.muteLine, { backgroundColor: colors.danger, transform: [{ rotate: '45deg' }] }]} />
          <View style={[styles.muteLine, { backgroundColor: colors.danger, transform: [{ rotate: '-45deg' }] }]} />
        </View>
      ) : (
        <View style={styles.bars}>
          {[0, 1, 2].map((i) => (
            <View
              key={i}
              style={[
                styles.bar,
                { height: size * (0.35 + i * 0.25), backgroundColor: i < lit ? color : glass.stroke },
              ]}
            />
          ))}
        </View>
      )}
    </View>
  );
}

function PlusMinus({ minus }) {
  return (
    <View style={styles.pm} importantForAccessibility="no-hide-descendants">
      <View style={styles.pmH} />
      {minus ? null : <View style={styles.pmV} />}
    </View>
  );
}

export function HeroVolume({ state }) {
  const { command, snapshot } = useRemote();
  const t = useT();
  const connected = snapshot.status === 'connected' && snapshot.hostConnected !== false;
  const disabled = !connected;
  const server = clamp01(state?.volume ?? 0);
  const c = useControl(state?.volume ?? 0, (v) => command('setVolume', { value: clamp01(v) }), {
    interval: SEND_INTERVAL_MS,
  });
  const value = clamp01(c.value);
  const [remembered, setRemembered] = useState(server >= VOLUME_STEP ? server : 0);

  // Remember the last real level the computer reported, so unmute brings it back. The tiny values a drag down to
  // 0 passes through (0.04, 0.02 ...) are not remembered.
  useEffect(() => {
    if (server >= VOLUME_STEP) setRemembered(server);
  }, [server]);

  const pct = toPercent(value);
  // One rule for the readout, the chip and the glyph: anything that shows as 0 % is muted.
  const muted = pct === 0;
  const level = muted ? 'mute' : volumeIconLevel(value);

  const step = (delta) => c.commit(stepFrom(value, delta));
  const onMute = () => {
    const r = toggleMute({ value: muted ? 0 : value, remembered });
    if (r.remembered >= VOLUME_STEP) setRemembered(r.remembered);
    c.commit(r.next);
  };

  return (
    <GlassSurface variant="thick" style={styles.wrap} contentStyle={styles.content}>
      <GlassVolumeSlider
        orientation="vertical"
        length={240}
        thickness={96}
        value={value}
        onChange={c.change}
        onCommit={c.commit}
        disabled={disabled}
        accessibilityLabel={t('vol.title')}
        accessibilityHint={t('vol.a11yHint')}
      />
      <View style={styles.side}>
        <View>
          <Text style={type.label}>{t('vol.title')}</Text>
          <View style={styles.readout} accessible accessibilityLabel={muted ? t('vol.muted') : t('vol.percent', { pct })}>
            <Text style={styles.big} numberOfLines={1} adjustsFontSizeToFit>
              {pct}
            </Text>
            <Text style={styles.unit}>%</Text>
          </View>
          <View style={styles.status}>
            <SpeakerGlyph level={level} color={muted ? colors.muted : colors.accentLight} />
            <Text style={[styles.statusText, muted && { color: colors.danger }]} numberOfLines={1}>
              {muted ? t('vol.muted') : level === 'low' ? t('vol.level.low') : level === 'mid' ? t('vol.level.mid') : t('vol.level.high')}
            </Text>
          </View>
        </View>

        <View>
          <View style={styles.steps}>
            <GlassIconButton
              onPress={() => step(-VOLUME_STEP)}
              disabled={disabled || value <= 0}
              accessibilityLabel={t('vol.down')}
            >
              <PlusMinus minus />
            </GlassIconButton>
            <GlassIconButton
              onPress={() => step(VOLUME_STEP)}
              disabled={disabled || value >= 1}
              accessibilityLabel={t('vol.up')}
            >
              <PlusMinus />
            </GlassIconButton>
          </View>
          <GlassChip
            label={muted ? t('vol.unmute') : t('vol.mute')}
            selected={muted}
            disabled={disabled}
            onPress={onMute}
            style={styles.mute}
          />
        </View>
      </View>
      {disabled ? <Text style={styles.offline}>{t('vol.offline')}</Text> : null}
    </GlassSurface>
  );
}

const styles = StyleSheet.create({
  wrap: { marginBottom: space(4) },
  content: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'stretch', padding: space(5) },
  side: { flex: 1, marginLeft: space(5), justifyContent: 'space-between', minHeight: 240 },
  readout: { flexDirection: 'row', alignItems: 'flex-start', marginTop: space(1) },
  big: {
    color: colors.text,
    fontSize: 72,
    lineHeight: 80,
    fontWeight: '800',
    letterSpacing: -2,
    fontVariant: ['tabular-nums'],
    textShadowColor: glass.textShadow,
    textShadowOffset: { width: 0, height: 2 },
    textShadowRadius: 12,
    flexShrink: 1,
  },
  unit: { color: colors.accentLight, fontSize: 24, fontWeight: '700', marginTop: space(3), marginLeft: 2 },
  status: { flexDirection: 'row', alignItems: 'center', marginTop: space(1) },
  statusText: { color: colors.muted, fontSize: 14, fontWeight: '600', marginLeft: space(2), flexShrink: 1 },
  steps: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: space(3) },
  mute: { alignSelf: 'stretch' },
  offline: { ...type.small, width: '100%', marginTop: space(4) },
  glyph: { flexDirection: 'row', alignItems: 'center' },
  bars: { flexDirection: 'row', alignItems: 'center', marginLeft: 4 },
  bar: { width: 3, borderRadius: 1.5, marginLeft: 2 },
  muteX: { marginLeft: 3, alignItems: 'center', justifyContent: 'center' },
  muteLine: { position: 'absolute', width: '100%', height: 2, borderRadius: 1 },
  pm: { width: 18, height: 18, alignItems: 'center', justifyContent: 'center' },
  pmH: { position: 'absolute', width: 18, height: 2.5, borderRadius: 1.25, backgroundColor: colors.text },
  pmV: { position: 'absolute', width: 2.5, height: 18, borderRadius: 1.25, backgroundColor: colors.text },
});
