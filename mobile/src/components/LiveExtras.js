// Newer Play-screen pieces: Like / Dislike, "listening ahead" and who planned the set.
// All of them read optional DJState fields (src/live.js) and hide or disable themselves on older computers.
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import {
  isUnknownCommandError,
  likedOf,
  listeningAhead,
  plannerLabel,
  ratingAfter,
  ratingKey,
  mixCommand, styleCommand,
  tasteCommand,
  tasteToast,
} from '../live';
import { useRemote } from '../remote';
import { colors, glass, gradient, radius, space } from '../theme';
import { GlassLayers, PressableScale } from './Glass';
import { useT } from '../i18n/react';

function Pill({ title, active, disabled, busy, onPress, label }) {
  const body = (
    <Text style={[styles.pillText, active && styles.pillTextActive]} numberOfLines={1}>
      {busy ? '…' : title}
    </Text>
  );
  return (
    <PressableScale
      onPress={onPress}
      disabled={disabled || busy}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: !!active, disabled: !!(disabled || busy), busy: !!busy }}
      style={[styles.pillWrap, busy ? styles.pillBusy : null]}
    >
      {active ? (
        <LinearGradient colors={gradient} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={styles.pill}>
          <GlassLayers caustic={false} />
          {body}
        </LinearGradient>
      ) : (
        <View style={[styles.pill, styles.pillIdle]}>
          <GlassLayers caustic={false} />
          {body}
        </View>
      )}
    </PressableScale>
  );
}

/**
 * Like / Dislike for the playing track (commands `like` / `dislike` with `{ trackId?, undo? }`, built by
 * live.js `tasteCommand` exactly like the desktop's buttons). The rating comes from DJState (current.liked or
 * track.liked); until the computer reports it, the ack's rating is remembered for that track. Pressing a lit
 * button again removes the rating. Dislike also skips the song. An "Unknown command" ack (older SONARA)
 * disables both buttons with a note.
 */
