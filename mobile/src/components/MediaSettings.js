// Phone controls block for the Sound screen's settings card: hardware volume keys, lock/back screen controls
// and the experimental rear-screen remote. Built only from ui.js parts so it follows the app's look.
import React, { useEffect, useState } from 'react';
import { AppState, Platform, View } from 'react-native';
import * as Media from '../../modules/sonara-media';
import { useT } from '../i18n/react';
import { useMediaSettings } from '../media';
import { useRemote } from '../remote';
import { GhostButton, Note, SectionLabel, ToggleRow } from './ui';

function useRearDisplay(enabled) {
  const [rear, setRear] = useState(() => (enabled ? Media.getRearDisplay() : null));
  useEffect(() => {
    if (!enabled) return undefined;
    // Displays can appear later (the rear screen wakes up): check again whenever the app comes back.
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') setRear(Media.getRearDisplay());
    });
    return () => sub.remove();
  }, [enabled]);
  return rear;
}

export function MediaSettings() {
  const t = useT();
  const { notify, pairing } = useRemote();
  // "On this phone" the keys always set the phone's own volume (MediaBridge), so the switch is not shown there.
  const phoneMode = !!(pairing && pairing.local);
  const { settings, setSetting, ready } = useMediaSettings();
  const available = Platform.OS === 'android' && Media.isAvailable();
  const rear = useRearDisplay(available);
  const [opening, setOpening] = useState(false);

  if (!available) {
    return (
      <View>
        <SectionLabel>{t('media.section')}</SectionLabel>
        <Note>{t('media.unavailable')}</Note>
      </View>
    );
  }

  const onShowRear = async () => {
    setOpening(true);
    const ok = await Media.showOnRearScreen();
    setOpening(false);
    if (!ok) notify(t('media.rearFailed'), 'error');
  };

  return (
    <View>
      <SectionLabel>{t('media.section')}</SectionLabel>
      {phoneMode ? null : (
        <ToggleRow
          label={t('media.volumeKeys')}
          value={settings.volumeKeys}
          disabled={!ready}
          onChange={(v) => setSetting('volumeKeys', v)}
        />
      )}
      <ToggleRow
        label={t('media.lockScreen')}
        value={settings.lockScreen}
        disabled={!ready}
        onChange={(v) => setSetting('lockScreen', v)}
      />
      {rear ? <GhostButton title={t('media.showRear')} disabled={opening} onPress={onShowRear} /> : null}
      <Note>{t('media.note')}</Note>
    </View>
  );
}
