import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Animated, Easing, Keyboard, StyleSheet, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { RemoteProvider, useRemote } from './src/remote';
import { TOO_MANY_REMOTES_CLOSE_CODE } from './src/client';
import { ConnectScreen } from './src/screens/ConnectScreen';
import { PlayScreen } from './src/screens/PlayScreen';
import { MoodScreen } from './src/screens/MoodScreen';
import { SoundScreen } from './src/screens/SoundScreen';
import { LibraryScreen } from './src/screens/LibraryScreen';
import { AiSetupScreen } from './src/screens/AiSetupScreen';
import { DriveScreen } from './src/screens/DriveScreen';
import { StandaloneProvider } from './src/standalone/StandaloneProvider';
import { loadLaunchGuard, loadMode, saveLaunchGuard, saveMode } from './src/storage';
import { decideStartMode, STABLE_MS } from './src/launchGuard';
import { installCrashRecorder, setPhoneGuard } from './src/crashRecorder';
import { Header } from './src/components/Header';
import { Toast } from './src/components/Toast';
import { Banner } from './src/components/ui';
import { UpdateBanner, useAppUpdate } from './src/components/UpdateBanner';
import { GlassButton, GlassSurface, PressableScale } from './src/components/Glass';
import { GlassPrefsProvider } from './src/components/GlassPrefs';
import { ChromeContext } from './src/components/Chrome';
import { AiGlyph, LibraryGlyph, MoodGlyph, PlayGlyph, SoundGlyph } from './src/components/Glyphs';
import { LiquidBackdrop, useReduceMotion } from './src/components/LiquidBackdrop';
import { MediaBridge } from './src/media';
import { CarBridge } from './src/car';
import { aurora, chrome, colors, glass, ink, motion, radius, space } from './src/theme';
import { scrollCompact } from './src/glass';
import { clamp01 } from './src/volume';
import { initLocale, useT } from './src/i18n/react';

const REMOTE_TABS = ['play', 'mood', 'sound'];
// "On this phone": the same screens plus the music library and the on-device AI.
const PHONE_TABS = ['play', 'mood', 'library', 'sound', 'ai'];
const TAB_GLYPHS = { play: PlayGlyph, mood: MoodGlyph, sound: SoundGlyph, library: LibraryGlyph, ai: AiGlyph };

/**
 * Tiny store for the bar's compact flag. The screens' scroll handler writes it and only the tab bar listens, so
 * shrinking or growing the bar never re-renders the screen underneath.
 */
