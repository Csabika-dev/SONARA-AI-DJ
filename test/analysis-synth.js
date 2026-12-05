// Synthetic test signals for the analysis tests (kicks, hats, bass, chords, noise). Deterministic.

export function rng(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Kick drum: pitch sweep 150 -> 50 Hz with exponential decay, starting at time t (s). */
export function addKick(buf, sr, t, amp = 0.8) {
  const start = Math.round(t * sr), len = Math.round(0.25 * sr);
  let phase = 0;
  for (let i = 0; i < len && start + i < buf.length; i++) {
    if (start + i < 0) continue;
    const s = i / sr;
    const f = 50 + 100 * Math.exp(-s * 30);
    phase += (2 * Math.PI * f) / sr;
    buf[start + i] += amp * Math.exp(-s * 12) * Math.sin(phase);
  }
}

/** Closed hi-hat: short decaying noise burst, crude high-pass by differencing. */
export function addHat(buf, sr, t, amp = 0.2, rand = rng(7)) {
  const start = Math.round(t * sr), len = Math.round(0.05 * sr);
  let prev = 0;
  for (let i = 0; i < len && start + i < buf.length; i++) {
    if (start + i < 0) continue;
    const n = rand() * 2 - 1;
    buf[start + i] += amp * Math.exp(-(i / sr) * 80) * (n - prev);
    prev = n;
  }
}

const midiHz = (m) => 440 * 2 ** ((m - 69) / 12);

/** Harmonic tone(s) for MIDI notes from t0 for dur seconds, with 10 ms fades. */
export function addNotes(buf, sr, t0, dur, notes, amp = 0.1) {
  const start = Math.round(t0 * sr), len = Math.round(dur * sr), fade = Math.round(0.01 * sr);
  for (const note of notes) {
    const w = (2 * Math.PI * midiHz(note)) / sr;
    for (let i = 0; i < len && start + i < buf.length; i++) {
      const env = Math.min(1, i / fade, (len - i) / fade);
      const p = w * i;
      buf[start + i] += amp * env * (Math.sin(p) + 0.5 * Math.sin(2 * p) + 0.25 * Math.sin(3 * p));
    }
  }
}

/** Kick on every beat (downbeats accented, `beatsPerBar` beats per bar), hats on off-beats. */
export function beatTrack(bpm, seconds, sr, { offset = 0, accent = true, accentBeat = 0, hats = true, beatsPerBar = 4 } = {}) {
  const buf = new Float32Array(Math.round(seconds * sr));
  const beat = 60 / bpm, rand = rng(3);
  for (let i = 0; offset + i * beat < seconds; i++) {
    addKick(buf, sr, offset + i * beat, accent && i % beatsPerBar === accentBeat ? 0.9 : 0.55);
    if (hats) addHat(buf, sr, offset + (i + 0.5) * beat, 0.15, rand);
  }
  return buf;
}

export function noise(seconds, sr, amp = 0.3, seed = 5) {
  const r = rng(seed), buf = new Float32Array(Math.round(seconds * sr));
  for (let i = 0; i < buf.length; i++) buf[i] = amp * (r() * 2 - 1);
  return buf;
}

export function sine(freq, seconds, sr, amp = 0.5) {
  const buf = new Float32Array(Math.round(seconds * sr));
  for (let i = 0; i < buf.length; i++) buf[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr);
  return buf;
}

/**
 * DJ-style track at `bpm`: quiet intro (hats + soft kick), loud body (kick, bass, hats, chord stabs),
 * breakdown (pad only, no kick/bass), body again, quiet outro. Section times in seconds.
 */
export function structuredTrack(sr, { bpm = 128, intro = 30, body1 = 60, breakdown = 20, body2 = 60, outro = 20 } = {}) {
  const total = intro + body1 + breakdown + body2 + outro;
  const buf = new Float32Array(Math.round(total * sr));
  const beat = 60 / bpm, rand = rng(11);
  const bdStart = intro + body1, bdEnd = bdStart + breakdown, outroStart = bdEnd + body2;
  for (let i = 0; i * beat < total; i++) {
    const t = i * beat;
    const inBody = (t >= intro && t < bdStart) || (t >= bdEnd && t < outroStart);
    const inBreak = t >= bdStart && t < bdEnd;
    if (inBody) {
      addKick(buf, sr, t, i % 4 === 0 ? 0.9 : 0.7);
      addHat(buf, sr, t + beat / 2, 0.2, rand);
      addNotes(buf, sr, t + beat / 2, beat / 2, [33], 0.12); // off-beat bass (A1), quieter than the kick
    } else if (!inBreak) {
      addHat(buf, sr, t + beat / 2, 0.06, rand);            // intro / outro: quiet hats only
      addKick(buf, sr, t, 0.08);
    }
  }
  // Pad through the breakdown and quiet chord stabs in the body (A minor).
  addNotes(buf, sr, bdStart, breakdown, [57, 60, 64], 0.05);
  return { buf, bdStart, bdEnd, outroStart, intro, total };
}
