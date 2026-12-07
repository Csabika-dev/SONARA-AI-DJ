// Drive: SONARA for a phone in a car mount. Liquid glass in black and purple, only the controls a driver needs and
// every one of them huge: now playing in big type, a 160 dp play / pause circle, Next, Mood (a two-column grid of
// big mood tiles) and Exit. No previous button: a DJ set only goes forward.
//
// Android Auto draws its own screens in the car (apps can not change them); this screen is the big-button version
// on the phone itself. It sends the same commands as the Play and Mood tabs and the car (src/drive.js ->
// src/carMap.js), so it works "On this phone" and as the remote for a computer.
import React, { useEffect, useState } from 'react';
import { BackHandler, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { LinearGradient } from 'expo-linear-gradient';
import { useCommand, useRemote } from '../remote';
import { MOODS, moodLabel } from '../moods';
import { isLiveLink } from '../mediaMap';
import {
  DRIVE_MAX_FONT_SCALE,
  DRIVE_SIZE,
  createKeepAwake,
  driveBack,
  driveEnabled,
  driveLandscape,
  driveMoodCommand,
  driveMoods,
  driveNextCommand,
  driveNowPlaying,
  drivePrimary,
  drivePrimaryCommand,
} from '../drive';
import { GLASS_SHADOW, GlassLayers, GlassSurface, PressableScale } from '../components/Glass';
import { MoodGlyph, PauseGlyph, PlayGlyph, SkipGlyph } from '../components/Glyphs';
import { colors, glass, gradient, ink, radius, space } from '../theme';
import { useT } from '../i18n/react';

const PLAY = DRIVE_SIZE.play;
// Expo's keep-awake native module ships with expo itself (autolinked): the screen stays on while Drive is open.
const KeepAwakeNative = requireOptionalNativeModule('ExpoKeepAwake');
// Every Drive text is already huge: cap the system font scale so the controls stay on screen.
const FONT = { maxFontSizeMultiplier: DRIVE_MAX_FONT_SCALE };

/** A big glass capsule: at least 96 dp tall, large bold label, optional glyph. */
function DriveButton({ label, accessibilityLabel, onPress, disabled, icon, style, tall }) {
  return (
    <PressableScale
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: !!disabled }}
      style={style}
      contentStyle={styles.btnShadow}
    >
      <View style={[styles.btn, tall ? styles.btnTall : null]}>
        <GlassLayers body="thick" caustic={false} specularInset={28} rounded={radius.xl} />
        {icon ? <View style={tall ? styles.btnIconTop : styles.btnIcon}>{icon}</View> : null}
        <Text style={styles.btnText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7} {...FONT}>
          {label}
        </Text>
      </View>
    </PressableScale>
  );
}

/** The 160 dp play / pause circle: purple gradient to play, tinted glass with a purple ring to pause. */
function PlayCircle({ primary, onPress, t }) {
  const pause = primary.kind === 'pause';
  const glyph = pause ? <PauseGlyph size={56} color={colors.text} /> : <PlayGlyph size={60} color={colors.text} />;
  return (
    <PressableScale
      onPress={onPress}
      disabled={!primary.enabled}
      accessibilityRole="button"
      accessibilityLabel={t(primary.a11yKey)}
      accessibilityState={{ disabled: !primary.enabled }}
      style={styles.playWrap}
      contentStyle={[styles.playRing, GLASS_SHADOW.float ? { boxShadow: GLASS_SHADOW.float } : null]}
    >
      <View style={styles.playRingGlass}>
        <GlassLayers body="clear" caustic={false} specularInset={50} rounded={PLAY / 2 + space(2)} round />
      </View>
      {pause ? (
        <View style={[styles.play, styles.playPause]}>
          <GlassLayers body="regular" specularInset={40} rounded={PLAY / 2} round />
          {glyph}
          <Text style={styles.playText} {...FONT}>{t(primary.labelKey)}</Text>
        </View>
      ) : (
        <LinearGradient colors={gradient} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={styles.play}>
          <GlassLayers caustic={false} specularInset={40} rounded={PLAY / 2} round />
          {glyph}
          <Text style={styles.playText} {...FONT}>{t(primary.labelKey)}</Text>
        </LinearGradient>
      )}
    </PressableScale>
  );
}

/** Title and artist in big, high-contrast type. */
function NowPlaying({ info, live, t, style }) {
  const title = info.title || (info.titleKey ? t(info.titleKey) : '');
  const artist = info.artist || (info.artistKey ? t(info.artistKey) : '');
  return (
    <GlassSurface variant="thick" style={style} contentStyle={styles.nowBody}>
      <View style={styles.nowHead}>
        <View style={[styles.liveDot, { backgroundColor: live ? colors.ok : colors.danger }]} />
        <Text style={styles.nowMood} numberOfLines={1} {...FONT}>
          {info.mood ? t('drive.moodNow', { mood: info.mood }) : t('drive.title')}
        </Text>
      </View>
      <Text style={styles.nowTitle} numberOfLines={2} accessibilityRole="header" {...FONT}>
        {title}
      </Text>
      {artist ? (
        <Text style={styles.nowArtist} numberOfLines={1} {...FONT}>
          {artist}
        </Text>
      ) : null}
    </GlassSurface>
  );
}