export function FeedbackButtons({ state }) {
  const { client, notify, pairing } = useRemote();
  const t = useT();
  const host = pairing?.host || null;
  const [unsupported, setUnsupported] = useState(false);
  const [busy, setBusy] = useState(null);
  const [localLike, setLocalLike] = useState(null); // { key, value: true | false | null }

  // A different computer may be newer: try again.
  useEffect(() => setUnsupported(false), [host]);

  const track = state?.track || null;
  const key = ratingKey(state);
  const serverLiked = likedOf(state);
  const localLiked = localLike && localLike.key === key ? localLike.value : null;
  const liked = serverLiked != null ? serverLiked : localLiked;
  const canUse = !!(state?.running && track);

  const send = async (kind) => {
    const command = tasteCommand(kind, state, localLiked);
    if (!command) return;
    const sentKey = key;
    setBusy(kind);
    try {
      const ack = await client.send(command.cmd, command.args);
      setLocalLike({ key: sentKey, value: ratingAfter(kind, command.undo, ack) });
      notify(tasteToast(kind, command.undo, ack), 'ok');
    } catch (err) {
      if (isUnknownCommandError(err)) {
        setUnsupported(true);
        notify(t('feedback.updateToast'), 'info');
      } else {
        const stillWorking = err && err.kind === 'timeout' && kind === 'dislike';
        notify(err && err.message ? err.message : t('common.error'), stillWorking ? 'info' : 'error');
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <View>
      <View style={styles.feedbackRow}>
        <Pill
          title={liked === true ? t('feedback.liked') : t('feedback.like')}
          label={liked === true ? t('feedback.removeLikeA11y') : t('feedback.likeA11y')}
          active={liked === true}
          disabled={!canUse || unsupported || (!!busy && busy !== 'like')}
          busy={busy === 'like'}
          onPress={() => send('like')}
        />
        <View style={{ width: space(3) }} />
        <Pill
          title={liked === false ? t('feedback.disliked') : t('feedback.dislike')}
          label={liked === false ? t('feedback.removeDislikeA11y') : t('feedback.dislikeA11y')}
          active={liked === false}
          disabled={!canUse || unsupported || (!!busy && busy !== 'dislike')}
          busy={busy === 'dislike'}
          onPress={() => send('dislike')}
        />
      </View>
      {unsupported ? <Text style={styles.note}>{t('feedback.unsupported')}</Text> : null}
    </View>
  );
}

/** Techno style on or off, with what it makes of the playing song (hidden where the music source cannot do it). */
export function StyleButton({ state }) {
  const { client, notify } = useRemote();
  const t = useT();
  const [busy, setBusy] = useState(false);
  const command = styleCommand(state);
  if (!command) return null;
  const { state: phase, bpm, style } = state.restyle;
  const press = async () => {
    setBusy(true);
    try {
      await client.send(command.cmd, command.args);
    } catch (err) {
      notify(err && err.message ? err.message : t('common.error'), 'error');
    } finally {
      setBusy(false);
    }
  };
  const note = phase === 'on' ? t('style.on', { bpm }) : phase === 'waiting' ? t('style.waiting') : phase === 'unfit' ? t('style.unfit') : t('style.off');
  return (
    <View>
      <Text style={styles.note}>{note}</Text>
      <View style={styles.feedbackRow}>
        <Pill title={t('style.techno')} label={t('style.techno')} active={Boolean(style)} busy={busy} onPress={press} />
      </View>
    </View>
  );
}

/** "How was that mix?" under the Like buttons, once there is a mix to rate (hidden with an older computer). */
export function MixButtons({ state }) {
  const { client, notify } = useRemote();
  const t = useT();
  const [busy, setBusy] = useState(null);
  if (!mixCommand(true, state)) return null;
  const send = async (good) => {
    const command = mixCommand(good, state);
    if (!command) return;
    setBusy(good);
    try {
      await client.send(command.cmd, command.args);
      notify(t(command.args.undo ? 'mix.removed' : good ? 'mix.goodToast' : 'mix.badToast'), 'ok');
    } catch (err) {
      notify(err && err.message ? err.message : t('common.error'), 'error');
    } finally {
      setBusy(null);
    }
  };
  const pill = (good) => (
    <Pill
      title={t(good ? 'mix.good' : 'mix.bad')}
      label={t(good ? 'mix.good' : 'mix.bad')}
      active={state.mix.good === good}
      disabled={busy !== null && busy !== good}
      busy={busy === good}
      onPress={() => send(good)}
    />
  );
  return (
    <View>
      <Text style={styles.note}>{t('mix.question')}</Text>
      <View style={styles.feedbackRow}>
        {pill(true)}
        <View style={{ width: space(3) }} />
        {pill(false)}
      </View>
    </View>
  );
}

/** "Listening ahead" row for DJState.next; renders nothing when the computer does not send it. */
export function ListeningAhead({ state }) {
  const t = useT();
  const view = listeningAhead(state);
  if (!view) return null;
  const tone = view.status === 'failed' ? colors.danger : view.status === 'ready' ? colors.accentLight : colors.muted;
  return (
    <View style={styles.ahead} accessibilityLabel={t('ahead.a11y', { title: view.title, label: view.label })}>
      <View style={styles.aheadHead}>
        <Text style={styles.aheadLabel}>{t('ahead.title')}</Text>
        {view.busy ? <ActivityIndicator size="small" color={colors.primary} /> : null}
      </View>
      <Text style={styles.aheadTitle} numberOfLines={1}>
        {view.title}
        {view.artist ? <Text style={styles.aheadArtist}> · {view.artist}</Text> : null}
      </Text>
      <Text style={[styles.aheadStatus, { color: tone }]} numberOfLines={1}>
        {view.label}
        {view.detail ? <Text style={styles.aheadDetail}>  {view.detail}</Text> : null}
      </Text>
      {view.busy ? (
        <View style={styles.aheadTrack}>
          {view.progress != null ? (
            <LinearGradient
              colors={gradient}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 0 }}
              style={[styles.aheadFill, { width: `${view.progress * 100}%` }]}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/**
 * "Planned by …" line, only when DJState.journey.source says which AI planned the set. The desktop does not
 * send that field yet, so this renders nothing today (see live.js plannerLabel).
 */
export function PlannerTag({ state }) {
  const t = useT();
  const label = plannerLabel(state);
  if (!label) return null;
  return (
    <Text style={styles.planner} numberOfLines={1} accessibilityLabel={t('planner.a11y', { name: label })}>
      {t('planner.by')} <Text style={styles.plannerName}>{label}</Text>
    </Text>
  );
}

const styles = StyleSheet.create({
  feedbackRow: { flexDirection: 'row', marginTop: space(4) },
  pillWrap: { flex: 1 },
  pillBusy: { opacity: 1 },
  pill: {
    minHeight: 44,
    justifyContent: 'center',
    borderRadius: radius.pill,
    paddingVertical: space(2.5),
    alignItems: 'center',
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.22)',
    borderTopColor: glass.strokeTop,
  },
  pillIdle: { borderColor: glass.stroke, backgroundColor: glass.fill },
  pillText: { color: colors.text, fontSize: 15, fontWeight: '600' },
  pillTextActive: { fontWeight: '800' },
  note: { color: colors.muted, fontSize: 12, marginTop: space(2) },
  ahead: {
    marginBottom: space(4),
    padding: space(3),
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: glass.stroke,
    borderTopColor: glass.strokeTop,
    backgroundColor: glass.fillClear,
  },
  aheadHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: space(1) },
  aheadLabel: { color: colors.accentSoft, fontSize: 11, fontWeight: '800', letterSpacing: 1.5 },
  aheadTitle: { color: colors.text, fontSize: 15, fontWeight: '600' },
  aheadArtist: { color: colors.muted, fontWeight: '400' },
  aheadStatus: { fontSize: 13, marginTop: 2 },
  aheadDetail: { color: colors.accentLight, fontVariant: ['tabular-nums'] },
  aheadTrack: { height: 3, borderRadius: 2, backgroundColor: glass.stroke, overflow: 'hidden', marginTop: space(2) },
  aheadFill: { height: 3 },
  planner: { color: colors.faint, fontSize: 12, marginTop: -space(2), marginBottom: space(4) },
  plannerName: { color: colors.accentLight, fontWeight: '600' },
});
