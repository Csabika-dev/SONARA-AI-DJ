import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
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
import { colors, space } from './src/theme';
import { initLocale, useT } from './src/i18n/react';

const TABS = ['play', 'mood', 'sound'];

function TabBar({ tab, onChange }) {
  const t = useT();
  return (
    <View style={styles.tabBar}>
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
            <View style={[styles.tabLine, active && styles.tabLineActive]} />
          </Pressable>
        );
      })}
    </View>
  );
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
  return (
    <View style={{ flex: 1 }}>
      <Header />
      <View style={{ paddingHorizontal: space(5) }}>
        <ConnectionBanners />
      </View>
      <View style={{ flex: 1 }}>
        {tab === 'play' ? <PlayScreen onPickMood={() => setTab('mood')} /> : null}
        {tab === 'mood' ? <MoodScreen onDone={() => setTab('play')} /> : null}
        {tab === 'sound' ? <SoundScreen /> : null}
      </View>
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
      <Toast bottom={paired ? 84 : 24} />
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <RemoteProvider>
        <SafeAreaView style={styles.root} edges={['top', 'bottom', 'left', 'right']}>
          <StatusBar style="light" />
          <Root />
        </SafeAreaView>
      </RemoteProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  tabBar: {
    flexDirection: 'row',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    backgroundColor: colors.bg,
  },
  tab: { flex: 1, alignItems: 'center', paddingTop: space(4), paddingBottom: space(3) },
  tabText: { color: colors.muted, fontSize: 15, fontWeight: '600' },
  tabTextActive: { color: colors.text },
  tabLine: { marginTop: 8, height: 3, width: 24, borderRadius: 2, backgroundColor: 'transparent' },
  tabLineActive: { backgroundColor: colors.primary },
});
