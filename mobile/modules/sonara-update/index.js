// JS side of the local "SonaraUpdate" native module (Android only): download a SONARA Remote release APK, check
// its SHA-256 and install it over this app. When the module is not in the build (Expo Go, iOS, an older APK)
// isAvailable() is false and the caller falls back to opening the APK link in the browser.
import { requireOptionalNativeModule } from 'expo';

const Native = requireOptionalNativeModule('SonaraUpdate');

export function isAvailable() {
  return !!(Native && typeof Native.download === 'function' && typeof Native.install === 'function');
}

const safe = (fn, fallback) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

/** True on Wi-Fi or another network Android does not count as metered. */
export const isUnmetered = () => (isAvailable() ? safe(() => Native.isUnmetered() === true, false) : false);
/** True once the user has allowed SONARA to install apps (Android asks the first time). */
export const canInstall = () => (isAvailable() ? safe(() => Native.canInstall() === true, false) : false);
/** Opens Android's "Install unknown apps" switch for SONARA. */
export const openInstallSettings = () => (isAvailable() ? safe(() => Native.openInstallSettings() === true, false) : false);
/** The last install failure Android reported, or null. */
export const lastError = () => (isAvailable() ? safe(() => Native.lastError() || null, null) : null);
/** True when Android will install an update without asking (Android 12+, and SONARA installed itself before). */
export const installsSilently = () => (isAvailable() ? safe(() => Native.installsSilently() === true, false) : false);
/** Opens Android's install confirmation that arrived while SONARA was in the background. True if one was shown. */
export const showPendingConfirm = () => (isAvailable() ? safe(() => Native.showPendingConfirm() === true, false) : false);
/** Why the app's last processes ended (Android 11+): [{ reason, status, description, timestamp, trace }], newest first. */
export const recentExits = () => {
  if (!Native || typeof Native.recentExits !== 'function') return [];
  const list = safe(() => Native.recentExits(), []);
  return Array.isArray(list) ? list : [];
};
/** Deletes downloaded update files. */
export const clear = () => (isAvailable() ? safe(() => Native.clear(), false) : false);

/** Downloads the APK (reused when already there) and checks it. Resolves the file path. */
export const download = (url, sha256, version) => Native.download(url, sha256, version);
/** Starts the install. Resolves once Android has taken the session; the app is replaced (and closed) after that. */
export const install = (path) => Native.install(path);
