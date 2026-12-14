// Pure JavaScript (no React Native imports) so it can be tested with node:test.
// Reads the newer, optional DJState fields the Play screen shows: like/dislike state, "listening ahead"
// (DJState.next, docs/ARCHITECTURE.md §4) and which AI planned the set. Every field is optional: an older
// computer simply does not send it and the phone hides the matching UI. Text comes from src/i18n.
import { t } from './i18n/index.js';

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const FEEDBACK_COMMANDS = Object.freeze(['like', 'dislike']);
export const ANALYSIS_STATUSES = Object.freeze(['pending', 'running', 'ready', 'estimated', 'failed']);

/**
 * Whether the playing track is liked: `state.current.liked`, falling back to `state.track.liked`.
 * Returns true / false, or null when the computer does not report it.
 */
export function likedOf(state) {
  if (!isObj(state)) return null;
  for (const holder of [state.current, state.track]) {
    if (isObj(holder) && typeof holder.liked === 'boolean') return holder.liked;
  }
  return null;
}

/**
 * Key for the playing track, used to remember a rating locally until DJState reports it:
 * `current.trackId` when sent, else title + artist. '' when nothing is playing.
 */
export function ratingKey(state) {
  if (!isObj(state)) return '';
  const id = isObj(state.current) && typeof state.current.trackId === 'string' ? state.current.trackId : '';
  if (id) return `id:${id}`;
  const t = isObj(state.track) ? state.track : null;
  return t ? `t:${t.title || ''}\u0000${t.artist || ''}` : '';
}

/**
 * The command a Like / Dislike press sends (same rule as the desktop's web/ui/liveView.js `tasteCommand`):
 * `trackId` from DJState.current so a press that races a track change cannot rate the next track, and
 * `undo: true` when that rating is already set (pressing a pressed button clears it).
 * `fallbackLiked` (true | false | null) is used when DJState does not report the rating.
 * → { cmd, args, undo } or null when nothing is playing.
 */
export function tasteCommand(kind, state, fallbackLiked = null) {
  if (!FEEDBACK_COMMANDS.includes(kind)) return null;
  if (!isObj(state) || !state.running || !state.track) return null;
  const id = isObj(state.current) ? state.current.trackId : undefined;
  const reported = likedOf(state);
  const liked = reported != null ? reported : typeof fallbackLiked === 'boolean' ? fallbackLiked : null;
  const undo = kind === 'like' ? liked === true : liked === false;
  const args = {};
  if (typeof id === 'string' && id) args.trackId = id;
  if (undo) args.undo = true;
  return { cmd: kind, args, undo };
}

/**
 * Rating after a like/dislike ack: `result.liked` (true | false | null) when the computer reports it,
 * else what the command meant. → true | false | null
 */
export function ratingAfter(kind, undo, ack) {
  const r = isObj(ack) && isObj(ack.result) ? ack.result : null;
  if (r && 'liked' in r && (r.liked === null || typeof r.liked === 'boolean')) return r.liked;
  if (undo) return null;
  return kind === 'like';
}

/** The command the techno button sends (DJState.restyle, same rule as the desktop), or null when it cannot be used. */
export function styleCommand(state) {
  const r = isObj(state) && state.running ? state.restyle : null;
  if (!isObj(r) || !(r.available === true || r.style)) return null;
  return { cmd: 'setStyle', args: { style: r.style ? null : 'techno' } };
}

/** The command a "Good mix" / "Bad mix" press sends (DJState.mix, same rule as the desktop), or null without a mix. */
export function mixCommand(good, state) {
  const mix = isObj(state) && state.running ? state.mix : null;
  if (!isObj(mix) || !Number.isInteger(mix.id)) return null;
  return { cmd: 'rateMix', args: mix.good === good ? { mix: mix.id, undo: true } : { mix: mix.id, good } };
}

