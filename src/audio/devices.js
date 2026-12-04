// Output device selection (CONTRACTS §6 "Output device picker"). Pure helpers + an output router that works on
// injected browser objects (AudioContext, MediaDevices, an <audio> factory), so it is testable in Node.
//
// Paths, in order of preference:
//   'context' — AudioContext.setSinkId (Chrome 110+): the whole graph renders on the chosen device, lowest latency.
//   'element' — master output → MediaStreamAudioDestinationNode → <audio>.setSinkId (older Chrome/Edge).
//   'default' — no sink support: only the system default output is possible.

export const DEFAULT_DEVICE_LABEL = 'System default';

/** '' is the system default everywhere in SONARA ('default', null and undefined map to it). */
export function normalizeDeviceId(deviceId) {
  if (deviceId == null) return '';
  const id = String(deviceId).trim();
  return id === 'default' ? '' : id;
}

export const isDefaultDeviceId = (deviceId) => normalizeDeviceId(deviceId) === '';

/**
 * enumerateDevices() output → `[{ deviceId, label, groupId, isDefault, labelled }]`, audio outputs only, the system
 * default first (deviceId ''), Chrome's 'communications' pseudo-device dropped, duplicates removed. `labelled` is
 * false when the browser hid the real name (no media permission yet); such entries get a generic label.
 */
