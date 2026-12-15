// Playing a song on when the next one is not ready in time (a long pre-listen on YouTube Music, a slow analysis):
// near its end the song jumps back a few phrases on its own beat, like a DJ with a second copy of the record, and
// plays that part again, in techno style when it fits (session.js). Pure: where to jump from and where to.

const BEATS = 4;
const MIN_BACK_S = 45;   // a shorter repeat is heard as a mistake, not as more of the song
const MAX_BACK_S = 150;
const END_GUARD_S = 6;   // a tab that reaches its end stops: jump well before it
const LOOSE_MS = 90;     // as restyle.js: a wandering beat has no bar to jump on

/**
 * Where to jump back in `track`: → { at, to, bar } in track seconds, both on downbeats of its grid (`at − to` is a
 * whole number of phrases where it can be), or null when the song has no grid to jump on or is too short.
 * `from`: the jump must not come before this track time. The song's own outro is the natural place, else its end.
 */
export function planEncore(track, { from = 0 } = {}) {
  const s = track?.structure ?? {};
  const beat = s.beatInterval > 0 ? s.beatInterval : track?.bpm > 0 ? 60 / track.bpm : 0;
  const duration = track?.duration;
  if (!(beat > 0) || !(duration > 0) || track.driftMs > LOOSE_MS) return null;
  const offset = Number.isFinite(s.beatOffset) ? s.beatOffset : 0;
  const bar = BEATS * beat;
  const phrase = (s.phraseBeats > 0 ? s.phraseBeats : 32) * beat;
  const downbeat = (t, round = Math.round) => offset + round((t - offset) / bar) * bar;

  const last = downbeat(duration - END_GUARD_S, Math.floor);
  const outro = s.outroStart > 0 ? downbeat(s.outroStart) : Infinity;
  const at = outro <= last && outro >= from ? outro : last;
  if (!(at >= from)) return null;

  // Back to a drop of the song if one lies in reach (the best part to hear again), else whole phrases back.
  const start = Math.max(offset, s.introEnd > 0 ? s.introEnd : 0);
  const drops = (Array.isArray(s.drops) ? s.drops : [])
    .map((d) => (Number.isFinite(d) ? d : d?.time ?? d?.start))
    .filter((d) => Number.isFinite(d))
    .map((d) => downbeat(d))
    .filter((d) => d >= start && at - d >= MIN_BACK_S && at - d <= MAX_BACK_S);
  let to = drops.length ? Math.max(...drops) : NaN;
  if (!Number.isFinite(to)) {
    const phrases = Math.max(1, Math.ceil(MIN_BACK_S / phrase));
    to = at - phrases * phrase;
    if (at - to > MAX_BACK_S) to = at - Math.ceil(MIN_BACK_S / bar) * bar;
  }
  to = at - Math.round((at - to) / bar) * bar; // a whole number of bars back: the beat goes on
  if (to < start - 0.01 || at - to < MIN_BACK_S - bar) return null;
  return { at, to, bar };
}
