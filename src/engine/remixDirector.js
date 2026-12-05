// Remix director (Remix Studio phase 5): the stateful glue between the DJ session and the pure remix advisor.
//
// The session hands it a snapshot of what plays next (after every track change and about every 30 s). The director
// asks the advisor which upcoming tracks would profit from a remix (planLookahead / shouldRemix) and, depending on
// the user's level:
//   - off:     does nothing;
//   - suggest: only lists the suggestions in its state (the user decides in the Remix Studio);
//   - auto:    submits render jobs (one at a time) and lets the session play READY assets instead of the original.
// It never blocks the session: substitute() is synchronous and only ever returns an asset that is ready right now, so
// a deck load never waits on a render (the original plays instead). Mashups are never rendered automatically here;
// a ready mashup asset may still play. YouTube and capture tracks are never remixed.
//
// services (all optional, all may fail; failures are logged and retried at the next tick):
//   getSettings() -> { settings: { auto } }      saveSettings(patch) -> { settings }
//   runtime() -> { runtime: { installed, speed } }  jobs() -> { jobs: [Job] }
//   createRemix(body) -> { job }                  readyAssets() -> [Track with remix.status 'ready']
//   invalidate()   (the library copy must be re-read after a render finished)

export const LOOKAHEAD_INTERVAL_MS = 30_000;
export const REFRESH_INTERVAL_MS = 15_000;
const LEVELS = ['off', 'suggest', 'auto'];
const ACTIVE = new Set(['queued', 'running']);

const isLocal = (t) => !!t && t.id != null && (t.provider == null || t.provider === 'local')
  && !/^yt[-:]/.test(String(t.id));

/** Mashup sources are { trackId, role }: the advisor matches plain ids, so they are flattened (roles kept apart). */
export function normalizeAsset(asset) {
  const sources = Array.isArray(asset?.remix?.sources) ? asset.remix.sources : [];
  if (!sources.some((x) => x && typeof x === 'object')) return asset;
  return {
    ...asset,
    remix: { ...asset.remix, sources: sources.map((x) => (x && typeof x === 'object' ? x.trackId : x)).filter((x) => x != null).map(String), roles: sources },
  };
}

