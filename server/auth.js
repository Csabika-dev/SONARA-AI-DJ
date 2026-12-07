// Authentication: a per-run host token, a 6-digit pairing code, persisted remote tokens.
// Remote tokens are stored only as SHA-256 hashes, so data/tokens.json never holds a usable secret.

import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const TOKEN_BYTES = 32;
const MAX_REMOTE_TOKENS = 100;
// After this many failed pairing attempts (from any address) inside FAILURE_WINDOW_MS the code is
// replaced, which caps how far a distributed guesser can get against the 10^6 code space. Older
// failures expire, so occasional typos over a long session never rotate the code on their own.
const MAX_FAILURES_PER_CODE = 20;
const FAILURE_WINDOW_MS = 15 * 60_000;

const sha256 = (value) => createHash('sha256').update(String(value)).digest();

/** Constant-time string comparison (hashing first makes the lengths equal). */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return timingSafeEqual(sha256(a), sha256(b));
}

export function newToken() {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

export function newPairingCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/** Sliding-window limiter: at most `limit` hits per `windowMs` per key. */
export function createRateLimiter({ limit = 5, windowMs = 60_000, now = Date.now } = {}) {
  const hits = new Map();

  function prune(key, t) {
    const list = (hits.get(key) || []).filter((at) => t - at < windowMs);
    if (list.length) hits.set(key, list);
    else hits.delete(key);
    return list;
  }

  return {
    /** Records a hit; returns { allowed, retryAfterSec }. Refused hits are not recorded. */
    hit(key) {
      const t = now();
      const list = prune(key, t);
      if (list.length >= limit) {
        return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((list[0] + windowMs - t) / 1000)) };
      }
      list.push(t);
      hits.set(key, list);
      if (hits.size > 10_000) for (const k of hits.keys()) prune(k, t);
      return { allowed: true, retryAfterSec: 0 };
    },
  };
}

/**
 * createAuth({ dataDir }) → auth service. Call `await auth.load()` once before use.
 * `onPairingCodeChange(code, reason)` is called whenever the code is replaced
 * (reason: 'regenerated' by the host, or 'too-many-failures').
 * `fs` lets tests inject failing file operations.
 */
export function createAuth({
  dataDir,
  now = Date.now,
  pairLimit = 5,
  pairWindowMs = 60_000,
  failureWindowMs = FAILURE_WINDOW_MS,
  onPairingCodeChange = () => {},
  fs = { mkdir, writeFile, rename },
} = {}) {
  const file = path.join(dataDir, 'tokens.json');
  const hostToken = newToken();
  const limiter = createRateLimiter({ limit: pairLimit, windowMs: pairWindowMs, now });
  let pairingCode = newPairingCode();
  let failures = []; // timestamps of failed attempts against the current code
  let remotes = []; // [{ hash: hex, createdAt }]
  let writeChain = Promise.resolve();

  async function load() {
    try {
      const data = JSON.parse(await readFile(file, 'utf8'));
      remotes = Array.isArray(data.tokens)
        ? data.tokens.filter((t) => typeof t?.hash === 'string' && /^[0-9a-f]{64}$/.test(t.hash))
        : [];
    } catch (err) {
      if (err.code !== 'ENOENT') remotes = [];
    }
  }

  function persist() {
    const snapshot = JSON.stringify({ tokens: remotes }, null, 2);
    // Serialise writes and replace the file atomically. A failed write (e.g. a brief EPERM/EBUSY
    // on rename from antivirus) is reported to its own caller only; the chain carries on, so
    // later writes still run and the file catches up with the newest snapshot.
    const write = writeChain.catch(() => {}).then(async () => {
      await fs.mkdir(dataDir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, snapshot, { mode: 0o600 });
      await fs.rename(tmp, file);
    });
    writeChain = write;
    return write;
  }

  function isHostToken(token) {
    return safeEqual(token, hostToken);
  }

  function isRemoteToken(token) {
    if (typeof token !== 'string' || !token) return false;
    const digest = sha256(token);
    let found = false;
    // Compare against every entry so timing doesn't reveal which one matched.
    for (const entry of remotes) {
      if (timingSafeEqual(digest, Buffer.from(entry.hash, 'hex'))) found = true;
    }
    return found;
  }

  /** Any valid token (host or paired remote). */
  function isValidToken(token) {
    const host = isHostToken(token);
    const remote = isRemoteToken(token); // always evaluated: no short-circuit timing difference
    return host || remote;
  }

  function replaceCode(reason) {
    pairingCode = newPairingCode();
    failures = [];
    try {
      onPairingCodeChange(pairingCode, reason);
    } catch {
      // A broken listener must not break pairing.
    }
    return pairingCode;
  }

  function regeneratePairingCode() {
    return replaceCode('regenerated');
  }

  /**
   * Exchanges a pairing code for a new remote token.
   * → { ok: true, token } | { ok: false, status: 401|429, retryAfterSec?, codeRotated? }
   * `codeRotated: true` means this failure replaced the code (too many wrong tries).
   */
  async function pair(code, ip) {
    const gate = limiter.hit(ip);
    if (!gate.allowed) return { ok: false, status: 429, retryAfterSec: gate.retryAfterSec };
    if (!safeEqual(String(code ?? ''), pairingCode)) {
      const t = now();
      failures = failures.filter((at) => t - at < failureWindowMs);
      failures.push(t);
      if (failures.length >= MAX_FAILURES_PER_CODE) {
        replaceCode('too-many-failures');
        return { ok: false, status: 401, codeRotated: true };
      }
      return { ok: false, status: 401 };
    }
    const token = newToken();
    const hash = sha256(token).toString('hex');
    remotes.push({ hash, createdAt: new Date(now()).toISOString() });
    if (remotes.length > MAX_REMOTE_TOKENS) remotes = remotes.slice(-MAX_REMOTE_TOKENS);
    try {
      await persist();
    } catch (err) {
      // Not saved: don't keep a token the caller never receives.
      remotes = remotes.filter((entry) => entry.hash !== hash);
      throw err;
    }
    // One code, one phone: someone who saw the code (terminal banner, QR on screen) can't pair later on.
    replaceCode('paired');
    return { ok: true, token };
  }

  async function revokeAll() {
    remotes = [];
    await persist();
  }

  return {
    load,
    hostToken,
    get pairingCode() { return pairingCode; },
    get remoteCount() { return remotes.length; },
    isHostToken,
    isRemoteToken,
    isValidToken,
    regeneratePairingCode,
    pair,
    revokeAll,
  };
}
