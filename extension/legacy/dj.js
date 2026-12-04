// YT Music Auto DJ — runs in the page (MAIN world) on music.youtube.com
(() => {
  if (window.__ytmAutoDJ) return;
  window.__ytmAutoDJ = true;

  // ---------------------------------------------------------------- moods
  const MOODS = {
    chill:     { name: 'Chill',      emoji: '🌊', mixLen: 10, style: 'smooth', outro: 8,  intro: 0,
                 queries: ['chill lofi hip hop', 'chill indie pop', 'mellow r&b', 'chillhop beats'] },
    party:     { name: 'Party',      emoji: '🎉', mixLen: 6,  style: 'filter', outro: 12, intro: 4,
                 queries: ['party dance hits', 'dance pop remix', 'house music hits', 'edm party anthems'] },
    hype:      { name: 'Hype',       emoji: '🔥', mixLen: 5,  style: 'filter', outro: 10, intro: 3,
                 queries: ['workout hip hop', 'gym motivation rap', 'hard trap bangers', 'drum and bass energy'] },
    focus:     { name: 'Focus',      emoji: '🎧', mixLen: 12, style: 'smooth', outro: 5,  intro: 0,
                 queries: ['deep focus instrumental', 'ambient electronic study', 'post rock instrumental', 'piano focus music'] },
    happy:     { name: 'Happy',      emoji: '☀️', mixLen: 7,  style: 'echo',   outro: 8,  intro: 0,
                 queries: ['feel good pop hits', 'happy indie songs', 'upbeat funk soul', 'summer good vibes songs'] },
    sad:       { name: 'Sad',        emoji: '🌧️', mixLen: 10, style: 'smooth', outro: 6,  intro: 0,
                 queries: ['sad songs heartbreak', 'emotional ballads', 'sad indie acoustic', 'melancholy piano songs'] },
    romantic:  { name: 'Romantic',   emoji: '💜', mixLen: 10, style: 'smooth', outro: 6,  intro: 0,
                 queries: ['romantic r&b love songs', 'slow jams', 'acoustic love songs', 'soul love songs'] },
    latenight: { name: 'Late Night', emoji: '🌙', mixLen: 9,  style: 'echo',   outro: 8,  intro: 0,
                 queries: ['late night drive synthwave', 'deep house night', 'dark r&b', 'city pop night'] },
    throwback: { name: 'Throwback',  emoji: '📼', mixLen: 7,  style: 'echo',   outro: 10, intro: 0,
                 queries: ['80s hits', '90s hits', '2000s throwback hits', 'classic disco hits'] },
  };

  const STYLES = { smooth: 'Smooth fade', filter: 'Filter sweep', echo: 'Echo out' };

  const VOICE_LINES = [
    'Up next, {title} by {artist}.',
    'Keeping the {mood} vibe going with {title} by {artist}.',
    "Here's {artist} with {title}.",
    'Coming up, {artist}. This is {title}.',
  ];

  // YT Music "Songs" search filter (same value ytmusicapi uses)
  const SONGS_FILTER = 'EgWKAQIIAWoMEA4QChADEAQQCRAF';

  // ---------------------------------------------------------------- state
  const SETTINGS_KEY = 'ytmAutoDJ:settings';
  const defaults = { mood: 'chill', custom: '', mixLen: 10, style: 'smooth', voice: false, trimOutro: true };
  let settings = { ...defaults };
  try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); } catch {}
  const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

  const state = {
    running: false,
    loading: false,
    transitioning: false,
    queue: [],
    played: new Set(),
    current: null,
    queryIdx: 0,
    status: 'Pick a mood and hit Start',
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const player = () => document.getElementById('movie_player');
  const video = () => document.querySelector('video');
  const isAd = () => !!player()?.classList.contains('ad-showing');
  const activeMood = () =>
    settings.mood === 'custom'
      ? { name: settings.custom || 'Custom', emoji: '✨', mixLen: settings.mixLen, style: settings.style, outro: 8, intro: 0,
          queries: customQueries(settings.custom) }
      : MOODS[settings.mood];

  function customQueries(text) {
    const t = (text || '').trim() || 'good vibes';
    return [`${t} songs`, `${t} music`, `${t} hits`, `best ${t}`];
  }

  // ---------------------------------------------------------------- song search
  async function searchSongs(query) {
    const cfg = window.ytcfg;
    const get = (k) => (cfg && cfg.get ? cfg.get(k) : undefined);
    const key = get('INNERTUBE_API_KEY');
    const baseCtx = get('INNERTUBE_CONTEXT');
    const context = baseCtx
      ? { client: { ...baseCtx.client } }
      : { client: { clientName: 'WEB_REMIX', clientVersion: get('INNERTUBE_CLIENT_VERSION') || '1.20241127.01.00', hl: 'en' } };
    const url = '/youtubei/v1/search?prettyPrint=false' + (key ? `&key=${encodeURIComponent(key)}` : '');

    const run = async (params) => {
      const res = await fetch(url, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params ? { context, query, params } : { context, query }),
      });
      if (!res.ok) throw new Error(`search ${res.status}`);
      return parseSongs(await res.json());
    };

    let songs = [];
    try { songs = await run(SONGS_FILTER); } catch (e) { console.warn('[AutoDJ] filtered search failed', e); }
    if (songs.length < 3) {
      try { songs = songs.concat(await run(null)); } catch (e) { console.warn('[AutoDJ] search failed', e); }
    }
    return songs;
  }

  function parseSongs(json) {
    const out = [];
    const seen = new Set();
    const walk = (o) => {
      if (!o || typeof o !== 'object') return;
      if (o.musicResponsiveListItemRenderer) {
        const t = toTrack(o.musicResponsiveListItemRenderer);
        if (t && !seen.has(t.id)) { seen.add(t.id); out.push(t); }
        return;
      }
      for (const k in o) walk(o[k]);
    };
    walk(json);
    return out;
  }

  function findVideoId(o) {
    if (!o || typeof o !== 'object') return null;
    if (o.watchEndpoint && o.watchEndpoint.videoId) return o.watchEndpoint.videoId;
    for (const k in o) { const v = findVideoId(o[k]); if (v) return v; }
    return null;
  }

  function toTrack(r) {
    const id = r.playlistItemData?.videoId || findVideoId(r.overlay) || findVideoId(r.flexColumns);
    if (!id) return null;
    const runs = (i) => r.flexColumns?.[i]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
    const title = runs(0).map((x) => x.text).join('').trim();
    const meta = runs(1).map((x) => x.text);
    if (!title) return null;
    const artist = (meta[0] || '').trim();
    if (/^(Artist|Album|Playlist|Profile|Episode|Podcast)$/i.test(artist)) return null;
    const durText = meta.find((x) => /^\d{1,2}:\d{2}(:\d{2})?$/.test(x));
    const duration = durText ? durText.split(':').reduce((a, n) => a * 60 + +n, 0) : null;
    if (duration && (duration < 90 || duration > 600)) return null; // skip snippets & long mixes
    return { id, title, artist: artist === 'Song' ? meta[2] || '' : artist, duration };
  }

  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }

  // avoid the same artist twice in a row
  function spreadArtists(list, lastArtist) {
    const out = [];
    const pool = list.slice();
    let prev = lastArtist;
    while (pool.length) {
      let i = pool.findIndex((t) => t.artist !== prev);
      if (i < 0) i = 0;
      const [t] = pool.splice(i, 1);
      out.push(t);
      prev = t.artist;
    }
    return out;
  }

  async function refillQueue(count = 2) {
    if (state.loading) return;
    state.loading = true;
    try {
      const mood = activeMood();
      const queries = [];
      for (let i = 0; i < count; i++) {
        queries.push(mood.queries[state.queryIdx % mood.queries.length]);
        state.queryIdx++;
      }
      // after a full pass through the mood's queries, branch out from the current artist
      if (state.queryIdx > mood.queries.length && state.current?.artist) {
        queries.push(`songs like ${state.current.artist}`);
      }
      const results = (await Promise.all(queries.map(searchSongs))).flat();
      const queued = new Set(state.queue.map((t) => t.id));
      const fresh = results.filter((t) => !state.played.has(t.id) && !queued.has(t.id));
      const unique = [...new Map(fresh.map((t) => [t.id, t])).values()];
      const lastArtist = (state.queue.at(-1) || state.current)?.artist;
      state.queue.push(...spreadArtists(shuffle(unique), lastArtist));
    } finally {
      state.loading = false;
      render();
    }
  }

  // ---------------------------------------------------------------- audio FX
  let ctx = null, hooked = null, fx = null;

  function ensureAudio() {
    const v = video();
    if (!v) return false;
    try {
      if (!ctx) ctx = new AudioContext();
      if (ctx.state === 'suspended') ctx.resume();
      if (hooked === v && fx) return true;
      const src = ctx.createMediaElementSource(v);
      const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 20000; lp.Q.value = 0.8;
      const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 10; hp.Q.value = 0.8;
      const track = ctx.createGain();
      const echoSend = ctx.createGain(); echoSend.gain.value = 0;
      const delay = ctx.createDelay(2); delay.delayTime.value = 0.375;
      const feedback = ctx.createGain(); feedback.gain.value = 0.55;
      const wet = ctx.createGain(); wet.gain.value = 0.7;
      src.connect(lp); lp.connect(hp); hp.connect(track); track.connect(ctx.destination);
      hp.connect(echoSend); echoSend.connect(delay); delay.connect(feedback); feedback.connect(delay);
      delay.connect(wet); wet.connect(ctx.destination);
      fx = { lp, hp, track, echoSend };
      hooked = v;
      return true;
    } catch (e) {
      console.warn('[AutoDJ] audio FX unavailable, using volume fades only', e);
      fx = null;
      return false;
    }
  }

  function ramp(param, value, secs, exp = false) {
    const t = ctx.currentTime;
    param.cancelScheduledValues(t);
    param.setValueAtTime(param.value, t);
    if (exp) param.exponentialRampToValueAtTime(Math.max(value, 0.0001), t + secs);
    else param.linearRampToValueAtTime(value, t + secs);
  }

  // fallback when Web Audio can't hook the player: fade the player volume
  let baseVolume = null;
  async function volumeFade(to, secs) {
    const p = player();
    if (!p?.getVolume) return;
    if (baseVolume == null) baseVolume = p.getVolume();
    const from = p.getVolume();
    const target = to * baseVolume;
    const steps = Math.max(1, Math.round(secs * 20));
    for (let i = 1; i <= steps; i++) { p.setVolume(from + ((target - from) * i) / steps); await sleep(50); }
  }

  // ---------------------------------------------------------------- playback
  function loadTrack(track, startSeconds = 0) {
    const p = player();
    if (!p?.loadVideoById) throw new Error('YouTube Music player not found');
    p.loadVideoById({ videoId: track.id, startSeconds });
  }

  async function waitUntilPlaying(id, timeout = 15000) {
    let end = Date.now() + timeout;
    while (Date.now() < end) {
      if (isAd()) end = Math.max(end, Date.now() + 5000); // keep waiting through ad breaks
      const v = video();
      const vid = player()?.getVideoData?.()?.video_id;
      if (!isAd() && vid === id && v && !v.paused && v.currentTime > 0) return true;
      await sleep(200);
    }
    return false;
  }

  function speak(text) {
    return new Promise((resolve) => {
      if (!('speechSynthesis' in window)) return resolve();
      const u = new SpeechSynthesisUtterance(text);
      u.rate = 1.05; u.pitch = 1;
      u.onend = u.onerror = () => resolve();
      speechSynthesis.cancel();
      speechSynthesis.speak(u);
      setTimeout(resolve, 9000);
    });
  }

  async function mixTo(next, { cold = false } = {}) {
    if (state.transitioning) return;
    state.transitioning = true;
    const mood = activeMood();
    const T = settings.mixLen;
    const style = settings.style;
    state.status = cold ? `Dropping in: ${next.title}` : `Mixing into: ${next.title}`;
    render();

    try {
      let hasFx = ensureAudio();

      // ---- OUT: take the current track away
      if (!cold) {
        if (hasFx) {
          if (style === 'filter') {
            ramp(fx.lp.frequency, 250, T, true);
            ramp(fx.track.gain, 0, T);
            await sleep(T * 1000);
          } else if (style === 'echo') {
            ramp(fx.echoSend.gain, 0.9, T * 0.4);
            ramp(fx.track.gain, 0, T * 0.6);
            await sleep(T * 600);
            ramp(fx.echoSend.gain, 0, 0.05); // stop feeding: the echo tail keeps ringing over the drop
          } else {
            ramp(fx.lp.frequency, 3000, T, true);
            ramp(fx.track.gain, 0, T);
            await sleep(T * 1000);
          }
        } else {
          await volumeFade(0, T);
        }
      } else if (hasFx) {
        ramp(fx.track.gain, 0, 0.05);
      }

      // ---- LOAD the next track (skip its intro for high-energy moods)
      state.current = next;
      state.played.add(next.id);
      state.queue = state.queue.filter((t) => t.id !== next.id);
      render();
      loadTrack(next, mood.intro || 0);
      await waitUntilPlaying(next.id);
      hasFx = ensureAudio(); // the player can swap its <video> element

      // ---- IN: bring the new track up
      const peak = settings.voice ? 0.3 : 1;
      if (hasFx) {
        fx.lp.frequency.setValueAtTime(20000, ctx.currentTime);
        if (style === 'filter') {
          fx.hp.frequency.setValueAtTime(1500, ctx.currentTime);
          ramp(fx.hp.frequency, 10, T * 0.8, true);
          ramp(fx.track.gain, peak, T * 0.4);
        } else {
          fx.hp.frequency.setValueAtTime(10, ctx.currentTime);
          ramp(fx.track.gain, peak, Math.max(1, T * 0.5));
        }
      } else {
        volumeFade(peak, Math.max(1, T * 0.5));
      }

      if (settings.voice) {
        const line = VOICE_LINES[Math.floor(Math.random() * VOICE_LINES.length)]
          .replace('{title}', next.title)
          .replace('{artist}', next.artist || 'an artist you will love')
          .replace('{mood}', mood.name.toLowerCase());
        await sleep(800);
        await speak(line);
        if (hasFx && fx) ramp(fx.track.gain, 1, 1.5); else volumeFade(1, 1.5);
      }

      state.status = `${mood.emoji} ${mood.name} mix is live`;
    } catch (e) {
      console.error('[AutoDJ]', e);
      state.status = `Error: ${e.message}`;
    } finally {
      state.transitioning = false;
      render();
      if (state.running && state.queue.length < 4) refillQueue();
    }
  }

  async function nextTrack() {
    if (!state.queue.length) await refillQueue(3);
    return state.queue[0] || null;
  }

  async function mixNow() {
    if (!state.running || state.transitioning) return;
    const next = await nextTrack();
    if (next) mixTo(next);
  }

  async function start() {
    if (state.running) return;
    state.running = true;
    state.queue = [];
    state.queryIdx = 0;
    state.status = 'Digging through the crates…';
    render();
    ensureAudio(); // needs the click gesture to unlock audio
    await refillQueue(2);
    const first = await nextTrack();
    if (!first) {
      state.running = false;
      state.status = 'Could not find songs — try another mood';
      return render();
    }
    const v = video();
    const playing = v && !v.paused && v.currentTime > 0 && !isAd();
    mixTo(first, { cold: !playing });
  }

  function stop() {
    state.running = false;
    state.status = 'DJ stopped — music keeps playing';
    if (fx && ctx) {
      ramp(fx.track.gain, 1, 0.3);
      ramp(fx.lp.frequency, 20000, 0.3);
      fx.hp.frequency.setValueAtTime(10, ctx.currentTime);
      ramp(fx.echoSend.gain, 0, 0.1);
    }
    render();
  }

  // ---------------------------------------------------------------- the DJ loop
  setInterval(() => {
    if (!state.running || state.transitioning) return;
    const v = video(), p = player();
    if (!v || !p || isAd()) return;

    // user skipped / picked a song themselves: follow along
    const data = p.getVideoData?.();
    if (data?.video_id && state.current?.id !== data.video_id) {
      state.current = { id: data.video_id, title: data.title || 'Unknown', artist: data.author || '' };
      state.played.add(data.video_id);
      render();
    }

    const dur = v.duration;
    if (!isFinite(dur) || dur < 30) return;
    const outro = settings.trimOutro ? activeMood().outro : 0;
    const mixAt = Math.max(dur * 0.6, dur - settings.mixLen - outro);
    if (v.currentTime >= mixAt && v.currentTime < dur - 0.3) mixNow();
    else if (state.queue.length < 4) refillQueue();

    updateProgress(v.currentTime, dur, mixAt);
  }, 500);

  // ---------------------------------------------------------------- UI
  // YT Music enforces Trusted Types, so build DOM nodes instead of using innerHTML.
  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'class') el.className = v;
      else if (k in el) el[k] = v;
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null) el.append(kid);
    return el;
  }

  const host = h('div', { id: 'ytm-auto-dj' });
  const root = host.attachShadow({ mode: 'open' });
  root.append(h('style', { textContent: CSS() }));
  const fab = h('button', { class: 'fab', title: 'Auto DJ', onclick: () => { panel.classList.toggle('open'); render(); } }, '🎛️');
  const panel = h('div', { class: 'panel' });
  root.append(fab, panel);
  document.body.append(host);

  let progressEl = null;
  function updateProgress(t, dur, mixAt) {
    if (!progressEl) return;
    progressEl.style.setProperty('--pos', `${(t / dur) * 100}%`);
    progressEl.style.setProperty('--mix', `${(mixAt / dur) * 100}%`);
  }

  function setMood(key) {
    settings.mood = key;
    if (key !== 'custom') { settings.mixLen = MOODS[key].mixLen; settings.style = MOODS[key].style; }
    saveSettings();
    if (state.running) { state.queue = []; state.queryIdx = 0; refillQueue(2); }
    render();
  }

  function render() {
    fab.classList.toggle('live', state.running);
    if (!panel.classList.contains('open')) return;
    panel.replaceChildren();

    panel.append(h('div', { class: 'head' },
      h('div', { class: 'title' }, 'Auto DJ'),
      h('div', { class: 'status' }, state.status)));

    // moods
    const grid = h('div', { class: 'moods' },
      Object.entries(MOODS).map(([key, m]) =>
        h('button', { class: 'mood' + (settings.mood === key ? ' on' : ''), onclick: () => setMood(key) },
          h('span', { class: 'emo' }, m.emoji), m.name)),
      h('button', { class: 'mood' + (settings.mood === 'custom' ? ' on' : ''), onclick: () => setMood('custom') },
        h('span', { class: 'emo' }, '✨'), 'Custom'));
    panel.append(grid);

    if (settings.mood === 'custom') {
      const input = h('input', {
        class: 'custom', placeholder: 'Describe a vibe, e.g. "rainy sunday jazz"', value: settings.custom,
        onchange: (e) => { settings.custom = e.target.value; saveSettings(); if (state.running) { state.queue = []; state.queryIdx = 0; refillQueue(2); } },
      });
      input.addEventListener('keydown', (e) => e.stopPropagation()); // don't trigger YT Music shortcuts
      panel.append(input);
    }

    // controls
    const styleSel = h('select', { onchange: (e) => { settings.style = e.target.value; saveSettings(); } },
      Object.entries(STYLES).map(([k, label]) => h('option', { value: k, selected: settings.style === k }, label)));
    const lenVal = h('span', { class: 'val' }, `${settings.mixLen}s`);
    const lenInput = h('input', {
      type: 'range', min: 2, max: 16, step: 1, value: settings.mixLen,
      oninput: (e) => { settings.mixLen = +e.target.value; lenVal.textContent = `${settings.mixLen}s`; saveSettings(); },
    });
    const toggle = (key, label) => h('label', { class: 'toggle' },
      h('input', { type: 'checkbox', checked: settings[key], onchange: (e) => { settings[key] = e.target.checked; saveSettings(); } }), label);

    panel.append(h('div', { class: 'controls' },
      h('div', { class: 'row' }, h('span', {}, 'Transition'), styleSel),
      h('div', { class: 'row' }, h('span', {}, 'Mix length'), lenInput, lenVal),
      h('div', { class: 'row toggles' }, toggle('trimOutro', 'Skip outros'), toggle('voice', 'DJ voice'))));

    // now playing
    if (state.current) {
      progressEl = h('div', { class: 'progress' });
      panel.append(h('div', { class: 'now' },
        h('div', { class: 'label' }, 'Now playing'),
        h('div', { class: 'track' }, state.current.title),
        h('div', { class: 'artist' }, state.current.artist || ''),
        progressEl));
    } else progressEl = null;

    if (state.queue.length) {
      panel.append(h('div', { class: 'label' }, 'Up next'),
        h('ol', { class: 'queue' }, state.queue.slice(0, 5).map((t) =>
          h('li', {}, h('span', { class: 'qt' }, t.title), h('span', { class: 'qa' }, t.artist)))));
    }

    panel.append(h('div', { class: 'actions' },
      state.running
        ? [h('button', { class: 'btn ghost', onclick: stop }, 'Stop'),
           h('button', { class: 'btn', onclick: mixNow, disabled: state.transitioning }, state.transitioning ? 'Mixing…' : 'Mix next now')]
        : h('button', { class: 'btn wide', onclick: start }, 'Start DJ')));
  }

  function CSS() {
    return `
      :host { all: initial; }
      * { box-sizing: border-box; font-family: Roboto, "YouTube Sans", Arial, sans-serif; }
      .fab { position: fixed; right: 20px; bottom: 92px; z-index: 2147483000; width: 52px; height: 52px;
             border-radius: 50%; border: 0; background: #1d1d1d; color: #fff; font-size: 24px; cursor: pointer;
             box-shadow: 0 4px 16px rgba(0,0,0,.5); transition: transform .15s; }
      .fab:hover { transform: scale(1.07); }
      .fab.live { background: linear-gradient(135deg, #ff2d55, #a64dff); animation: pulse 1.6s infinite; }
      @keyframes pulse { 50% { box-shadow: 0 0 0 8px rgba(255,45,85,.18), 0 4px 16px rgba(0,0,0,.5); } }
      .panel { display: none; position: fixed; right: 20px; bottom: 154px; z-index: 2147483000; width: 340px;
               max-height: calc(100vh - 180px); overflow-y: auto; padding: 16px; border-radius: 14px;
               background: #141414; color: #fff; border: 1px solid #2a2a2a; box-shadow: 0 12px 40px rgba(0,0,0,.6); }
      .panel.open { display: block; }
      .head { margin-bottom: 12px; }
      .title { font-size: 18px; font-weight: 700; }
      .status { font-size: 12px; color: #aaa; margin-top: 2px; }
      .moods { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
      .mood { background: #222; color: #eee; border: 1px solid #2f2f2f; border-radius: 10px; padding: 8px 4px;
              font-size: 12px; cursor: pointer; display: flex; flex-direction: column; align-items: center; gap: 2px; }
      .mood:hover { background: #2b2b2b; }
      .mood.on { border-color: #ff2d55; background: #2a1a20; }
      .emo { font-size: 18px; }
      .custom { width: 100%; margin-top: 8px; padding: 8px 10px; border-radius: 8px; border: 1px solid #333;
                background: #1e1e1e; color: #fff; font-size: 13px; }
      .controls { margin-top: 12px; display: flex; flex-direction: column; gap: 8px; font-size: 13px; color: #ccc; }
      .row { display: flex; align-items: center; gap: 8px; }
      .row > span:first-child { width: 82px; flex: none; }
      .row input[type=range] { flex: 1; accent-color: #ff2d55; }
      .val { width: 30px; text-align: right; color: #fff; }
      select { flex: 1; background: #1e1e1e; color: #fff; border: 1px solid #333; border-radius: 6px; padding: 5px; }
      .toggles { gap: 16px; }
      .toggle { display: flex; align-items: center; gap: 6px; cursor: pointer; }
      .toggle input { accent-color: #ff2d55; }
      .label { font-size: 11px; text-transform: uppercase; letter-spacing: .08em; color: #888; margin: 14px 0 4px; }
      .now .track { font-size: 14px; font-weight: 600; }
      .now .artist { font-size: 12px; color: #aaa; }
      .progress { --pos: 0%; --mix: 100%; position: relative; height: 4px; margin-top: 8px; border-radius: 2px;
                  background: linear-gradient(90deg, #ff2d55 var(--pos), #333 var(--pos)); }
      .progress::after { content: ''; position: absolute; left: var(--mix); top: -3px; width: 2px; height: 10px; background: #a64dff; }
      .queue { margin: 0; padding-left: 20px; font-size: 12px; }
      .queue li { margin: 3px 0; color: #888; }
      .qt { color: #ddd; display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .qa { display: block; }
      .actions { display: flex; gap: 8px; margin-top: 14px; }
      .btn { flex: 1; padding: 10px; border-radius: 20px; border: 0; cursor: pointer; font-weight: 600; font-size: 13px;
             background: linear-gradient(135deg, #ff2d55, #a64dff); color: #fff; }
      .btn:disabled { opacity: .6; cursor: default; }
      .btn.ghost { background: #262626; }
    `;
  }

  render();
  console.log('[AutoDJ] ready');
})();
