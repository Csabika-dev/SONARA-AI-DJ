// AudioWorklet processors (loaded by engine.js with audioWorklet.addModule, served as a plain module from
// /src/audio/recorder-worklet.js: no Blob URLs). Neither produces audio output.
//  - 'sonara-recorder' (deck.record): downmixes its input to mono and posts Float32Array chunks (transferred) to the
//    main thread: { type: 'chunk', chunk, done }.
//  - 'sonara-master-recorder' ("Record this mix" WAV fallback): open-ended stereo, posts
//    { type: 'stereo', left, right } until it gets { type: 'stop' } (then posts the short tail and { type: 'end' }).
import {
  createRecorderCore, createStereoChunker, RECORDER_PROCESSOR, MASTER_RECORDER_PROCESSOR, RENDER_QUANTUM,
} from './recorder.js';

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

class SonaraMasterRecorderProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { chunkFrames } = (options && options.processorOptions) || {};
    this.stopped = false;
    this.chunker = createStereoChunker({
      chunkFrames,
      emit: (left, right) => this.port.postMessage({ type: 'stereo', left, right }, [left.buffer, right.buffer]),
    });
    this.port.onmessage = (event) => {
      if (!event.data || event.data.type !== 'stop' || this.stopped) return;
      this.stopped = true;
      this.chunker.flush();
      this.port.postMessage({ type: 'end', frames: this.chunker.frames });
    };
  }

  process(inputs) {
    if (this.stopped) return false;
    const input = (inputs && inputs[0]) || [];
    this.chunker.process(input, (input[0] && input[0].length) || RENDER_QUANTUM);
    return true;
  }
}

registerProcessor(RECORDER_PROCESSOR, SonaraRecorderProcessor);
registerProcessor(MASTER_RECORDER_PROCESSOR, SonaraMasterRecorderProcessor);
