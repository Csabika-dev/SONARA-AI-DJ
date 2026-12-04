// Inside the embed iframe: find and watch the <video>, reach the embed's player object, keep the tempo,
// detect ads. Everything takes its document/elements as arguments so it can be tested with fakes.

export const RATE_MIN = 0.5;
export const RATE_MAX = 2;
const RATE_CHECK_MS = 250;
const RATE_EVENTS = ['loadstart', 'loadedmetadata', 'playing', 'ratechange'];

/** The embed's main <video> ('#movie_player video', else the first <video>). */
export function findVideo(doc = document) {
  return doc.querySelector('#movie_player video') || doc.querySelector('video.html5-main-video') || doc.querySelector('video');
}

/**
 * Calls onVideo(el) for the current <video> and every NEW <video> element that appears later (YouTube may
 * replace it). Returns a function that stops watching.
 */
export function watchVideo(onVideo, doc = document, { MutationObserverImpl = globalThis.MutationObserver } = {}) {
  const seen = new WeakSet();
  const check = () => {
    const v = findVideo(doc);
    if (v && !seen.has(v)) {
      seen.add(v);
      try {
        onVideo(v);
      } catch (err) {
        console.error('[sonara deck] onVideo failed', err);
      }
    }
  };
  check();
  if (!MutationObserverImpl) return () => {};
  const mo = new MutationObserverImpl(check);
  mo.observe(doc.documentElement || doc, { childList: true, subtree: true });
  return () => mo.disconnect();
}

/** The embed's player object (#movie_player with loadVideoById, cueVideoById, playVideo, …) or null. */
export function player(doc = document) {
  const p = doc.getElementById?.('movie_player') || doc.querySelector?.('#movie_player');
  return p && typeof p.cueVideoById === 'function' ? p : null;
}

export function clampRate(rate) {
  return Number.isFinite(rate) && rate > 0 ? Math.min(RATE_MAX, Math.max(RATE_MIN, rate)) : 1;
}

function setPreserve(video, on) {
  try {
    video.preservesPitch = on;
  } catch {
    /* read-only in some engines */
  }
  if ('mozPreservesPitch' in video) {
    try {
      video.mozPreservesPitch = on;
    } catch {
      /* old Firefox */
    }
  }
  if ('webkitPreservesPitch' in video) {
    try {
      video.webkitPreservesPitch = on;
    } catch {
      /* old WebKit */
    }
  }
}

/**
 * Keeps video.playbackRate / defaultPlaybackRate / preservesPitch at the wanted values. The player resets
 * the rate to 1 on every load without telling anyone, so the rate is re-applied on loadstart,
 * loadedmetadata, playing and ratechange and by a 250 ms check (which reads video.playbackRate, never the
 * player's own rate API).
 */
export function createRateKeeper(video, { getRate, getPreserve, timers = globalThis } = {}) {
  let applying = false;
  function apply() {
    if (applying) return;
    applying = true;
    try {
      const rate = clampRate(getRate());
      const preserve = getPreserve ? Boolean(getPreserve()) : true;
      if (video.preservesPitch !== preserve) setPreserve(video, preserve);
      if (Math.abs((video.defaultPlaybackRate || 0) - rate) > 1e-6) video.defaultPlaybackRate = rate;
      if (Math.abs((video.playbackRate || 0) - rate) > 1e-6) video.playbackRate = rate;
    } catch (err) {
      console.warn('[sonara deck] rate apply failed', err);
    } finally {
      applying = false;
    }
  }
  const onEvent = () => apply();
  for (const type of RATE_EVENTS) video.addEventListener(type, onEvent);
  const timer = timers.setInterval(apply, RATE_CHECK_MS);
  apply();
  return {
    apply,
    dispose() {
      timers.clearInterval(timer);
      for (const type of RATE_EVENTS) video.removeEventListener(type, onEvent);
    },
  };
}

/** True while YouTube shows an ad in this player. */
export function isAdShowing(doc = document) {
  const p = doc.getElementById?.('movie_player') || doc.querySelector?.('#movie_player');
  const cl = p?.classList;
  return Boolean(cl && (cl.contains('ad-showing') || cl.contains('ad-interrupting')));
}

/** Undo any mute/volume the embed applied: the deck's own graph (or fader) controls loudness. */
export function ensureAudible(video, p) {
  try {
    video.muted = false;
    video.volume = 1;
  } catch {
    /* detached element */
  }
  try {
    p?.unMute?.();
    p?.setVolume?.(100);
  } catch {
    /* player not ready */
  }
}

/** Player state codes of the embed API. */
export const PLAYER_STATE = Object.freeze({ UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 });