/** Toast text for a like/dislike ack. Says when a dislike also skipped the song. */
export function tasteToast(kind, undo, ack) {
  const r = isObj(ack) && isObj(ack.result) ? ack.result : null;
  const rating = ratingAfter(kind, undo, ack);
  if (kind === 'like') {
    return rating === true ? t('taste.liked') : t('taste.likeRemoved');
  }
  if (rating !== false) return t('taste.dislikeRemoved');
  if (r && r.skipped === true) return t('taste.dislikedSkipped');
  if (r && r.skipped === false) return t('taste.dislikedKept');
  return t('taste.disliked');
}

/** True when an ack error means the computer does not know the command (an older SONARA). */
export function isUnknownCommandError(err) {
  if (!err) return false;
  const msg = typeof err === 'string' ? err : err.message;
  return typeof msg === 'string' && /unknown command/i.test(msg);
}

const PHASES = new Set(['loading', 'listening', 'analysing']);

function bpmKey(a) {
  const parts = [];
  if (isNum(a.bpm) && a.bpm > 0) parts.push(`${Math.round(a.bpm)} BPM`);
  if (typeof a.key === 'string' && a.key) parts.push(a.key);
  return parts.join(' · ');
}

/**
 * "Listening ahead" view model from DJState.next, or null when there is nothing to show.
 * → { title, artist, status, label, detail, progress (0..1 | null), busy }
 *   label: short status line ("Listening ahead · 40%"), detail: bpm/key when known.
 */
export function listeningAhead(state) {
  const next = isObj(state) ? state.next : null;
  if (!isObj(next) || !isObj(next.analysis)) return null;
  const a = next.analysis;
  if (!ANALYSIS_STATUSES.includes(a.status)) return null;
  const progress = isNum(a.progress) ? Math.min(1, Math.max(0, a.progress)) : null;
  const pct = progress == null ? '' : ` · ${Math.round(progress * 100)}%`;
  const phase = typeof a.phase === 'string' && PHASES.has(a.phase) ? t(`ahead.phase.${a.phase}`) : null;
  const measured = bpmKey(a);
  let label;
  let detail = '';
  switch (a.status) {
    case 'pending':
      label = t('ahead.pending');
      break;
    case 'running':
      label = `${phase || t('ahead.running')}${pct}`;
      break;
    case 'ready':
      label = a.partial === true ? t('ahead.readyQuick') : t('ahead.ready');
      detail = measured;
      break;
    case 'estimated':
      label = t('ahead.estimated');
      detail = measured ? `~${measured}` : '';
      break;
    default:
      label = t('ahead.failed');
      break;
  }
  return {
    title: typeof next.title === 'string' && next.title ? next.title : t('play.unknownTitle'),
    artist: typeof next.artist === 'string' ? next.artist : '',
    status: a.status,
    label,
    detail,
    progress: a.status === 'running' || a.status === 'pending' ? progress : null,
    busy: a.status === 'pending' || a.status === 'running',
  };
}

const PLANNER_KEYS = {
  claude: 'planner.claude',
  local: 'planner.local',
  ollama: 'planner.local',
  lmstudio: 'planner.local',
  builtin: 'planner.builtin',
  'built-in': 'planner.builtin',
};

/**
 * Who planned the current set. Reads only `state.journey.source` (the POST /api/plan vocabulary:
 * 'claude' | 'local' | 'builtin'). The desktop's DJState does NOT send this field yet (web/controller.js
 * normJourney keeps only label/duration/segments and docs/CONTRACTS.md defines no planner field), so this
 * returns null with every current desktop and the "Planned by" line stays hidden. Once the desktop adds
 * `journey.source` to DJState and documents it, the line appears without a phone change.
 * Returns a plain label ("Claude", "Local AI", "Built-in planner") or null.
 */
export function plannerLabel(state) {
  if (!isObj(state) || state.running !== true) return null;
  const source = isObj(state.journey) ? state.journey.source : null;
  if (typeof source !== 'string' || !source) return null;
  const key = source.toLowerCase();
  return Object.prototype.hasOwnProperty.call(PLANNER_KEYS, key) ? t(PLANNER_KEYS[key]) : null;
}
