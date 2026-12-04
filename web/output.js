// Output device picker (CONTRACTS §6 "Output device picker"): lists the audio outputs, routes SONARA's master
// output to the chosen one, remembers it in storage under `sonara.output`, re-applies it on start and falls back to
// the system default (with a notice) when the remembered device is gone.
// No DOM: mediaDevices, the engine and storage are injected, so this runs (and is tested) in Node.

export const OUTPUT_STORAGE_KEY = 'sonara.output';
export const DEFAULT_OUTPUT = Object.freeze({ deviceId: '', label: 'System default' });
export const MAX_DEVICE_ID = 256;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** True for a string that can be a device id ('' = system default). */
export function isValidDeviceId(v) {
  // eslint-disable-next-line no-control-regex
  return typeof v === 'string' && v.length <= MAX_DEVICE_ID && !/[\u0000-\u001f]/.test(v);
}

export class OutputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OutputError';
    this.code = code;
  }
}

/**
 * createOutputManager({ engine, mediaDevices, storage })
 *  - engine: AudioEngine; uses engine.setOutputDevice(id) / engine.listOutputDevices() when the engine provides them,
 *    else AudioContext.setSinkId on engine.context and mediaDevices.enumerateDevices().
 *  - mediaDevices: navigator.mediaDevices (enumerateDevices, getUserMedia, addEventListener('devicechange'))
 *  - storage: { get(key), set(key, value) } with plain-object values (or null)
 */
