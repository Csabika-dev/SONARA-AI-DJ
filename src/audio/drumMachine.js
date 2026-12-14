// The live drum machine behind "techno style" (src/engine/restyle.js decides what it plays). It follows the beat of
// whatever the audience hears: `follow()` is told where that song is right now and keeps its own steady clock close to
// it, so a jittery position report never makes a drum early or late. Hits are scheduled ahead on the audio clock.
//
// It owns two things in the engine's graph: the drum bus, and the "song bus" between the decks and the master, where the
// songs lose their low end (carve) and duck under every kick (pump).

import { renderVoice } from './synthVoice.js';

export const VOICE_LEVEL = Object.freeze({ kick: 0.95, bass: 0.5, clap: 0.8, hat: 0.85, openHat: 0.9, perc: 0.7, ride: 0.7, tom: 0.8, crash: 0.9, riser: 0.7 });
const PAN = Object.freeze({ hat: -0.15, openHat: 0.12, perc: 0.25, ride: 0.2, tom: -0.1 });
const STEPS = 4;                 // per beat
const LOOKAHEAD_S = 0.3;
const MAX_LOOKAHEAD_S = 1.5;     // a page in the background gets fewer timer ticks
const CATCH_UP = 0.06;           // share of the phase error corrected per call
const MAX_BEND = 0.02;           // but never hurry or drag more than this: a listener hears a kick 10 ms off its place
const SNAP_BEATS = 0.2;          // further off than this for a while: the song jumped, jump too
const OPEN_HZ = 20;
/** How far the songs go down under a kick, and how long until they are back (beats). */
export const PUMP = Object.freeze({ floor: 0.5, attack: 0.008, release: 0.62 });

/** The songs' low cut (Hz) and level in a bar of the arrangement; `progress` 0..1 through its run. */
export function songShape(role, carve, progress = 0) {
  if (role === 'breakdown') return { hz: 45, level: 1 };                // the song on its own for a moment
  if (role === 'build') return { hz: carve * (0.6 + 2.6 * progress), level: 0.95 };
  return { hz: carve, level: 1 };
}

/**
 * @param {object} o
 * @param {AudioContext} o.context
 * @param {() => { drums: AudioNode, carve: AudioParam[], level: AudioParam, pump: AudioParam }} o.openBus
 */
