// How late does a deck really sound? (pure, Node-testable)
//
// With YouTube Music capture SONARA only knows what a tab *reports*: where its player is. The sound itself arrives later
// (the tab's output, the capture, the report's own journey), and the track's beat grid can be a little off as well.
// Cuts, bass swaps and the beat lock must follow the sound. So: record a few seconds of the deck, look where the beats
// really are, and compare them with where the reported position and the analysed grid put them.

const HOP_S = 0.004;
const FRAME_S = 0.016;
export const LAG_MIN_S = -0.06;
export const LAG_MAX_S = 0.3;
export const EXPECTED_LAG_S = 0.1;
/** Below this the recording has no clear beat (breakdown, speech, silence) and the result must be ignored. */
export const MIN_CONFIDENCE = 0.35;

/** Onset strength every HOP_S: rises of the bass and of the whole signal (log energy, half-wave rectified). */
function onsets(x, sampleRate) {
  const hop = Math.round(HOP_S * sampleRate), frame = Math.round(FRAME_S * sampleRate);
  const n = Math.floor((x.length - frame) / hop);
  if (n < 8) return null;
  const a = 1 - Math.exp((-2 * Math.PI * 150) / sampleRate);
  const low = new Float32Array(x.length);
  for (let i = 0, p = 0, q = 0; i < x.length; i++) { p += a * (x[i] - p); q += a * (p - q); low[i] = q; }
  const env = new Float32Array(n);
  for (const [signal, weight] of [[low, 1], [x, 0.6]]) {
    const e = new Float32Array(n);
    let peak = 0;
    for (let k = 0; k < n; k++) {
      let s = 0;
      for (let i = k * hop, end = i + frame; i < end; i++) s += signal[i] * signal[i];
      e[k] = Math.sqrt(s / frame);
      peak = Math.max(peak, e[k]);
    }
    if (!(peak > 1e-4)) continue;
    const floor = peak * 0.02;
    for (let k = 2; k < n; k++) env[k] += weight * Math.max(0, Math.log((e[k] + floor) / (e[k - 2] + floor)));
  }
  return { env, hop: hop / sampleRate, centre: frame / 2 / sampleRate };
}

const near = (d) => 1 / (1 + (d / 0.12) ** 2);

/**
 * @param {Float32Array} samples  mono recording of the deck (a few seconds)
 * @param {object} o
 * @param {number} o.sampleRate
 * @param {number} o.position      reported track position at the first sample (s)
 * @param {number} [o.rate]        playback rate during the recording
 * @param {number} o.beatInterval  s, from the analysis
 * @param {number} o.beatOffset    s, from the analysis
 * @param {number} [o.expected]    what was measured before (s): settles which beat is meant when both are possible
 * @returns {{ lag: number, confidence: number } | null}  lag in seconds of real time; > 0: the sound is behind
 */
export function measureBeatLag(samples, { sampleRate, position, rate = 1, beatInterval, beatOffset = 0, expected = EXPECTED_LAG_S }) {
  const beat = beatInterval / rate; // real time between two beats
  if (!samples?.length || !(beat > 0.2) || !(samples.length / sampleRate > 4 * beat) || !Number.isFinite(position)) return null;
  const o = onsets(samples, sampleRate);
  if (!o) return null;
  // Time in the recording at which the report and the grid expect the first beat.
  const first = ((((beatOffset - position) / rate) % beat) + beat) % beat;
  const width = Math.min(LAG_MAX_S - LAG_MIN_S, beat * 0.9);
  const from = Math.max(LAG_MIN_S, Math.min(LAG_MAX_S - width, expected - width / 2));
  const steps = Math.round(width / HOP_S) + 1;
  const at = (t) => { // onset strength at time t, interpolated
    const p = (t - o.centre) / o.hop, k = Math.floor(p), f = p - k;
    return k < 0 || k + 1 >= o.env.length ? NaN : o.env[k] * (1 - f) + o.env[k + 1] * f;
  };
  const folded = new Float32Array(steps);
  for (let s = 0; s < steps; s++) {
    let sum = 0, count = 0;
    for (let t = first + from + s * HOP_S; t < samples.length / sampleRate; t += beat) {
      const v = at(t);
      if (Number.isFinite(v)) { sum += Math.min(v, 2.5); count++; }
    }
    folded[s] = count >= 3 ? sum / count : 0;
  }
  // A little smoothing: drummers and compressors spread an onset over ~20 ms.
  // Likelier near what is expected: an off-beat hit has to be much stronger to be taken for the beat.
  const score = folded.map((v, i) => ((v * 2 + (folded[i - 1] ?? v) + (folded[i + 1] ?? v)) / 4) * near(from + i * HOP_S - expected));
  let best = 0;
  for (let s = 1; s < steps; s++) if (score[s] > score[best]) best = s;
  const average = score.reduce((a, v) => a + v, 0) / steps;
  if (!(score[best] > 0)) return null;
  const [l, c, r] = [score[best - 1] ?? 0, score[best], score[best + 1] ?? 0];
  const bend = l - 2 * c + r;
  const fine = bend < 0 ? Math.max(-0.5, Math.min(0.5, (l - r) / (2 * bend))) : 0;
  const edge = best === 0 || best === steps - 1;
  return { lag: from + (best + fine) * HOP_S, confidence: edge ? 0 : Math.max(0, 1 - average / c) };
}

const AGREE_S = 0.025;

/**
 * Turns single measurements into a value worth acting on. A drummer who plays around the beat, or a window full of
 * off-beats, gives a wrong answer now and then, but wrong answers disagree with each other: the tracker only has a
 * `value` while most of the recent measurements say the same thing.
 * → { add(measurement), value: seconds | null, expected, reset() }
 */
export function createLagTracker({ keep = 6, expected = EXPECTED_LAG_S } = {}) {
  let recent = [];
  let value = null;
  return {
    get value() { return value; },
    /** Where to look next. */
    get expected() { return value ?? expected; },
    add(m) {
      if (!m || !(m.confidence >= MIN_CONFIDENCE) || !Number.isFinite(m.lag)) return value;
      recent = [...recent, m.lag].slice(-keep);
      let best = [];
      for (const centre of recent) {
        const near = recent.filter((v) => Math.abs(v - centre) <= AGREE_S);
        if (near.length > best.length) best = near;
      }
      value = best.length >= 2 && best.length > recent.length / 2 ? best.reduce((a, v) => a + v, 0) / best.length : null;
      return value;
    },
    reset(next = expected) { recent = []; value = null; expected = next; },
  };
}