export function createRemixDirector({ services = {}, advisor, now = () => Date.now(), log = () => {} } = {}) {
  if (!advisor || typeof advisor.planLookahead !== 'function' || typeof advisor.shouldRemix !== 'function') {
    throw new TypeError('createRemixDirector needs the remixAdvisor module');
  }
  const say = (level, msg) => { try { log(level, msg); } catch { /* logging must not break the set */ } };
  const call = async (name, ...args) => (typeof services[name] === 'function' ? services[name](...args) : undefined);

  let auto = 'suggest';
  let runtime = null;
  let ready = [];            // ready remix tracks (Track-shaped, from the library)
  let jobs = [];             // server jobs (newest first)
  let ownJob = null;         // { id, trackId, action } of the job this director submitted, until it ends
  let suggestions = [];      // [{ trackId, title, action, style?, preset?, reasons }]
  let lastRemixAt = null;    // clock ms when a remix last started playing
  let remixesThisSet = 0;
  let lastLookahead = -Infinity;
  let lastRefresh = -Infinity;
  let inflight = null;
  let lastSnapshot = null;
  const refused = new Set(); // track ids the server refused to remix or the user cancelled (not asked again this set)
  let setStartedAt = now();  // cancels before this are not this set's
  const prepared = new Set(); // asset ids this director's own jobs made this set (the Studio's "Prepared for the set")

  const readyFrom = (list) => list.filter((x) => x?.remix?.status === 'ready' && !x.unplayable).map(normalizeAsset);

  async function refresh({ force = false } = {}) {
    const t = now();
    if (!force && t - lastRefresh < REFRESH_INTERVAL_MS) return;
    lastRefresh = t;
    const [s, r, j, a] = await Promise.allSettled([
      call('getSettings'),
      call('runtime'), call('jobs'), call('readyAssets'),
    ]);
    if (s.status === 'fulfilled' && s.value?.settings) {
      if (LEVELS.includes(s.value.settings.auto)) auto = s.value.settings.auto;
    }
    if (r.status === 'fulfilled' && r.value) runtime = r.value.runtime ?? r.value;
    if (j.status === 'fulfilled' && Array.isArray(j.value?.jobs)) jobs = j.value.jobs;
    if (a.status === 'fulfilled' && Array.isArray(a.value)) ready = readyFrom(a.value);
    // A job the user cancelled (also one of ours from before a page reload) is not submitted again this set.
    // Only cancels from this set count (finishedAt is the server's clock; older ones are history).
    for (const x of jobs) {
      if (x?.state === 'cancelled' && x.trackId != null && !(Number(x.finishedAt) < setStartedAt)) refused.add(String(x.trackId));
    }
    if (ownJob) {
      const job = jobs.find((x) => x.id === ownJob.id);
      if (!job || !ACTIVE.has(job.state)) {
        if (job?.state === 'done') {
          say('info', `Remix ready: ${job.title || ownJob.trackId}`);
          if (job.assetId != null) prepared.add(String(job.assetId));
          try { await call('invalidate'); } catch { /* re-read later */ }
          // Re-read the ready list now: the lookahead that follows must see the new asset, or it asks for it again.
          try {
            const fresh = await call('readyAssets');
            if (Array.isArray(fresh)) ready = readyFrom(fresh);
          } catch { /* next tick */ }
          lastRefresh = -Infinity; // and again at the next tick
        } else if (job?.state === 'error' || job?.state === 'cancelled') {
          refused.add(ownJob.trackId);
        }
        ownJob = null;
      }
    }
  }

  function ctxFor(snapshot) {
    return {
      level: auto, journey: snapshot.journey ?? null, elapsedMin: snapshot.elapsedMin, intensity: snapshot.intensity,
      target: snapshot.target ?? undefined,
      now: now(), lastRemixAt, remixesThisSet: remixesThisSet + (ownJob ? 1 : 0), readyAssets: ready, runtime: runtime || {},
    };
  }

  function bodyFor(trackId, decision) {
    if (decision.action === 'vocal-remix') return { kind: 'vocal-remix', trackId, style: decision.style };
    if (decision.action === 'stem-edit') return { trackId, preset: decision.preset };
    return null; // mashups are not rendered automatically in this phase
  }

  async function lookahead(snapshot) {
    await refresh();
    if (auto === 'off') { suggestions = []; return; }
    const queue = (Array.isArray(snapshot.queue) ? snapshot.queue : []).filter((t) => isLocal(t) && !t.remix);
    let requests = [];
    try {
      requests = advisor.planLookahead({ queue, now: now(), position: { remainingSec: snapshot.remainingSec } }, ctxFor(snapshot));
    } catch (e) {
      say('warn', `Remix lookahead failed: ${e?.message || e}`);
      return;
    }
    suggestions = requests.map((r) => ({
      trackId: r.trackId, title: r.track?.title ?? null, action: r.decision.action,
      ...(r.decision.style ? { style: r.decision.style } : {}), ...(r.decision.preset ? { preset: r.decision.preset } : {}),
      reasons: Array.isArray(r.decision.reasons) ? r.decision.reasons.slice(0, 4) : [],
    }));
    if (auto !== 'auto' || ownJob) return;
    // A CPU engine holds every job until the set stops (server/remix/jobs.js 'set-running'): a render submitted now
    // never helps this set and would start a long separation right after it. Suggestions are still listed.
    if (runtime?.device === 'cpu') return;
    // One job at a time, and never while the server is busy with any other job (a guest's or the user's own).
    if (jobs.some((j) => ACTIVE.has(j.state))) return;
    for (const r of requests) {
      if (refused.has(r.trackId)) continue;
      const body = bodyFor(r.trackId, r.decision);
      if (!body) continue;
      try {
        const res = await call('createRemix', body);
        const job = res?.job;
        if (job?.id) {
          ownJob = { id: job.id, trackId: r.trackId, action: r.decision.action };
          jobs = [job, ...jobs.filter((x) => x.id !== job.id)];
          say('info', `Preparing a ${r.decision.action} of "${r.track?.title || r.trackId}"`);
        }
      } catch (e) {
        refused.add(r.trackId);
        say('warn', `Remix of "${r.track?.title || r.trackId}" refused: ${e?.message || e}`);
      }
      return; // at most one submission per tick
    }
  }

  /**
   * Called by the session from its heartbeat; runs the lookahead after `force` (track change) or every 30 s.
   * `snapshot` is a value or a function returning { queue, remainingSec, journey, elapsedMin, intensity, played }.
   */
  function tick(snapshot, { force = false } = {}) {
    if (inflight) return inflight;
    const t = now();
    if (!force && t - lastLookahead < LOOKAHEAD_INTERVAL_MS) return null;
    lastLookahead = t;
    let snap;
    try { snap = typeof snapshot === 'function' ? snapshot() : snapshot; } catch { snap = null; }
    if (!snap) return null;
    lastSnapshot = snap;
    inflight = lookahead(snap).catch((e) => say('warn', `Remix lookahead failed: ${e?.message || e}`))
      .finally(() => { inflight = null; });
    return inflight;
  }

  /**
   * The ready asset to play instead of `track`, or null (the original plays). Synchronous: never waits on anything.
   * Only in 'auto'. `played` = current track and history (no song comes back as its own remix).
   */
  function substitute(track, { played = [], target = null } = {}) {
    try {
      if (auto !== 'auto' || !isLocal(track) || track.remix || !ready.length) return null;
      const ctx = ctxFor(lastSnapshot || {});
      if (target) ctx.target = target;
      let decision = advisor.shouldRemix({ ...ctx, track });
      if (!decision || decision.action === 'none') return null;
      if ((!decision.ready || !decision.asset) && decision.action === 'vocal-remix') {
        // A vocal track the journey wants remixed: a ready mashup with this track as the vocals also does the job,
        // when its score passes automatic mode's stricter threshold (mashups are never rendered automatically).
        const min = advisor.DEFAULTS?.mashupMinScore?.auto ?? 0.75;
        const mash = ready.find((a) => a.remix?.kind === 'mashup' && (a.remix.roles || []).some((r) => r?.role === 'vocals' && String(r.trackId) === String(track.id))
          && (!Number.isFinite(a.remix.score) || a.remix.score >= min));
        if (mash) decision = { ...decision, action: 'mashup', ready: true, asset: mash };
      }
      if (!decision.ready || !decision.asset) return null;
      // A remix whose other source (mashup) was heard already never plays; eligibleAssets checks every source.
      if (typeof advisor.eligibleAssets === 'function') {
        const heard = (Array.isArray(played) ? played : []).filter(Boolean).map(normalizeAsset);
        const ok = advisor.eligibleAssets([track], [decision.asset], heard).some((a) => String(a.id) === String(decision.asset.id));
        if (!ok) return null;
      }
      return { ...decision.asset, remixOf: String(track.id) };
    } catch (e) {
      say('warn', `Remix choice failed: ${e?.message || e}`);
      return null;
    }
  }

  /** The session started playing `track`: a remix counts towards the cooldown and the per-set cap. */
  function notePlayed(track) {
    if (!track?.remix) return;
    lastRemixAt = now();
    remixesThisSet += 1;
    ready = ready.filter((a) => String(a.id) !== String(track.id)); // the same asset never plays twice in a set
  }

  /** A new set: counters and refusals start over (assets and settings stay). */
  function reset() {
    lastRemixAt = null;
    remixesThisSet = 0;
    refused.clear();
    prepared.clear();
    setStartedAt = now();
    suggestions = [];
    lastLookahead = -Infinity;
    lastRefresh = -Infinity;
  }

  async function setAuto(level) {
    if (!LEVELS.includes(level)) throw new Error(`auto must be one of ${LEVELS.join(', ')}`);
    auto = level;
    if (level === 'off') suggestions = [];
    lastLookahead = -Infinity; // re-plan at the next tick
    await call('saveSettings', { auto: level });
    return auto;
  }

  /**
   * remix part of DJState: { auto, pending: [{ trackId, action, status, percent }], ready: [assetIds], prepared:
   * [assetIds this director made this set], suggestions }
   */
  function getState() {
    const pending = [];
    if (ownJob) {
      const job = jobs.find((j) => j.id === ownJob.id);
      pending.push({ trackId: ownJob.trackId, action: ownJob.action, status: job?.state ?? 'queued', percent: Number.isFinite(job?.percent) ? job.percent : 0 });
    }
    return {
      auto,
      pending,
      ready: ready.map((a) => String(a.id)),
      prepared: [...prepared],
      suggestions: suggestions.map((s) => ({ ...s, reasons: s.reasons.slice() })),
    };
  }

  return {
    tick, substitute, notePlayed, reset, setAuto, getState, refresh,
    get auto() { return auto; },
  };
}
