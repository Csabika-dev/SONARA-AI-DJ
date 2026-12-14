// Beat looper of a deck (pure, Node-testable core; the AudioWorklet wrapper is in recorder-worklet.js).
//
// One automatable value, `loop` (seconds): 0 = the deck plays through; L > 0 = the last L seconds that were heard
// repeat until the value changes. Because it repeats what was *heard*, loops nest: 4 beats → 1 beat → ½ beat is a
// loop roll. The deck's source keeps running underneath ("slip mode"): back to 0 and the track is where it would
// have been, still on the beat. It works on the sound itself, so local files and captured streams behave the same.

export const LOOPER_PROCESSOR = 'sonara-looper';
export const MAX_LOOP_S = 12;
export const MIN_LOOP_S = 0.02;
const XFADE_S = 0.004; // crossfade between two sources (live / loop / shorter loop): no clicks at the edits

/**
 * → { process(inputs, outputs, loop, frames) }. `loop` is an a-rate parameter array (length 1 when constant).
 *
 * A loop of N samples reads N samples back in the ring of *output* samples: out[n] = out[n − N]. No copy, no freeze,
 * and the crossfade written at the first edit comes round again at every seam.
 */
export function createLooperCore({ sampleRate, maxSeconds = MAX_LOOP_S, channels = 2 } = {}) {
  const size = Math.ceil(maxSeconds * sampleRate) + 1;
  const ring = Array.from({ length: channels }, () => new Float32Array(size));
  const fade = Math.max(1, Math.round(XFADE_S * sampleRate));
  let w = 0;         // next write index
  let written = 0;   // samples in the ring (≤ size)
  let current = 0;   // loop length in samples, 0 = live
  let previous = 0;
  let fading = 0;    // samples of crossfade left

  function lengthFor(seconds) {
    if (!(seconds >= MIN_LOOP_S)) return 0;
    const n = Math.min(size - 1, Math.round(seconds * sampleRate));
    return n <= written ? n : 0; // not enough heard yet: keep playing
  }

  const back = (buf, n) => buf[w - n < 0 ? w - n + size : w - n];

  return {
    get looping() { return current > 0; },
    process(input, output, loop, frames) {
      let wanted = NaN;
      for (let i = 0; i < frames; i++) {
        const value = loop.length > 1 ? loop[i] : loop[0];
        if (value !== wanted) {
          wanted = value;
          const n = lengthFor(value);
          if (n !== current) {
            previous = current;
            current = n;
            fading = Math.min(fade, n || fade);
          }
        }
        const mix = fading > 0 ? fading / (fade + 1) : 0;
        for (let c = 0; c < channels; c++) {
          const source = input[c] || input[0];
          const live = source ? source[i] : 0;
          const buf = ring[c];
          let y = current ? back(buf, current) : live;
          if (mix > 0) y += ((previous ? back(buf, previous) : live) - y) * mix;
          buf[w] = y;
          if (output[c]) output[c][i] = y;
        }
        if (fading > 0) fading--;
        w = w + 1 === size ? 0 : w + 1;
        if (written < size) written++;
      }
    },
  };
}
