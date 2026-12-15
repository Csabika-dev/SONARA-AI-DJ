// "Techno style" on a performer: keeps the drum machine (src/audio/drumMachine.js) on the beat of the song the audience
// hears. It only drums when it knows where that beat really is (soundDelay.js): a drum machine next to the beat is
// far worse than none.

import { createDrumMachine } from '../audio/drumMachine.js';
import { RESTYLES, asPlayed, createGroove, grooveKit, onDrumGrid } from '../engine/restyle.js';

const TICK_MS = 50;
const LISTEN_S = 5;
const LISTEN_EVERY_S = 10; // once the beat is known
const PATIENCE_S = 30; // no clear beat for this long: the song plays without drums until one turns up

/** Drum level for a song of this loudness (RMS): quiet recordings get quieter drums. */
export const drumLevel = (rms) => Math.min(0.6, Math.max(0.15, rms * 1.75));

/**
 * @param {object} o
 * @param {object} o.engine    audio engine with `context` and `songBus()`
 * @param {object} o.sound     createSoundDelay(): heard(deck), known(deck), level(deck), listen(deck, seconds)
 * @param {(deck) => number} o.rate
 * @param {(deck) => boolean} o.isPlaying  really sounding right now (no ad, not paused)
 * @param {() => boolean} o.isMixing
 * @param {() => boolean} [o.isClashing]  both songs play, at different tempos
 */
export function createBeatLayer({ engine, sound, rate, isPlaying, isMixing, isClashing = () => false, timers = globalThis, log = () => {} }) {
  const machine = createDrumMachine({ context: engine.context, openBus: () => engine.songBus() });
  let on = null; // { deck, part, grid, unsure, listenAt, told }
  let timer = null;

  function tick() {
    if (!on) return;
    const { deck, grid } = on;
    if (on.hold) { // the song jumps underneath a loop (rewind.js): keep the beat that goes on in the loop
      const { beat, at, bpm } = on.hold;
      machine.follow({ beat: beat + ((engine.context.currentTime - at) * bpm) / 60, bpm, steady: true });
      return;
    }
    if (!isPlaying(deck)) { machine.rest(0.1); return; }
    if (isClashing()) { machine.rest(0.3); return; } // back on the first bar of the new song
    const now = engine.context.currentTime, known = sound.known(deck);
    if (!known || now >= on.listenAt) { // again and again: live recordings wander off a constant grid
      on.listenAt = now + LISTEN_EVERY_S;
      sound.listen(deck, LISTEN_S);
    }
    if (!known) {
      if (!machine.playing) return;
      // The beat was clear a moment ago (or in the song before): the grid carries the drums for a while.
      on.unsure ??= now;
      if (now - on.unsure > PATIENCE_S) { machine.rest(2); return; }
    } else on.unsure = null;
    if (!machine.playing && !on.told) { on.told = true; log('info', 'Techno style: found the beat, drums on'); }
    const speed = rate(deck) || 1;
    if (!machine.playing) on.part.level = drumLevel(sound.level(deck));
    machine.follow({ beat: ((sound.heard(deck) - grid.offset) * grid.bpm) / 60, bpm: grid.bpm * speed, steady: isMixing() });
  }

  return {
    get playing() { return machine.playing; },
    /** Drum along with `track` on `deck`; `fit` from fitRestyle. */
    start(deck, track, { style, fit, intensity }) {
      const played = asPlayed(track, fit), g = onDrumGrid(track, fit);
      const level = on?.part.level ?? drumLevel(sound.level(deck));
      const part = { groove: createGroove(played, { style, intensity }), kit: grooveKit(played, style), kitId: `${style}|${track.key ?? ''}`, carve: RESTYLES[style].carve, level };
      const interval = g.structure.beatInterval > 0 ? g.structure.beatInterval : 60 / g.bpm;
      on = { deck, part, grid: { bpm: 60 / interval, offset: g.structure.beatOffset ?? 0 }, unsure: null, listenAt: 0, told: machine.playing };
      machine.setPart(part);
      timer ??= timers.setInterval(tick, TICK_MS);
    },
    /** While true the drums go on at their own beat and ignore where the song is (it jumps back on a loop). */
    hold(yes) {
      if (!on) return;
      if (!yes) { on.hold = null; return; }
      if (on.hold || !machine.playing) return;
      const speed = rate(on.deck) || 1;
      on.hold = { beat: ((sound.heard(on.deck) - on.grid.offset) * on.grid.bpm) / 60, at: engine.context.currentTime, bpm: on.grid.bpm * speed };
    },
    stop(seconds = 1.5) {
      on = null;
      if (timer !== null) timers.clearInterval(timer);
      timer = null;
      machine.rest(seconds);
    },
  };
}
