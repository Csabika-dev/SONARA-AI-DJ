import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { MOODS } from '../moods';
import { useRemote } from '../remote';
import { GradientButton } from '../components/ui';
import { GLASS_SHADOW, GlassLayers, GlassSurface, PressableScale } from '../components/Glass';
import { useChromeScroll } from '../components/Chrome';
import { RadioCard } from '../components/RadioCard';
import { colors, glass, gradient, ink, radius, space, type } from '../theme';
import { useT } from '../i18n/react';

export function MoodScreen({ onDone }) {
  const { snapshot, command, notify } = useRemote();
  const t = useT();
  const s = snapshot.state;
  const running = !!s?.running;
  const current = s?.mood?.id;
  const [custom, setCustom] = useState(current === 'custom' ? s?.mood?.text || '' : '');
  const [busy, setBusy] = useState(null);
  const { contentPad, scrollProps } = useChromeScroll(space(8));

  const choose = async (mood, text) => {
    const args = text ? { mood, text } : { mood };
    setBusy(mood);
    try {
      await command(running ? 'setMood' : 'start', args);
      notify(running ? t('mood.changed') : t('mood.starting'), 'ok');
      if (onDone) onDone();
    } catch (err) {
      // Toast already shown. A timeout here means the DJ is still planning/loading: show the Play tab,
      // which updates when the session is ready.
      if (err && err.kind === 'timeout' && onDone) onDone();
    } finally {
      setBusy(null);
    }
  };

  const presets = MOODS.filter((m) => m.id !== 'custom');

  return (
    <ScrollView contentContainerStyle={[styles.wrap, contentPad]} keyboardShouldPersistTaps="handled" {...scrollProps}>
      <Text style={type.hero}>{running ? t('mood.changeTitle') : t('mood.pickTitle')}</Text>
      <Text style={styles.sub}>
        {running ? t('mood.changeSub') : t('mood.pickSub')}
      </Text>

      <View style={styles.grid}>
        {presets.map((m) => {
          const active = m.id === current;
          return (
            <PressableScale
              key={m.id}
              onPress={() => choose(m.id)}
              disabled={!!busy}
              accessibilityRole="button"
              accessibilityState={{ selected: active, busy: busy === m.id }}
              style={[styles.tileWrap, busy === m.id ? styles.tileBusy : null]}
              contentStyle={[styles.tileShadow, active && GLASS_SHADOW.float ? { boxShadow: GLASS_SHADOW.float } : null]}
            >
              {active ? (
                <LinearGradient colors={gradient} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={[styles.tile, styles.tileOn]}>
                  <GlassLayers caustic={false} rounded={radius.lg} />
                  <Text style={styles.tileTitle}>{m.label}</Text>
                  <Text style={[styles.tileHint, { color: colors.text + 'CC' }]}>{m.hint}</Text>
                </LinearGradient>
              ) : (
                <View style={[styles.tile, styles.tileIdle]}>
                  <GlassLayers body="regular" rounded={radius.lg} lite />
                  <Text style={styles.tileTitle}>{m.label}</Text>
                  <Text style={styles.tileHint}>{m.hint}</Text>
                </View>
              )}
            </PressableScale>
          );
        })}
      </View>

      <GlassSurface variant="thick" tint={current === 'custom' ? glass.tint : undefined} style={styles.customBox}>
        <Text style={styles.customTitle}>{t('mood.describeTitle')}</Text>
        <Text style={styles.tileHint}>{t('mood.describeHint')}</Text>
        <TextInput
          value={custom}
          onChangeText={setCustom}
          placeholder={t('mood.describePlaceholder')}
          placeholderTextColor={colors.faint}
          multiline
          style={styles.input}
          maxLength={300}
          accessibilityLabel={t('mood.describeA11y')}
        />
        <GradientButton
          title={running ? t('mood.useThis') : t('mood.startWith')}
          disabled={!custom.trim() || !!busy}
          busy={busy === 'custom'}
          onPress={() => choose('custom', custom.trim())}
        />
      </GlassSurface>

      <RadioCard onStarted={onDone} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  wrap: { paddingHorizontal: space(5), paddingBottom: space(8), paddingTop: space(2) },
  sub: { color: ink.secondary, fontSize: 15, lineHeight: 21, marginTop: space(2), marginBottom: space(5) },
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginHorizontal: -space(1.5) },
  tileWrap: { width: '50%', padding: space(1.5) },
  tileBusy: { opacity: 1 },
  tile: {
    borderRadius: radius.lg,
    padding: space(4),
    minHeight: 96,
    justifyContent: 'flex-end',
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: glass.stroke,
    borderTopColor: glass.strokeTop,
    borderBottomColor: glass.strokeBottom,
  },
  tileShadow: { borderRadius: radius.lg },
  tileOn: { borderColor: 'rgba(255,255,255,0.22)', borderTopColor: 'rgba(255,255,255,0.5)' },
  tileIdle: { backgroundColor: glass.fill },
  tileTitle: { color: colors.text, fontSize: 17, fontWeight: '700' },
  tileHint: { color: ink.secondary, fontSize: 12, marginTop: 3, lineHeight: 16 },
  customBox: { marginTop: space(5) },
  customTitle: { color: colors.text, fontSize: 18, fontWeight: '700' },
  input: {
    color: colors.text,
    fontSize: 16,
    minHeight: 88,
    textAlignVertical: 'top',
    backgroundColor: glass.fillClear,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: glass.stroke,
    padding: space(3),
    marginVertical: space(4),
  },
});
