// "A newer SONARA Remote is out" card. useAppUpdate() checks the GitHub latest release on start and when the app
// comes back to the front, at most once a day (src/update.js holds the rules, storage.js the state).
// With the in-app updater (modules/sonara-update, Android): on Wi-Fi the new APK downloads by itself and is checked
// against the release's SHA-256; it installs when the app goes to the background (unless the phone is playing a set)
// or at once with "Install now". Android asks once to allow installs from SONARA; from Android 12 on, later updates
// need no prompt. Without the module (an older APK, iOS) the card opens the APK link and Android takes over.
// "Later" hides the card for that version. Check failures are silent. Render <UpdateBanner> from the one place that
// owns the hook (App.js Root).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Linking, StyleSheet, Text, View } from 'react-native';
import appJson from '../../app.json';
import { colors, ink, radius, space } from '../theme';
import { GlassButton, GlassSurface } from './Glass';
import { GhostButton } from './ui';
import { useT } from '../i18n/react';
import { loadUpdateState, saveUpdateState } from '../storage';
import {
  APK_URL,
  apkUrlFor,
  dismissUpdate,
  fetchSha256,
  nextUpdateStep,
  normalizeUpdateState,
  runUpdateCheck,
  shouldShowUpdate,
} from '../update';
import * as Updater from '../../modules/sonara-update';

/** The version this app was built as (stamped into app.json from the release tag). */
export const APP_VERSION = (appJson && appJson.expo && appJson.expo.version) || '0.0.0';

/**
 * -> { version: string|null, phase, native, download(), install(), later() }; version is null when there is nothing
 * to show. busy: the phone is playing a set itself, so the update must not install (and restart the app) by itself.
 */
export function useAppUpdate({ busy = false } = {}) {
  const [state, setStateRaw] = useState(null);
  const current = useRef(null);
  const checking = useRef(false);
  const setState = useCallback((next) => {
    current.current = next;
    setStateRaw(next);
  }, []);

  const check = useCallback(async () => {
    if (checking.current) return;
    checking.current = true;
    try {
      const stored = normalizeUpdateState(await loadUpdateState());
      setState(stored);
      const { state: next, changed } = await runUpdateCheck({ state: stored, fetch: globalThis.fetch });
      if (changed) {
        // "Later" may have been tapped while the request was out: keep that.
        const cur = current.current;
        const merged = { ...next, dismissed: (cur && cur.dismissed) || next.dismissed };
        setState(merged);
        await saveUpdateState(merged);
      }
    } catch {
      /* silent: try again on the next start */
    } finally {
      checking.current = false;
    }
  }, [setState]);

  useEffect(() => {
    check();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') check();
    });
    return () => sub.remove();
  }, [check]);

  const version = state && shouldShowUpdate({ current: APP_VERSION, latest: state.latest, dismissed: state.dismissed }) ? state.latest : null;

  // ---- in-app download and install ----
  const native = Updater.isAvailable();
  const [phase, setPhaseRaw] = useState('idle'); // 'idle' | 'downloading' | 'ready' | 'installing' | 'failed'
  const phaseRef = useRef('idle');
  const setPhase = useCallback((p) => {
    phaseRef.current = p;
    setPhaseRaw(p);
  }, []);
  const file = useRef(null); // { version, path } of the checked APK
  const wantInstall = useRef(false); // "Install now" sent the user to Android's settings; install on return
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const versionRef = useRef(version);
  versionRef.current = version;

  // A new version replaces an older download; nothing to offer any more clears the cache (the update went in).
  // Only once the stored state has loaded: before that version is null too, and the kept APK must survive a restart.
  const loaded = state !== null;
  useEffect(() => {
    if (!native || !loaded) return;
    if (!version) {
      file.current = null;
      setPhase('idle');
      Updater.clear();
    } else if (file.current && file.current.version !== version) {
      file.current = null;
      setPhase('idle');
    }
  }, [native, loaded, version, setPhase]);

  const fetchApk = useCallback(async () => {
    const v = versionRef.current;
    if (!native || !v || phaseRef.current === 'downloading') return;
    setPhase('downloading');
    try {
      const sha = await fetchSha256(globalThis.fetch, v);
      if (!sha) throw new Error('no checksum');
      const path = await Updater.download(apkUrlFor(v), sha, v);
      if (versionRef.current !== v) return;
      file.current = { version: v, path };
      setPhase('ready');
    } catch {
      if (versionRef.current === v) setPhase('failed');
    }
  }, [native, setPhase]);

  const installNow = useCallback(async () => {
    const f = file.current;
    if (!native || !f || phaseRef.current === 'installing') return;
    if (!Updater.canInstall()) {
      wantInstall.current = true;
      if (!Updater.openInstallSettings()) setPhase('failed');
      return;
    }
    wantInstall.current = false;
    setPhase('installing');
    try {
      await Updater.install(f.path);
      // Android replaces the app now (or shows its own confirmation). If nothing happens, offer it again.
      setTimeout(() => {
        if (phaseRef.current === 'installing') setPhase(Updater.lastError() ? 'failed' : 'ready');
      }, 15000);
    } catch {
      setPhase('failed');
    }
  }, [native, setPhase]);

  // Automatic steps: download on Wi-Fi as soon as a version is found; install when the app goes to the background.
  const step = useCallback(
    (background) => {
      const s = nextUpdateStep({
        native,
        version: versionRef.current,
        phase: phaseRef.current,
        unmetered: Updater.isUnmetered(),
        canInstall: Updater.canInstall(),
        silent: Updater.installsSilently(),
        busy: busyRef.current,
        background,
      });
      if (s === 'download') fetchApk();
      else if (s === 'install') installNow();
    },
    [native, fetchApk, installNow]
  );

  useEffect(() => {
    step(false);
  }, [version, step]);

  useEffect(() => {
    if (!native) return undefined;
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'background') step(true);
      else if (s === 'active') {
        // Android's confirmation for an install started in the background could not open then: show it now.
        if (Updater.showPendingConfirm()) setPhase('installing');
        else if (wantInstall.current && Updater.canInstall()) installNow();
        else step(false);
      }
    });
    return () => sub.remove();
  }, [native, step, installNow, setPhase]);

  const download = useCallback(() => {
    if (native) fetchApk();
    else Linking.openURL(APK_URL).catch(() => {});
  }, [native, fetchApk]);

  const later = useCallback(() => {
    const cur = current.current;
    if (!cur || !cur.latest) return;
    const next = dismissUpdate(cur, cur.latest);
    setState(next);
    saveUpdateState(next);
  }, [setState]);

  return { version, phase, native, download, install: installNow, later };
}

