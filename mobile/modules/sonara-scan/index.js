// JS side of the local "SonaraScan" native module (Android only). When the module is not in the build
// (Expo Go, iOS, web, an older APK) isAvailable() is false and scan() rejects with ERR_SCAN_UNAVAILABLE,
// so the caller can fall back to typing the address and code.
import { requireOptionalNativeModule } from 'expo';

const Native = requireOptionalNativeModule('SonaraScan');

export function isAvailable() {
  return !!(Native && typeof Native.scan === 'function');
}

/**
 * Open the Google code scanner (QR only, no camera permission needed).
 * @returns {Promise<string|null>} the raw QR text, or null when the user cancelled.
 * Rejects with an error whose `code` is ERR_SCAN_UNAVAILABLE, ERR_SCAN_NO_ACTIVITY, ERR_SCAN_IN_PROGRESS
 * or ERR_SCAN_FAILED.
 */
export async function scan() {
  if (!isAvailable()) {
    const err = new Error('The QR scanner is not available in this build');
    err.code = 'ERR_SCAN_UNAVAILABLE';
    throw err;
  }
  const value = await Native.scan();
  return typeof value === 'string' && value ? value : null;
}
