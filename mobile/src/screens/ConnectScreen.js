import React, { useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { useRemote } from '../remote';
import { Banner, GradientButton } from '../components/ui';
import { LanguageSwitch } from '../components/LanguageSwitch';
import { useT } from '../i18n/react';
import { colors, gradient, radius, space, type } from '../theme';

export function ConnectScreen() {
  const { pairing, pairAndConnect, snapshot } = useRemote();
  const [host, setHost] = useState(pairing?.host || '');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null); // { key, vars } | { text }
  const t = useT();

  const digits = code.replace(/\D/g, '');
  const canSubmit = host.trim().length > 0 && digits.length === 6 && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      await pairAndConnect(host, digits);
    } catch (err) {
      // Keep the i18n key so the message follows a language switch.
      if (err && err.key) setError({ key: err.key, vars: err.vars });
      else setError(err && err.message ? { text: err.message } : { key: 'connect.failed' });
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={styles.wrap} keyboardShouldPersistTaps="handled">
        <View style={styles.top}>
          <LinearGradient colors={gradient} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={styles.orb} />
          <LanguageSwitch />
        </View>
        <Text style={styles.brand}>SONARA</Text>
        <Text style={styles.tagline}>{t('connect.tagline')}</Text>

        {snapshot.status === 'unauthorized' ? (
          <Banner tone="error" text={t('connect.unpaired')} />
        ) : null}

        <Text style={type.label}>{t('connect.address')}</Text>
        <TextInput
          value={host}
          onChangeText={setHost}
          placeholder="192.168.1.20:4870"
          placeholderTextColor={colors.faint}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType={Platform.OS === 'android' ? 'url' : 'numbers-and-punctuation'}
          style={styles.input}
          returnKeyType="next"
          accessibilityLabel={t('connect.address')}
        />

        <Text style={type.label}>{t('connect.code')}</Text>
        <TextInput
          value={code}
          onChangeText={(t) => setCode(t.replace(/\D/g, '').slice(0, 6))}
          placeholder="000000"
          placeholderTextColor={colors.faint}
          keyboardType="number-pad"
          maxLength={6}
          style={[styles.input, styles.code]}
          onSubmitEditing={submit}
          returnKeyType="go"
          accessibilityLabel={t('connect.codeA11y')}
        />

        {error ? <Text style={styles.error}>{error.key ? t(error.key, error.vars) : error.text}</Text> : null}

        <GradientButton title={t('connect.submit')} onPress={submit} disabled={!canSubmit} busy={busy} style={{ marginTop: space(2) }} />

        <View style={styles.help}>
          <Text style={styles.helpTitle}>{t('connect.helpTitle')}</Text>
          <Text style={styles.helpText}>{t('connect.helpWhere')}</Text>
          <Text style={styles.helpText}>{t('connect.helpWifi')}</Text>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  wrap: { padding: space(6), paddingTop: space(12), flexGrow: 1 },
  top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: space(6) },
  orb: { width: 56, height: 56, borderRadius: 28 },
  brand: { color: colors.text, fontSize: 40, fontWeight: '800', letterSpacing: 8 },
  tagline: { color: colors.muted, fontSize: 17, marginTop: space(2), marginBottom: space(10) },
  input: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radius.md,
    color: colors.text,
    fontSize: 18,
    paddingHorizontal: space(4),
    paddingVertical: space(4),
    marginTop: space(2),
    marginBottom: space(5),
  },
  code: { fontSize: 30, letterSpacing: 12, textAlign: 'center', fontVariant: ['tabular-nums'] },
  error: { color: colors.danger, fontSize: 15, lineHeight: 21, marginBottom: space(3) },
  help: { marginTop: space(10) },
  helpTitle: { color: colors.text, fontSize: 15, fontWeight: '600', marginBottom: space(2) },
  helpText: { color: colors.muted, fontSize: 14, lineHeight: 20, marginBottom: space(2) },
});
