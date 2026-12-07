import React, { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { useRemote } from '../remote';
import { Banner, GradientButton } from '../components/ui';
import { GlassButton, GlassButtonGroup, GlassLayers, GlassSurface } from '../components/Glass';
import { LanguageSwitch } from '../components/LanguageSwitch';
import { useT } from '../i18n/react';
import * as Scan from '../../modules/sonara-scan';
import { classifyScan, pairErrorInfo, scanErrorKind, splitPastedAddress } from '../pairFlow';
import { colors, glass, glow, gradient, radius, space, type } from '../theme';

export function ConnectScreen({ onChoosePhone }) {
  const { pairing, pairAndConnect, pairFromLink, linkPair, clearLinkPair, snapshot } = useRemote();
  const [host, setHost] = useState(linkPair?.host || pairing?.host || '');
  const [code, setCode] = useState(linkPair?.code || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(linkPair?.error || null); // { key, vars } | { text }
  const [scanNote, setScanNote] = useState(null); // i18n key: the scanner could not open
  const t = useT();
  const canScan = Scan.isAvailable();

  // A deep link (or a scan) is pairing: show its address and code, its progress and its error here.
  useEffect(() => {
    if (!linkPair) return;
    setHost(linkPair.host);
    setCode(linkPair.code);
    if (linkPair.error) setError(linkPair.error);
    else if (linkPair.busy) setError(null);
  }, [linkPair]);

  const linkBusy = !!(linkPair && linkPair.busy);
  const working = busy || linkBusy;
  const digits = code.replace(/\D/g, '');
  const canSubmit = host.trim().length > 0 && digits.length === 6 && !working;

  const onHostChange = (text) => {
    // A pasted SONARA link (the QR's http://…/link#c=… or sonara://pair?…) fills both fields.
    const pasted = splitPastedAddress(text);
    if (pasted) {
      setHost(pasted.host);
      setCode(pasted.code);
      setError(null);
      return;
    }
    setHost(text);
  };

  const scan = async () => {
    if (working) return;
    setScanNote(null);
    let text;
    try {
      text = await Scan.scan();
    } catch (err) {
      const kind = scanErrorKind(err);
      if (kind !== 'ignore') setScanNote(kind === 'unavailable' ? 'scan.unavailable' : 'scan.failed');
      return;
    }
    const res = classifyScan(text);
    if (res.kind === 'cancel') return;
    if (res.kind === 'invalid') {
      setError({ key: 'link.notSonara' });
      return;
    }
    setError(null);
    clearLinkPair();
    await pairFromLink(res.link).catch(() => {});
  };

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      await pairAndConnect(host, digits);
    } catch (err) {
      // Keep the i18n key so the message follows a language switch.
      setError(pairErrorInfo(err));
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={styles.wrap} keyboardShouldPersistTaps="handled">
        <View style={styles.top}>
          <LinearGradient colors={gradient} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={[styles.orb, glow]}>
            <GlassLayers caustic={false} specularInset={12} />
          </LinearGradient>
          <LanguageSwitch />
        </View>
        <Text style={styles.brand}>SONARA</Text>
        <Text style={styles.tagline}>{t('connect.tagline')}</Text>

        {onChoosePhone ? (
          <GlassSurface variant="regular" style={styles.modes}>
            <Text style={type.label}>{t('mode.title')}</Text>
            <GlassButtonGroup
              style={styles.modeGroup}
              items={[
                { key: 'remote', title: `● ${t('mode.remote')}`, onPress: () => {}, accessibilityLabel: t('mode.remoteA11y') },
                { key: 'phone', title: t('mode.phone'), onPress: onChoosePhone, accessibilityLabel: t('mode.phoneA11y') },
              ]}
            />
            <Text style={styles.helpText}>{t('mode.phoneHint')}</Text>
          </GlassSurface>
        ) : null}

        {snapshot.status === 'unauthorized' ? (
          <Banner tone="error" text={t('connect.unpaired')} />
        ) : null}

        <GlassSurface variant="thick" style={styles.form}>
          {canScan ? (
            <View style={styles.scanBlock}>
              <GlassButton
                variant="primary"
                title={t('scan.button')}
                onPress={scan}
                disabled={working}
                busy={linkBusy}
                accessibilityLabel={t('scan.button')}
              />
              <Text style={styles.scanHint}>{t('scan.hint')}</Text>
              {scanNote ? <Text style={styles.scanNote}>{t(scanNote)}</Text> : null}
              <View style={styles.orRow}>
                <View style={styles.orLine} />
                <Text style={styles.orText}>{t('scan.or')}</Text>
                <View style={styles.orLine} />
              </View>
            </View>
          ) : null}

          <Text style={type.label}>{t('connect.address')}</Text>
          <TextInput
            value={host}
            onChangeText={onHostChange}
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

          <GradientButton
            title={t('connect.submit')}
            onPress={submit}
            disabled={!canSubmit}
            busy={working}
            style={{ marginTop: space(2) }}
          />
        </GlassSurface>

        <GlassSurface variant="clear" style={styles.help}>
          <Text style={styles.helpTitle}>{t('connect.helpTitle')}</Text>
          <Text style={styles.helpText}>{t('connect.helpWhere')}</Text>
          <Text style={styles.helpText}>{t('connect.helpWifi')}</Text>
        </GlassSurface>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  wrap: { padding: space(6), paddingTop: space(12), flexGrow: 1 },
  top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: space(6) },
  orb: { width: 56, height: 56, borderRadius: 28, overflow: 'hidden' },
  brand: { color: colors.text, fontSize: 40, fontWeight: '800', letterSpacing: 8 },
  tagline: { color: colors.muted, fontSize: 17, lineHeight: 24, marginTop: space(2), marginBottom: space(8) },
  form: { marginBottom: space(2) },
  modes: { marginBottom: space(5) },
  modeGroup: { marginTop: space(3), marginBottom: space(3) },
  input: {
    backgroundColor: glass.fillClear,
    borderColor: glass.stroke,
    borderWidth: 1,
    borderRadius: radius.md,
    color: colors.text,
    fontSize: 18,
    minHeight: 52,
    paddingHorizontal: space(4),
    paddingVertical: space(4),
    marginTop: space(2),
    marginBottom: space(5),
  },
  code: { fontSize: 30, letterSpacing: 12, textAlign: 'center', fontVariant: ['tabular-nums'] },
  error: { color: colors.danger, fontSize: 15, lineHeight: 21, marginBottom: space(3) },
  scanBlock: { marginBottom: space(2) },
  scanHint: { color: colors.muted, fontSize: 14, lineHeight: 20, marginTop: space(3), textAlign: 'center' },
  scanNote: { color: colors.text, fontSize: 14, lineHeight: 20, marginTop: space(2), textAlign: 'center' },
  orRow: { flexDirection: 'row', alignItems: 'center', marginTop: space(5), marginBottom: space(4) },
  orLine: { flex: 1, height: 1, backgroundColor: glass.stroke },
  orText: { color: colors.faint, fontSize: 13, marginHorizontal: space(3), textTransform: 'uppercase', letterSpacing: 1 },
  help: { marginTop: space(6) },
  helpTitle: { color: colors.text, fontSize: 15, fontWeight: '600', marginBottom: space(2) },
  helpText: { color: colors.muted, fontSize: 14, lineHeight: 20, marginBottom: space(2) },
});
