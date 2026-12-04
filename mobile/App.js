import React, { useState } from 'react';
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

const TABS = [
  { id: 'play', label: 'Play' },
  { id: 'mood', label: 'Mood' },
  { id: 'sound', label: 'Sound' },
];

function TabBar({ tab, onChange }) {
  return (
    <View style={styles.tabBar}>
      {TABS.map((t) => {
        const active = t.id === tab;
        return (
          <Pressable
            key={t.id}
            onPress={() => onChange(t.id)}
            style={styles.tab}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
          >
            <Text style={[styles.tabText, active && styles.tabTextActive]}>{t.label}</Text>
            <View style={[styles.tabLine, active && styles.tabLineActive]} />
          </Pressable>
        );
      })}
    </View>
  );
}

function ConnectionBanners() {
  const { snapshot } = useRemote();
  if (snapshot.status === 'connected' && snapshot.hostConnected === false) {
    return (
      <Banner text="SONARA isn't open on your computer. Open it in the browser there and this connects by itself." />
    );
  }
  if (snapshot.status === 'reconnecting' && snapshot.lastCloseCode === TOO_MANY_REMOTES_CLOSE_CODE) {
    return <Banner text="Too many phones are connected to SONARA. Close it on another device; this connects by itself." />;
  }
  if (snapshot.status === 'reconnecting') {
    return (
      <Banner
        tone="error"
        text="Can't reach your computer. Check that it's on, SONARA is running, and you're on the same Wi-Fi."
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
  if (!ready) {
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