/** Two columns of big mood tiles, the current mood lit purple. */
function MoodGrid({ moods, current, disabled, onPick, onBack, t }) {
  return (
    <View style={styles.flex}>
      <View style={styles.topRow}>
        <Text style={styles.heading} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6} accessibilityRole="header" {...FONT}>
          {t('drive.moodTitle')}
        </Text>
        <DriveButton
          label={t('drive.moodBack')}
          accessibilityLabel={t('drive.moodBackA11y')}
          onPress={onBack}
          style={styles.back}
        />
      </View>
      <ScrollView contentContainerStyle={styles.grid}>
        {moods.map((m) => {
          const active = m.id === current;
          return (
            <PressableScale
              key={m.id}
              onPress={() => onPick(m.id)}
              disabled={disabled}
              accessibilityRole="button"
              accessibilityLabel={t('drive.moodTileA11y', { mood: m.name })}
              accessibilityState={{ selected: active, disabled: !!disabled }}
              style={styles.tileWrap}
              contentStyle={[styles.tileShadow, active && GLASS_SHADOW.float ? { boxShadow: GLASS_SHADOW.float } : null]}
            >
              {active ? (
                <LinearGradient colors={gradient} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={[styles.tile, styles.tileOn]}>
                  <GlassLayers caustic={false} rounded={radius.lg} />
                  <Text style={styles.tileText} numberOfLines={2} {...FONT}>
                    {m.name}
                  </Text>
                </LinearGradient>
              ) : (
                <View style={[styles.tile, styles.tileIdle]}>
                  <GlassLayers body="thick" rounded={radius.lg} lite />
                  <Text style={styles.tileText} numberOfLines={2} {...FONT}>
                    {m.name}
                  </Text>
                </View>
              )}
            </PressableScale>
          );
        })}
      </ScrollView>
    </View>
  );
}

