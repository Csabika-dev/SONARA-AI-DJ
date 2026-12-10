// Casting the live mix: a relay for one live WebM/Opus stream (what MediaRecorder makes from SONARA's master output)
// to any number of HTTP listeners (a Chromecast, a browser tab). MediaRecorder writes the WebM header once, then
// Clusters forever, and its chunks do not line up with Clusters. So the relay keeps the header (everything before the
// first Cluster) and lets each listener join at the next Cluster start: header + whole Clusters is a valid live WebM
// stream however late a listener arrives. Pure JavaScript on Uint8Array (Node and browsers); the phone's Kotlin relay
// (mobile/modules/sonara-cast) does the same.

/** EBML id of a WebM Cluster. */
export const CLUSTER_ID = Object.freeze([0x1f, 0x43, 0xb6, 0x75]);
export const MAX_HEADER_BYTES = 256 * 1024; // a header this long means the stream is not WebM from MediaRecorder

/** Index of the first Cluster id in `bytes` at or after `from`, or -1. */
export function findCluster(bytes, from = 0) {
  for (let i = Math.max(0, from); i + 3 < bytes.length; i++) {
    if (bytes[i] === 0x1f && bytes[i + 1] === 0x43 && bytes[i + 2] === 0xb6 && bytes[i + 3] === 0x75) return i;
  }
  return -1;
}

function concat(a, b) {
  if (!a.length) return b;
  if (!b.length) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * createLiveRelay() -> { push(chunk), subscribe(write, end?) -> unsubscribe, end(), listeners(), header() }
 *  - push(Uint8Array): the next bytes of the stream, in order. Throws when no Cluster came within MAX_HEADER_BYTES.
 *  - subscribe(write(bytes), end()): write gets the header, then the stream from the next Cluster on.
 */
export function createLiveRelay() {
  let headerBytes = null; // set once the first Cluster is seen
  let pending = new Uint8Array(0); // bytes before the first Cluster
  let tail = new Uint8Array(0); // last 3 bytes pushed (a Cluster id may straddle two chunks)
  const subs = new Set(); // { write, end, synced, sentHeader }

  function deliver(sub, bytes) {
    try {
      sub.write(bytes);
    } catch {
      subs.delete(sub); // a broken listener never stops the others
    }
  }

  function push(input) {
    const chunk = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (!chunk.length) return;
    if (!headerBytes) {
      pending = concat(pending, chunk);
      const at = findCluster(pending);
      if (at < 0) {
        if (pending.length > MAX_HEADER_BYTES) throw new Error('The cast stream is not live WebM (no Cluster found)');
        return;
      }
      headerBytes = pending.slice(0, at);
      const rest = pending.slice(at);
      pending = new Uint8Array(0);
      tail = rest.slice(-3);
      for (const sub of [...subs]) {
        if (!sub.sentHeader) { sub.sentHeader = true; deliver(sub, headerBytes); }
        sub.synced = true;
        deliver(sub, rest);
      }
      return;
    }
    const joined = concat(tail, chunk);
    let joinAt = -1;
    for (const sub of [...subs]) {
      if (sub.synced) { deliver(sub, chunk); continue; }
      if (joinAt < 0) joinAt = findCluster(joined);
      if (joinAt < 0) continue;
      sub.synced = true;
      deliver(sub, joined.subarray(joinAt));
    }
    tail = joined.slice(-3);
  }

  function subscribe(write, end = () => {}) {
    const sub = { write, end, synced: false, sentHeader: false };
    subs.add(sub);
    if (headerBytes) { sub.sentHeader = true; deliver(sub, headerBytes); }
    return () => { subs.delete(sub); };
  }

  function end() {
    for (const sub of [...subs]) {
      subs.delete(sub);
      try { sub.end(); } catch { /* ignore */ }
    }
  }

  return { push, subscribe, end, listeners: () => subs.size, header: () => headerBytes };
}
