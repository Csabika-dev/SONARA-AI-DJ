import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'sonara.remote.pairing.v1';

/** -> { host, token } | { host } | null */
export async function loadPairing() {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function savePairing(pairing) {
  try {
    await AsyncStorage.setItem(KEY, JSON.stringify(pairing));
  } catch {
    /* storage is best effort */
  }
}

const LANG_KEY = 'sonara.remote.lang.v1';

/** The language the user picked ('en' | 'hu'), or null when they never chose one. */
export async function loadLanguage() {
  try {
    return (await AsyncStorage.getItem(LANG_KEY)) || null;
  } catch {
    return null;
  }
}

export async function saveLanguage(locale) {
  try {
    await AsyncStorage.setItem(LANG_KEY, String(locale));
  } catch {
    /* storage is best effort */
  }
}

/** Forget the token but keep the address so re-pairing is quick. */
export async function forgetToken(host) {
  await savePairing(host ? { host } : null);
  if (!host) {
    try {
      await AsyncStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
  }
}

const MEDIA_KEY = 'sonara.remote.media.v1';

/** Phone media-control settings as stored (raw object or null); normalize with mediaMap.normalizeMediaSettings. */
export async function loadMediaSettings() {
  try {
    const raw = await AsyncStorage.getItem(MEDIA_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function saveMediaSettings(settings) {
  try {
    await AsyncStorage.setItem(MEDIA_KEY, JSON.stringify(settings));
  } catch {
    /* storage is best effort */
  }
}

const GLASS_KEY = 'sonara.remote.glass.v1';

/** Look preferences ({ solid: boolean }) as stored, or null. */
export async function loadGlassPrefs() {
  try {
    const raw = await AsyncStorage.getItem(GLASS_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function saveGlassPrefs(prefs) {
  try {
    await AsyncStorage.setItem(GLASS_KEY, JSON.stringify(prefs));
  } catch {
    /* storage is best effort */
  }
}

const UPDATE_KEY = 'sonara.remote.update.v1';

/** App update check state ({ checkedAt, latest, dismissed }) as stored, or null; normalize with update.normalizeUpdateState. */
export async function loadUpdateState() {
  try {
    const raw = await AsyncStorage.getItem(UPDATE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function saveUpdateState(state) {
  try {
    await AsyncStorage.setItem(UPDATE_KEY, JSON.stringify(state));
  } catch {
    /* storage is best effort */
  }
}

const MODE_KEY = 'sonara.app.mode.v1';
export const APP_MODES = Object.freeze(['remote', 'phone']);

/** 'remote' (control a computer) | 'phone' (SONARA runs on this phone) | null (never chosen). */
export async function loadMode() {
  try {
    const v = await AsyncStorage.getItem(MODE_KEY);
    return APP_MODES.includes(v) ? v : null;
  } catch {
    return null;
  }
}

export async function saveMode(mode) {
  try {
    if (APP_MODES.includes(mode)) await AsyncStorage.setItem(MODE_KEY, mode);
    else await AsyncStorage.removeItem(MODE_KEY);
  } catch {
    /* storage is best effort */
  }
}

const LAUNCH_GUARD_KEY = 'sonara.app.launchGuard.v1';

/** The phone-mode launch guard ({ pending, error }, see launchGuard.js), or null. */
export async function loadLaunchGuard() {
  try {
    const raw = await AsyncStorage.getItem(LAUNCH_GUARD_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function saveLaunchGuard(guard) {
  try {
    await AsyncStorage.setItem(LAUNCH_GUARD_KEY, JSON.stringify(guard));
  } catch {
    /* storage is best effort */
  }
}

const PHONE_SOURCE_KEY = 'sonara.phone.source.v1';

/** The music source of the "On this phone" mode: 'local' (the picked folder) | 'youtube'. */
export async function loadPhoneSource() {
  try {
    return (await AsyncStorage.getItem(PHONE_SOURCE_KEY)) === 'youtube' ? 'youtube' : 'local';
  } catch {
    return 'local';
  }
}

export async function savePhoneSource(source) {
  try {
    await AsyncStorage.setItem(PHONE_SOURCE_KEY, source === 'youtube' ? 'youtube' : 'local');
  } catch {
    /* storage is best effort */
  }
}
