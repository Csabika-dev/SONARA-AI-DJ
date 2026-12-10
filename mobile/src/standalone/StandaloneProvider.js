// "On this phone": SONARA runs on the phone itself. The desktop mixer runs in a WebView (the engine page,
// mobile/assets/standalone), this provider is its server (music folder, analyses, taste, YouTube search, on-device
// AI) and the remote screens talk to it through the local hub exactly as they talk to a computer.
//
// It provides the same context value as RemoteProvider (src/remote.js), so PlayScreen, MoodScreen, SoundScreen and
// the controls work unchanged, plus a StandaloneContext for the Library and AI screens.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, Linking, StyleSheet, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { WebView } from 'react-native-webview';
import ENGINE_HTML from '../../assets/standalone/engineHtml.js';
import { RemoteContext } from '../remote';
import { createRemoteClient, isLongCommand } from '../client';
import { t } from '../i18n/index.js';
import { hostText } from '../i18n/host.js';
import { loadPhoneSource, savePhoneSource } from '../storage';
import { createLocalHub, LOCAL_HOST, LOCAL_TOKEN } from './localHub.js';
import { createEngineLink } from './engineLink.js';
import { createStandaloneCore } from './core.js';
import { createYouTubeSearch } from './youtubeSearch.js';
import { cacheDirUri, cacheFiles, createPhoneStore, phoneFs, pickMusicFolder } from './phoneFiles.js';
import { createLocalPlanner } from '../ai/localPlanner.js';
import { engineBaseUrl, engineDocument, engineNavigation, isEngineMessage } from './engineDocument.js';
import { createPhoneCast } from './phoneCast.js';
import * as SonaraCast from '../../modules/sonara-cast';

const StandaloneContext = createContext(null);

export function useStandalone() {
  return useContext(StandaloneContext);
}

const noFetch = () => Promise.reject(new Error('no computer in this mode'));

