// App update check: asks GitHub for the latest SONARA release at most once a day and tells the UI whether a newer
// phone app is out. The APK of every release is attached as sonara-remote.apk; opening its URL lets Android show
// its own download and install prompt. Only the GitHub release counts: a newer SONARA on the paired computer is no
// reason to nag. Network and parse failures are silent (no banner, try again tomorrow).
// Pure: no React Native import, so node --test can load it. The fetch, the clock and the stored state are passed in.

export const RELEASE_API = 'https://api.github.com/repos/Csabika-dev/SONARA-AI-DJ/releases/latest';
export const APK_URL = 'https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest/download/sonara-remote.apk';
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const FETCH_TIMEOUT_MS = 10000;

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** "v1.2.3", "1.2.3-beta.1" -> { major, minor, patch, pre } or null. */
export function parseVersion(v) {
  const m = SEMVER.exec(String(v ?? '').trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || null };
}

/** "v1.2.3" -> "1.2.3" (keeps a pre-release suffix), or null when it is not a version. */
export function normalizeVersion(v) {
  const p = parseVersion(v);
  return p ? `${p.major}.${p.minor}.${p.patch}${p.pre ? `-${p.pre}` : ''}` : null;
}

function comparePre(a, b) {
  if (a === b) return 0;
  if (!a) return 1; // a release is newer than its pre-releases
  if (!b) return -1;
  const pa = a.split('.');
  const pb = b.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    const na = /^\d+$/.test(pa[i]);
    const nb = /^\d+$/.test(pb[i]);
    if (na && nb) {
      const d = Number(pa[i]) - Number(pb[i]);
      if (d) return Math.sign(d);
    } else if (na !== nb) return na ? -1 : 1;
    else if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/** Semver order: -1, 0 or 1. Anything that is not a version compares as 0 (never "newer"). */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1;
  }
  return comparePre(pa.pre, pb.pre);
}

export function isNewer(latest, current) {
  return compareVersions(latest, current) > 0;
}

/** True when the last check is a day old, missing, or in the future (the clock was changed). */
export function shouldCheck(lastCheckedAt, now = Date.now(), interval = CHECK_INTERVAL_MS) {
  const last = Number(lastCheckedAt);
  if (!Number.isFinite(last) || last <= 0) return true;
  return now - last >= interval || last > now;
}

/** Show the banner for `latest` unless it is not newer than this app or the user said "Later" for that version. */
export function shouldShowUpdate({ current, latest, dismissed } = {}) {
  if (!latest || !isNewer(latest, current)) return false;
  return normalizeVersion(dismissed) !== normalizeVersion(latest);
}

/** A GitHub "latest release" body -> { version, publishedAt } or null (drafts and pre-releases are ignored). */
export function parseRelease(body) {
  if (!body || typeof body !== 'object' || body.draft || body.prerelease) return null;
  const version = normalizeVersion(body.tag_name);
  if (!version) return null;
  return { version, publishedAt: typeof body.published_at === 'string' ? body.published_at : null };
}

/** Stored state as loaded (any shape) -> { checkedAt, latest, dismissed }. */
export function normalizeUpdateState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    checkedAt: Number.isFinite(Number(s.checkedAt)) && Number(s.checkedAt) > 0 ? Number(s.checkedAt) : 0,
    latest: normalizeVersion(s.latest),
    dismissed: normalizeVersion(s.dismissed),
  };
}

/** Ask GitHub for the latest release version. Resolves the version string, or null on any failure. */
export async function fetchLatestVersion(fetchImpl, { timeoutMs = FETCH_TIMEOUT_MS, timers = globalThis } = {}) {
  if (typeof fetchImpl !== 'function') return null;
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? timers.setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(RELEASE_API, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'SONARA-Remote' },
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    if (!res || !res.ok) return null;
    const release = parseRelease(await res.json());
    return release ? release.version : null;
  } catch {
    return null;
  } finally {
    if (timer != null) timers.clearTimeout(timer);
  }
}

/**
 * One start-up (or foreground) pass. Checks GitHub only when the last check is a day old; a failed check still
 * counts as a check, so a phone without internet does not retry on every start.
 * @returns {Promise<{ state: { checkedAt, latest, dismissed }, changed: boolean }>}
 */
export async function runUpdateCheck({ state, fetch: fetchImpl, now = Date.now(), timers } = {}) {
  const cur = normalizeUpdateState(state);
  if (!shouldCheck(cur.checkedAt, now)) return { state: cur, changed: false };
  const latest = await fetchLatestVersion(fetchImpl, timers ? { timers } : undefined);
  return { state: { ...cur, checkedAt: now, latest: latest || cur.latest }, changed: true };
}

/** The user tapped "Later": hide the banner until a newer version than `version` is out. */
export function dismissUpdate(state, version) {
  return { ...normalizeUpdateState(state), dismissed: normalizeVersion(version) };
}

// ---- In-app updater (Android, modules/sonara-update) ----
// The APK of a given release (not "latest", so the file matches the version the check found) and its checksum.
export const RELEASE_DOWNLOAD = 'https://github.com/Csabika-dev/SONARA-AI-DJ/releases/download/';

export function apkUrlFor(version) {
  const v = normalizeVersion(version);
  return v ? `${RELEASE_DOWNLOAD}v${v}/sonara-remote.apk` : null;
}

export function shaUrlFor(version) {
  const url = apkUrlFor(version);
  return url ? `${url}.sha256` : null;
}

/** "abc…  sonara-remote.apk" (sha256sum output) -> the lower-case hex hash, or null. */
export function parseSha256File(text) {
  const m = /^\s*([0-9a-fA-F]{64})(?:\s|$)/.exec(String(text ?? ''));
  return m ? m[1].toLowerCase() : null;
}

/** Fetch the release's .sha256 file. Resolves the hash, or null on any failure. */
export async function fetchSha256(fetchImpl, version, { timeoutMs = FETCH_TIMEOUT_MS, timers = globalThis } = {}) {
  const url = shaUrlFor(version);
  if (!url || typeof fetchImpl !== 'function') return null;
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? timers.setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, {
      headers: { 'User-Agent': 'SONARA-Remote' },
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    if (!res || !res.ok) return null;
    return parseSha256File(await res.text());
  } catch {
    return null;
  } finally {
    if (timer != null) timers.clearTimeout(timer);
  }
}

/**
 * What the updater does next, by itself:
 *  - 'download' a newer version in the background, only on Wi-Fi (the APK is about 100 MB);
 *  - 'install' a downloaded one when the app goes to the background, Android already lets SONARA install, Android
 *    will install it without asking (silent: Android 12+ and SONARA installed itself before; a confirmation screen
 *    cannot open from the background), and the phone is not playing a set itself (installing replaces the app).
 * Anything else waits for a tap on the banner ('none').
 * phase: 'idle' | 'downloading' | 'ready' | 'installing' | 'failed'
 */
export function nextUpdateStep({ native, version, phase, unmetered, canInstall, silent, busy, background } = {}) {
  if (!native || !version) return 'none';
  if (phase === 'idle' && unmetered) return 'download';
  if (phase === 'ready' && background && canInstall && silent && !busy) return 'install';
  return 'none';
}
