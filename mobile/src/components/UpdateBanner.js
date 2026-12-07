// "A newer SONARA Remote is out" card. useAppUpdate() checks the GitHub latest release on start and when the app
// comes back to the front, at most once a day (src/update.js holds the rules, storage.js the state). The card
// offers the APK (Android shows its own download and install prompt) or "Later", which hides it for that version.
// Failures are silent. Render <UpdateBanner> from the one place that owns the hook (App.js Root).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Linking, StyleSheet, Text, View } from 'react-native';
import appJson from '../../app.json';
import { colors, ink, radius, space } from '../theme';
import { GlassButton, GlassSurface } from './Glass';
import { GhostButton } from './ui';
import { useT } from '../i18n/react';
import { loadUpdateState, saveUpdateState } from '../storage';
import { APK_URL, dismissUpdate, normalizeUpdateState, runUpdateCheck, shouldShowUpdate } from '../update';

/** The version this app was built as (stamped into app.json from the release tag). */
export const APP_VERSION = (appJson && appJson.expo && appJson.expo.version) || '0.0.0';

/** -> { version: string|null, download(), later() }; version is null when there is nothing to show. */
export function useAppUpdate() {
  const [state, setStateRaw] = useState(null);
  const current = useRef(null);
  const busy = useRef(false);
  const setState = useCallback((next) => {
    current.current = next;
    setStateRaw(next);
  }, []);

  const check = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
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
      busy.current = false;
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

  const download = useCallback(() => {
    Linking.openURL(APK_URL).catch(() => {});
  }, []);

  const later = useCallback(() => {
    const cur = current.current;
    if (!cur || !cur.latest) return;
    const next = dismissUpdate(cur, cur.latest);
    setState(next);
    saveUpdateState(next);
  }, [setState]);

  return { version, download, later };
}

export function UpdateBanner({ update, style }) {
  const t = useT();
  if (!update || !update.version) return null;
  const { version } = update;
  return (
    <GlassSurface variant="regular" rounded={radius.lg} style={[styles.wrap, style]} contentStyle={styles.body}>
      <View style={styles.head} accessibilityRole="summary" accessibilityLiveRegion="polite">
        <View style={styles.dot} />
        <Text style={styles.title}>{t('update.available', { version })}</Text>
      </View>
      <Text style={styles.note}>{t('update.note')}</Text>
      <View style={styles.actions}>
        <GhostButton title={t('update.later')} onPress={update.later} style={styles.later} />
        <GlassButton
          variant="primary"
          title={t('update.download')}
          accessibilityLabel={t('update.downloadA11y', { version })}
          onPress={update.download}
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
