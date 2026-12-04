// Controls bound to DJState fields. Each one sends its documented command (docs/ARCHITECTURE.md §4).
import React from 'react';
import { View } from 'react-native';
import { useControl, useRemote } from '../remote';
import { LabeledSlider, Note, ToggleRow } from './ui';
import { capabilitiesOf, soundNote } from '../provider';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const dbFormat = (v) => `${v > 0 ? '+' : ''}${Math.round(v)} dB`;

export function VolumeControl({ state }) {
  const { command } = useRemote();
  const c = useControl(state?.volume ?? 0, (value) => command('setVolume', { value: clamp(value, 0, 1) }));
  return <LabeledSlider label="Volume" value={c.value} onChange={c.change} onCommit={c.commit} />;
}

export function IntensityControl({ state }) {
  const { command } = useRemote();
  const c = useControl(state?.intensity ?? 0.5, (value) => command('setIntensity', { value: clamp(value, 0, 1) }));
  return (
    <LabeledSlider
      label="DJ intensity"
      value={c.value}
      onChange={c.change}
      onCommit={c.commit}
      format={(v) => (v < 0.34 ? 'Gentle' : v < 0.67 ? 'Balanced' : 'Wild') + ` · ${Math.round(v * 100)}%`}
    />
  );
}

export function BassBoostControls({ state }) {
  const { command } = useRemote();
  const enabled = capabilitiesOf(state).eq;
  const server = state?.bassBoost || { enabled: false, amount: 0.5 };
  const c = useControl(server, (bb) =>
    command('setBassBoost', { enabled: !!bb.enabled, amount: clamp(bb.amount ?? 0, 0, 1) })
  );
  return (
    <View>
      {!enabled ? <Note>{soundNote(state, 'eq')}</Note> : null}
      <ToggleRow
        label="Bass boost"
        value={c.value.enabled}
        disabled={!enabled}
        onChange={(on) => c.commit({ ...c.value, enabled: on })}
      />
      <LabeledSlider
        label="Bass boost amount"
        value={c.value.amount}
        disabled={!enabled || !c.value.enabled}
        onChange={(amount) => c.change({ ...c.value, amount })}
        onCommit={(amount) => c.commit({ ...c.value, amount })}
      />
    </View>
  );
}

const BANDS = [
  { key: 'bass', label: 'Bass' },
  { key: 'mid', label: 'Middle' },
  { key: 'treble', label: 'Treble' },
];

export function EqControls({ state, showNote = true }) {
  const { command } = useRemote();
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
      {BANDS.map((b) => (
        <LabeledSlider
          key={b.key}
          label={b.label}
          min={-12}
          max={12}
          step={1}
          value={c.value[b.key] ?? 0}
          disabled={!enabled}
          format={dbFormat}
          onChange={(v) => c.change({ ...c.value, [b.key]: v })}
          onCommit={(v) => c.commit({ ...c.value, [b.key]: v })}
        />
      ))}
    </View>
  );
}

const FX = [
  { name: 'reverb', label: 'Reverb', hint: 'Adds space, like a bigger room' },
  { name: 'delay', label: 'Echo', hint: 'Repeats the sound in time with the beat' },
  { name: 'width', label: 'Stereo width', hint: 'Makes the sound feel wider' },
  { name: 'compressor', label: 'Punch', hint: 'Evens out loud and quiet parts' },
  { name: 'loudness', label: 'Loudness', hint: 'Keeps the volume steady between songs' },
  { name: 'filter', label: 'Filter', hint: 'Softens or thins out the sound' },
];

function FxRow({ fx, server, enabled, command }) {
  const c = useControl(server, (v) =>
    command('setFx', { name: fx.name, enabled: !!v.enabled, amount: clamp(v.amount ?? 0, 0, 1) })
  );
  return (
    <View style={{ marginBottom: 4 }}>
      <ToggleRow
        label={fx.label}
        hint={fx.hint}
        value={c.value.enabled}
        disabled={!enabled}
        onChange={(on) => c.commit({ ...c.value, enabled: on })}
      />
      <LabeledSlider
        label="Amount"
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
          key={f.name}
          fx={f}
          enabled={enabled}
          command={command}
          server={fx[f.name] || { enabled: false, amount: 0.5 }}
        />
      ))}
    </View>
  );
}
