// Keeps the YouTube Music page's own player paused and muted while SONARA runs (the two SONARA decks are
// the only sound). Never touches the YT Music queue; release() unmutes but does not auto-play.

export const HOST_BLOCKED_STATUS = 'SONARA is playing. Press Stop in SONARA to use the normal player.';

/**
 * @param {{ doc?, timers?, onStatus?: (text) => void }} deps
 * → { engage(), release(), isEngaged() }
 */
export function createHostGuard({ doc = globalThis.document, timers = globalThis, onStatus = () => {} } = {}) {
  let engaged = false;
  let video = null;
  let prevMuted = false;
  let watch = null;

  function hostPlayer() {
    return doc.querySelector('ytmusic-player #movie_player') || doc.getElementById('movie_player');
  }
  function hostVideo() {
    const p = hostPlayer();
    return p?.querySelector?.('video') || doc.querySelector('ytmusic-player video') || null;
  }

  function hush() {
    try {
      hostPlayer()?.pauseVideo?.();
    } catch {
      /* not ready */
    }
    const v = hostVideo();
    if (v && v !== video) attach(v);
    if (v) {
      if (!v.paused) v.pause();
      v.muted = true;
    }
  }

  const onPlay = () => {
    if (!engaged) return;
    hush();
    onStatus(HOST_BLOCKED_STATUS);
  };

  function attach(v) {
    detach();
    video = v;
    prevMuted = Boolean(v.muted);
    v.addEventListener('play', onPlay);
    v.addEventListener('playing', onPlay);
  }
  function detach() {
    if (!video) return;
    video.removeEventListener('play', onPlay);
    video.removeEventListener('playing', onPlay);
    video = null;
  }

  return {
    engage() {
      if (engaged) return;
      engaged = true;
      const v = hostVideo();
      if (v) attach(v);
      hush();
      // YT Music may swap its <video> or start playback without events we see: re-check every second.
      watch = timers.setInterval(() => {
        const cur = hostVideo();
        if (cur && (cur !== video || !cur.paused || !cur.muted)) {
          const wasPlaying = !cur.paused;
          hush();
          if (wasPlaying) onStatus(HOST_BLOCKED_STATUS);
        }
      }, 1000);
    },
    release() {
      if (!engaged) return;
      engaged = false;
      if (watch) timers.clearInterval(watch);
      watch = null;
      if (video) video.muted = prevMuted;
      detach();
    },
    isEngaged: () => engaged,
  };
}