export function createOutputManager({ engine = null, mediaDevices = null, storage = null } = {}) {
  let current = { ...DEFAULT_OUTPUT };
  let notice = null;
  let devices = null; // last listed [{ deviceId, label }] (default first) or null when never listed
  let labelsKnown = false;
  const listeners = new Set();

  function emit() {
    for (const fn of [...listeners]) {
      try { fn(snapshot()); } catch { /* a broken view must not stop the DJ */ }
    }
  }

  function snapshot() {
    return { current: { ...current }, notice, devices: devices ? devices.map((d) => ({ ...d })) : null, labelsKnown };
  }

  const defaultEntry = () => ({ ...(devices?.[0] || DEFAULT_OUTPUT) });

  function storageGet() {
    try { return storage ? storage.get(OUTPUT_STORAGE_KEY) : null; } catch { return null; }
  }
  function remember(value) {
    try { if (storage) storage.set(OUTPUT_STORAGE_KEY, value); } catch { /* quota / privacy mode */ }
  }

  /** Whether this browser can route Web Audio to a chosen output. */
  function supported() {
    if (typeof engine?.outputCapabilities === 'function') {
      try {
        const c = engine.outputCapabilities() || {};
        return Boolean(c.contextSink || (c.elementSink && c.streamDestination));
      } catch { return false; }
    }
    return typeof engine?.setOutputDevice === 'function' || typeof engine?.context?.setSinkId === 'function';
  }

  async function applySink(deviceId) {
    if (typeof engine?.setOutputDevice === 'function') return engine.setOutputDevice(deviceId);
    const ctx = engine?.context;
    if (typeof ctx?.setSinkId === 'function') return ctx.setSinkId(deviceId);
    throw new OutputError('UNSUPPORTED', 'This browser can’t choose an audio output for SONARA (Chrome 110 or later can).');
  }

  async function rawOutputs() {
    if (typeof engine?.listOutputDevices === 'function') {
      const list = await engine.listOutputDevices();
      if (Array.isArray(list)) return list.map((d) => ({ kind: 'audiooutput', ...d }));
    }
    if (typeof mediaDevices?.enumerateDevices !== 'function') return [];
    return (await mediaDevices.enumerateDevices()).filter((d) => d && d.kind === 'audiooutput');
  }

  /**
   * Lists the outputs: "System default" first, then each device. Chrome hides labels until the page has had
   * microphone permission once; unnamed devices are numbered ("Output 2").
   */
  async function list() {
    let raw = [];
    try { raw = await rawOutputs(); } catch { raw = []; }
    const out = [{ ...DEFAULT_OUTPUT }];
    let n = 0;
    let named = 0;
    let defaultNamed = false;
    for (const d of raw) {
      if (!isObj(d) || typeof d.deviceId !== 'string') continue;
      const text = typeof d.label === 'string' ? d.label.trim() : '';
      // The engine flags names the browser hid (`labelled: false`) and gives them a generic label.
      const labelled = typeof d.labelled === 'boolean' ? d.labelled : text !== '';
      if (d.deviceId === '' || d.deviceId === 'default') {
        if (labelled && text) defaultNamed = true;
        if (d.deviceId === '' && labelled && text) out[0] = { deviceId: '', label: text }; // e.g. "System default (Speakers)"
        continue; // the system default is our first entry
      }
      if (d.deviceId === 'communications' || out.some((o) => o.deviceId === d.deviceId)) continue;
      n += 1;
      if (labelled) named += 1;
      out.push({ deviceId: d.deviceId, label: labelled && text ? text : `Output ${n}` });
    }
    // Before the one-time permission Chrome lists a single anonymous output (empty id and label) and hides the real
    // ones: with nothing but an unnamed default, the names (and devices) are still unknown.
    labelsKnown = n > 0 ? named === n : defaultNamed;
    devices = out;
    const match = out.find((d) => d.deviceId === current.deviceId);
    if (match && match.label !== current.label) current = { ...match };
    emit();
    return out.map((d) => ({ ...d }));
  }

  /**
   * "Show device names": asks for microphone permission once (Chrome reveals device labels only after that), stops
   * the microphone right away, then lists again.
   */
  async function revealLabels() {
    if (typeof engine?.requestDeviceLabels === 'function') {
      try {
        await engine.requestDeviceLabels();
      } catch (err) {
        if (err?.code === 'PERMISSION_DENIED') {
          throw new OutputError('PERMISSION_DENIED', 'Device names need microphone permission once. SONARA never records you.');
        }
        throw new OutputError(err?.code || 'UNSUPPORTED', err?.message || 'This browser can’t show device names.');
      }
      return list();
    }
    if (typeof mediaDevices?.getUserMedia !== 'function') throw new OutputError('UNSUPPORTED', 'This browser can’t show device names.');
    let stream;
    try {
      stream = await mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      throw new OutputError('PERMISSION_DENIED', `Device names need microphone permission once (${err?.message || 'denied'}). SONARA never records you.`);
    }
    for (const t of stream?.getTracks?.() || []) { try { t.stop(); } catch { /* already stopped */ } }
    return list();
  }

  /** Routes the master output to `deviceId` ('' = system default) and remembers it. */
  async function set(deviceId) {
    if (!isValidDeviceId(deviceId)) throw new OutputError('BAD_DEVICE', 'deviceId must be a device id string');
    const id = deviceId === 'default' ? '' : deviceId;
    let target = defaultEntry();
    if (id) {
      const known = await list();
      const found = known.find((d) => d.deviceId === id);
      if (!found) throw new OutputError('NOT_FOUND', 'That output device is not connected');
      target = found;
    }
    const applied = await applySink(id);
    const label = isObj(applied) && typeof applied.label === 'string' && applied.label ? applied.label : target.label;
    current = { deviceId: target.deviceId, label };
    notice = null;
    remember({ deviceId: current.deviceId, label: current.label });
    emit();
    return { ...current };
  }

  /** Falls back to the system default because `lost` disappeared (keeps the remembered choice for when it returns). */
  async function fallBack(lost) {
    try { await applySink(''); } catch { /* the context follows the default anyway */ }
    current = defaultEntry();
    notice = `“${lost.label || 'Your output device'}” is not available, so SONARA plays on the system default output.`;
    emit();
  }

  /** Re-applies the remembered output (at start-up and before a session starts). */
  async function restore() {
    const saved = storageGet();
    if (!isObj(saved) || !isValidDeviceId(saved.deviceId) || saved.deviceId === '' || saved.deviceId === 'default') {
      return { ...current }; // system default: nothing to re-apply
    }
    const known = await list();
    const found = known.find((d) => d.deviceId === saved.deviceId);
    if (!found) { await fallBack({ label: typeof saved.label === 'string' ? saved.label : '' }); return { ...current }; }
    if (found.deviceId === current.deviceId && !notice) return { ...current };
    try {
      await applySink(found.deviceId);
      current = { ...found };
      notice = null;
    } catch (err) {
      await fallBack(found);
      notice = `Couldn’t switch to “${found.label}” (${err?.message || err}); playing on the system default output.`;
    }
    emit();
    return { ...current };
  }

  /** A device was plugged in or out: fall back when ours left, switch back when the remembered one returns. */
  async function onDeviceChange() {
    try { await restore(); } catch { /* keep playing where we are */ }
  }

  function watch() {
    if (typeof mediaDevices?.addEventListener !== 'function') return () => {};
    const fn = () => { onDeviceChange(); };
    mediaDevices.addEventListener('devicechange', fn);
    return () => mediaDevices.removeEventListener?.('devicechange', fn);
  }

  return {
    get current() { return { ...current }; },
    get notice() { return notice; },
    get devices() { return devices ? devices.map((d) => ({ ...d })) : null; },
    get labelsKnown() { return labelsKnown; },
    supported, list, revealLabels, set, restore, watch, onDeviceChange,
    clearNotice() { if (notice) { notice = null; emit(); } },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}
