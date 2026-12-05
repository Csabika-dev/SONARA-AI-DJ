import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Animated, Easing, Pressable, StyleSheet, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { RemoteProvider, useRemote } from './src/remote';
import { TOO_MANY_REMOTES_CLOSE_CODE } from './src/client';
import { ConnectScreen } from './src/screens/ConnectScreen';
import { PlayScreen } from './src/screens/PlayScreen';
import { MoodScreen } from './src/screens/MoodScreen';
import { SoundScreen } from './src/screens/SoundScreen';
import { Header } from './src/components/Header';
import { Toast } from './src/components/Toast';
import { Banner } from './src/components/ui';
import { GlassSurface, CAPS } from './src/components/Glass';
import { LiquidBackdrop, useReduceMotion } from './src/components/LiquidBackdrop';
import { MediaBridge } from './src/media';
import { aurora, colors, glass, motion, radius, space } from './src/theme';
import { clamp01 } from './src/volume';
import { initLocale, useT } from './src/i18n/react';

const TABS = ['play', 'mood', 'sound'];

/** Floating glass pill; a violet lens slides under the active tab. */
function TabBar({ tab, onChange }) {
  const t = useT();
  const [rowWidth, setRowWidth] = useState(0);
  const index = TABS.indexOf(tab);
  const pos = useRef(new Animated.Value(index)).current;
  const tabWidth = rowWidth / TABS.length;

  useEffect(() => {
    Animated.spring(pos, { toValue: index, useNativeDriver: true, ...motion.grab }).start();
  }, [index, pos]);

  const translateX = useMemo(
    () => pos.interpolate({ inputRange: [0, TABS.length - 1], outputRange: [0, tabWidth * (TABS.length - 1)] }),
    [pos, tabWidth]
  );

  return (
    <GlassSurface variant="thick" rounded={radius.pill} style={styles.tabBar} contentStyle={styles.tabBarContent}>
      <View
        style={styles.tabRow}
        accessibilityRole="tablist"
        accessibilityLabel={t('glass.tabsA11y')}
        onLayout={(e) => setRowWidth(e.nativeEvent.layout.width)}
      >
        {rowWidth > 0 ? (
          <Animated.View
            pointerEvents="none"
            style={[styles.tabLens, { width: tabWidth, transform: [{ translateX }] }]}
          />
        ) : null}
        {TABS.map((id) => {
          const active = id === tab;
          return (
            <Pressable
              key={id}
              onPress={() => onChange(id)}
              style={styles.tab}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
            >
              <Text style={[styles.tabText, active && styles.tabTextActive]}>{t(`tab.${id}`)}</Text>
            </Pressable>
          );
        })}
      </View>
    </GlassSurface>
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

function ConnectionBanners() {
  const { snapshot } = useRemote();
  const t = useT();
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
      <Banner
        tone="error"
        text={t('banner.unreachable')}
      />
    );
  }
  return null;
}

function Main() {
  const [tab, setTab] = useState('play');
  const fade = useRef(new Animated.Value(1)).current;

  // Tab change: cross-fade in while rising 8 dp (native driver).
  useEffect(() => {
    fade.setValue(0);
    Animated.timing(fade, {
      toValue: 1,
      duration: motion.fadeMs,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [tab, fade]);

  const rise = fade.interpolate({ inputRange: [0, 1], outputRange: [8, 0] });

  return (
    <View style={{ flex: 1 }}>
      <MediaBridge />
      <Header />
      <View style={{ paddingHorizontal: space(5) }}>
        <ConnectionBanners />
      </View>
      <Animated.View style={{ flex: 1, opacity: fade, transform: [{ translateY: rise }] }}>
        {tab === 'play' ? <PlayScreen onPickMood={() => setTab('mood')} /> : null}
        {tab === 'mood' ? <MoodScreen onDone={() => setTab('play')} /> : null}
        {tab === 'sound' ? <SoundScreen /> : null}
      </Animated.View>
      <TabBar tab={tab} onChange={setTab} />
    </View>
  );
}

function Root() {
  const { ready, pairing, snapshot } = useRemote();
  const [langReady, setLangReady] = useState(false);
  useT(); // re-render the whole tree when the language changes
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
  const paired = !!(pairing && pairing.token) && snapshot.status !== 'unauthorized';
  return (
    <View style={{ flex: 1 }}>
      {paired ? <Main /> : <ConnectScreen />}
      <Toast bottom={paired ? 92 : 24} />
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <RemoteProvider>
        <View style={styles.root}>
          <StatusBar style="light" />
          <Backdrop />
          <SafeAreaView style={styles.safe} edges={['top', 'bottom', 'left', 'right']}>
            <Root />
          </SafeAreaView>
        </View>
      </RemoteProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: aurora.base },
  safe: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  tabBar: { marginHorizontal: space(5), marginTop: space(1), marginBottom: space(2) },
  tabBarContent: { padding: 6 },
  tabRow: { flexDirection: 'row' },
  tabLens: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    borderRadius: radius.pill,
    backgroundColor: glass.tintStrong,
    borderWidth: 1,
    borderColor: 'rgba(196,181,253,0.45)',
    boxShadow: CAPS.outerShadow ? [{ offsetX: 0, offsetY: 0, blurRadius: 18, color: glass.innerGlow }] : undefined,
  },
  tab: { flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 48 },
  tabText: { color: colors.muted, fontSize: 15, fontWeight: '600' },
  tabTextActive: { color: colors.text, fontWeight: '700' },
});
