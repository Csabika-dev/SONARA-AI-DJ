// JS side of the local "SonaraCast" native module (Android only): casts SONARA's live mix to a Chromecast or a
// Google/Nest speaker. When the module is not in the build (Expo Go, iOS, web, an older APK) isAvailable() is false,
// the discovery functions resolve empty and castTo() rejects with ERR_CAST_UNAVAILABLE.
import { requireOptionalNativeModule } from 'expo';

const Native = requireOptionalNativeModule('SonaraCast');
const has = (name) => !!(Native && typeof Native[name] === 'function');
const NOOP_SUBSCRIPTION = Object.freeze({ remove() {} });

function unavailable() {
  return Object.assign(new Error('Casting is not available in this build'), { code: 'ERR_CAST_UNAVAILABLE' });
}

export const isAvailable = () => has('castTo');

/** Start looking for Cast devices on this Wi-Fi. → the devices found so far ([{ id, name }]). */
export async function startDiscovery() {
  if (!has('startDiscovery')) throw unavailable();
  const list = await Native.startDiscovery();
  return Array.isArray(list) ? list : [];
}

export async function stopDiscovery() {
  if (!has('stopDiscovery')) return;
  try { await Native.stopDiscovery(); } catch { /* ignore */ }
}

/** Open the phone's live stream relay with a new random token. → { url } */
export async function openStream() {
  if (!has('openStream')) throw unavailable();
  return Native.openStream();
}

/** Push the next bytes (base64) of the live WebM stream. → how many players are listening. */
export function push(base64) {
  if (!has('push')) return 0;
  return Native.push(base64);
}

/** Connect to a device and play the stream on it. → { device } (its name). */
export async function castTo(deviceId, { url, title = 'SONARA', subtitle = '' } = {}) {
  if (!has('castTo')) throw unavailable();
  return Native.castTo(String(deviceId), { url, title, subtitle });
}

/** End the Cast session and close the stream. */
export async function stop() {
  if (!has('stop')) return;
  try { await Native.stop(); } catch { /* already stopped */ }
}

/** 'onDevices' ({ devices }) and 'onCastState' ({ state, device?, reason? }). */
export function addListener(event, fn) {
  if (!Native || typeof Native.addListener !== 'function') return NOOP_SUBSCRIPTION;
  try {
    const sub = Native.addListener(event, fn);
    return sub && typeof sub.remove === 'function' ? sub : NOOP_SUBSCRIPTION;
  } catch {
    return NOOP_SUBSCRIPTION;
  }
}
