// Fakes for the browser-side audio engine tests (capture streams, recorder taps, output devices).
// Not a test file itself (no .test.js suffix).

export class FakeParam {
  constructor(value) { this.value = value; this.calls = []; }
  setTargetAtTime(v, t) { this.value = v; this.calls.push(['target', v, t]); }
  setValueAtTime(v, t) { this.value = v; this.calls.push(['set', v, t]); }
  cancelScheduledValues(t) { this.calls.push(['cancel', t]); }
  linearRampToValueAtTime(v, t) { this.calls.push(['linear', v, t]); }
  exponentialRampToValueAtTime(v, t) { this.calls.push(['exp', v, t]); }
}

export class FakeNode {
  constructor(kind, params = {}) {
    this.kind = kind;
    this.outputs = [];
    for (const [k, v] of Object.entries(params)) this[k] = new FakeParam(v);
  }
  connect(dest, output = 0, input = 0) { this.outputs.push({ dest, output, input }); return dest; }
  disconnect(dest) {
    if (dest === undefined) { this.outputs = []; return; }
    const before = this.outputs.length;
    this.outputs = this.outputs.filter((o) => o.dest !== dest);
    if (before === this.outputs.length) throw new Error('InvalidAccessError: not connected');
  }
}

export class FakeTrack {
  constructor() { this.readyState = 'live'; this.listeners = {}; this.stopped = false; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn); }
  stop() { this.stopped = true; this.readyState = 'ended'; }
  end() { this.readyState = 'ended'; for (const fn of [...(this.listeners.ended ?? [])]) fn(); }
}

export class FakeStream {
  constructor(tracks = [new FakeTrack()]) { this.tracks = tracks; }
  getAudioTracks() { return this.tracks; }
  getTracks() { return this.tracks; }
}

export class FakeAudio {
  constructor() {
    this.listeners = {};
    this.paused = true;
    this.ended = false;
    this.duration = NaN;
    this.readyState = 0;
    this.playbackRate = 1;
    this._time = 0;
  }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn); }
  emit(type) { for (const fn of [...(this.listeners[type] ?? [])]) { this.removeEventListener(type, fn); fn(); } }
  get currentTime() { return this._time; }
  set currentTime(t) { this._time = t; queueMicrotask(() => this.emit('seeked')); }
  load() {
    queueMicrotask(() => {
      if (this.src.includes('broken')) { this.error = { code: 4, message: 'unsupported' }; this.emit('error'); return; }
      this.duration = 240; this.readyState = 4; this.emit('loadedmetadata');
    });
  }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
}

/** Fake MediaStreamAudioDestinationNode-capable <audio> with setSinkId. */
export class FakeSinkAudio extends FakeAudio {
  constructor({ failSink = null, failPlay = false } = {}) {
    super();
    this.sinkId = '';
    this.failSink = failSink;
    this.failPlay = failPlay;
    this.srcObject = null;
  }
  async setSinkId(id) {
    if (this.failSink) { const e = new Error('no device'); e.name = this.failSink; throw e; }
    this.sinkId = id;
  }
  play() {
    if (this.failPlay) { const e = new Error('autoplay'); e.name = 'NotAllowedError'; return Promise.reject(e); }
    return super.play();
  }
}