export function createDrumMachine({ context: ctx, openBus }) {
  let bus = null;
  let part = null;       // { groove, kit, carve, level }
  let clock = null;      // { beat, at, bpm }: the machine's own idea of the song's beat
  let nextStep = null;
  let lastCall = null;
  let offFor = 0;
  let scheduled = [];    // sources that have not started yet
  const buffers = new Map();

  function buffer(voice, pitch, length) {
    const key = `${voice}|${pitch ?? 1}|${length ? length.toFixed(1) : ''}|${part.kitId}`;
    if (!buffers.has(key)) {
      const x = renderVoice(part.kit[voice], ctx.sampleRate, { pitch, length });
      const b = ctx.createBuffer(1, x.length, ctx.sampleRate);
      b.copyToChannel(x, 0);
      if (buffers.size > 60) buffers.clear(); // risers and bass notes of earlier songs
      buffers.set(key, b);
    }
    return buffers.get(key);
  }

  function hit(h, at, barSeconds) {
    if (!part.kit[h.voice]) return;
    const source = ctx.createBufferSource();
    source.buffer = buffer(h.voice, h.pitch, h.bars ? h.bars * barSeconds : undefined);
    const gain = ctx.createGain();
    gain.gain.value = h.velocity * VOICE_LEVEL[h.voice] * part.level;
    source.connect(gain);
    if (PAN[h.voice] && typeof ctx.createStereoPanner === 'function') {
      const pan = ctx.createStereoPanner();
      pan.pan.value = PAN[h.voice];
      gain.connect(pan);
      pan.connect(bus.drums);
    } else gain.connect(bus.drums);
    const entry = { source, at };
    source.onended = () => { scheduled = scheduled.filter((s) => s !== entry); };
    source.start(at);
    scheduled.push(entry);
  }

  function shape({ role, progress, bars }, at, barSeconds) {
    const from = songShape(role, part.carve, progress), to = songShape(role, part.carve, progress + 1 / bars);
    for (const p of bus.carve) {
      p.setValueAtTime(from.hz, at);
      if (to.hz !== from.hz) p.linearRampToValueAtTime(to.hz, at + barSeconds * 0.98);
    }
    bus.level.setValueAtTime(from.level, at);
  }

  function duck(at, beat) {
    bus.pump.setValueAtTime(1, at - 0.001);
    bus.pump.linearRampToValueAtTime(PUMP.floor, at + PUMP.attack);
    bus.pump.linearRampToValueAtTime(1, at + PUMP.release * beat);
  }

  /** Take back what is scheduled but not heard yet. */
  function cancel(from) {
    for (const s of scheduled) if (s.at > from) { try { s.source.stop(); } catch { /* ended */ } }
    scheduled = scheduled.filter((s) => s.at <= from);
    if (!bus) return;
    for (const p of [...bus.carve, bus.level, bus.pump]) p.cancelScheduledValues(from);
  }

  function open(seconds) { // the songs come back as they are
    const t = ctx.currentTime;
    const glide = (p, v) => { p.setValueAtTime(p.value, t); p.linearRampToValueAtTime(v, t + seconds); };
    for (const p of bus.carve) glide(p, OPEN_HZ);
    glide(bus.level, 1);
    glide(bus.pump, 1);
  }

  return {
    get playing() { return clock !== null; },
    /** What to play from now on: { groove, kit, kitId, carve, level }. The beat goes on when the song changes. */
    setPart(next) { part = next; },

    /**
     * Call every ~50 ms. `beat`: where the song is right now, in drum beats on its grid (0 = its first downbeat);
     * `bpm`: how fast it passes; `steady`: no breaks now (a mix is going on).
     */
    follow({ beat, bpm, steady = false }) {
      if (!part || !Number.isFinite(beat) || !(bpm > 0)) return;
      const now = ctx.currentTime;
      const gap = lastCall === null ? 0 : now - lastCall;
      lastCall = now;
      bus ??= openBus();
      if (clock) {
        const mine = clock.beat + ((now - clock.at) * clock.bpm) / 60;
        const diff = beat - mine;
        const whole = Math.round(diff), part_ = diff - whole; // another song: same beat, other bar number
        offFor = Math.abs(part_) > SNAP_BEATS ? offFor + gap : 0;
        if (offFor > 0.6) { this.rest(0.02); return; }
        if (whole !== 0 && nextStep !== null) nextStep += whole * STEPS;
        const bend = (MAX_BEND * gap * bpm) / 60;
        clock = { beat: mine + whole + Math.max(-bend, Math.min(bend, part_ * CATCH_UP)), at: now, bpm };
      } else {
        clock = { beat, at: now, bpm };
        offFor = 0;
        nextStep = Math.ceil(beat / 4) * 4 * STEPS; // come in on a bar
      }
      const second = 60 / clock.bpm; // per beat
      const horizon = now + Math.min(MAX_LOOKAHEAD_S, Math.max(LOOKAHEAD_S, gap * 2.5));
      for (;;) {
        const at = clock.at + (nextStep / STEPS - clock.beat) * second;
        if (at > horizon) break;
        if (at > now + 0.005 && nextStep >= 0) {
          const step = nextStep % 16;
          const bar = part.groove.bar(Math.floor(nextStep / 16), { steady });
          if (step === 0) shape(bar, at, 4 * second);
          for (const h of bar.hits) {
            if (h.step !== step) continue;
            hit(h, at + (h.offset * second) / STEPS, 4 * second);
            if (h.voice === 'kick') duck(at, second);
          }
        }
        nextStep++;
      }
    },

    /** Stop drumming; the songs get their own low end back over `seconds`. */
    rest(seconds = 0.4) {
      if (!clock) return;
      clock = null;
      nextStep = null;
      lastCall = null;
      offFor = 0;
      cancel(ctx.currentTime + 0.005);
      open(seconds);
    },
  };
}
