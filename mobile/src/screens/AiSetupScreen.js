// "On this phone" mode: the on-device AI planner. Nothing is downloaded until the user taps the button; then the
// model is checked and a short self-test measures the GPU, the NPU and the processor and keeps the best one
// (GPU first; the NPU only when it is faster than the processor). Without the AI, SONARA's built-in planner plans
// every set.
import React, { useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useStandalone } from '../standalone/StandaloneProvider';
import { MODEL, formatGb } from '../ai/model.js';
import { Banner, Card, GhostButton, GradientButton, Note, SectionLabel } from '../components/ui';
import { useChromeScroll } from '../components/Chrome';
import { colors, glass, ink, radius, space, type } from '../theme';
import { useT } from '../i18n/react';

const DEVICE_KEYS = ['gpu', 'npu', 'cpu'];

function Progress({ value }) {
  const pct = Math.round(Math.max(0, Math.min(1, value || 0)) * 100);
  return (
    <View style={styles.bar} accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: pct }}>
      <View style={[styles.fill, { width: `${pct}%` }]} />
    </View>
  );
}

function BenchRows({ bench, device }) {
  const t = useT();
  if (!bench) return null;
  return (
    <View style={styles.bench}>
      {DEVICE_KEYS.filter((k) => bench[k]).map((k) => (
        <View key={k}>
        <View style={styles.benchRow}>
          <Text style={[styles.benchName, k === device && styles.benchChosen]}>
            {t(`ai.device.${k}`)}{k === device ? ` · ${t('ai.chosen')}` : ''}
          </Text>
          <Text style={styles.benchValue}>
            {bench[k].ok
              ? t('ai.speed', { value: bench[k].tokensPerSecond ?? '–' })
              : t(bench[k].crashed ? 'ai.crashedShort' : 'ai.failedShort')}
          </Text>
        </View>
        {bench[k].crashed && bench[k].detail ? (
          <Text selectable style={styles.benchDetail} accessibilityLabel={t('ai.crashDetailA11y', { device: t(`ai.device.${k}`) })}>
            {bench[k].detail}
          </Text>
        ) : null}
        </View>
      ))}
    </View>
  );
}

