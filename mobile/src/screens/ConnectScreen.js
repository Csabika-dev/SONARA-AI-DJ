import React, { useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { useRemote } from '../remote';
import { Banner, GradientButton } from '../components/ui';
import { colors, gradient, radius, space, type } from '../theme';

export function ConnectScreen() {
  const { pairing, pairAndConnect, snapshot } = useRemote();
  const [host, setHost] = useState(pairing?.host || '');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const digits = code.replace(/\D/g, '');
  const canSubmit = host.trim().length > 0 && digits.length === 6 && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      await pairAndConnect(host, digits);
    } catch (err) {
      setError(err && err.message ? err.message : 'Could not connect.');
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={styles.wrap} keyboardShouldPersistTaps="handled">
        <LinearGradient colors={gradient} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={styles.orb} />
        <Text style={styles.brand}>SONARA</Text>
        <Text style={styles.tagline}>Control your DJ from your phone.</Text>

        {snapshot.status === 'unauthorized' ? (
          <Banner tone="error" text="This phone is no longer paired. Enter a new code from your computer." />
        ) : null}

        <Text style={type.label}>Computer address</Text>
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
          accessibilityLabel="Computer address"
        />

        <Text style={type.label}>Pairing code</Text>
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
          accessibilityLabel="Six-digit pairing code"
        />

        {error ? <Text style={styles.error}>{error}</Text> : null}

        <GradientButton title="Connect" onPress={submit} disabled={!canSubmit} busy={busy} style={{ marginTop: space(2) }} />

        <View style={styles.help}>
          <Text style={styles.helpTitle}>Where do I find these?</Text>
          <Text style={styles.helpText}>
            Open SONARA on your computer. It shows the address and a 6-digit pairing code for your phone.
          </Text>
          <Text style={styles.helpText}>Your phone and computer need to be on the same Wi-Fi.</Text>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  wrap: { padding: space(6), paddingTop: space(12), flexGrow: 1 },
  orb: { width: 56, height: 56, borderRadius: 28, marginBottom: space(6) },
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