export function StandaloneProvider({ onLeave, children }) {
  const refs = useRef(null);
  if (!refs.current) {
    const hub = createLocalHub();
    const client = createRemoteClient({ WebSocket: hub.WebSocket, fetch: noFetch, idleProbeMs: 0 });
    const planner = createLocalPlanner({ storage: AsyncStorage });
    const core = createStandaloneCore({
      store: createPhoneStore(),
      fs: phoneFs,
      cache: { dir: `${cacheDirUri()}sonara-tracks/`, files: cacheFiles },
      youtube: createYouTubeSearch(),
      planner: () => planner,
    });
    refs.current = { hub, client, planner, core, link: null, web: null };
  }
  const { hub, client, planner, core } = refs.current;
  const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const library = useSyncExternalStore(core.subscribe, core.state);

  const [ready, setReady] = useState(false);
  const [source, setSourceState] = useState(null); // 'local' | 'youtube' once loaded
  const [engineKey, setEngineKey] = useState(0);
  const [analysis, setAnalysis] = useState(null); // whole-library analysis progress from the page
  const [toast, setToast] = useState(null);
  const toastTimer = useRef(null);

  const notify = useCallback((text, tone = 'error') => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ id: Date.now(), text: hostText(text), tone });
    toastTimer.current = setTimeout(() => setToast(null), 2800);
  }, []);

  if (!refs.current.link) {
    refs.current.link = createEngineLink({
      hub,
      handlers: core.handlers,
      inject: (code) => refs.current.web?.injectJavaScript(code),
      onEvent: (type, payload) => {
        if (type === 'ready') client.retryNow();
        else if (type === 'library') setAnalysis(payload);
        else if (type === 'castChunk') refs.current.cast?.onChunk(payload);
        else if (type === 'castEnded') refs.current.cast?.onPageEnded(payload?.reason || 'error');
        else if (type === 'log' && payload?.level === 'error') console.warn(`[sonara engine] ${payload.message}`);
      },
    });
  }
  const link = refs.current.link;
  if (!refs.current.cast) {
    refs.current.cast = createPhoneCast({
      native: SonaraCast,
      link,
      getSubtitle: () => client.getSnapshot()?.state?.mood?.label || '',
    });
  }
  const cast = refs.current.cast;
  useEffect(() => {
    const subs = [
      SonaraCast.addListener('onCastState', (e) => cast.onNativeState(e)),
      SonaraCast.addListener('onDevices', (e) => cast.onDevices(e)),
    ];
    return () => {
      subs.forEach((s) => s.remove());
      cast.stop();
    };
  }, [cast]);

  useEffect(() => {
    let alive = true;
    Promise.all([core.init().catch(() => {}), loadPhoneSource()]).then(([, src]) => {
      if (!alive) return;
      setSourceState(src);
      client.connect(LOCAL_HOST, LOCAL_TOKEN);
      setReady(true);
    });
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'background') core.flush().catch(() => {});
    });
    return () => {
      alive = false;
      sub.remove();
      client.disconnect();
      link.reset('SONARA left this mode');
      core.flush().catch(() => {});
      planner.release();
    };
  }, [client, core, link, planner]);

  const reloadEngine = useCallback(() => {
    cast.onPageEnded('reload');
    link.reset();
    setEngineKey((k) => k + 1);
  }, [link, cast]);

  const running = !!snapshot.state?.running;
  useEffect(() => {
    cast.setRunning(running);
  }, [cast, running]);
  const setSource = useCallback(
    async (next) => {
      const value = next === 'youtube' ? 'youtube' : 'local';
      if (value === source) return true;
      if (running) {
        notify(t('phone.stopToSwitch'));
        return false;
      }
      await savePhoneSource(value);
      setSourceState(value);
      reloadEngine();
      return true;
    },
    [source, running, notify, reloadEngine]
  );

  const pickFolder = useCallback(async () => {
    try {
      const picked = await pickMusicFolder();
      if (!picked) return false;
      await core.setFolder(picked);
      return true;
    } catch {
      notify(t('library.pickFailed'));
      return false;
    }
  }, [core, notify]);

  const analyseLibrary = useCallback(
    async (run) => {
      try {
        setAnalysis(await link.request('library.analyse', { run: !!run }, { timeoutMs: 30_000 }));
      } catch {
        notify(t('library.analyseFailed'));
      }
    },
    [link, notify]
  );

  const command = useCallback(
    (cmd, args) =>
      client.send(cmd, args).catch((err) => {
        const stillWorking = err && err.kind === 'timeout' && isLongCommand(cmd);
        notify(err && err.message ? err.message : t('common.error'), stillWorking ? 'info' : 'error');
        throw err;
      }),
    [client, notify]
  );

  const remoteValue = useMemo(
    () => ({
      client,
      snapshot,
      ready,
      pairing: { host: null, token: LOCAL_TOKEN, local: true },
      pairAndConnect: async () => {
        throw new Error('not in this mode');
      },
      pairFromLink: async () => ({ action: 'ignore' }),
      linkPair: null,
      clearLinkPair: () => {},
      forget: onLeave,
      command,
      notify,
      toast,
    }),
    [client, snapshot, ready, command, notify, toast, onLeave]
  );

  const standaloneValue = useMemo(
    () => ({ core, library, source, setSource, running, pickFolder, analyseLibrary, analysis, planner, reloadEngine, cast, leave: onLeave }),
    [core, library, source, setSource, running, pickFolder, analyseLibrary, analysis, planner, reloadEngine, cast, onLeave]
  );

  const youtube = source === 'youtube';
  const baseUrl = source ? engineBaseUrl(source, cacheDirUri()) : null;
  const onNavigate = (req) => {
    const verdict = engineNavigation(req, baseUrl);
    if (verdict === 'external') Linking.openURL(req.url).catch(() => {});
    return verdict === 'allow';
  };
  return (
    <RemoteContext.Provider value={remoteValue}>
      <StandaloneContext.Provider value={standaloneValue}>
        {children}
        {source ? (
          // The YouTube players must stay visible (YouTube's rule for embedded players): a small strip above the
          // tab bar. Your own music plays without any visible page.
          <View pointerEvents={youtube ? 'auto' : 'none'} style={youtube ? styles.ytStrip : styles.hidden}>
            <WebView
              key={`${source}-${engineKey}`}
              ref={(r) => {
                refs.current.web = r;
              }}
              source={{ html: engineDocument(ENGINE_HTML, { source }), baseUrl }}
              // Every navigation goes through onNavigate (engineNavigation): the whitelist stays open so the YouTube
              // frames load, and all other top-frame loads open in the browser or are refused.
              originWhitelist={['*']}
              onShouldStartLoadWithRequest={onNavigate}
              javaScriptEnabled
              domStorageEnabled
              allowFileAccess={!youtube}
              allowFileAccessFromFileURLs={!youtube}
              allowUniversalAccessFromFileURLs={!youtube}
              mediaPlaybackRequiresUserAction={false}
              allowsInlineMediaPlayback
              setSupportMultipleWindows={false}
              onMessage={(e) => {
                if (isEngineMessage(e.nativeEvent.url, baseUrl)) link.receive(e.nativeEvent.data);
              }}
              onContentProcessDidTerminate={reloadEngine}
              onRenderProcessGone={reloadEngine}
              style={styles.web}
            />
          </View>
        ) : null}
      </StandaloneContext.Provider>
    </RemoteContext.Provider>
  );
}

const styles = StyleSheet.create({
  hidden: { position: 'absolute', width: 1, height: 1, left: 0, bottom: 0, opacity: 0 },
  // Both decks side by side (a crossfade plays them together), about 16:9 each on a typical phone.
  ytStrip: {
    position: 'absolute',
    left: 16,
    right: 16,
    bottom: 112,
    height: 104,
    borderRadius: 12,
    overflow: 'hidden',
    backgroundColor: '#000',
  },
  web: { flex: 1, backgroundColor: 'transparent' },
});
