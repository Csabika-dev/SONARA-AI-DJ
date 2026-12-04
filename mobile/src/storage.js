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
