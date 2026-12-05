import React, { useState } from 'react';
import { Image, ScrollView, StyleSheet, Text, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { formatTime, resolveArtwork } from '../client';
import { moodLabel } from '../moods';
import { capabilitiesOf, providerLabel } from '../provider';
import { useCommand, useRemote } from '../remote';
import { BassBoostControls, EqControls, IntensityControl } from '../components/Controls';
import { HeroVolume } from '../components/HeroVolume';
import { GlassLayers, GlassSurface, PressableScale } from '../components/Glass';
import { FeedbackButtons, ListeningAhead, PlannerTag } from '../components/LiveExtras';
import { Card, GhostButton, SectionLabel } from '../components/ui';
import { colors, glass, glow, gradient, radius, space } from '../theme';
import { useT } from '../i18n/react';
import { hostText } from '../i18n/host';

function Artwork({ uri, size }) {
  const [failedUri, setFailedUri] = useState(null);
  if (!uri || failedUri === uri) {
    return (
      <LinearGradient
        colors={[glass.fillHi, colors.accentDeep + '66']}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 1 }}
        style={{ width: size, height: size, borderRadius: size > 80 ? radius.md : radius.sm }}
      />
    );
  }
  return (
    <Image
      source={{ uri }}
      onError={() => setFailedUri(uri)}
      style={{ width: size, height: size, borderRadius: size > 80 ? radius.md : radius.sm, backgroundColor: colors.surfaceHi }}
    />
  );
}

function BigPlayButton({ running, onPress }) {
  const t = useT();
  return (
    <PressableScale
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={running ? t('play.stopA11y') : t('play.startA11y')}
      style={styles.bigWrap}
      contentStyle={styles.bigRing}
    >
      {running ? (
        <View style={[styles.big, styles.bigStop]}>
          <GlassLayers specularInset={40} />
          <Text style={styles.bigText}>{t('play.stop')}</Text>
        </View>
      ) : (
        <LinearGradient colors={gradient} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={[styles.big, glow]}>
          <GlassLayers caustic={false} specularInset={40} />
          <Text style={styles.bigText}>{t('play.start')}</Text>
        </LinearGradient>
      )}
    </PressableScale>
  );
}

function Stat({ label, value, a11y }) {
  return (
    <View style={styles.stat} accessible={!!a11y} accessibilityLabel={a11y}>
      <Text style={styles.statValue}>{value}</Text>
      <Text style={styles.statLabel}>{label}</Text>
    </View>
  );
}

