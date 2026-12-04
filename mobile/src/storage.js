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
