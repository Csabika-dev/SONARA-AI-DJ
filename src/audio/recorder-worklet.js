// AudioWorklet processor for deck.record() (loaded by engine.js with audioWorklet.addModule, served as a plain module
// from /src/audio/recorder-worklet.js: no Blob URLs). Downmixes its input to mono and posts Float32Array chunks
// (transferred) to the main thread: { type: 'chunk', chunk, done }. Produces no audio output.
import { createRecorderCore, RECORDER_PROCESSOR, RENDER_QUANTUM } from './recorder.js';

class SonaraRecorderProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { frames, chunkFrames } = (options && options.processorOptions) || {};
    this.stopped = false;
    this.core = createRecorderCore({
      frames,
      chunkFrames,
      emit: (chunk, done) => this.port.postMessage({ type: 'chunk', chunk, done }, [chunk.buffer]),
    });
    this.port.onmessage = (event) => {
      if (event.data && event.data.type === 'stop') this.stopped = true;
    };
  }

  process(inputs) {
    if (this.stopped) return false;
    const input = (inputs && inputs[0]) || [];
    const length = (input[0] && input[0].length) || RENDER_QUANTUM;
    const more = this.core.process(input, length);
    if (!more) this.stopped = true;
    return more;
  }
}

registerProcessor(RECORDER_PROCESSOR, SonaraRecorderProcessor);
