// SONARA Capture: deck agent. Runs in the MAIN world of https://music.youtube.com/* (it needs the page's
// #movie_player API), after lib/protocol.js and lib/deckMachine.js. It stays dormant until the isolated-world
// relay (deck-relay.js) tells it which deck this tab is, so ordinary YouTube Music tabs are never touched.
//
// Rules: no innerHTML or other HTML/script sinks (the page enforces Trusted Types); no chrome.* (not available in
// the MAIN world); talk to the relay with window.postMessage only.
(() => {
  'use strict';
  const L = globalThis.SonaraCapture;
  if (!L || !L.createDeckMachine || window.__sonaraDeckAgent) return;
  window.__sonaraDeckAgent = true;
  // The page shares this global object: take what we need and remove the namespace.
  try {
    delete globalThis.SonaraCapture;
  } catch {
    /* ignore */
  }

  const { SOURCE, LIMITS, VIDEO_ID, createDeckMachine, shapeState, reportKey, reportDue } = L;
  const ORIGIN = location.origin;
  const TICK_MS = 100;
  const TITLE_RE = /^SONARA Deck [AB] · /;

  let deck = null; // 'A' | 'B' once assigned
  let machine = createDeckMachine();
  let seq = 0;
  let lastKey = '';
  let lastReportAt = 0;
  let pendingLoad = null; // { id }
  let tickTimer = null;
  let tickCount = 0;
  let boundVideo = null;

  const player = () => document.getElementById('movie_player');
  const videoEl = () => {
    const p = player();
    return (p && p.querySelector('video')) || document.querySelector('video');
  };
  const safe = (fn, fallback) => {
    try {
      const v = fn();
      return v === undefined ? fallback : v;
    } catch {
      return fallback;
    }
  };

  function post(msg) {
    window.postMessage({ source: SOURCE.AGENT, ...msg }, ORIGIN);
  }

  // ------------------------------------------------------------------ observation
  function isVisible(el) {
    if (!el) return false;
    const cs = safe(() => getComputedStyle(el), null);
    return !!cs && cs.display !== 'none' && cs.visibility !== 'hidden' && el.getClientRects().length > 0;
  }

  function detectError(p) {
    const resp = safe(() => p.getPlayerResponse && p.getPlayerResponse(), null);
    const ps = resp && resp.playabilityStatus;
    if (ps && ps.status && ps.status !== 'OK') {
      const reason = ps.reason || (ps.errorScreen && 'unavailable') || ps.status;
      return { error: `${ps.status}: ${String(reason).slice(0, 200)}`, videoId: safe(() => resp.videoDetails.videoId, null) };
    }
    const el = p.querySelector('.ytp-error');
    if (isVisible(el)) return { error: (el.textContent || 'player error').trim().slice(0, 200), videoId: null };
    return { error: null, videoId: null };
  }

  function observe() {
    const p = player();
    const v = videoEl();
    const now = Date.now();
    if (!p) {
      return { now, videoId: null, playerState: -1, position: 0, duration: 0, paused: true, ad: false, error: null,
        rate: v ? v.playbackRate : 1, preservesPitch: v ? v.preservesPitch !== false : true, readyState: 0 };
    }
    const data = safe(() => p.getVideoData(), null) || {};
    const ad = p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting');
    const err = detectError(p);
    const duration = v && Number.isFinite(v.duration) ? v.duration : safe(() => p.getDuration(), 0);
    return {
      now,
      videoId: data.video_id || null,
      title: data.title || '',
      artist: data.author || '',
      playerState: safe(() => p.getPlayerState(), -1),
      position: v ? v.currentTime : safe(() => p.getCurrentTime(), 0),
      duration,
      paused: v ? v.paused : safe(() => p.getPlayerState(), -1) !== 1,
      ad,
      error: err.error,
      errorVideoId: err.videoId,
      rate: v ? v.playbackRate : safe(() => p.getPlaybackRate(), 1),
      preservesPitch: v ? v.preservesPitch !== false : true,
      readyState: v ? v.readyState : 0,
      muted: safe(() => p.isMuted(), false) || (v ? v.muted : false),
      volume: safe(() => p.getVolume(), 100),
    };
  }

  // ------------------------------------------------------------------ actions
  function onPlayRejected(err) {
    if (err && err.name === 'NotAllowedError') run(machine.autoplayBlocked());
  }

  function doPlay() {
    const p = player();
    safe(() => p.playVideo());
    // If the player API did not start the element (autoplay policy), try the element to learn why.
    setTimeout(() => {
      const v = videoEl();
      const st = observe();
      if (v && v.paused && !st.ad) {
        const r = safe(() => v.play(), null);
        if (r && typeof r.catch === 'function') r.catch(onPlayRejected);
      }
    }, 400);
  }

  function doPause() {
    const p = player();
    if (p && typeof p.pauseVideo === 'function') safe(() => p.pauseVideo());
    const v = videoEl();
    if (v && !v.paused) safe(() => v.pause());
  }

  function ensureAudible() {
    // A muted / quiet element makes the captured stream silent or quiet: keep YouTube at full volume
    // (SONARA normalises levels itself) unless SONARA explicitly muted this deck.
    const p = player();
    if (!p || machine.snapshot().muted) return;
    if (safe(() => p.isMuted(), false)) safe(() => p.unMute());
    if (safe(() => p.getVolume(), 100) < 100) safe(() => p.setVolume(100));
    const v = videoEl();
    if (v && v.muted) v.muted = false;
  }

  function doApplyRate(rate, preservesPitch) {
    const p = player();
    const v = videoEl();
    // Let YouTube's own player agree when it supports the value, so it is less likely to reset it.
    const allowed = safe(() => p.getAvailablePlaybackRates(), []) || [];
    if (allowed.some((r) => Math.abs(r - rate) < 1e-6)) safe(() => p.setPlaybackRate(rate));
    if (v) {
      safe(() => {
        v.preservesPitch = preservesPitch;
      });
      safe(() => {
        if (Math.abs(v.playbackRate - rate) > 1e-6) v.playbackRate = rate;
      });
    }
  }

  function run(actions) {
    for (const a of actions) {
      const p = player();
      switch (a.type) {
        case 'loadVideo':
          if (!p || typeof p.loadVideoById !== 'function') {
            finishLoad(false, 'PLAYER_NOT_FOUND', 'YouTube Music player not found in this tab (still loading?)');
            break;
          }
          ensureAudible();
          safe(() => p.loadVideoById({ videoId: a.videoId, startSeconds: a.startSeconds }));
          break;
        case 'playVideo':
          doPlay();
          break;
        case 'pauseVideo':
          doPause();
          break;
        case 'seek':
          safe(() => p.seekTo(a.seconds, true));
          break;
        case 'applyRate':
          doApplyRate(a.rate, a.preservesPitch);
          break;
        case 'mute':
          safe(() => p.mute());
          break;
        case 'unmute':
          ensureAudible();
          break;
        case 'resolveLoad':
          finishLoad(true);
          break;
        case 'rejectLoad':
          finishLoad(false, a.code, a.message);
          break;
        case 'event':
          post({ type: 'event', code: a.code, message: a.message, fatal: !!a.fatal });
          break;
        default:
          break;
      }
    }
  }

  function finishLoad(ok, code, message) {
    const pl = pendingLoad;
    pendingLoad = null;
    if (!pl) return;
    if (ok) reply(pl.id, true, currentState());
    else reply(pl.id, false, null, { code, message });
    report(true);
  }

  function reply(id, ok, result, error) {
    post({ type: 'result', id, ok, result: ok ? result : undefined, error: ok ? undefined : error });
  }

  // ------------------------------------------------------------------ state reports
  function currentState() {
    return shapeState(deck, observe(), machine.snapshot(), seq);
  }

  function report(force) {
    if (!deck) return;
    const obs = observe();
    const st = shapeState(deck, obs, machine.snapshot(), seq + 1);
    const key = reportKey(st);
    if (!force && !reportDue(lastKey, key, lastReportAt, obs.now)) return;
    seq++;
    lastKey = key;
    lastReportAt = obs.now;
    post({ type: 'state', state: st });
  }

  function tick() {
    if (!deck) return;
    tickCount++;
    try {
      bindVideo();
      run(machine.observe(observe()));
      report(false);
      if (tickCount % 10 === 0) keepTitle();
      if (tickCount % 50 === 0) dismissIdlePrompt();
      if (tickCount % 600 === 0) nudgeActivity();
    } catch (err) {
      post({ type: 'event', code: 'agent_error', message: String((err && err.message) || err), fatal: false });
    }
  }

  // Media events give prompt reports even when background timers are throttled.
  const MEDIA_EVENTS = ['play', 'pause', 'playing', 'waiting', 'seeked', 'ratechange', 'loadedmetadata', 'loadstart',
    'ended', 'timeupdate', 'error'];
  function onMediaEvent() {
    if (deck) tick();
  }
  function bindVideo() {
    const v = videoEl();
    if (v === boundVideo) return;
    if (boundVideo) for (const e of MEDIA_EVENTS) boundVideo.removeEventListener(e, onMediaEvent);
    boundVideo = v;
    if (v) for (const e of MEDIA_EVENTS) v.addEventListener(e, onMediaEvent);
  }

  // ------------------------------------------------------------------ keep-alive helpers
  function keepTitle() {
    const prefix = `SONARA Deck ${deck} · `;
    const t = document.title || '';
    if (!t.startsWith(prefix)) document.title = prefix + (t.replace(TITLE_RE, '') || 'YouTube Music');
  }

  function dismissIdlePrompt() {
    // "Video paused. Continue watching?" dialog that YouTube Music shows after long unattended playback.
    const dlg = document.querySelector('ytmusic-you-there-renderer');
    if (!dlg || !isVisible(dlg)) return;
    const btn = dlg.querySelector('button, tp-yt-paper-button, yt-button-renderer');
    if (btn) safe(() => btn.click());
  }

  function nudgeActivity() {
    // YouTube tracks recent user activity to decide when to ask "are you still there?".
    safe(() => document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 1, clientY: 1 })));
  }

  // ------------------------------------------------------------------ commands from the relay
  /** Error for a `play` that stopped wanting to play before it started, by the machine's stop reason. */
  function playFailure(reason) {
    switch (reason) {
      case 'autoplay_blocked':
        return { code: 'AUTOPLAY_BLOCKED', message: 'Chrome blocked playback: click play once in the deck tab' };
      case 'ended':
        return { code: 'ENDED', message: 'the track is at its end: seek or load first' };
      case 'unexpected_video':
        return { code: 'UNEXPECTED_VIDEO', message: 'YouTube Music switched this deck to another video: load again' };
      case 'playback_error':
      case 'unavailable':
        return { code: 'PLAYBACK_ERROR', message: 'the player reported an error for this video' };
      case 'paused':
        return { code: 'SUPERSEDED', message: 'a pause arrived before playback started' };
      case 'paused_externally':
        return { code: 'PAUSED_EXTERNALLY', message: 'playback was paused outside SONARA and did not resume' };
      default:
        return { code: 'PLAY_FAILED', message: `playback did not start${reason ? ` (${reason})` : ''}` };
    }
  }

  function handleCommand(id, cmd, args) {
    const a = args || {};
    switch (cmd) {
      case 'load': {
        if (typeof a.videoId !== 'string' || !VIDEO_ID.test(a.videoId)) {
          return reply(id, false, null, { code: 'BAD_REQUEST', message: 'bad videoId' });
        }
        if (pendingLoad) reply(pendingLoad.id, false, null, { code: 'SUPERSEDED', message: 'another load started' });
        pendingLoad = { id };
        const timeoutMs = Math.min(Math.max(Number(a.timeoutMs) || LIMITS.loadTimeoutMs, 1000), LIMITS.loadTimeoutMaxMs);
        run(machine.load({ videoId: a.videoId, startSeconds: Number(a.startSeconds) || 0, autoplay: a.autoplay !== false, timeoutMs }, Date.now()));
        return tick();
      }
      case 'play': {
        run(machine.play());
        tick(); // let the machine judge the new state at once (e.g. still at the end of the track)
        const started = Date.now();
        const wait = () => {
          const st = observe();
          if (!st.paused || st.ad) return reply(id, true, currentState());
          const snap = machine.snapshot();
          if (!snap.wantPlaying) return reply(id, false, null, playFailure(snap.stopReason));
          if (Date.now() - started > 4000) return reply(id, false, null, { code: 'PLAY_FAILED', message: 'playback did not start' });
          setTimeout(wait, 100);
        };
        return setTimeout(wait, 100);
      }
      case 'pause':
        run(machine.pause());
        report(true);
        return reply(id, true, currentState());
      case 'seek': {
        const seconds = Number(a.seconds);
        if (!Number.isFinite(seconds) || seconds < 0) return reply(id, false, null, { code: 'BAD_REQUEST', message: 'bad seconds' });
        run(machine.seek(seconds));
        const v = videoEl();
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          if (v) v.removeEventListener('seeked', finish);
          report(true);
          reply(id, true, currentState());
        };
        if (v) v.addEventListener('seeked', finish);
        return setTimeout(finish, 2000);
      }
      case 'rate': {
        const rate = Number(a.rate);
        if (!Number.isFinite(rate) || rate < LIMITS.rateMin || rate > LIMITS.rateMax) {
          return reply(id, false, null, { code: 'BAD_REQUEST', message: 'bad rate' });
        }
        run(machine.setRate(rate, a.preservesPitch !== false));
        report(true);
        return reply(id, true, currentState());
      }
      case 'mute':
        run(machine.setMuted(a.muted !== false));
        report(true);
        return reply(id, true, currentState());
      case 'state':
        return reply(id, true, currentState());
      default:
        return reply(id, false, null, { code: 'BAD_REQUEST', message: `unknown command ${cmd}` });
    }
  }

  function assign(d) {
    if (d !== 'A' && d !== 'B') return;
    if (deck === d) return;
    deck = d;
    if (!tickTimer) tickTimer = setInterval(tick, TICK_MS);
    keepTitle();
    report(true);
  }

  function stopTicking() {
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = null;
    if (boundVideo) for (const e of MEDIA_EVENTS) boundVideo.removeEventListener(e, onMediaEvent);
    boundVideo = null;
  }

  /** The service worker released this tab: back to an ordinary YouTube Music tab. */
  function unassign() {
    deck = null;
    if (pendingLoad) finishLoad(false, 'DECK_CLOSED', 'deck released');
    stopTicking();
    machine = createDeckMachine();
    document.title = (document.title || '').replace(TITLE_RE, '');
  }

  /**
   * The relay lost the extension (reloaded, updated or removed). Stop playing (nothing captures this tab any
   * more, so it would play straight to the speakers) and go dormant, but keep the "SONARA Deck X · " title: the
   * new extension instance finds its old deck tabs by that title (sw.js findOrphanDeckTab) and reloads them.
   */
  function orphan() {
    if (!deck) return;
    const d = deck;
    deck = null;
    if (pendingLoad) finishLoad(false, 'DECK_CLOSED', 'extension reloaded');
    stopTicking();
    machine = createDeckMachine();
    doPause();
    const prefix = `SONARA Deck ${d} · `;
    const t = document.title || '';
    if (!t.startsWith(prefix)) document.title = prefix + (t.replace(TITLE_RE, '') || 'YouTube Music');
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const m = event.data;
    if (!m || typeof m !== 'object' || m.source !== SOURCE.RELAY) return;
    if (m.type === 'assign') assign(m.deck);
    else if (m.type === 'unassign') unassign();
    else if (m.type === 'orphaned') orphan();
    else if (m.type === 'cmd' && typeof m.id === 'string') {
      if (!deck) return reply(m.id, false, null, { code: 'DECK_NOT_READY', message: 'deck not assigned' });
      try {
        handleCommand(m.id, m.cmd, m.args);
      } catch (err) {
        reply(m.id, false, null, { code: 'INTERNAL', message: String((err && err.message) || err) });
      }
    } else if (m.type === 'ping') post({ type: 'hello' });
  });

  post({ type: 'hello' });
})();