export function AiSetupScreen() {
  const t = useT();
  const { planner } = useStandalone();
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const controller = useRef(null);
  const { contentPad, scrollProps } = useChromeScroll(space(8));

  useEffect(() => {
    let mounted = true;
    planner
      .status()
      .then((next) => {
        if (!mounted) return;
        setStatus(next);
        // A download or self-test still running from an earlier visit: follow it again (progress and Cancel).
        if (next && (next.state === 'downloading' || next.state === 'testing')) run('follow').catch(() => {});
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [planner]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (job) => {
    controller.current = new AbortController();
    setBusy(true);
    try {
      const next = await planner[job]({ onProgress: setStatus, signal: controller.current.signal });
      setStatus(next);
    } finally {
      controller.current = null;
      setBusy(false);
    }
  };

  const cancel = () => controller.current?.abort();
  const remove = async () => {
    setBusy(true);
    try {
      setStatus(await planner.remove());
    } finally {
      setBusy(false);
    }
  };

  const s = status;
  const state = s?.state;
  return (
    <ScrollView contentContainerStyle={[styles.wrap, contentPad]} {...scrollProps}>
      <Text style={type.hero}>{t('ai.title')}</Text>
      <Text style={styles.sub}>{t('ai.sub')}</Text>

      <Card variant="thick">
        <SectionLabel>{t('ai.model')}</SectionLabel>
        <Text style={styles.model}>{MODEL.name} · {MODEL.quant}</Text>
        <Text style={styles.meta}>{t('ai.size', { size: formatGb(MODEL.sizeBytes) })}</Text>

        {!s ? <Note>{t('ai.checking')}</Note> : null}

        {state === 'unsupported' ? (
          <Banner tone="warn" text={t(s.error === 'low-ram' ? 'ai.unsupportedRam' : 'ai.unsupported')} />
        ) : null}

        {state === 'not-installed' ? (
          <>
            <Note>{t('ai.downloadHint')}</Note>
            <GradientButton title={s.progress ? t('ai.resume') : t('ai.download')} onPress={() => run('setup')} busy={busy} />
          </>
        ) : null}

        {state === 'downloading' || state === 'testing' ? (
          <>
            <Text style={styles.phase}>
              {state === 'testing'
                ? t('ai.testing', { device: s.device ? t(`ai.device.${s.device}`) : '' })
                : s.phase === 'verify' ? t('ai.verifying') : t('ai.downloading', { pct: Math.round((s.progress || 0) * 100) })}
            </Text>
            <Progress value={s.progress} />
            {busy ? <GhostButton title={t('ai.cancel')} onPress={cancel} /> : null}
          </>
        ) : null}

        {state === 'needs-test' ? (
          <>
            <Note>{t('ai.needsTest')}</Note>
            <GradientButton title={t('ai.runTest')} onPress={() => run('selfTest')} busy={busy} />
          </>
        ) : null}

        {state === 'error' ? (
          <>
            <Banner tone="error" text={t(`ai.error.${s.error}`)} />
            <GradientButton
              title={s.progress === 1 ? t('ai.runTest') : t('ai.retry')}
              onPress={() => run(s.progress === 1 ? 'selfTest' : 'setup')}
              busy={busy}
            />
          </>
        ) : null}

        {state === 'ready' ? (
          <>
            <Banner tone="ok" text={t('ai.ready', { device: t(`ai.device.${s.device}`) })} />
            <BenchRows bench={s.bench} device={s.device} />
            <View style={styles.row}>
              <GhostButton title={t('ai.runTest')} onPress={() => run('selfTest')} disabled={busy} />
              <GhostButton title={t('ai.remove')} onPress={remove} disabled={busy} danger />
            </View>
          </>
        ) : null}

        {state === 'needs-test' || state === 'error' ? <BenchRows bench={s.bench} device={s.device} /> : null}
        {state && state !== 'unsupported' && state !== 'ready' && state !== 'not-installed' && !busy ? (
          <GhostButton title={t('ai.remove')} onPress={remove} danger style={styles.removeGap} />
        ) : null}
      </Card>

      <Card variant="clear">
        <Text style={styles.how}>{t('ai.howOrder')}</Text>
        <Text style={styles.how}>{t('ai.howFallback')}</Text>
        <Text style={styles.how}>{t('ai.howPrivate')}</Text>
      </Card>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  wrap: { padding: space(5) },
  sub: { color: colors.muted, fontSize: 15, lineHeight: 21, marginTop: space(2), marginBottom: space(5) },
  model: { color: colors.text, fontSize: 18, fontWeight: '700' },
  meta: { color: ink.secondary, fontSize: 14, marginTop: space(1), marginBottom: space(3) },
  phase: { color: colors.text, fontSize: 15, marginBottom: space(2) },
  bar: { height: 8, borderRadius: radius.pill, backgroundColor: glass.fillClear, overflow: 'hidden', marginBottom: space(3) },
  fill: { height: '100%', borderRadius: radius.pill, backgroundColor: colors.accentLight },
  bench: { marginTop: space(2), marginBottom: space(3) },
  benchRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: space(1) },
  benchName: { color: ink.secondary, fontSize: 14 },
  benchChosen: { color: colors.text, fontWeight: '700' },
  benchDetail: { color: ink.tertiary, fontSize: 11, lineHeight: 15, marginBottom: space(2), fontFamily: 'monospace' },
  benchValue: { color: colors.accentLight, fontSize: 14, fontVariant: ['tabular-nums'] },
  row: { flexDirection: 'row', gap: space(2), flexWrap: 'wrap' },
  removeGap: { marginTop: space(3) },
  how: { color: ink.secondary, fontSize: 14, lineHeight: 20, marginBottom: space(2) },
});
