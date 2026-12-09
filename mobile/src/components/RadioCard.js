// "Radio from a song" on the Mood screen: search YouTube Music for a seed song, tap a result to start YouTube Music's
// radio for it (SONARA still orders and mixes the tracks), and a visible Stop while radio mode is on. The search and
// the commands go through the host (radio.search / radio.start / radio.stop), so it works the same with a computer
// and on this phone. Pure helpers: ../radio.js.
import React, { useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { useRemote } from '../remote';
import { GhostButton, GradientButton } from './ui';
import { GlassSurface, PressableScale } from './Glass';
import { colors, glass, ink, radius, space } from '../theme';
import { useT } from '../i18n/react';
import { radioLabel, radioResults, radioSearchArgs, radioStartArgs, RADIO_QUERY_MAX } from '../radio';

export function RadioCard({ onStarted }) {
  const { snapshot, command, notify } = useRemote();
  const t = useT();
  const seed = snapshot.state?.running ? snapshot.state?.radio : null;
  const [query, setQuery] = useState('');
  const [results, setResults] = useState(null); // null = not searched yet
  const [busy, setBusy] = useState(null); // 'search' | 'stop' | a video id being started

  const search = async () => {
    const args = radioSearchArgs(query);
    if (!args) return;
    setBusy('search');
    try {
      const ack = await command('radio.search', args);
      setResults(radioResults(ack?.result));
    } catch {
      // the toast already says why
    } finally {
      setBusy(null);
    }
  };

  const start = async (song) => {
    setBusy(song.id);
    try {
      await command('radio.start', radioStartArgs(song));
      notify(t('radio.started'), 'ok');
      setResults(null);
      setQuery('');
      if (onStarted) onStarted();
    } catch (err) {
      // A timeout means the DJ is still tuning in: the Play tab shows it when it is ready.
      if (err && err.kind === 'timeout' && onStarted) onStarted();
    } finally {
      setBusy(null);
    }
  };

  const stop = async () => {
    setBusy('stop');
    try {
      await command('radio.stop', {});
      notify(t('radio.stopped'), 'ok');
    } catch {
      // the toast already says why
    } finally {
      setBusy(null);
    }
  };

  return (
    <GlassSurface variant="thick" tint={seed ? glass.tint : undefined} style={styles.box}>
      <Text style={styles.title}>{t('radio.title')}</Text>
      <Text style={styles.hint}>{t('radio.hint')}</Text>

      {seed ? (
        <View style={styles.onAir}>
          <Text style={styles.onAirText} numberOfLines={2}>{t('radio.on', { title: radioLabel(seed) })}</Text>
          <GhostButton title={t('radio.stop')} onPress={stop} disabled={busy === 'stop'} danger />
        </View>
      ) : null}

      <TextInput
        value={query}
        onChangeText={setQuery}
        onSubmitEditing={search}
        placeholder={t('radio.placeholder')}
        placeholderTextColor={colors.faint}
        returnKeyType="search"
        style={styles.input}
        maxLength={RADIO_QUERY_MAX}
        accessibilityLabel={t('radio.searchA11y')}
      />
      <GradientButton
        title={t('radio.search')}
        disabled={!radioSearchArgs(query) || !!busy}
        busy={busy === 'search'}
        onPress={search}
      />

      {results && !results.length ? <Text style={[styles.hint, styles.empty]}>{t('radio.noResults')}</Text> : null}
      {results && results.length ? (
        <View style={styles.list}>
          {results.map((song) => (
            <PressableScale
              key={song.id}
              onPress={() => start(song)}
              disabled={!!busy}
              accessibilityRole="button"
              accessibilityLabel={t('radio.startA11y', { title: radioLabel(song) })}
              accessibilityState={{ busy: busy === song.id }}
              contentStyle={[styles.row, busy === song.id ? styles.rowBusy : null]}
            >
              <View style={styles.rowText}>
                <Text style={styles.rowTitle} numberOfLines={1}>{song.title || song.id}</Text>
                {song.artist ? <Text style={styles.rowArtist} numberOfLines={1}>{song.artist}</Text> : null}
              </View>
              <Text style={styles.rowAction}>{t('radio.play')}</Text>
            </PressableScale>
          ))}
        </View>
      ) : null}
    </GlassSurface>
  );
}

const styles = StyleSheet.create({
  box: { marginTop: space(5) },
  title: { color: colors.text, fontSize: 18, fontWeight: '700' },
  hint: { color: ink.secondary, fontSize: 12, marginTop: 3, lineHeight: 16 },
  empty: { marginTop: space(3) },
  onAir: { marginTop: space(3), flexDirection: 'row', alignItems: 'center' },
  onAirText: { color: colors.accentLight, fontSize: 15, fontWeight: '700', flex: 1, marginRight: space(3) },
  input: {
    color: colors.text,
    fontSize: 16,
    minHeight: 48,
    backgroundColor: glass.fillClear,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: glass.stroke,
    paddingHorizontal: space(3),
    marginVertical: space(4),
  },
  list: { marginTop: space(3) },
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
  rowBusy: { opacity: 0.6 },
  rowText: { flex: 1, marginRight: space(3) },
  rowTitle: { color: colors.text, fontSize: 15, fontWeight: '600' },
  rowArtist: { color: ink.secondary, fontSize: 13, marginTop: 2 },
  rowAction: { color: colors.accentLight, fontSize: 13, fontWeight: '700' },
});