function createCompactStore() {
  let value = false;
  const listeners = new Set();
  return {
    get: () => value,
    set(next) {
      if (next === value) return;
      value = next;
      listeners.forEach((fn) => fn(value));
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

function useCompact(store) {
  const [compact, setCompact] = useState(store.get());
  useEffect(() => {
    setCompact(store.get());
    return store.subscribe(setCompact);
  }, [store]);
  return compact;
}

/** True while the on-screen keyboard is up. */
function useKeyboardOpen() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', () => setOpen(true));
    const hide = Keyboard.addListener('keyboardDidHide', () => setOpen(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return open;
}

/**
 * Floating capsule tab bar (iOS 26 style). It hovers over the screens with a purple halo; a violet lens springs
 * under the active tab and stretches in the direction of travel, like a drop of liquid. While you scroll down the
 * bar shrinks and hides the labels; scrolling up brings them back.
 */
function TabBar({ tabs, tab, onChange, compactStore }) {
  const t = useT();
  const reduceMotion = useReduceMotion();
  const compact = useCompact(compactStore);
  const [rowWidth, setRowWidth] = useState(0);
  const index = tabs.indexOf(tab);
  const pos = useRef(new Animated.Value(index)).current;
  const stretch = useRef(new Animated.Value(0)).current;
  // +1 moving right, -1 moving left: the lens grows on its leading side only.
  const dir = useRef(new Animated.Value(0)).current;
  const lastIndex = useRef(index);
  const shrink = useRef(new Animated.Value(compact ? 1 : 0)).current;
  const tabWidth = rowWidth / tabs.length;

  useEffect(() => {
    dir.setValue(Math.sign(index - lastIndex.current));
    lastIndex.current = index;
    if (reduceMotion) {
      pos.setValue(index);
      stretch.setValue(0);
      return;
    }
    Animated.parallel([
      Animated.spring(pos, { toValue: index, useNativeDriver: true, ...motion.morph }),
      Animated.sequence([
        Animated.timing(stretch, { toValue: 1, duration: 110, easing: Easing.out(Easing.quad), useNativeDriver: true }),
        Animated.spring(stretch, { toValue: 0, useNativeDriver: true, ...motion.release }),
      ]),
    ]).start();
  }, [index, pos, stretch, dir, reduceMotion]);

  useEffect(() => {
    if (reduceMotion) shrink.setValue(compact ? 1 : 0);
    else Animated.spring(shrink, { toValue: compact ? 1 : 0, useNativeDriver: true, ...motion.morph }).start();
  }, [compact, shrink, reduceMotion]);

  const anim = useMemo(
    () => ({
      // Slide, plus half the stretch towards the direction of travel so the trailing edge stays put.
      translateX: Animated.add(
        pos.interpolate({ inputRange: [0, tabs.length - 1], outputRange: [0, tabWidth * (tabs.length - 1)] }),
        Animated.multiply(Animated.multiply(stretch, dir), (tabWidth * motion.stretch) / 2)
      ),
      lensX: stretch.interpolate({ inputRange: [0, 1], outputRange: [1, 1 + motion.stretch] }),
      lensY: stretch.interpolate({ inputRange: [0, 1], outputRange: [1, 0.9] }),
      barScale: shrink.interpolate({ inputRange: [0, 1], outputRange: [1, chrome.tabBarCompact] }),
      barY: shrink.interpolate({ inputRange: [0, 1], outputRange: [0, 6] }),
      labels: shrink.interpolate({ inputRange: [0, 0.6], outputRange: [1, 0], extrapolate: 'clamp' }),
      iconY: shrink.interpolate({ inputRange: [0, 1], outputRange: [0, 8] }),
    }),
    [pos, stretch, dir, shrink, tabWidth, tabs.length]
  );

  return (
    <Animated.View style={[styles.tabBarWrap, { transform: [{ translateY: anim.barY }, { scale: anim.barScale }] }]}>
      <GlassSurface variant="thick" rounded={radius.pill} shadow="float" contentStyle={styles.tabBarContent}>
        <View
          style={styles.tabRow}
          accessibilityRole="tablist"
          accessibilityLabel={t('glass.tabsA11y')}
          onLayout={(e) => setRowWidth(e.nativeEvent.layout.width)}
        >
          {rowWidth > 0 ? (
            <Animated.View
              pointerEvents="none"
              style={[
                styles.tabLens,
                { width: tabWidth, transform: [{ translateX: anim.translateX }, { scaleX: anim.lensX }, { scaleY: anim.lensY }] },
              ]}
            >
              <View style={styles.tabLensShine} />
            </Animated.View>
          ) : null}
          {tabs.map((id) => {
            const active = id === tab;
            const Glyph = TAB_GLYPHS[id];
            const tint = active ? colors.text : ink.secondary;
            return (
              <PressableScale
                key={id}
                onPress={() => onChange(id)}
                style={styles.tab}
                contentStyle={styles.tabBody}
                accessibilityRole="tab"
                accessibilityLabel={t(`tab.${id}`)}
                accessibilityState={{ selected: active }}
              >
                <Animated.View style={{ transform: [{ translateY: anim.iconY }] }}>
                  <Glyph size={20} color={tint} />
                </Animated.View>
                <Animated.Text style={[styles.tabText, active && styles.tabTextActive, { opacity: anim.labels }]} numberOfLines={1}>
                  {t(`tab.${id}`)}
                </Animated.Text>
              </PressableScale>
            );
          })}
        </View>
      </GlassSurface>
    </Animated.View>
  );
}

/** The aurora behind everything; it swells a little with the computer's volume. */
function Backdrop() {
  const { snapshot } = useRemote();
  const volume = clamp01(snapshot.state?.volume ?? 0);
  const level = useRef(new Animated.Value(volume)).current;
  const reduceMotion = useReduceMotion();
  useEffect(() => {
    if (reduceMotion) {
      level.setValue(volume);
      return;
    }
    Animated.timing(level, {
      toValue: volume,
      duration: 600,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [volume, level, reduceMotion]);
  return <LiquidBackdrop level={level} />;
}

// Lets the remote screens switch to "On this phone" without the pairing screen (which a paired app never shows).
const ModeContext = createContext(null);

function ConnectionBanners() {
  const { snapshot, pairing } = useRemote();
  const t = useT();
  const chooseMode = useContext(ModeContext);
  // "On this phone": there is no computer. The local hub refuses the link until the engine page is ready.
  if (pairing && pairing.local) {
    const starting = snapshot.status === 'connecting' || snapshot.status === 'reconnecting';
    return starting ? <Banner text={t('phone.engineStarting')} /> : null;
  }
  if (snapshot.status === 'connected' && snapshot.hostConnected === false) {
    return (
      <Banner text={t('banner.hostClosed')} />
    );
  }
  if (snapshot.status === 'reconnecting' && snapshot.lastCloseCode === TOO_MANY_REMOTES_CLOSE_CODE) {
    return <Banner text={t('banner.tooMany')} />;
  }
  if (snapshot.status === 'reconnecting') {
    return (
      <>
        <Banner tone="error" text={t('banner.unreachable')} />
        {chooseMode ? (
          <GlassButton
            compact
            variant="secondary"
            title={t('banner.usePhone')}
            accessibilityLabel={t('mode.phoneA11y')}
            onPress={() => chooseMode('phone')}
            style={styles.usePhone}
          />
        ) : null}
      </>
    );
  }
  return null;
}

// Room the screens leave under their content for the floating bar.
const BAR_SPACE = chrome.tabBarHeight + chrome.tabBarGap + space(4);

/**
 * The bottom fade and the floating bar. Both step aside while the keyboard is up: the bar would otherwise ride up
 * over the custom-mood box and its button.
 */
function BottomChrome({ tabs, tab, onChange, compactStore }) {
  const keyboardOpen = useKeyboardOpen();
  if (keyboardOpen) return null;
  return (
    <>
      {/* Content dims as it slides under the floating bar, so the bar's labels stay readable. */}
      <LinearGradient pointerEvents="none" colors={glass.edgeFade} locations={[0, 0.6, 1]} style={styles.bottomFade} />
      <TabBar tabs={tabs} tab={tab} onChange={onChange} compactStore={compactStore} />
    </>
  );
}

function Main({ update, tabs = REMOTE_TABS }) {
  const [tab, setTab] = useState('play');
  const compactStore = useMemo(createCompactStore, []);
  const scrollState = useRef({ anchor: 0, compact: false });
  const reduceMotion = useReduceMotion();
  const fade = useRef(new Animated.Value(1)).current;
  // While the screen fades in it is drawn as one layer, so overlapping glass does not show through itself.
  const [fading, setFading] = useState(false);

  // Tab change: cross-fade in while rising 8 dp and settling from 98.5 % (native driver). The bar grows back.
  useEffect(() => {
    scrollState.current = { anchor: 0, compact: false };
    compactStore.set(false);
    if (reduceMotion) {
      fade.setValue(1);
      return;
    }
    fade.setValue(0);
    setFading(true);
    Animated.timing(fade, {
      toValue: 1,
      duration: motion.fadeMs,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start(() => setFading(false));
  }, [tab, fade, reduceMotion, compactStore]);

  const onScroll = useCallback(
    (e) => {
      const y = e.nativeEvent.contentOffset.y;
      const prev = scrollState.current;
      const next = scrollCompact(prev.anchor, y, prev.compact, chrome.scrollThreshold);
      scrollState.current = next;
      if (next.compact !== prev.compact) compactStore.set(next.compact);
    },
    [compactStore]
  );
  const toMood = useCallback(() => setTab('mood'), []);
  const toPlay = useCallback(() => setTab('play'), []);
  // Drive: the big-button screen for the car. It covers the header, the tabs and the bar until Exit.
  const [driving, setDriving] = useState(false);
  const openDrive = useCallback(() => setDriving(true), []);
  const closeDrive = useCallback(() => setDriving(false), []);

  const chromeValue = useMemo(() => ({ bottomSpace: BAR_SPACE, onScroll }), [onScroll]);
  const rise = fade.interpolate({ inputRange: [0, 1], outputRange: [8, 0] });
  const settle = fade.interpolate({ inputRange: [0, 1], outputRange: [0.985, 1] });

  return (
    <ChromeContext.Provider value={chromeValue}>
      <View style={{ flex: 1 }}>
        <MediaBridge />
        <CarBridge />
        {driving ? <DriveScreen onExit={closeDrive} /> : null}
        {driving ? null : <Header onDrive={openDrive} />}
        {driving ? null : (
          <View style={{ paddingHorizontal: space(5) }}>
            <ConnectionBanners />
            <UpdateBanner update={update} />
          </View>
        )}
        <View style={driving ? styles.hidden : { flex: 1 }}>
          <Animated.View
            needsOffscreenAlphaCompositing={fading}
            renderToHardwareTextureAndroid={fading}
            style={{ flex: 1, opacity: fade, transform: [{ translateY: rise }, { scale: settle }] }}
          >
            {tab === 'play' ? <PlayScreen onPickMood={toMood} /> : null}
            {tab === 'mood' ? <MoodScreen onDone={toPlay} /> : null}
            {tab === 'sound' ? <SoundScreen /> : null}
            {tab === 'library' ? <LibraryScreen /> : null}
            {tab === 'ai' ? <AiSetupScreen /> : null}
          </Animated.View>
          {/* Scroll-edge effect: content fades out under the header instead of being cut off. */}
          <LinearGradient pointerEvents="none" colors={glass.edgeFadeTop} style={styles.topFade} />
        </View>
        {driving ? null : <BottomChrome tabs={tabs} tab={tab} onChange={setTab} compactStore={compactStore} />}
      </View>
    </ChromeContext.Provider>
  );
}

function Root({ mode, onChooseMode, fallback, onDismissFallback }) {
  const { ready, pairing, snapshot } = useRemote();
  const [langReady, setLangReady] = useState(false);
  // GitHub release check, at most once a day; the update never installs by itself while this phone plays a set.
  const playingHere = mode === 'phone' && !!snapshot.state?.running && !snapshot.state?.paused;
  const update = useAppUpdate({ busy: playingHere });
  const t = useT(); // re-render the whole tree when the language changes
  useEffect(() => {
    let alive = true;
    initLocale().finally(() => {
      if (alive) setLangReady(true);
    });
    return () => {
      alive = false;
    };
  }, []);
  if (!ready || !langReady) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={colors.primary} />
      </View>
    );
  }
  if (mode === 'phone') {
    return (
      <View style={{ flex: 1 }}>
        <Main update={update} tabs={PHONE_TABS} />
        <Toast bottom={BAR_SPACE} />
      </View>
    );
  }
  const paired = !!(pairing && pairing.token) && snapshot.status !== 'unauthorized';
  return (
    <ModeContext.Provider value={onChooseMode}>
      <View style={{ flex: 1 }}>
        {fallback ? (
          <View style={styles.fallback}>
            <Banner
              tone="error"
              text={t('banner.phoneCrashed') + (fallback.error ? `\n${fallback.error}` : '')}
              action={<GlassButton compact variant="secondary" title={t('banner.ok')} onPress={onDismissFallback} />}
            />
          </View>
        ) : null}
        {paired ? (
          <Main update={update} />
        ) : (
          <>
            {update.version ? (
              <View style={styles.connectUpdate}>
                <UpdateBanner update={update} style={styles.connectUpdateCard} />
              </View>
            ) : null}
            <ConnectScreen onChoosePhone={() => onChooseMode('phone')} />
          </>
        )}
        <Toast bottom={paired ? BAR_SPACE : 24} />
      </View>
    </ModeContext.Provider>
  );
}

/** The glass page every mode shares: aurora backdrop, safe area, the screens. */
function Shell({ mode, onChooseMode, fallback, onDismissFallback }) {
  return (
    <GlassPrefsProvider>
      <View style={styles.root}>
        <StatusBar style="light" />
        <Backdrop />
        <SafeAreaView style={styles.safe} edges={['top', 'bottom', 'left', 'right']}>
          <Root mode={mode} onChooseMode={onChooseMode} fallback={fallback} onDismissFallback={onDismissFallback} />
        </SafeAreaView>
      </View>
    </GlassPrefsProvider>
  );
}

/**
 * Two modes: "Remote for my computer" (RemoteProvider: a WebSocket to SONARA on a computer, unchanged) and
 * "On this phone" (StandaloneProvider: SONARA's mixer runs on the phone). The choice is remembered.
 */
installCrashRecorder();

export default function App() {
  const [mode, setMode] = useState(null); // null while loading, then 'remote' | 'phone'
  const [fallback, setFallback] = useState(null); // { error } when phone mode closed the app last time
  useEffect(() => {
    let alive = true;
    Promise.all([loadMode(), loadLaunchGuard()]).then(async ([stored, guard]) => {
      const start = decideStartMode(stored, guard);
      // Stored before phone mode renders: if it closes the app now, the next launch knows.
      await saveLaunchGuard(start.guard);
      if (start.fellBack) await saveMode('remote');
      setPhoneGuard(start.mode === 'phone' ? start.guard : null);
      if (!alive) return;
      if (start.fellBack) setFallback({ error: start.error });
      setMode(start.mode);
    });
    return () => {
      alive = false;
    };
  }, []);
  // Phone mode that keeps running for a while started fine.
  useEffect(() => {
    if (mode !== 'phone') return undefined;
    const timer = setTimeout(() => {
      const ok = { pending: 0, error: null };
      setPhoneGuard(ok);
      saveLaunchGuard(ok);
    }, STABLE_MS);
    return () => clearTimeout(timer);
  }, [mode]);
  const choose = useCallback((next) => {
    const guard = next === 'phone' ? { pending: 1, error: null } : { pending: 0, error: null };
    setPhoneGuard(next === 'phone' ? guard : null);
    saveLaunchGuard(guard);
    if (next === 'phone') setFallback(null);
    setMode(next);
    saveMode(next);
  }, []);
  const dismissFallback = useCallback(() => setFallback(null), []);
  const leavePhone = useCallback(() => choose('remote'), [choose]);
  if (!mode) return <View style={styles.root} />;
  return (
    <SafeAreaProvider>
      {mode === 'phone' ? (
        <StandaloneProvider onLeave={leavePhone}>
          <Shell mode="phone" onChooseMode={choose} />
        </StandaloneProvider>
      ) : (
        <RemoteProvider>
          <Shell mode="remote" onChooseMode={choose} fallback={fallback} onDismissFallback={dismissFallback} />
        </RemoteProvider>
      )}
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  fallback: { paddingHorizontal: space(4), paddingTop: space(2) },
  usePhone: { alignSelf: 'flex-start', marginTop: -space(1), marginBottom: space(3) },
  root: { flex: 1, backgroundColor: aurora.base },
  safe: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  hidden: { display: 'none' },
  connectUpdate: { paddingHorizontal: space(5), paddingTop: space(3) },
  connectUpdateCard: { marginBottom: 0 },
  topFade: { position: 'absolute', left: 0, right: 0, top: 0, height: space(5) },
  bottomFade: { position: 'absolute', left: 0, right: 0, bottom: 0, height: chrome.tabBarHeight + chrome.tabBarGap + space(10) },
  tabBarWrap: { position: 'absolute', left: space(5), right: space(5), bottom: chrome.tabBarGap },
  tabBarContent: { padding: 6 },
  tabRow: { flexDirection: 'row' },
  tabLens: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    borderRadius: radius.pill,
    backgroundColor: glass.selectFill,
    borderWidth: 1,
    borderColor: glass.selectStroke,
    borderTopColor: colors.accentLight,
    overflow: 'hidden',
  },
  tabLensShine: {
    position: 'absolute',
    top: 0,
    left: '20%',
    right: '20%',
    height: 1,
    backgroundColor: glass.strokeTop,
  },
  tab: { flex: 1 },
  // Bar height = this + the 6 dp padding on both sides + the 1 dp border on both sides.
  tabBody: { alignItems: 'center', justifyContent: 'center', minHeight: chrome.tabBarHeight - 14, paddingVertical: 4 },
  tabText: { color: ink.secondary, fontSize: 11, fontWeight: '600', marginTop: 3, letterSpacing: 0.2 },
  tabTextActive: { color: colors.text, fontWeight: '700' },
});
