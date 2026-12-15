// Jumping a playing song back on its own beat (src/engine/encore.js decides where). A seek is never exact, and on a
// YouTube Music tab it also takes a moment, so the audience never hears it: at the jump the deck's looper repeats the
// bar that was just heard, the song is moved underneath (slip loop), checked against the beat that goes on in the
// loop and set right (a little faster or slower for a moment, nobody hears it then; or another seek), and the loop
// lets go on a downbeat. The drums (beatLayer.js) hold their beat meanwhile.

const SETTLE_S = 0.35;      // after a seek, before the position says where the song really is
const STEADY_S = 0.15;
const TOLERANCE_S = 0.015;  // this far off the beat still sounds like one
const TRIES = 5;
const NUDGE = 0.05;         // how much faster or slower the hidden song runs to catch the beat
const MAX_NUDGE_S = 0.12;   // further off than this: seek again
const MAX_LOOP_BARS = 8;    // then the loop lets go anyway: a long loop is worse than a kick a little off
const MAX_LOOP_S = 11.5;    // the looper holds 12 s (src/audio/looper.js)

const fail = (code, message) => Object.assign(new Error(message), { code });

/**
 * @param {object} o
 * @param {() => number} o.now                    audio clock, s
 * @param {(deck) => number} o.heard              track position that sounds right now
 * @param {(deck) => number} o.rate
 * @param {(deck) => AudioParam|null} o.loopParam the deck's looper length (s), null without a looper
 * @param {(deck, seconds) => Promise|void} o.seek
 * @param {(deck, rate) => void} [o.setRate]     to set the last few ms right without another seek (its time varies)
 * @param {(on: boolean) => void} [o.hold]       drums keep their own beat while true
 * @returns {(deck, { at, to, bar }, { cancelled?: () => boolean }) => Promise<{ offMs, bars }>}
 */
export function createRewinder({ now, heard, rate, loopParam, seek, setRate = null, hold = () => {}, timers = globalThis }) {
  const until = (t) => new Promise((resolve) => {
    const check = () => {
      const left = t - now();
      if (left <= 0.002) resolve();
      else timers.setTimeout(check, Math.min(250, Math.max(1, left * 1000)));
    };
    check();
  });

  /** Wait until the position moves on as it should (a seek has landed and the report is fresh). */
  async function steady(deck, r) {
    for (let i = 0; i < 6; i++) {
      const t = now(), p = heard(deck);
      await until(t + STEADY_S);
      if (Math.abs(heard(deck) - p - (now() - t) * r) < 0.02) return;
    }
  }

  return async function rewind(deck, { at, to, bar }, { cancelled = () => false } = {}) {
    const loop = loopParam(deck);
    if (!loop) throw fail('NO_LOOP', `Deck ${deck} has no looper`);
    const r = rate(deck) || 1;
    const barReal = bar / r;
    if (!(barReal > 0.4 && barReal <= MAX_LOOP_S) || !(at > to)) throw fail('BAD_PLAN', 'Nothing to jump back to');
    const ahead = (at - heard(deck)) / r;
    if (!(ahead > 0.02) || ahead > 10) throw fail('LATE', 'The jump point is not just ahead');
    const tAt = now() + ahead;
    loop.setValueAtTime(barReal, tAt); // from here the bar just heard repeats
    await until(tAt);
    if (cancelled()) { loop.setValueAtTime(0, now()); throw fail('ABORTED', 'Jump cancelled'); }
    hold(true);
    const back = at - to;
    const want = (t) => at + (t - tAt) * r - back; // the beat goes on, `back` seconds earlier in the song
    let lag = 0.05, off = Infinity, bars = 1;
    try {
      for (let i = 0; i < TRIES && !cancelled(); i++) {
        if (setRate && Math.abs(off) <= MAX_NUDGE_S) {
          const seconds = Math.abs(off) / NUDGE;
          setRate(deck, r * (off > 0 ? 1 - NUDGE : 1 + NUDGE));
          try { await until(now() + seconds); } finally { setRate(deck, r); }
        } else {
          const t = now();
          await seek(deck, want(t) + lag * r);
          await until(now() + SETTLE_S);
        }
        await steady(deck, r);
        const was = off;
        off = (heard(deck) - want(now())) / r; // + early, − late (real seconds)
        if (Math.abs(off) <= TOLERANCE_S || now() - tAt > (MAX_LOOP_BARS - 2) * barReal) break;
        if (Math.abs(was) > MAX_NUDGE_S) lag = Math.min(1.5, Math.max(0, lag - off)); // the seek took this long
      }
    } finally {
      // Also after a failed seek: the loop must not go on for ever.
      bars = Math.max(1, Math.ceil((now() + 0.06 - tAt) / barReal));
      const release = tAt + bars * barReal; // on a downbeat of the loop
      loop.setValueAtTime(0, release);
      await until(release);
      hold(false);
    }
    return { offMs: Number.isFinite(off) ? Math.round(off * 1000) : null, bars };
  };
}
