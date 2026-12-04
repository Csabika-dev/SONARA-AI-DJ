// Musical key helpers built on the Camelot wheel (the system DJs use for harmonic mixing).
// Pure functions, no dependencies: used by the analysis code, the selector and the transition planner.

export const PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT_ALIASES = { Db: 'C#', Eb: 'D#', Gb: 'F#', Ab: 'G#', Bb: 'A#', Cb: 'B', Fb: 'E', 'E#': 'F', 'B#': 'C' };

const mod = (n, m) => ((n % m) + m) % m;

/** Pitch class (0-11) of a note name such as "A", "F#" or "Bb". */
export function pitchClass(name) {
  const n = FLAT_ALIASES[name] || name;
  const pc = PITCH_NAMES.indexOf(n);
  if (pc < 0) throw new Error(`Unknown note: ${name}`);
  return pc;
}

/** Camelot code ("8A") for a pitch class and mode ("major" | "minor"). */
export function toCamelot(pc, mode) {
  const majorPc = mode === 'minor' ? mod(pc + 3, 12) : mod(pc, 12);
  const number = mod(majorPc * 7 + 7, 12) + 1;
  return `${number}${mode === 'minor' ? 'A' : 'B'}`;
}

/** Parse "8A" -> { number: 8, letter: 'A' }, or null when invalid/unknown. */
export function parseCamelot(code) {
  if (typeof code !== 'string') return null;
  const m = /^(1[0-2]|[1-9])([AB])$/i.exec(code.trim());
  return m ? { number: +m[1], letter: m[2].toUpperCase() } : null;
}

/** Camelot code -> { pc, mode, name } (e.g. "8A" -> A minor). */
export function fromCamelot(code) {
  const c = parseCamelot(code);
  if (!c) return null;
  const majorPc = mod(7 * (c.number - 8), 12);
  const mode = c.letter === 'A' ? 'minor' : 'major';
  const pc = mode === 'minor' ? mod(majorPc + 9, 12) : majorPc;
  return { pc, mode, name: `${PITCH_NAMES[pc]}${mode === 'minor' ? 'm' : ''}` };
}

/** Key name ("Am", "F#", "Bbm") -> Camelot code. */
export function keyNameToCamelot(name) {
  const m = /^([A-G][#b]?)(m|min|minor)?$/.exec(String(name).trim());
  if (!m) return null;
  return toCamelot(pitchClass(m[1]), m[2] ? 'minor' : 'major');
}

/** Transpose a Camelot key by a number of semitones (what a tempo change does without key-lock). */
export function transposeCamelot(code, semitones) {
  const k = fromCamelot(code);
  if (!k) return null;
  return toCamelot(k.pc + Math.round(semitones), k.mode);
}

/**
 * Harmonic compatibility between two keys, 0 (clash) .. 1 (same key).
 * Unknown keys return `unknown` (default 0.5) so unanalysed tracks are neither favoured nor banned.
 */
export function harmonicScore(a, b, unknown = 0.5) {
  const x = parseCamelot(a), y = parseCamelot(b);
  if (!x || !y) return unknown;
  const raw = Math.abs(x.number - y.number);
  const dn = Math.min(raw, 12 - raw);
  if (x.letter === y.letter) {
    if (dn === 0) return 1;      // same key
    if (dn === 1) return 0.9;    // adjacent on the wheel: perfect fifth up/down
    if (dn === 2) return 0.6;    // "energy boost" (whole step)
    return Math.max(0.05, 0.35 - 0.06 * dn);
  }
  if (dn === 0) return 0.85;     // relative major/minor
  if (dn === 1) return 0.5;      // diagonal mood shift
  return Math.max(0.05, 0.25 - 0.05 * dn);
}

/** Human label for the relationship, used in the UI ("Same key", "Relative minor"...). */
export function harmonicLabel(a, b) {
  const s = harmonicScore(a, b, -1);
  if (s < 0) return 'Key unknown';
  if (s === 1) return 'Same key';
  if (s >= 0.9) return 'Harmonic neighbour';
  if (s >= 0.85) return 'Relative key';
  if (s >= 0.6) return 'Energy boost';
  if (s >= 0.5) return 'Mood shift';
  return 'Key clash';
}