export function fakeContext({
  sample = 0.1, sampleRate = 8000, worklet = true, workletError = null, scriptProcessor = true, setSinkId = false, streamDestination = true,
} = {}) {
  const ctx = {
    sampleRate, currentTime: 1, state: 'running', analyserSample: sample,
    nodes: [],
    destination: new FakeNode('destination'),
    add(node) { this.nodes.push(node); return node; },
    createGain() { return this.add(new FakeNode('gain', { gain: 1 })); },
    createBiquadFilter() {
      const n = new FakeNode('biquad', { frequency: 350, Q: 1, gain: 0 });
      n.type = 'lowpass';
      return this.add(n);
    },
    createDelay(max) { const n = new FakeNode('delay', { delayTime: 0 }); n.max = max; return this.add(n); },
    createWaveShaper() { return this.add(new FakeNode('shaper')); },
    createDynamicsCompressor() {
      const n = new FakeNode('compressor', { threshold: -24, ratio: 12, attack: 0.003, release: 0.25, knee: 30 });
      n.reduction = -2.5;
      return this.add(n);
    },
    createConvolver() { return this.add(new FakeNode('convolver')); },
    createBuffer(channels, length) { return { channels, length, copyToChannel() {} }; },
    createChannelSplitter() { return this.add(new FakeNode('splitter')); },
    createChannelMerger() { return this.add(new FakeNode('merger')); },
    createAnalyser() {
      const n = new FakeNode('analyser');
      n.getFloatTimeDomainData = (buf) => {
        for (let i = 0; i < buf.length; i++) buf[i] = ctx.analyserSample * (i % 2 ? 1 : -1);
      };
      return this.add(n);
    },
    createMediaElementSource(el) { const n = new FakeNode('source'); n.element = el; return this.add(n); },
    createMediaStreamSource(stream) { const n = new FakeNode('streamSource'); n.stream = stream; return this.add(n); },
    resume() { this.state = 'running'; return Promise.resolve(); },
    close() { this.state = 'closed'; return Promise.resolve(); },
  };
  if (streamDestination) {
    ctx.createMediaStreamDestination = function createMediaStreamDestination() {
      const n = new FakeNode('streamDestination');
      n.stream = new FakeStream();
      return this.add(n);
    };
  }
  if (scriptProcessor) {
    ctx.createScriptProcessor = function createScriptProcessor(bufferSize, inCh, outCh) {
      const n = new FakeNode('scriptProcessor');
      Object.assign(n, { bufferSize, inCh, outCh, onaudioprocess: null });
      return this.add(n);
    };
  }
  if (worklet) {
    ctx.audioWorklet = {
      modules: [],
      addModule(url) { this.modules.push(url); return workletError ? Promise.reject(workletError) : Promise.resolve(); },
    };
  }
  if (setSinkId) {
    ctx.sinkId = '';
    ctx.sinkCalls = [];
    ctx.setSinkId = async (id) => {
      ctx.sinkCalls.push(id);
      if (id === 'gone') { const e = new Error('not found'); e.name = 'NotFoundError'; throw e; }
      ctx.sinkId = id;
    };
  }
  return ctx;
}

/** Drive a fake ScriptProcessor once with `channels` (array of Float32Array). Returns the output buffer data. */
export function runScriptProcessor(node, channels) {
  const length = channels[0].length;
  const out = new Float32Array(length).fill(0.5); // garbage the processor must clear
  node.onaudioprocess({
    inputBuffer: { numberOfChannels: channels.length, length, getChannelData: (c) => channels[c] },
    outputBuffer: { numberOfChannels: 1, getChannelData: () => out },
  });
  return out;
}

export function reachable(from, to, { avoid = () => false } = {}, seen = new Set()) {
  if (from === to) return true;
  if (seen.has(from) || avoid(from)) return false;
  seen.add(from);
  return from.outputs.some((o) => reachable(o.dest, to, { avoid }, seen));
}

/** Fake MediaDevices for the output router. */
export function fakeMediaDevices({ devices = [], labelledAfterPermission = null, deny = false } = {}) {
  const md = {
    granted: false,
    gumCalls: 0,
    streams: [],
    async enumerateDevices() {
      return (md.granted && labelledAfterPermission) ? labelledAfterPermission : devices;
    },
    async getUserMedia(constraints) {
      md.gumCalls += 1;
      md.lastConstraints = constraints;
      if (deny) { const e = new Error('denied'); e.name = 'NotAllowedError'; throw e; }
      md.granted = true;
      const s = new FakeStream();
      md.streams.push(s);
      return s;
    },
  };
  return md;
}

export const WINDOWS_DEVICES_LABELLED = [
  { kind: 'audioinput', deviceId: 'default', label: 'Default - Microphone', groupId: 'g0' },
  { kind: 'audiooutput', deviceId: 'default', label: 'Default - Speakers (Realtek(R) Audio)', groupId: 'g1' },
  { kind: 'audiooutput', deviceId: 'communications', label: 'Communications - Headset (USB)', groupId: 'g2' },
  { kind: 'audiooutput', deviceId: 'spk1', label: 'Speakers (Realtek(R) Audio)', groupId: 'g1' },
  { kind: 'audiooutput', deviceId: 'usb2', label: 'Headset (USB)', groupId: 'g2' },
  { kind: 'audiooutput', deviceId: 'usb2', label: 'Headset (USB)', groupId: 'g2' },
];

export const DEVICES_UNLABELLED = [
  { kind: 'audiooutput', deviceId: '', label: '', groupId: '' },
];
