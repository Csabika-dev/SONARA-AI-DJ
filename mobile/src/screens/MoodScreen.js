import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { MOODS } from '../moods';
import { useRemote } from '../remote';
import { GradientButton } from '../components/ui';
import { colors, gradient, radius, space, type } from '../theme';

export function MoodScreen({ onDone }) {
  const { snapshot, command, notify } = useRemote();
  const s = snapshot.state;
  const running = !!s?.running;
  const current = s?.mood?.id;
  const [custom, setCustom] = useState(current === 'custom' ? s?.mood?.text || '' : '');
  const [busy, setBusy] = useState(null);

  const choose = async (mood, text) => {
    const args = text ? { mood, text } : { mood };
    setBusy(mood);
    try {
      await command(running ? 'setMood' : 'start', args);
      notify(running ? 'Mood changed. The DJ will move there smoothly.' : 'Starting…', 'ok');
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
    <ScrollView contentContainerStyle={styles.wrap} keyboardShouldPersistTaps="handled">
      <Text style={type.hero}>{running ? 'Change the mood' : 'Pick a mood'}</Text>
      <Text style={styles.sub}>
        {running ? 'The DJ blends into the new mood — no sudden stops.' : 'Tap one and the music starts.'}
      </Text>

      <View style={styles.grid}>
        {presets.map((m) => {
          const active = m.id === current;
          return (
            <Pressable
              key={m.id}
              onPress={() => choose(m.id)}
              disabled={!!busy}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              style={({ pressed }) => [styles.tileWrap, { opacity: busy && busy !== m.id ? 0.5 : pressed ? 0.8 : 1 }]}
            >
              {active ? (
                <LinearGradient colors={gradient} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={styles.tile}>
                  <Text style={styles.tileTitle}>{m.label}</Text>
                  <Text style={[styles.tileHint, { color: colors.text + 'CC' }]}>{m.hint}</Text>
                </LinearGradient>
              ) : (
                <View style={[styles.tile, styles.tileIdle]}>
                  <Text style={styles.tileTitle}>{m.label}</Text>
                  <Text style={styles.tileHint}>{m.hint}</Text>
                </View>
              )}
            </Pressable>
          );
        })}
      </View>

      <View style={[styles.customBox, current === 'custom' && { borderColor: colors.primary }]}>
        <Text style={styles.customTitle}>Describe a vibe</Text>
        <Text style={styles.tileHint}>In your own words, e.g. “start chill and gradually get more intense”.</Text>
        <TextInput
          value={custom}
          onChangeText={setCustom}
          placeholder="What should tonight sound like?"
          placeholderTextColor={colors.faint}
          multiline
          style={styles.input}
          maxLength={300}
          accessibilityLabel="Describe the mood"
        />
        <GradientButton
          title={running ? 'Use this mood' : 'Start with this'}
          disabled={!custom.trim() || !!busy}
          busy={busy === 'custom'}
          onPress={() => choose('custom', custom.trim())}
        />
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  wrap: { paddingHorizontal: space(5), paddingBottom: space(10), paddingTop: space(2) },
  sub: { color: colors.muted, fontSize: 15, marginTop: space(2), marginBottom: space(5) },
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginHorizontal: -space(1.5) },
  tileWrap: { width: '50%', padding: space(1.5) },
  tile: { borderRadius: radius.md, padding: space(4), minHeight: 88, justifyContent: 'flex-end' },
  tileIdle: { backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  tileTitle: { color: colors.text, fontSize: 17, fontWeight: '700' },
  tileHint: { color: colors.muted, fontSize: 12, marginTop: 3, lineHeight: 16 },
  customBox: {
    marginTop: space(5),
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: space(5),
  },
  customTitle: { color: colors.text, fontSize: 18, fontWeight: '700' },
  input: {
    color: colors.text,
    fontSize: 16,
    minHeight: 80,
    textAlignVertical: 'top',
    backgroundColor: colors.bg,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.border,
    padding: space(3),
    marginVertical: space(4),
  },
});
