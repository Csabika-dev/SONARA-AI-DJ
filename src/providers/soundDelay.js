// What the audience hears of a YouTube Music deck, as opposed to what its tab reports (see src/audio/beatLag.js).
//
// - listen(deck) records a few seconds of the deck (before its fader, so also while it is still silent) and updates
//   how far its sound is behind the reported position, for this track on this deck.
// - heard(deck) is the position that is sounding right now: what cuts, loops and the beat lock go by.
// - started(deck, …) / startDelay(deck): how long a tab takes from "play" until its sound is here, learned from the
//   last starts, so that play can be sent that much earlier.
import { createLagTracker, measureBeatLag } from '../audio/beatLag.js';

const MAX_START_DELAY_S = 0.8;
const RATE_STEADY = 0.006; // a recording during a bigger rate change says nothing exact
const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const gridOf = (t) => ({ beatInterval: t.structure?.beatInterval > 0 ? t.structure.beatInterval : 60 / t.bpm, beatOffset: t.structure?.beatOffset ?? 0 });

/**
 * @param {object} o
 * @param {(deck) => number} o.position  reported (extrapolated) position, s
 * @param {(deck) => number} o.rate
 * @param {(deck) => object|null} o.track  the analysed track on the deck, or null when there is nothing to measure
 * @param {(deck, seconds) => Promise<Float32Array>} o.record  resolves mono samples with sampleRate and startTime
 * @param {() => number} o.now  audio clock, s
 * @param {boolean} [o.carry]  the delay belongs to the player (a browser tab), so it is a good guess for the next track;
 *   false for files: there only the last few ms of this track's grid are measured, and it is good enough until then
 */
export function createSoundDelay({ position, rate, track, record, now, carry = true, log = () => {} }) {
  const newDeck = () => ({ tracker: createLagTracker(carry ? undefined : { expected: 0 }), usual: null, starts: [], busy: false, seq: 0, level: 0.2 });
  const decks = { A: newDeck(), B: newDeck() };
  const other = (d) => (d === 'A' ? 'B' : 'A');

  /** Seconds the deck's sound is behind its reported position: measured now, else as with earlier tracks, else 0. */
  const lag = (deck) => decks[deck].tracker.value ?? decks[deck].usual ?? decks[other(deck)].usual ?? 0;
  const heard = (deck) => position(deck) - lag(deck) * (rate(deck) || 1);

  /** A new track is on the deck: its beat grid may be off by a different amount, so measure again. */
  function reset(deck) {
    const d = decks[deck];
    d.seq++;
    d.tracker.reset(d.usual ?? decks[other(deck)].usual ?? undefined);
  }

  async function listen(deck, seconds) {
    const d = decks[deck];
    const t = track(deck);
    if (d.busy || !t) return false;
    d.busy = true;
    const seq = d.seq;
    const speed = rate(deck) || 1;
    const clock = now(), reported = position(deck);
    try {
      const samples = await record(deck, seconds);
      if (seq !== d.seq || track(deck) !== t || !Number.isFinite(samples?.startTime)) return false;
      if (Math.abs((rate(deck) || 1) - speed) > RATE_STEADY) return false;
      // Nothing may have jumped meanwhile (a seek, an ad, a stall).
      if (Math.abs(position(deck) - reported - (now() - clock) * speed) > 0.15) return false;
      let power = 0;
      for (const v of samples) power += v * v;
      d.level = Math.sqrt(power / Math.max(1, samples.length));
      const m = measureBeatLag(samples, {
        sampleRate: samples.sampleRate, position: reported + (samples.startTime - clock) * speed, rate: speed, ...gridOf(t), expected: d.tracker.expected,
      });
      const before = d.tracker.value;
      const value = d.tracker.add(m);
      if (value !== null) {
        if (carry) d.usual = d.usual === null ? value : d.usual * 0.7 + value * 0.3;
        if (before === null) log('info', `Deck ${deck} sounds ${Math.round(value * 1000)} ms behind its tab: corrected`);
      }
      return value !== null;
    } catch {
      return false; // stopped, reloaded, capture ended: there will be another chance
    } finally {
      d.busy = false;
    }
  }

  const startDelay = (deck) => {
    const starts = decks[deck].starts.length ? decks[deck].starts : decks[other(deck)].starts;
    return starts.length ? Math.min(MAX_START_DELAY_S, Math.max(0, median(starts) + lag(deck))) : 0;
  };

  /** The deck was told to play from `cue` at clock time `at` and runs since: learn how long the tab took to start. */
  function started(deck, { at, cue }) {
    const speed = rate(deck) || 1;
    const delay = now() - at - (position(deck) - cue) / speed;
    if (!Number.isFinite(delay) || delay < -0.2 || delay > 3) return;
    const d = decks[deck];
    d.starts = [...d.starts, Math.max(0, delay)].slice(-5);
  }

  /** Is it known where this track's beat is heard? / How loud is the track (RMS of the last recording)? */
  const known = (deck) => !carry || decks[deck].tracker.value !== null;
  const level = (deck) => decks[deck].level;

  return { lag, heard, known, level, reset, listen, startDelay, started };
}
