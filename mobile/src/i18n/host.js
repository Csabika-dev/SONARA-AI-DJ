// Text the computer sends in English (DJ status line, transition sentences, command errors in acks), shown in the
// phone's language. The protocol stays English; known messages are recognised by pattern, as on the desktop
// (web/i18n/index.js MESSAGE_PATTERNS). Unknown text comes back unchanged. Pure JavaScript (node:test uses it).
import { getLocale, hasKey, DEFAULT_LOCALE, translate } from './index.js';

// [pattern, key, kinds of the captured groups]. 'transition' / 'detail': localised again (a known message inside
// a message), 'cmd': a command name, 'title': a track title (kept; "the next track" is translated), 'raw': kept.
// Order matters: first match wins.
const PATTERNS = [
  // DJ session status line (src/engine/session.js)
  [/^Ready$/, 'msg.ready'],
  [/^Planning the journey$/, 'msg.planning'],
  [/^Re-planning the journey$/, 'msg.replanning'],
  [/^Finding music$/, 'msg.findingMusic'],
  [/^Tuning in the radio$/, 'msg.radioTuning'],
  [/^Back to the mood$/, 'msg.radioBackToMood'],
  [/^Looking for playable music$/, 'msg.lookingPlayable'],
  [/^Stopped$/, 'msg.stopped'],
  [/^Paused$/, 'msg.paused'],
  [/^Resumed$/, 'msg.resumed'],
  [/^Skipping: choosing the next track$/, 'msg.skippingChoosing'],
  [/^Skipping: (.+)$/s, 'msg.skipping', ['transition']],
  [/^Waiting for an ad to finish before (.+)$/s, 'msg.waitingAd', ['transition']],
  [/^The next song is not ready yet: playing this one on in techno style$/, 'msg.encoreTechno'],
  [/^The next song is not ready yet: playing this one on$/, 'msg.encore'],
  [/^Playing (.+)$/s, 'msg.playing', ['raw']],
  [/^Picking the first track…$/, 'msg.pickingFirst'],
  // Transition sentences (src/engine/transitions.js describeTransition)
  [/^Smooth blend into (.+)$/s, 'msg.tr.blend', ['title']],
  [/^Bass swap into (.+)$/s, 'msg.tr.bassSwap', ['title']],
  [/^Filter sweep into (.+)$/s, 'msg.tr.filter', ['title']],
  [/^Echo out, then (.+)$/s, 'msg.tr.echoOut', ['title']],
  [/^Straight cut into (.+)$/s, 'msg.tr.cut', ['title']],
  [/^Crossfade into (.+)$/s, 'msg.tr.crossfade', ['title']],
  [/^Mixing into (.+)$/s, 'msg.tr.mixing', ['title']],
  // Command errors (web/controller.js, session, server hub)
  [/^Click once in the SONARA page to enable audio \(the browser blocks sound until you do\)\.$/, 'msg.audioLocked'],
  [/^Sound shaping needs "Your music": YouTube audio can't be processed outside its player\.$/, 'msg.youtubeSound'],
  [/^The DJ is not ready yet$/, 'msg.notReady'],
  [/^Nothing is playing — start a session first$/, 'msg.nothingPlaying'],
  [/^Nothing is playing: start a set first$/, 'msg.nothingPlaying'],
  [/^Nothing is playing$/, 'msg.nothingPlayingShort'],
  [/^Taste learning isn't available on this host$/, 'msg.tasteUnavailable'],
  [/^Taste learning is not available$/, 'msg.tasteUnavailable'],
  [/^That track is not part of this set$/, 'msg.notInSet'],
  [/^Queueing specific tracks isn't supported with this music source$/, 'msg.queueUnsupported'],
  [/^A custom mood needs a description in text$/, 'msg.customNeedsText'],
  [/^YouTube Music radio needs YouTube Music as the music source$/, 'msg.radioUnsupported'],
  [/^YouTube search is not available here$/, 'msg.radioSearchUnavailable'],
  [/^That name is taken by a built-in profile$/, 'msg.profileNameTaken'],
  [/^name is required$/, 'msg.profileNameRequired'],
  [/^Only saved custom profiles can be deleted$/, 'msg.onlyCustomDelete'],
  [/^Choosing an output device isn’t available on this host$/, 'msg.outputUnavailable'],
  [/^Couldn't (start|setMood|setJourney|stop|pause|resume|skip|radio\.start|radio\.stop): (.+)$/s, 'msg.couldntCommand', ['cmd', 'detail']],
  [/^Missing or invalid token$/, 'msg.badToken'],
  [/^Host token required$/, 'msg.badToken'],
  [/^Host disconnected$/, 'msg.hostDisconnected'],
  [/^Host not connected$/, 'msg.hostNotConnected'],
  // Journey labels the engine makes up (custom moods without words of their own, restored sets)
  [/^Custom$/, 'mood.customName'],
  [/^Saved journey$/, 'msg.savedJourney'],
];

const COMMAND_KEYS = {
  start: 'msg.cmd.start',
  setMood: 'msg.cmd.setMood',
  setJourney: 'msg.cmd.setJourney',
  stop: 'msg.cmd.stop',
  pause: 'msg.cmd.pause',
  resume: 'msg.cmd.resume',
  skip: 'msg.cmd.skip',
  'radio.start': 'msg.cmd.radioStart',
  'radio.stop': 'msg.cmd.radioStop',
};
const VAR_NAMES = ['a', 'b', 'c', 'd'];

/** The keys hostText can produce (tests check that they exist in both dictionaries). */
export const HOST_TEXT_KEYS = Object.freeze([
  ...new Set([...PATTERNS.map((p) => p[1]), ...Object.values(COMMAND_KEYS), 'msg.tr.nextTrack']),
]);

/**
 * Display name of a sound profile from DJState.profiles: built-in ids (club, balanced, night, …) in the current
 * language, custom profiles (and ids this app does not know) with the name the computer sends.
 */
export function profileLabel(p, locale = getLocale()) {
  if (!p) return '';
  const key = `profile.${p.id}`;
  if (!p.custom && typeof p.id === 'string' && hasKey(key, DEFAULT_LOCALE)) return translate(locale, key);
  return p.name || p.id || '';
}

/**
 * `str` (English text from the computer) in `locale` (default: the current language). Known messages are
 * translated with their variable parts (track titles, details) kept; anything else, and English, comes back as is.
 */
export function hostText(str, locale = getLocale()) {
  if (typeof str !== 'string' || !str || locale === DEFAULT_LOCALE) return str;
  for (const [re, key, kinds = []] of PATTERNS) {
    const m = re.exec(str);
    if (!m) continue;
    const vars = {};
    m.slice(1).forEach((part, i) => {
      const kind = kinds[i] || 'raw';
      const v = part ?? '';
      vars[VAR_NAMES[i]] =
        kind === 'cmd'
          ? translate(locale, COMMAND_KEYS[v] || v)
          : kind === 'transition' || kind === 'detail'
            ? hostText(v, locale)
            : kind === 'title' && v === 'the next track'
              ? translate(locale, 'msg.tr.nextTrack')
              : v;
    });
    return translate(locale, key, vars);
  }
  return str;
}