export function normalizeOutputDevices(raw) {
  const outputs = (Array.isArray(raw) ? raw : []).filter((d) => d && d.kind === 'audiooutput');
  const seen = new Set();
  const list = [];
  let def = null;
  let n = 0;
  for (const d of outputs) {
    const rawId = typeof d.deviceId === 'string' ? d.deviceId : '';
    if (rawId === 'communications') continue;
    const id = normalizeDeviceId(rawId);
    const rawLabel = typeof d.label === 'string' ? d.label.trim() : '';
    if (id === '') {
      if (def) continue;
      const m = /^default\s*[-–:]\s*(.+)$/i.exec(rawLabel);
      def = {
        deviceId: '',
        label: m ? `${DEFAULT_DEVICE_LABEL} (${m[1].trim()})` : DEFAULT_DEVICE_LABEL,
        groupId: typeof d.groupId === 'string' ? d.groupId : '',
        isDefault: true,
        labelled: rawLabel !== '',
      };
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    n += 1;
    list.push({
      deviceId: id,
      label: rawLabel || `Output device ${n}`,
      groupId: typeof d.groupId === 'string' ? d.groupId : '',
      isDefault: false,
      labelled: rawLabel !== '',
    });
  }
  if (!def) {
    def = {
      deviceId: '', label: DEFAULT_DEVICE_LABEL, groupId: '', isDefault: true,
      labelled: list.length > 0 && list.every((d) => d.labelled),
    };
  }
  return [def, ...list];
}

/** True when the UI should offer "Show device names" (some device names are hidden by the browser). */
export function needsDeviceLabels(devices) {
  return !Array.isArray(devices) || devices.length === 0 || devices.some((d) => !d.labelled);
}

/**
 * Which routing path serves `deviceId` given the browser's capabilities; null when it can't be served.
 * `{ deviceId, contextSink, elementSink, streamDestination }` (booleans for the capabilities).
 */
export function chooseOutputPath({ deviceId, contextSink = false, elementSink = false, streamDestination = false }) {
  if (contextSink) return 'context';
  if (isDefaultDeviceId(deviceId)) return 'default';
  if (elementSink && streamDestination) return 'element';
  return null;
}

/** Map a setSinkId / getUserMedia failure to a SONARA error code. */
export function outputErrorCode(err) {
  switch (err && err.name) {
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'DEVICE_NOT_FOUND';
    case 'NotAllowedError':
    case 'SecurityError':
    case 'PermissionDeniedError':
      return 'PERMISSION_DENIED';
    case 'NotSupportedError':
      return 'SINK_UNSUPPORTED';
    default:
      return 'SINK_FAILED';
  }
}

export class OutputDeviceError extends Error {
  constructor(code, message, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = 'OutputDeviceError';
    this.code = code;
  }
}

const deviceError = (code, message, cause) => new OutputDeviceError(code, message, cause);

function safeDisconnect(node, dest) {
  try {
    if (node && typeof node.disconnect === 'function') node.disconnect(dest);
  } catch {
    /* not connected */
  }
}

/**
 * Routes `output` (the engine's last node) to the chosen device.
 * @param {object} o
 * @param {AudioContext} o.context
 * @param {AudioNode} o.output          already connected to context.destination by the engine
 * @param {MediaDevices} [o.mediaDevices]
 * @param {() => HTMLAudioElement} [o.createAudioElement]
 */
export function createOutputRouter({ context: ctx, output, mediaDevices, createAudioElement }) {
  const makeElement = createAudioElement || (() => (typeof globalThis.Audio === 'function' ? new globalThis.Audio() : null));
  let current = { deviceId: '', label: DEFAULT_DEVICE_LABEL, path: 'default' };
  let devices = [];
  let element; // lazily created <audio> for the 'element' path (undefined = not probed yet)
  let streamDest = null; // MediaStreamAudioDestinationNode while the 'element' path is active
  let queue = Promise.resolve();
  let disposed = false;

  function audioElement() {
    if (element === undefined) {
      try {
        element = makeElement() || null;
      } catch {
        element = null;
      }
    }
    return element;
  }

  function capabilities() {
    const el = audioElement();
    return {
      contextSink: typeof ctx.setSinkId === 'function',
      elementSink: !!el && typeof el.setSinkId === 'function',
      streamDestination: typeof ctx.createMediaStreamDestination === 'function',
    };
  }

  function labelFor(deviceId) {
    if (deviceId === '') return devices.find((d) => d.isDefault)?.label || DEFAULT_DEVICE_LABEL;
    return devices.find((d) => d.deviceId === deviceId)?.label ?? null;
  }

  async function listOutputDevices() {
    if (!mediaDevices || typeof mediaDevices.enumerateDevices !== 'function') {
      devices = normalizeOutputDevices([]);
    } else {
      devices = normalizeOutputDevices(await mediaDevices.enumerateDevices());
    }
    return devices.map((d) => ({ ...d }));
  }

  async function requestDeviceLabels() {
    const before = await listOutputDevices();
    if (!needsDeviceLabels(before)) return before;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
      throw deviceError('UNSUPPORTED', 'This browser cannot reveal device names');
    }
    let stream;
    try {
      stream = await mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      throw deviceError(outputErrorCode(err) === 'PERMISSION_DENIED' ? 'PERMISSION_DENIED' : 'GET_USER_MEDIA_FAILED',
        `Could not get permission to show device names (${err?.message || err})`, err);
    } finally {
      // Only the permission is needed: stop the microphone at once.
      for (const t of stream?.getTracks?.() ?? []) {
        try { t.stop(); } catch { /* ignore */ }
      }
    }
    return listOutputDevices();
  }

  /** Back to output → context.destination (rendered on the context's own sink). */
  function useDirect() {
    if (!streamDest) return;
    output.connect(ctx.destination);
    safeDisconnect(output, streamDest);
    if (element) {
      element.pause?.();
      element.srcObject = null;
    }
    streamDest = null;
  }

  async function useElement(deviceId) {
    const el = audioElement();
    if (streamDest) {
      await el.setSinkId(deviceId);
      return;
    }
    const dest = ctx.createMediaStreamDestination();
    el.autoplay = true;
    el.srcObject = dest.stream;
    try {
      await el.setSinkId(deviceId);
    } catch (err) {
      el.srcObject = null;
      throw err;
    }
    output.connect(dest);
    safeDisconnect(output, ctx.destination);
    try {
      await el.play();
    } catch (err) {
      output.connect(ctx.destination);
      safeDisconnect(output, dest);
      el.pause?.();
      el.srcObject = null;
      throw deviceError('PLAYBACK_BLOCKED', 'The browser blocked playback on that device: click anywhere in SONARA and try again', err);
    }
    streamDest = dest;
  }

  async function apply(deviceIdIn) {
    if (disposed) throw deviceError('DISPOSED', 'audio engine disposed');
    const deviceId = normalizeDeviceId(deviceIdIn);
    const path = chooseOutputPath({ deviceId, ...capabilities() });
    if (!path) throw deviceError('SINK_UNSUPPORTED', 'This browser cannot choose an output device (use Chrome or Edge)');
    try {
      if (path === 'context') {
        await ctx.setSinkId(deviceId);
        useDirect();
      } else if (path === 'element') {
        await useElement(deviceId);
      } else {
        useDirect();
      }
    } catch (err) {
      if (err instanceof OutputDeviceError) throw err;
      const code = outputErrorCode(err);
      throw deviceError(code, code === 'DEVICE_NOT_FOUND'
        ? 'That output device is not available any more'
        : `Could not switch the output device (${err?.message || err})`, err);
    }
    if (devices.length === 0 || (deviceId !== '' && labelFor(deviceId) == null)) {
      try { await listOutputDevices(); } catch { /* labels are best effort */ }
    }
    current = { deviceId, label: labelFor(deviceId), path };
    return { ...current };
  }

  return {
    listOutputDevices,
    requestDeviceLabels,
    /** Serialised: concurrent calls apply in order. Resolves `{ deviceId, label, path }`; rejects with `.code`. */
    setOutputDevice(deviceId) {
      const run = queue.then(() => apply(deviceId));
      queue = run.catch(() => {});
      return run;
    },
    current: () => ({ ...current }),
    capabilities,
    dispose() {
      disposed = true;
      useDirect();
    },
  };
}