export function DriveScreen({ onExit }) {
  const { snapshot } = useRemote();
  const send = useCommand();
  const t = useT();
  const { width, height } = useWindowDimensions();
  const [picking, setPicking] = useState(false);

  const live = isLiveLink(snapshot);
  const state = snapshot.state || {};
  const moods = driveMoods(MOODS);
  const moodIds = moods.map((m) => m.id);
  const primary = drivePrimary(state, live);
  const next = driveNextCommand(state);
  const enabled = driveEnabled(state, live);
  const info = driveNowPlaying(state, { live, moodLabel });
  const landscape = driveLandscape(width, height);

  // The phone sits in a mount: keep the screen on while Drive is open (released when it closes).
  useEffect(() => {
    const keep = createKeepAwake(KeepAwakeNative);
    keep.on();
    return keep.off;
  }, []);

  // Android back: close the mood list first, then leave Drive.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (driveBack(picking) === 'closeGrid') setPicking(false);
      else if (onExit) onExit();
      return true;
    });
    return () => sub.remove();
  }, [picking, onExit]);

  const run = (cmd) => {
    if (cmd && live) send(cmd.cmd, cmd.args);
  };
  const pickMood = (id) => {
    run(driveMoodCommand(state, id, moodIds));
    setPicking(false);
  };

  if (picking) {
    return (
      <View style={styles.root}>
        <MoodGrid
          moods={moods}
          current={state.mood && state.mood.id}
          disabled={!enabled.tiles}
          onPick={pickMood}
          onBack={() => setPicking(false)}
          t={t}
        />
      </View>
    );
  }

  const header = (
    <View style={styles.topRow}>
      <Text style={styles.heading} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6} accessibilityRole="header" {...FONT}>
        {t('drive.title')}
      </Text>
      <DriveButton label={t('drive.exit')} accessibilityLabel={t('drive.exitA11y')} onPress={onExit} style={styles.exit} />
    </View>
  );
  const controls = (
    <>
      <View style={styles.center}>
        <PlayCircle primary={primary} onPress={() => run(drivePrimaryCommand(state))} t={t} />
      </View>
      <View style={styles.row}>
        <DriveButton
          label={t('drive.mood')}
          accessibilityLabel={t('drive.moodA11y')}
          onPress={() => setPicking(true)}
          disabled={!enabled.mood}
          icon={<MoodGlyph size={30} color={colors.text} />}
          style={styles.half}
          tall
        />
        <View style={styles.gap} />
        <DriveButton
          label={t('drive.next')}
          accessibilityLabel={t('drive.nextA11y')}
          onPress={() => run(next)}
          disabled={!enabled.next}
          icon={<SkipGlyph size={30} color={colors.text} />}
          style={styles.half}
          tall
        />
      </View>
    </>
  );

  if (landscape) {
    return (
      <ScrollView style={styles.flex} contentContainerStyle={[styles.page, styles.fill, styles.landscape]}>
        <View style={styles.flex}>
          {header}
          <NowPlaying info={info} live={live} t={t} style={styles.flex} />
        </View>
        <View style={styles.gap} />
        <View style={styles.flex}>{controls}</View>
      </ScrollView>
    );
  }
  // Scrolls only when large system text makes the column taller than the screen: the controls stay reachable.
  return (
    <ScrollView style={styles.flex} contentContainerStyle={[styles.page, styles.fill]}>
      {header}
      <NowPlaying info={info} live={live} t={t} />
      {controls}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, paddingHorizontal: space(5), paddingTop: space(3), paddingBottom: space(5) },
  page: { paddingHorizontal: space(5), paddingTop: space(3), paddingBottom: space(5) },
  landscape: { flexDirection: 'row' },
  fill: { flexGrow: 1 },
  flex: { flex: 1 },
  gap: { width: space(4), height: space(4) },
  topRow: { flexDirection: 'row', alignItems: 'center', marginBottom: space(4) },
  heading: { flex: 1, color: colors.text, fontSize: 32, fontWeight: '800', letterSpacing: -0.5, marginRight: space(3) },
  exit: { minWidth: 150 },
  back: { minWidth: 120 },
  btnShadow: { borderRadius: radius.xl, boxShadow: GLASS_SHADOW.panel || undefined },
  btn: {
    minHeight: DRIVE_SIZE.target,
    borderRadius: radius.xl,
    paddingHorizontal: space(5),
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    backgroundColor: glass.fillHi,
    borderWidth: 1.5,
    borderColor: glass.selectStroke,
    borderTopColor: glass.strokeTop,
  },
  btnTall: { minHeight: DRIVE_SIZE.bar, flexDirection: 'column', paddingVertical: space(2) },
  btnIcon: { marginRight: space(3) },
  btnIconTop: { marginBottom: space(1) },
  btnText: { color: colors.text, fontSize: 26, fontWeight: '800', letterSpacing: 0.5 },
  nowBody: { paddingVertical: space(5), paddingHorizontal: space(5) },
  nowHead: { flexDirection: 'row', alignItems: 'center', marginBottom: space(3) },
  liveDot: { width: 12, height: 12, borderRadius: 6, marginRight: space(2), borderWidth: 1, borderColor: glass.strokeTop },
  nowMood: { flex: 1, color: colors.accentLight, fontSize: 18, fontWeight: '800', letterSpacing: 0.5 },
  nowTitle: { color: colors.text, fontSize: DRIVE_SIZE.title, fontWeight: '800', lineHeight: DRIVE_SIZE.title + 6 },
  nowArtist: { color: ink.primary, fontSize: DRIVE_SIZE.artist, fontWeight: '600', marginTop: space(2) },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: space(4) },
  playWrap: { alignSelf: 'center' },
  playRing: { padding: space(2), borderRadius: PLAY / 2 + space(2) },
  playRingGlass: {
    ...StyleSheet.absoluteFillObject,
    borderRadius: PLAY / 2 + space(2),
    overflow: 'hidden',
    backgroundColor: glass.fillClear,
    borderWidth: 1,
    borderColor: glass.stroke,
    borderTopColor: glass.strokeTop,
  },
  play: {
    width: PLAY,
    height: PLAY,
    borderRadius: PLAY / 2,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.22)',
    borderTopColor: 'rgba(255,255,255,0.5)',
  },
  playPause: { backgroundColor: glass.tintStrong, borderWidth: 3, borderColor: colors.primary, borderTopColor: colors.accentLight },
  playText: {
    color: colors.text,
    fontSize: 22,
    fontWeight: '800',
    letterSpacing: 2,
    marginTop: space(2),
    textShadowColor: glass.textShadow,
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 4,
  },
  row: { flexDirection: 'row' },
  half: { flex: 1 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginHorizontal: -space(1.5), paddingBottom: space(4) },
  tileWrap: { width: '50%', padding: space(1.5) },
  tileShadow: { borderRadius: radius.lg },
  tile: {
    minHeight: DRIVE_SIZE.bar,
    borderRadius: radius.lg,
    padding: space(4),
    justifyContent: 'center',
    overflow: 'hidden',
    borderWidth: 1.5,
    borderColor: glass.stroke,
    borderTopColor: glass.strokeTop,
    borderBottomColor: glass.strokeBottom,
  },
  tileOn: { borderColor: glass.selectStroke, borderTopColor: 'rgba(255,255,255,0.5)' },
  tileIdle: { backgroundColor: glass.fillHi },
  tileText: { color: colors.text, fontSize: DRIVE_SIZE.tile, fontWeight: '800' },
});
