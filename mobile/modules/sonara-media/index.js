// JS side of the local "SonaraMedia" native module (Android only): a media session that puts SONARA on the
// lock screen, lets the phone's volume keys set SONARA's volume, and an experimental rear-screen remote.
// When the module is not in the build (Expo Go, iOS, web, an older APK) every function is a safe no-op:
// start() resolves false, getRearDisplay() returns null, addListener() returns a subscription that does nothing.
import { requireOptionalNativeModule } from 'expo';

const Native = requireOptionalNativeModule('SonaraMedia');

const has = (name) => !!(Native && typeof Native[name] === 'function');

export const isAvailable = () => !!Native;

/** Start the media session + foreground service. Call while the app is in the foreground. -> true when running. */
export async function start(options) {
  if (!has('start')) return false;
  try {
    return (await Native.start(options || {})) === true;
  } catch {
    return false;
  }
}

/** Release the session, stop the service and remove the notification. */
export async function stop() {
  if (!has('stop')) return;
  try {
    await Native.stop();
  } catch {
    /* already stopped */
  }
}

/** Push the current track/state (plain numbers, booleans and strings only). Ignored when not started. */
export function update(info) {
  if (!has('update')) return;
  try {
    Native.update(info || {});
  } catch {
    /* ignore */
  }
}

/** Route the hardware volume keys to SONARA (true) or back to the phone (false). */
export function setVolumeKeysEnabled(on) {
  if (!has('setVolumeKeysEnabled')) return;
  try {
    Native.setVolumeKeysEnabled(!!on);
  } catch {
    /* ignore */
  }
}

/** -> { id, width, height } of a secondary (rear) display, or null when the phone has none. */
export function getRearDisplay() {
  if (!has('getRearDisplay')) return null;
  try {
    const d = Native.getRearDisplay();
    return d && typeof d.id === 'number' ? d : null;
  } catch {
    return null;
  }
}

/** Open the SONARA remote on the rear display. -> false when there is no rear display or it was refused. */
export async function showOnRearScreen() {
  if (!has('showOnRearScreen')) return false;
  try {
    return (await Native.showOnRearScreen()) === true;
  } catch {
    return false;
  }
}

export async function hideRearScreen() {
  if (!has('hideRearScreen')) return;
  try {
    await Native.hideRearScreen();
  } catch {
    /* ignore */
  }
}

const NOOP_SUBSCRIPTION = Object.freeze({ remove() {} });

/** Events: 'onVolume' { steps, max }, 'onTransport' { action }, 'onRear' { visible }. -> { remove() } */
export function addListener(event, fn) {
  if (!Native || typeof Native.addListener !== 'function') return NOOP_SUBSCRIPTION;
  try {
    const sub = Native.addListener(event, fn);
    return sub && typeof sub.remove === 'function' ? sub : NOOP_SUBSCRIPTION;
  } catch {
    return NOOP_SUBSCRIPTION;
  }
}
