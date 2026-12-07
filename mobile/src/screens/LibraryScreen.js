// "On this phone" mode: where the music comes from. Your own music (a folder picked with Android's folder picker,
// analysed on the phone) or YouTube Music (whole songs one after another, no beatmatching).
import React, { useMemo, useState } from 'react';
import { FlatList, StyleSheet, Text, TextInput, View } from 'react-native';
import { useStandalone } from '../standalone/StandaloneProvider';
import { filterTracks } from '../standalone/library.js';
import { Banner, Card, GhostButton, GradientButton, Note, SectionLabel } from '../components/ui';
import { GlassButtonGroup, GlassSurface } from '../components/Glass';
import { useChromeScroll } from '../components/Chrome';
import { colors, glass, ink, radius, space, type } from '../theme';
import { useT } from '../i18n/react';

const LIST_MAX = 300; // rows shown at once; the search narrows a bigger library

function SourceCard() {
  const t = useT();
  const { source, setSource, running } = useStandalone();
  return (
    <Card variant="thick">
      <SectionLabel>{t('library.source')}</SectionLabel>
      <GlassButtonGroup
        items={[
          { key: 'local', title: `${source === 'local' ? '● ' : ''}${t('library.sourceLocal')}`, onPress: () => setSource('local'), disabled: running },
          { key: 'youtube', title: `${source === 'youtube' ? '● ' : ''}${t('library.sourceYoutube')}`, onPress: () => setSource('youtube'), disabled: running },
        ]}
      />
      <Note style={styles.noteTop}>{source === 'youtube' ? t('library.youtubeNote') : t('library.localNote')}</Note>
      {running ? <Note>{t('phone.stopToSwitch')}</Note> : null}
    </Card>
  );
}

function FolderCard() {
  const t = useT();
  const { library, pickFolder, core, analyseLibrary, analysis } = useStandalone();
  const [busy, setBusy] = useState(false);
  const pick = async () => {
    setBusy(true);
    try {
      await pickFolder();
    } finally {
      setBusy(false);
    }
  };
  const analysing = !!analysis?.active;
  return (
    <Card variant="thick">
      <SectionLabel>{t('library.folder')}</SectionLabel>
      {library.folder ? (
        <>
          <Text style={styles.folder} numberOfLines={1}>{library.folder.name || t('library.folderUnnamed')}</Text>
          <Text style={styles.counts}>
            {library.scanning
              ? t('library.scanning', { count: library.found ?? 0 })
              : t('library.counts', { count: library.total, analysed: library.analysed })}
          </Text>
          {library.truncated ? <Note>{t('library.truncated')}</Note> : null}
          {library.error ? <Banner tone="error" text={t('library.scanFailed')} /> : null}
          <View style={styles.row}>
            <GhostButton title={t('library.rescan')} onPress={() => core.rescan()} disabled={library.scanning} />
            <GhostButton title={t('library.change')} onPress={pick} disabled={busy} />
          </View>
          <Note style={styles.noteTop}>
            {analysing
              ? t('library.analysing', { done: analysis.analysed ?? 0, total: analysis.total ?? 0 })
              : t('library.analyseHint')}
          </Note>
          <GhostButton
            title={analysing ? t('library.analyseStop') : t('library.analyseAll')}
            onPress={() => analyseLibrary(!analysing)}
            disabled={library.total === 0 || library.scanning}
          />
        </>
      ) : (
        <>
          <Note>{t('library.pickHint')}</Note>
          <GradientButton title={t('library.pick')} onPress={pick} busy={busy} />
        </>
      )}
    </Card>
  );
}

function TrackRow({ track }) {
  const t = useT();
  return (
    <View style={styles.track}>
      <View style={{ flex: 1 }}>
        <Text style={styles.trackTitle} numberOfLines={1}>{track.title}</Text>
        <Text style={styles.trackSub} numberOfLines={1}>{track.artist}</Text>
      </View>
      <Text style={styles.trackMeta}>
        {track.analyzed ? `${Math.round(track.bpm || 0) || '–'} BPM${track.key ? ` · ${track.key}` : ''}` : t('library.notAnalysed')}
      </Text>
    </View>
  );
}

export function LibraryScreen() {
  const t = useT();
  const { source, library, core } = useStandalone();
  const [query, setQuery] = useState('');
  const { contentPad, scrollProps } = useChromeScroll(space(8));
  // library.total changes after a scan or an analysis: re-read the list then.
  const tracks = useMemo(
    () => (source === 'local' ? filterTracks(core.tracks(), query).slice(0, LIST_MAX) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [core, source, query, library.total, library.analysed, library.scanning]
  );

  const header = (
    <View>
      <Text style={type.hero}>{t('library.title')}</Text>
      <Text style={styles.sub}>{t('library.sub')}</Text>
      <SourceCard />
      {source === 'local' ? <FolderCard /> : null}
      {source === 'local' && library.total > 0 ? (
        <GlassSurface variant="clear" rounded={radius.md} style={styles.searchWrap} contentStyle={styles.searchBody}>
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={t('library.search')}
            placeholderTextColor={colors.faint}
            style={styles.search}
            accessibilityLabel={t('library.search')}
            autoCorrect={false}
          />
        </GlassSurface>
      ) : null}
    </View>
  );

  return (
    <FlatList
      data={tracks}
      keyExtractor={(item) => item.id}
      renderItem={({ item }) => <TrackRow track={item} />}
      ListHeaderComponent={header}
      contentContainerStyle={[styles.wrap, contentPad]}
      keyboardShouldPersistTaps="handled"
      initialNumToRender={20}
      windowSize={7}
      {...scrollProps}
    />
  );
}

const styles = StyleSheet.create({
  wrap: { padding: space(5) },
  sub: { color: colors.muted, fontSize: 15, lineHeight: 21, marginTop: space(2), marginBottom: space(5) },
  noteTop: { marginTop: space(3) },
  folder: { color: colors.text, fontSize: 18, fontWeight: '700' },
  counts: { color: ink.secondary, fontSize: 14, marginTop: space(1), marginBottom: space(3) },
  row: { flexDirection: 'row', gap: space(2), flexWrap: 'wrap' },
  searchWrap: { marginBottom: space(3) },
  searchBody: { paddingVertical: 0, paddingHorizontal: space(4) },
  search: { color: colors.text, fontSize: 16, minHeight: 48 },
  track: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: space(3),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: glass.divider,
  },
  trackTitle: { color: colors.text, fontSize: 15, fontWeight: '600' },
  trackSub: { color: ink.secondary, fontSize: 13, marginTop: 2 },
  trackMeta: { color: colors.accentLight, fontSize: 12, marginLeft: space(3), fontVariant: ['tabular-nums'] },
});
