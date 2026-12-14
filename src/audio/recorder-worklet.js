// AudioWorklet processors (loaded by engine.js with audioWorklet.addModule, served as a plain module from
// /src/audio/recorder-worklet.js: no Blob URLs). The two recorders produce no audio output.
//  - 'sonara-recorder' (deck.record): downmixes its input to mono and posts Float32Array chunks (transferred) to the
//    main thread: { type: 'chunk', chunk, done }.
//  - 'sonara-master-recorder' ("Record this mix" WAV fallback): open-ended stereo, posts
//    { type: 'stereo', left, right } until it gets { type: 'stop' } (then posts the short tail and { type: 'end' }).
//  - 'sonara-looper' (one per deck, in the signal path): beat loops and loop rolls, see looper.js.
import {
  createRecorderCore, createStereoChunker, RECORDER_PROCESSOR, MASTER_RECORDER_PROCESSOR, RENDER_QUANTUM,
} from './recorder.js';
import { createLooperCore, LOOPER_PROCESSOR, MAX_LOOP_S } from './looper.js';

class SonaraRecorderProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { frames, chunkFrames } = (options && options.processorOptions) || {};
    this.stopped = false;
    this.core = createRecorderCore({
      frames,
      chunkFrames,
      emit: (chunk, done) => this.port.postMessage({ type: 'chunk', chunk, done, frame: this.frame }, [chunk.buffer]),
    });
    this.port.onmessage = (event) => {
      if (event.data && event.data.type === 'stop') this.stopped = true;
    };
  }

  process(inputs) {
    if (this.stopped) return false;
    const input = (inputs && inputs[0]) || [];
    const length = (input[0] && input[0].length) || RENDER_QUANTUM;
    this.frame ??= globalThis.currentFrame; // when the recording began, on the context's clock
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

class SonaraLooperProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'loop', defaultValue: 0, minValue: 0, maxValue: MAX_LOOP_S, automationRate: 'a-rate' }];
  }

  constructor() {
    super();
    this.core = createLooperCore({ sampleRate });
  }

  process(inputs, outputs, parameters) {
    const output = outputs[0];
    this.core.process(inputs[0] || [], output, parameters.loop, output[0].length);
    return true; // a loop goes on after its source has ended
  }
}

registerProcessor(LOOPER_PROCESSOR, SonaraLooperProcessor);
registerProcessor(RECORDER_PROCESSOR, SonaraRecorderProcessor);
registerProcessor(MASTER_RECORDER_PROCESSOR, SonaraMasterRecorderProcessor);
