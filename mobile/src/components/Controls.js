// Controls bound to DJState fields. Each one sends its documented command (docs/ARCHITECTURE.md §4).
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useControl, useRemote } from '../remote';
import { LabeledSlider, Note, ToggleRow } from './ui';
import { GlassVolumeSlider } from './GlassVolumeSlider';
import { SEND_INTERVAL_MS, clamp01, toPercent } from '../volume';
import { colors, space } from '../theme';
import { capabilitiesOf, soundNote } from '../provider';
import { useT } from '../i18n/react';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const dbFormat = (v) => `${v > 0 ? '+' : ''}${Math.round(v)} dB`;

/**
 * Compact horizontal glass volume slider (Sound tab). Same server value and send path as the Play screen's hero
 * control, so both follow each other through state.volume.
 */
export function VolumeControl({ state }) {
  const { command, snapshot } = useRemote();
  const t = useT();
  const c = useControl(state?.volume ?? 0, (v) => command('setVolume', { value: clamp01(v) }), {
    interval: SEND_INTERVAL_MS,
  });
  const value = clamp01(c.value);
  const disabled = !(snapshot.status === 'connected' && snapshot.hostConnected !== false);
  return (
    <View style={styles.volume}>
      <View style={styles.volumeHead}>
        <Text style={styles.volumeLabel}>{t('ctl.volume')}</Text>
        <Text style={styles.volumeValue}>{t('vol.percent', { pct: toPercent(value) })}</Text>
      </View>
      <GlassVolumeSlider
        orientation="horizontal"
        thickness={44}
        value={value}
        onChange={c.change}
        onCommit={c.commit}
        disabled={disabled}
        accessibilityLabel={t('vol.title')}
        accessibilityHint={t('vol.a11yHint')}
      />
    </View>
  );
}

export function IntensityControl({ state }) {
  const { command } = useRemote();
  const t = useT();
  const c = useControl(state?.intensity ?? 0.5, (value) => command('setIntensity', { value: clamp(value, 0, 1) }));
  return (
    <LabeledSlider
      label={t('ctl.intensity')}
      value={c.value}
      onChange={c.change}
      onCommit={c.commit}
      format={(v) =>
        t('ctl.intensityValue', {
          level: v < 0.34 ? t('ctl.gentle') : v < 0.67 ? t('ctl.balanced') : t('ctl.wild'),
          pct: Math.round(v * 100),
        })
      }
    />
  );
}

export function BassBoostControls({ state }) {
  const { command } = useRemote();
  const t = useT();
  const enabled = capabilitiesOf(state).eq;
  const server = state?.bassBoost || { enabled: false, amount: 0.5 };
  const c = useControl(server, (bb) =>
    command('setBassBoost', { enabled: !!bb.enabled, amount: clamp(bb.amount ?? 0, 0, 1) })
  );
  return (
    <View>
      {!enabled ? <Note>{soundNote(state, 'eq')}</Note> : null}
      <ToggleRow
        label={t('ctl.bassBoost')}
        value={c.value.enabled}
        disabled={!enabled}
        onChange={(on) => c.commit({ ...c.value, enabled: on })}
      />
      <LabeledSlider
        label={t('ctl.bassBoostAmount')}
        value={c.value.amount}
        disabled={!enabled || !c.value.enabled}
        onChange={(amount) => c.change({ ...c.value, amount })}
        onCommit={(amount) => c.commit({ ...c.value, amount })}
      />
    </View>
  );
}

const BANDS = ['bass', 'mid', 'treble'];

export function EqControls({ state, showNote = true }) {
  const { command } = useRemote();
  const t = useT();
  const enabled = capabilitiesOf(state).eq;
  const server = state?.eq || { bass: 0, mid: 0, treble: 0 };
  const c = useControl(server, (eq) =>
    command('setEq', {
      bass: clamp(Math.round(eq.bass ?? 0), -12, 12),
      mid: clamp(Math.round(eq.mid ?? 0), -12, 12),
      treble: clamp(Math.round(eq.treble ?? 0), -12, 12),
    })
  );
  return (
    <View>
      {!enabled && showNote ? <Note>{soundNote(state, 'eq')}</Note> : null}
      {BANDS.map((band) => (
        <LabeledSlider
          key={band}
          label={t(`ctl.${band}`)}
          min={-12}
          max={12}
          step={1}
          value={c.value[band] ?? 0}
          disabled={!enabled}
          format={dbFormat}
          onChange={(v) => c.change({ ...c.value, [band]: v })}
          onCommit={(v) => c.commit({ ...c.value, [band]: v })}
        />
      ))}
    </View>
  );
}

// Effect names are protocol values (setFx); labels and hints come from src/i18n (fx.<name>, fx.<name>.hint).
const FX = ['reverb', 'delay', 'width', 'compressor', 'loudness', 'filter'];

function FxRow({ fx, server, enabled, command }) {
  const t = useT();
  const c = useControl(server, (v) =>
    command('setFx', { name: fx, enabled: !!v.enabled, amount: clamp(v.amount ?? 0, 0, 1) })
  );
  return (
    <View style={{ marginBottom: 4 }}>
      <ToggleRow
        label={t(`fx.${fx}`)}
        hint={t(`fx.${fx}.hint`)}
        value={c.value.enabled}
        disabled={!enabled}
        onChange={(on) => c.commit({ ...c.value, enabled: on })}
      />
      <LabeledSlider
        label={t('ctl.amount')}
        value={c.value.amount ?? 0}
        disabled={!enabled || !c.value.enabled}
        onChange={(amount) => c.change({ ...c.value, amount })}
        onCommit={(amount) => c.commit({ ...c.value, amount })}
      />
    </View>
  );
}

export function FxControls({ state, showNote = true }) {
  const { command } = useRemote();
  const enabled = capabilitiesOf(state).fx;
  const fx = state?.fx || {};
  return (
    <View>
      {!enabled && showNote ? <Note>{soundNote(state, 'fx')}</Note> : null}
      {FX.map((f) => (
        <FxRow
          key={f}
          fx={f}
          enabled={enabled}
          command={command}
          server={fx[f] || { enabled: false, amount: 0.5 }}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  volume: { marginBottom: space(2) },
  volumeHead: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: space(3) },
  volumeLabel: { color: colors.text, fontSize: 16, fontWeight: '600' },
  volumeValue: { color: colors.accentLight, fontSize: 16, fontWeight: '700', fontVariant: ['tabular-nums'] },
});