export function UpdateBanner({ update, style }) {
  const t = useT();
  if (!update || !update.version) return null;
  const { version } = update;
  const phase = update.native ? update.phase : 'idle';
  const title =
    phase === 'downloading'
      ? t('update.downloading', { version })
      : phase === 'ready'
        ? t('update.ready', { version })
        : phase === 'installing'
          ? t('update.installing', { version })
          : t('update.available', { version });
  const note =
    phase === 'ready'
      ? t('update.readyNote')
      : phase === 'failed'
        ? t('update.failed')
        : phase === 'downloading' || phase === 'installing'
          ? null
          : update.native
            ? t('update.noteInApp')
            : t('update.note');
  const ready = phase === 'ready';
  const working = phase === 'downloading' || phase === 'installing';
  return (
    <GlassSurface variant="regular" rounded={radius.lg} style={[styles.wrap, style]} contentStyle={styles.body}>
      <View style={styles.head} accessibilityRole="summary" accessibilityLiveRegion="polite">
        <View style={styles.dot} />
        <Text style={styles.title}>{title}</Text>
      </View>
      {note ? <Text style={styles.note}>{note}</Text> : null}
      <View style={styles.actions}>
        <GhostButton title={t('update.later')} onPress={update.later} style={styles.later} />
        <GlassButton
          variant="primary"
          busy={working}
          disabled={working}
          title={ready ? t('update.install') : phase === 'failed' ? t('update.retry') : t('update.download')}
          accessibilityLabel={ready ? t('update.installA11y', { version }) : t('update.downloadA11y', { version })}
          onPress={ready ? update.install : update.download}
          style={styles.download}
        />
      </View>
    </GlassSurface>
  );
}

const styles = StyleSheet.create({
  wrap: { marginBottom: space(4) },
  body: { paddingVertical: space(3), paddingHorizontal: space(4) },
  head: { flexDirection: 'row', alignItems: 'center' },
  dot: { width: 8, height: 8, borderRadius: 4, marginRight: space(3), backgroundColor: colors.primary },
  title: { color: colors.text, fontSize: 15, fontWeight: '700', flex: 1, lineHeight: 20 },
  note: { color: ink.secondary, fontSize: 13, lineHeight: 18, marginTop: space(1), marginLeft: space(5) },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', marginTop: space(3) },
  later: { marginRight: space(2) },
  download: { minWidth: 120 },
});
