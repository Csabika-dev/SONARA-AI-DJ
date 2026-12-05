import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useRemote } from '../remote';
import { EqControls, FxControls, VolumeControl } from '../components/Controls';
import { PressableScale } from '../components/Glass';
import { MediaSettings } from '../components/MediaSettings';
import { capabilitiesOf, soundNote } from '../provider';
import { Card, GhostButton, Note, SectionLabel } from '../components/ui';
import { colors, glass, radius, space, type } from '../theme';
import { LanguageSwitch } from '../components/LanguageSwitch';
import { useT } from '../i18n/react';
import { profileLabel } from '../i18n/host';

function Profiles({ state, enabled }) {
  const { command, notify } = useRemote();
  const t = useT();
  const [name, setName] = useState('');
  const [selected, setSelected] = useState(null); // optimistic selection
  const profiles = state?.profiles || [];
  const current = selected ?? state?.profile;

  const pick = (id) => {
    setSelected(id);
    command('setProfile', { id })
      .catch(() => {})
      .finally(() => setSelected(null));
  };

  const save = () => {
    const n = name.trim();
    if (!n) return;
    command('saveProfile', { name: n })
      .then(() => {
        setName('');
        notify(t('sound.saved', { name: n }), 'ok');
      })
      .catch(() => {});
  };

  return (
    <View style={!enabled && { opacity: 0.4 }}>
      {profiles.length === 0 ? <Text style={type.small}>{t('sound.noProfiles')}</Text> : null}
      {profiles.map((p) => {
        const active = p.id === current;
        return (
          <PressableScale
            key={p.id}
            disabled={!enabled}
            onPress={() => pick(p.id)}
            accessibilityRole="radio"
            accessibilityState={{ checked: active, disabled: !enabled }}
            contentStyle={[styles.profile, active && styles.profileActive]}
          >
            <View style={[styles.radio, active && styles.radioOn]}>{active ? <View style={styles.radioDot} /> : null}</View>
            <Text style={styles.profileName}>{profileLabel(p)}</Text>
            {p.custom ? <Text style={styles.badge}>{t('sound.yours')}</Text> : null}
          </PressableScale>
        );
      })}
      <View style={styles.saveRow}>
        <TextInput
          value={name}
          onChangeText={setName}
          editable={enabled}
          placeholder={t('sound.namePlaceholder')}
          placeholderTextColor={colors.faint}
          style={styles.input}
          maxLength={40}
          onSubmitEditing={save}
          accessibilityLabel={t('sound.nameA11y')}
        />
        <GhostButton title={t('sound.save')} onPress={save} disabled={!enabled || !name.trim()} />
      </View>
    </View>
  );
}

export function SoundScreen() {
  const { snapshot } = useRemote();
  const t = useT();
  const s = snapshot.state;
  if (!s) {
    return (
      <View style={styles.empty}>
        <Text style={styles.emptyText}>{t('play.waiting')}</Text>
        <View style={styles.emptyLang}>
          <LanguageSwitch />
        </View>
      </View>
    );
  }
  const { eq, fx } = capabilitiesOf(s);
  const anySound = eq || fx;

  return (
    <ScrollView contentContainerStyle={styles.wrap} keyboardShouldPersistTaps="handled">
      <Text style={type.hero}>{t('sound.title')}</Text>
      <Text style={styles.sub}>{t('sound.sub')}</Text>

      <Card variant="thick">
        <VolumeControl state={s} />
      </Card>

      {!anySound ? <Note style={styles.ytNote}>{soundNote(s, 'any')}</Note> : null}

      <Card>
        <SectionLabel>{t('sound.profiles')}</SectionLabel>
        <Profiles state={s} enabled={anySound} />
      </Card>

      <Card>
        <SectionLabel>{t('sound.equalizer')}</SectionLabel>
        <EqControls state={s} showNote={anySound} />
      </Card>

      <Card>
        <SectionLabel>{t('sound.effects')}</SectionLabel>
        <FxControls state={s} showNote={anySound} />
      </Card>

      <Card>
        <SectionLabel>{t('sound.settings')}</SectionLabel>
        <MediaSettings />
        <View style={styles.settingRow}>
          <Text style={styles.settingLabel}>{t('language.label')}</Text>
          <LanguageSwitch />
        </View>
      </Card>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  wrap: { paddingHorizontal: space(5), paddingBottom: space(8), paddingTop: space(2) },
  sub: { color: colors.muted, fontSize: 15, lineHeight: 21, marginTop: space(2), marginBottom: space(5) },
  ytNote: { color: colors.warn, fontSize: 14, marginBottom: space(4) },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  emptyText: { color: colors.muted, fontSize: 16 },
  emptyLang: { marginTop: space(6) },
  settingRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 48 },
  settingLabel: { color: colors.text, fontSize: 16, fontWeight: '500' },
  profile: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 48,
    paddingVertical: space(3),
    paddingHorizontal: space(3),
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: 'transparent',
    marginBottom: space(1),
  },
  profileActive: { backgroundColor: glass.tintStrong, borderColor: glass.stroke, borderTopColor: glass.strokeTop },
  radio: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: colors.faint,
    marginRight: space(3),
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioOn: { borderColor: colors.accentLight },
  radioDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.accentLight },
  profileName: { color: colors.text, fontSize: 16, flex: 1 },
  badge: { color: colors.accentLight, fontSize: 12, fontWeight: '700' },
  saveRow: { flexDirection: 'row', alignItems: 'center', marginTop: space(3) },
  input: {
    flex: 1,
    color: colors.text,
    fontSize: 15,
    minHeight: 44,
    backgroundColor: glass.fillClear,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: glass.stroke,
    paddingHorizontal: space(3),
    paddingVertical: space(3),
    marginRight: space(3),
  },
});
