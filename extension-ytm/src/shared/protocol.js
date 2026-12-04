// SONARA for YouTube Music: the postMessage protocol between the YT Music page (controller), the two deck
// iframes (deck agents) and the analyzer frame (DESIGN §4). Pure, Node-testable.
//
// Envelope (every direction): { sonara: 1, secret, kind: 'cmd'|'res'|'evt', id?, type, deck?, payload }
// A request (`cmd` with an `id`) gets exactly one response: kind 'res', same `id` and `type`, and
// payload { ok: true, result } or { ok: false, error, code }.

export const PROTOCOL = 1;
export const YTM_ORIGIN = 'https://music.youtube.com';
export const EMBED_ORIGINS = Object.freeze(['https://www.youtube.com', 'https://www.youtube-nocookie.com']);
export const KINDS = Object.freeze(['cmd', 'res', 'evt']);
export const DECKS = Object.freeze(['A', 'B']);

/** Controller → deck agent commands. */
export const CMD = Object.freeze({
  HELLO: 'hello',
  LOAD: 'load',
  CUE: 'cue',
  PLAY: 'play',
  PAUSE: 'pause',
  STOP: 'stop',
  SEEK: 'seek',
  RATE: 'rate',
  AUTOMATE: 'automate',
  CANCEL_AUTOMATION: 'cancel-automation',
  SET_PARAM: 'set-param',
  SET_SOUND: 'set-sound',
  SET_VOLUME: 'set-volume',
  BEATSYNC_NUDGE: 'beatsync-nudge',
  PRELISTEN: 'prelisten',
  PRELISTEN_ABORT: 'prelisten-abort',
  RESUME_AUDIO: 'resume-audio',
  SILENT_CHECK: 'silent-check',
});

/** Deck agent → controller events. */
export const EVT = Object.freeze({
  READY: 'ready',
  STATE: 'state',
  HEARTBEAT: 'heartbeat',
  ENDED: 'ended',
  ERROR: 'error',
  AD: 'ad',
  AUDIO_BLOCKED: 'audio-blocked',
  AUDIO_OK: 'audio-ok',
  GRAPH_SILENT: 'graph-silent',
  PRELISTEN_PROGRESS: 'prelisten-progress',
});

/** Controller ⇄ analyzer frame. */
export const ANALYZER = Object.freeze({
  READY: 'analyzer-ready', // evt from the frame once its worker is up
  ANALYZE: 'analyze', // cmd { samples: Float32Array (transferred), sampleRate } → res { ok, result: Analysis }
  PROGRESS: 'analyze-progress', // evt { id, fraction }
});

export const CMD_TYPES = Object.freeze(Object.values(CMD));
export const EVT_TYPES = Object.freeze(Object.values(EVT));
export const ANALYZER_TYPES = Object.freeze(Object.values(ANALYZER));

/**
 * Beat-sync seeks are allowed only while the in deck's fader is below this gain (−18 dB under a full-level
 * out deck). Shared by the performer's lock (beatSync.js) and the deck agent, which refuses louder seeks.
 */
export const SEEK_MAX_GAIN = 0.12;

/** YouTube embed error codes that mean "this video can never play here". */
export const UNPLAYABLE_YT_CODES = Object.freeze([2, 5, 100, 101, 150]);
/** Embed configuration errors that the youtube-nocookie host may avoid. */
export const EMBED_CONFIG_CODES = Object.freeze([152, 153]);

const SECRET_RE = /^[0-9a-f]{32}$/;

/** 32 lower-case hex characters from crypto.getRandomValues (a new one per page load). */
export function makeSecret(cryptoImpl = globalThis.crypto) {
  if (!cryptoImpl?.getRandomValues) throw new Error('makeSecret: crypto.getRandomValues is not available');
  const bytes = new Uint8Array(16);
  cryptoImpl.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export function isSecret(s) {
  return typeof s === 'string' && SECRET_RE.test(s);
}

/** Build an envelope. `id` and `deck` are only included when given. */
export function envelope(secret, kind, type, payload, { id, deck } = {}) {
  const env = { sonara: PROTOCOL, secret, kind, type, payload: payload === undefined ? null : payload };
  if (id !== undefined && id !== null) env.id = id;
  if (deck !== undefined && deck !== null) env.deck = deck;
  return env;
}

/** Response envelope for a request envelope. */
export function response(secret, request, { ok = true, result, error, code } = {}) {
  const payload = ok ? { ok: true, result: result === undefined ? null : result } : { ok: false, error: String(error || 'failed'), code: code || 'ERROR' };
  return envelope(secret, 'res', request.type, payload, { id: request.id, deck: request.deck });
}

/**
 * Check an incoming message's shape. Returns the data when valid, else null.
 * - `secret`: when a string, the envelope's secret must equal it; when null/undefined, any well-formed
 *   secret is accepted (only for first-contact hellos, e.g. the storage bridge's `bridge-hello`).
 * - `kinds`: allowed kinds (default all). `types`: allowed types (default: any non-empty string).
 */
export function validate(data, { secret, kinds = KINDS, types } = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.sonara !== PROTOCOL) return null;
  if (typeof secret === 'string') {
    if (data.secret !== secret) return null;
  } else if (!isSecret(data.secret)) {
    return null;
  }
  if (!kinds.includes(data.kind)) return null;
  if (typeof data.type !== 'string' || !data.type || data.type.length > 64) return null;
  if (types && !types.includes(data.type)) return null;
  if ('id' in data && !(typeof data.id === 'string' || Number.isInteger(data.id))) return null;
  if (data.kind === 'res' && !('id' in data)) return null;
  if ('deck' in data && !DECKS.includes(data.deck)) return null;
  if (data.payload !== null && data.payload !== undefined && typeof data.payload !== 'object') return null;
  if (data.kind === 'res') {
    const p = data.payload;
    if (!p || typeof p.ok !== 'boolean') return null;
  }
  return data;
}

/**
 * Parse a frame hash: '#sonara=<32hex>&deck=A&nofx=1'. Returns { secret, deck, nofx } or null when the
 * secret is missing or malformed. `deck` is null when absent (the analyzer frame has none) and an
 * invalid deck letter makes the whole hash invalid.
 */
export function readHashParams(hash) {
  if (typeof hash !== 'string') return null;
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const secret = params.get('sonara');
  if (!isSecret(secret)) return null;
  const deck = params.get('deck');
  if (deck !== null && !DECKS.includes(deck)) return null;
  return { secret, deck: deck ?? null, nofx: params.get('nofx') === '1' };
}

/** Exact origin match against an allow-list (no prefix or wildcard matching). */
export function isAllowedOrigin(origin, allowed) {
  if (typeof origin !== 'string' || !origin) return false;
  const list = Array.isArray(allowed) ? allowed : [allowed];
  return list.includes(origin);
}

/**
 * Origin of a URL string, or null. Extension schemes (chrome-extension:, moz-extension:) are "non-special"
 * in some URL parsers, whose .origin is then "null"; build scheme://host for them.
 */
export function originOf(url) {
  try {
    const u = new URL(url);
    if (u.origin && u.origin !== 'null') return u.origin;
    if (/^(chrome|moz|safari-web)-extension:$/.test(u.protocol) && u.host) return `${u.protocol}//${u.host}`;
    return null;
  } catch {
    return null;
  }
}

/** Typed error with a `code`, used across deck agent / controller / performer. */
export function codedError(message, code, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}
