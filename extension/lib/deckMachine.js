// SONARA Capture: the deck agent's decision logic, kept pure so Node can test it.
//
// The agent (deck-agent.js, MAIN world on music.youtube.com) samples the player ~10×/s into an observation
//   { now, videoId, title, artist, playerState, position, duration, paused, ad, error, errorVideoId,
//     rate, preservesPitch, readyState, muted, volume }
// and feeds it to `machine.observe(obs)`. The machine returns actions for the agent to carry out:
//   { type: 'loadVideo', videoId, startSeconds } | { type: 'playVideo' } | { type: 'pauseVideo' }
//   { type: 'seek', seconds } | { type: 'applyRate', rate, preservesPitch } | { type: 'mute' } | { type: 'unmute' }
//   { type: 'resolveLoad' } | { type: 'rejectLoad', code, message }
//   { type: 'event', code, message, fatal }   → forwarded to the SONARA page as `deckError`
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && typeof module.exports === 'object') module.exports = api;
  else root.SonaraCapture = Object.assign(root.SonaraCapture || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /** YouTube player states (getPlayerState()). */
  const PLAYER = Object.freeze({ UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 });

  const DEFAULTS = Object.freeze({
    endGuard: 0.25, // pause this many seconds before the end so YouTube Music never advances its own queue
    resumeAfterMs: 1500, // a deck that should play but sits paused this long is resumed
    maxResumes: 3, // … at most this many times in a row, then `paused_externally`
    rateWindowMs: 2000, // rate re-apply guard: at most `maxRateFixes` corrections per window
    maxRateFixes: 6,
    adGraceMs: 15000, // while an ad shows during a load, keep the deadline at least this far ahead
    adExtraMaxMs: 120000, // … but never extend a load by more than this in total
    nudgeEveryMs: 2000, // during a load, call playVideo() again at most this often while the target sits paused
    startWindow: [-1.5, 20], // a load counts as started when the position is within start+[lo, hi] seconds
    seekSettleMs: 1500, // after a corrective seek, wait this long before accepting any position
  });

  function num(v, fallback = 0) {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  }

  function round(v, digits) {
    const f = 10 ** digits;
    return Math.round(v * f) / f;
  }

  function createDeckMachine(options = {}) {
    const o = { ...DEFAULTS, ...options };
    const s = {
      videoId: null, // the video SONARA asked for
      loading: null,
      wantPlaying: false,
      // Why wantPlaying last became false: 'paused' | 'ended' | 'autoplay_blocked' | 'unavailable' | 'load_timeout'
      // | 'loaded_paused' | 'unexpected_video' | 'playback_error' | 'paused_externally' (null while it should play).
      stopReason: null,
      ended: false,
      ad: false,
      desiredRate: 1,
      preservesPitch: true,
      muted: false,
      rateFixes: [],
      rateFightReported: false,
      pausedSince: null,
      resumes: 0,
      lastResumeAt: -Infinity,
      foreignVideo: null,
      errorReported: false,
      lastPosition: 0,
      lastDuration: 0,
      title: '',
      artist: '',
    };

    const stop = (reason) => {
      s.wantPlaying = false;
      s.stopReason = reason;
    };

    const applyRate = () => ({ type: 'applyRate', rate: s.desiredRate, preservesPitch: s.preservesPitch });

    function resetPlayback() {
      s.ended = false;
      s.pausedSince = null;
      s.resumes = 0;
    }

    return {
      PLAYER,
      /** Copy of the machine state (for state reports and tests). */
      snapshot() {
        return {
          videoId: s.videoId,
          loading: s.loading ? { ...s.loading } : null,
          wantPlaying: s.wantPlaying,
          stopReason: s.stopReason,
          ended: s.ended,
          ad: s.ad,
          desiredRate: s.desiredRate,
          preservesPitch: s.preservesPitch,
          muted: s.muted,
          lastPosition: s.lastPosition,
          lastDuration: s.lastDuration,
          title: s.title,
          artist: s.artist,
        };
      },

      get loading() {
        return !!s.loading;
      },

      load({ videoId, startSeconds = 0, autoplay = true, timeoutMs = 20000 }, now) {
        s.loading = {
          videoId,
          startSeconds,
          autoplay,
          startedAt: now,
          deadline: now + timeoutMs,
          hardDeadline: now + timeoutMs + o.adExtraMaxMs,
          sawTargetAt: null,
          lastNudgeAt: now,
          soughtAt: null,
        };
        s.videoId = videoId;
        s.wantPlaying = true;
        s.stopReason = null;
        s.foreignVideo = null;
        s.errorReported = false;
        s.lastPosition = startSeconds;
        s.lastDuration = 0;
        s.title = '';
        s.artist = '';
        s.rateFixes = [];
        s.rateFightReported = false;
        resetPlayback();
        return [{ type: 'loadVideo', videoId, startSeconds }];
      },

      play() {
        s.wantPlaying = true;
        s.stopReason = null;
        resetPlayback();
        return [{ type: 'playVideo' }];
      },

      pause() {
        stop('paused');
        if (s.loading) s.loading.autoplay = false; // finish the load, then stay paused
        s.pausedSince = null;
        return [{ type: 'pauseVideo' }];
      },

      seek(seconds) {
        s.ended = false;
        s.lastPosition = seconds;
        return [{ type: 'seek', seconds }];
      },

      setRate(rate, preservesPitch = true) {
        s.desiredRate = rate;
        s.preservesPitch = preservesPitch !== false;
        s.rateFixes = [];
        s.rateFightReported = false;
        return [applyRate()];
      },

      setMuted(muted) {
        s.muted = !!muted;
        return [{ type: s.muted ? 'mute' : 'unmute' }];
      },

      /** The agent saw `video.play()` reject with NotAllowedError (autoplay policy). */
      autoplayBlocked() {
        const out = [];
        const msg = 'Chrome blocked autoplay in this deck tab: click play once in the tab';
        if (s.loading) {
          s.loading = null;
          out.push({ type: 'rejectLoad', code: 'AUTOPLAY_BLOCKED', message: msg });
        }
        stop('autoplay_blocked');
        out.push({ type: 'event', code: 'autoplay_blocked', message: msg, fatal: false });
        return out;
      },

      observe(obs) {
        const now = obs.now;
        const out = [];
        const event = (code, message, fatal = false) => out.push({ type: 'event', code, message, fatal });

        const ad = !!obs.ad;
        if (ad !== s.ad) {
          s.ad = ad;
          event(ad ? 'ad_started' : 'ad_ended', ad ? 'An ad is playing in this deck' : 'The ad in this deck finished');
        }
        if (!ad && obs.videoId && obs.videoId === s.videoId) {
          if (Number.isFinite(obs.position)) s.lastPosition = obs.position;
          if (num(obs.duration) > 0) s.lastDuration = obs.duration;
          if (obs.title) s.title = String(obs.title);
          if (obs.artist) s.artist = String(obs.artist);
        }

        // ---- loading: wait until the requested video really plays (not an ad, not the previous video)
        const L = s.loading;
        if (L) {
          if (ad) L.deadline = Math.min(L.hardDeadline, Math.max(L.deadline, now + o.adGraceMs));
          const errorIsOurs = obs.error && (obs.errorVideoId == null || obs.errorVideoId === L.videoId);
          if (!ad && errorIsOurs) {
            s.loading = null;
            stop('unavailable');
            s.errorReported = true;
            out.push({ type: 'rejectLoad', code: 'UNAVAILABLE', message: String(obs.error) });
            event('unavailable', String(obs.error), true);
            return out;
          }
          if (!ad && obs.videoId === L.videoId) {
            if (L.sawTargetAt == null) L.sawTargetAt = now;
            const playing = !obs.paused && obs.playerState === PLAYER.PLAYING && num(obs.readyState) >= 2;
            if (playing) {
              const pos = num(obs.position, -1);
              const inWindow = pos >= L.startSeconds + o.startWindow[0] && pos <= L.startSeconds + o.startWindow[1];
              if (!inWindow && L.soughtAt == null) {
                L.soughtAt = now;
                out.push({ type: 'seek', seconds: L.startSeconds });
                return out;
              }
              if (inWindow || now - L.soughtAt >= o.seekSettleMs) {
                s.loading = null;
                out.push(applyRate()); // YouTube resets the rate when it swaps media
                if (!L.autoplay) {
                  stop('loaded_paused');
                  out.push({ type: 'pauseVideo' });
                }
                out.push({ type: 'resolveLoad' });
                return out;
              }
            } else if (obs.paused && obs.playerState !== PLAYER.BUFFERING && now - L.lastNudgeAt >= o.nudgeEveryMs) {
              L.lastNudgeAt = now;
              out.push({ type: 'playVideo' });
            }
          }
          if (now >= L.deadline) {
            s.loading = null;
            stop('load_timeout');
            const msg = `The video ${L.videoId} did not start within ${Math.round((now - L.startedAt) / 1000)} s`;
            out.push({ type: 'rejectLoad', code: 'LOAD_TIMEOUT', message: msg });
            event('load_timeout', msg, true);
          }
          return out;
        }

        if (!s.videoId || ad) return out;

        // ---- YouTube Music switched to something we did not ask for (queue/autoplay/user click)
        if (obs.videoId && obs.videoId !== s.videoId) {
          if (s.foreignVideo !== obs.videoId) {
            s.foreignVideo = obs.videoId;
            event('unexpected_video', `YouTube Music switched this deck to ${obs.videoId}; paused it`);
          }
          s.ended = true;
          stop('unexpected_video');
          if (!obs.paused) out.push({ type: 'pauseVideo' });
          return out;
        }
        if (obs.videoId !== s.videoId) return out; // player not ready yet

        if (obs.error && !s.errorReported) {
          s.errorReported = true;
          stop('playback_error');
          event('playback_error', String(obs.error), true);
          return out;
        }

        // ---- end of track: pause just before the end so YouTube Music never autoplays the next song
        const duration = num(obs.duration);
        const atEnd = obs.playerState === PLAYER.ENDED || (duration > 0 && num(obs.position) >= duration - o.endGuard);
        if (atEnd && !s.ended) {
          s.ended = true;
          stop('ended');
          if (!obs.paused) out.push({ type: 'pauseVideo' });
          return out;
        }
        if (s.ended) {
          if (!obs.paused) out.push({ type: 'pauseVideo' });
          return out;
        }

        // ---- keep playing: YouTube pauses background tabs now and then ("Are you still there?")
        if (s.wantPlaying && obs.paused && obs.playerState !== PLAYER.BUFFERING) {
          if (s.pausedSince == null) s.pausedSince = now;
          if (now - s.pausedSince >= o.resumeAfterMs && now - s.lastResumeAt >= o.resumeAfterMs) {
            if (s.resumes < o.maxResumes) {
              s.resumes++;
              s.lastResumeAt = now;
              out.push({ type: 'playVideo' });
            } else {
              stop('paused_externally');
              event('paused_externally', 'Playback in this deck was paused outside SONARA and did not resume');
            }
          }
        } else if (!obs.paused) {
          s.pausedSince = null;
          if (now - s.lastResumeAt > 10000) s.resumes = 0;
        }

        // ---- playback rate: YouTube resets it on media swaps / ads; re-apply with a loop guard
        const rateOff = Number.isFinite(obs.rate) && Math.abs(obs.rate - s.desiredRate) > 1e-3;
        const pitchOff = typeof obs.preservesPitch === 'boolean' && obs.preservesPitch !== s.preservesPitch;
        if (rateOff || pitchOff) {
          s.rateFixes = s.rateFixes.filter((t) => now - t < o.rateWindowMs);
          if (s.rateFixes.length < o.maxRateFixes) {
            s.rateFixes.push(now);
            out.push(applyRate());
          } else if (!s.rateFightReported) {
            s.rateFightReported = true;
            event('rate_reset', `YouTube keeps resetting the playback rate (wanted ${s.desiredRate}, got ${obs.rate})`);
          }
        }
        return out;
      },
    };
  }

  /** Shape an observation + machine snapshot into the `deckState` report sent to the SONARA page. */
  function shapeState(deck, obs, ms, seq = 0) {
    const ad = !!obs.ad;
    const content = !ad && !!obs.videoId && (!ms.videoId || obs.videoId === ms.videoId);
    const buffering = obs.playerState === PLAYER.BUFFERING;
    const position = content ? Math.max(0, num(obs.position)) : num(ms.lastPosition);
    const duration = content && num(obs.duration) > 0 ? num(obs.duration) : num(ms.lastDuration);
    return {
      type: 'deckState',
      deck,
      videoId: (ad ? ms.videoId : obs.videoId || ms.videoId) || null,
      title: String((content && obs.title) || ms.title || ''),
      artist: String((content && obs.artist) || ms.artist || ''),
      position: round(position, 3),
      duration: round(duration, 3),
      playing: content && !obs.paused && !buffering && !ms.ended,
      buffering,
      ad,
      ended: !!ms.ended,
      loading: !!ms.loading,
      rate: round(num(obs.rate, 1), 4),
      preservesPitch: obs.preservesPitch !== false,
      muted: !!obs.muted,
      volume: Math.max(0, Math.min(100, Math.round(num(obs.volume, 100)))),
      at: num(obs.now),
      seq,
    };
  }

  /** Fields whose change triggers an immediate report (otherwise reports go out every `intervalMs`). */
  function reportKey(st) {
    return [st.videoId, st.playing, st.buffering, st.ad, st.ended, st.loading, st.rate, st.muted].join('|');
  }

  function reportDue(prevKey, key, lastAt, now, intervalMs = 100) {
    return key !== prevKey || now - lastAt >= intervalMs - 5;
  }

  return { PLAYER, DEFAULTS, createDeckMachine, shapeState, reportKey, reportDue };
});