export function PlayScreen({ onPickMood }) {
  const { snapshot, pairing } = useRemote();
  const send = useCommand();
  const t = useT();
  const s = snapshot.state;
  const host = pairing?.host;
  const token = pairing?.token;

  if (!s) {
    return (
      <View style={styles.empty}>
        <Text style={styles.emptyText}>{t('play.waiting')}</Text>
      </View>
    );
  }

  const running = !!s.running;
  const track = s.track;
  const mood = moodLabel(s.mood);
  const energyPct = typeof s.energy === 'number' ? `${Math.round(s.energy * 100)}%` : '–';
  const source = providerLabel(s.provider);
  const caps = capabilitiesOf(s);
  const progress = track && track.duration > 0 ? Math.min(1, Math.max(0, (track.position || 0) / track.duration)) : 0;

  const onBig = () => {
    if (running) send('stop');
    else if (s.mood && s.mood.id) send('start', s.mood.text ? { mood: s.mood.id, text: s.mood.text } : { mood: s.mood.id });
    else send('start');
  };

  return (
    <ScrollView contentContainerStyle={styles.wrap}>
      <View style={styles.head}>
        <Text style={styles.headTitle}>{running ? t('play.nowPlaying') : t('play.ready')}</Text>
        {source ? (
          <View style={styles.sourcePill} accessibilityLabel={t('play.sourceA11y', { source })}>
            <View style={[styles.sourceDot, caps.eq || caps.fx ? styles.sourceDotFull : null]} />
            <Text style={styles.sourceText} numberOfLines={1}>
              {source}
            </Text>
          </View>
        ) : null}
      </View>

      {/* Now playing */}
      <Card>
        <PressableScale onPress={onPickMood} accessibilityRole="button" contentStyle={styles.moodChip}>
          <Text style={styles.moodChipLabel}>{t('play.moodTag')}</Text>
          <Text style={styles.moodChipText}>{mood || t('play.pickMood')}</Text>
          <View style={styles.moodChipChangeWrap}>
            <Text style={styles.moodChipChange}>{t('play.change')}</Text>
          </View>
        </PressableScale>
        {s.mood?.text ? <Text style={styles.moodText}>“{s.mood.text}”</Text> : null}
        <PlannerTag state={s} />

        <View style={styles.nowRow}>
          <Artwork uri={resolveArtwork(track?.artwork, host, token)} size={96} />
          <View style={styles.nowText}>
            <Text style={styles.title} numberOfLines={2}>
              {track ? track.title || t('play.unknownTitle') : running ? t('play.gettingReady') : t('play.notPlaying')}
            </Text>
            <Text style={styles.artist} numberOfLines={1}>
              {track ? track.artist || '' : hostText(s.status) || t('play.pressStart')}
            </Text>
          </View>
        </View>

        {track ? (
          <View style={{ marginTop: space(4) }}>
            <View style={styles.progressTrack}>
              <LinearGradient
                colors={gradient}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 0 }}
                style={[styles.progressFill, { width: `${progress * 100}%` }]}
              />
            </View>
            <View style={styles.timeRow}>
              <Text style={styles.time}>{formatTime(track.position)}</Text>
              <Text style={styles.time}>{formatTime(track.duration)}</Text>
            </View>
          </View>
        ) : null}

        {s.transition ? (
          <Text style={styles.transition}>
            {t('play.nextIn', { label: hostText(s.transition.label) || t('play.nextSong'), time: formatTime(s.transition.inSeconds) })}
          </Text>
        ) : null}

        {running && track ? <FeedbackButtons state={s} /> : null}
      </Card>

      {/* Main control */}
      <BigPlayButton running={running} onPress={onBig} />
      <View style={styles.transport}>
        <GhostButton
          title={s.paused ? t('play.resume') : t('play.pause')}
          disabled={!running}
          onPress={() => send(s.paused ? 'resume' : 'pause')}
          style={{ flex: 1, marginRight: space(3) }}
        />
        <GhostButton title={t('play.skip')} disabled={!running} onPress={() => send('skip')} style={{ flex: 1 }} />
      </View>

      <HeroVolume state={s} />

      <GlassSurface variant="clear" style={styles.statsWrap} contentStyle={styles.stats}>
        <Stat label={t('play.playingFor')} value={formatTime(s.session?.elapsed)} />
        <Stat label={t('play.energy')} value={energyPct} />
        <Stat
          label={t('play.songs')}
          value={String(s.session?.tracksPlayed ?? 0)}
          a11y={t('play.songsA11y', { count: s.session?.tracksPlayed ?? 0 })}
        />
      </GlassSurface>

      <Card>
        <IntensityControl state={s} />
      </Card>

      <Card>
        <SectionLabel>{t('play.bass')}</SectionLabel>
        <BassBoostControls state={s} />
      </Card>

      <Card>
        <SectionLabel>{t('play.quickEq')}</SectionLabel>
        <EqControls state={s} />
      </Card>

      <Card>
        <SectionLabel>{t('play.comingUp')}</SectionLabel>
        <ListeningAhead state={s} />
        {s.upcoming && s.upcoming.length ? (
          s.upcoming.map((item, i) => (
            <View key={`${i}-${item.title}`} style={styles.upRow}>
              <Artwork uri={resolveArtwork(item.artwork, host, token)} size={44} />
              <View style={{ flex: 1, marginLeft: space(3) }}>
                <Text style={styles.upTitle} numberOfLines={1}>
                  {item.title || t('play.unknownTitle')}
                </Text>
                <Text style={styles.upArtist} numberOfLines={1}>
                  {item.artist || ''}
                </Text>
              </View>
            </View>
          ))
        ) : (
          <Text style={styles.upArtist}>{running ? t('play.choosing') : t('play.upcomingEmpty')}</Text>
        )}
      </Card>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  wrap: { paddingHorizontal: space(5), paddingBottom: space(8) },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  emptyText: { color: colors.muted, fontSize: 16 },
  head: { flexDirection: 'row', alignItems: 'center', marginTop: space(2), marginBottom: space(4) },
  headTitle: { color: colors.text, fontSize: 28, fontWeight: '800', letterSpacing: -0.5, flex: 1 },
  sourcePill: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 1,
    marginLeft: space(3),
    minHeight: 32,
    paddingHorizontal: space(3),
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: glass.stroke,
    borderTopColor: glass.strokeTop,
    backgroundColor: glass.fill,
  },
  sourceDot: { width: 6, height: 6, borderRadius: 3, marginRight: 6, backgroundColor: colors.muted },
  sourceDotFull: { backgroundColor: colors.primary },
  sourceText: { color: colors.accentLight, fontSize: 12, fontWeight: '600', flexShrink: 1 },
  moodChip: { flexDirection: 'row', alignItems: 'center', minHeight: 44, marginBottom: space(3) },
  moodChipLabel: { color: colors.accentSoft, fontSize: 11, fontWeight: '800', letterSpacing: 1.5, marginRight: space(2) },
  moodChipText: { color: colors.text, fontSize: 18, fontWeight: '700', flex: 1 },
  moodChipChangeWrap: {
    paddingHorizontal: space(3),
    paddingVertical: space(1.5),
    borderRadius: radius.pill,
    backgroundColor: glass.tint,
    borderWidth: 1,
    borderColor: glass.stroke,
  },
  moodChipChange: { color: colors.accentLight, fontSize: 13, fontWeight: '600' },
  moodText: { color: colors.muted, fontSize: 14, fontStyle: 'italic', marginTop: -space(1), marginBottom: space(4) },
  nowRow: { flexDirection: 'row', alignItems: 'center' },
  nowText: { flex: 1, marginLeft: space(4) },
  title: { color: colors.text, fontSize: 22, fontWeight: '700', lineHeight: 27 },
  artist: { color: colors.muted, fontSize: 16, marginTop: 4 },
  progressTrack: { height: 4, borderRadius: 2, backgroundColor: glass.stroke, overflow: 'hidden' },
  progressFill: { height: 4 },
  timeRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 6 },
  time: { color: colors.muted, fontSize: 12, fontVariant: ['tabular-nums'] },
  transition: { color: colors.text, fontSize: 14, marginTop: space(4), opacity: 0.85 },
  bigWrap: { alignSelf: 'center', marginVertical: space(4) },
  bigRing: {
    padding: space(2),
    borderRadius: 100,
    backgroundColor: glass.fillClear,
    borderWidth: 1,
    borderColor: glass.stroke,
    borderTopColor: glass.strokeTop,
  },
  big: { width: 168, height: 168, borderRadius: 84, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  bigStop: { backgroundColor: glass.tint, borderWidth: 2, borderColor: colors.primary },
  bigText: { color: colors.text, fontSize: 28, fontWeight: '800', letterSpacing: 3 },
  transport: { flexDirection: 'row', marginBottom: space(4) },
  statsWrap: { marginBottom: space(4) },
  stats: { flexDirection: 'row', paddingVertical: space(4), paddingHorizontal: space(2) },
  stat: { flex: 1, alignItems: 'center' },
  statValue: { color: colors.text, fontSize: 22, fontWeight: '700', fontVariant: ['tabular-nums'] },
  statLabel: { color: colors.muted, fontSize: 12, marginTop: 2 },
  upRow: { flexDirection: 'row', alignItems: 'center', marginBottom: space(3) },
  upTitle: { color: colors.text, fontSize: 15, fontWeight: '600' },
  upArtist: { color: colors.muted, fontSize: 13 },
});
