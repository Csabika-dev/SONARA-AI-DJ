// DJSession: the autonomous DJ. Owns the journey timeline, keeps a candidate pool, picks and prepares the next
// track while the current one plays, fires phrase-aligned transitions, schedules drop builds and recovers from
// playback/discovery failures. Pure orchestration: all I/O goes through the injected catalog/performer/planner.

import { getMood } from './moods.js';
import { applyThemeToSpec, journeyFromMood, journeyFromSpec, parseMoodText, setMoment, targetAt } from './journey.js';
import { pickNext } from './selector.js';
import { planTransition, planInstantStart, describeTransition } from './transitions.js';
import { planDropBuild } from './fxAutomation.js';
import { RESTYLES, asPlayed, fitRestyle, onDrumGrid, toTrackTime } from './restyle.js';
import { planEncore } from './encore.js';
import { SKIP_EARLY_S } from './taste.js';

export const STORAGE_KEY = 'sonara.session';
const MEMORY_TTL_MS = 2 * 60 * 60 * 1000;
const MEMORY_TRACKS = 50;
const MEMORY_IDS = 1000;
const POOL_LOW_WATER = 8;
const POOL_MAX = 400;
const DISCOVER_LIMIT = 40;
export const DISCOVERY_BACKOFF_MS = [2000, 5000, 15000, 30000, 60000];
export const EMPTY_DISCOVERY_WAIT_MS = 10000;
const MAX_ATTEMPTS = 5;
const REPLAY_AGE = 20;
const STATE_INTERVAL_MS = 1000;
const TYPICAL_TRACK_MIN = 4;
const ALIGN_LEAD_S = 0.4; // tick() runs every 250 ms: handed over this early, a transition can start on the exact beat
const MIN_LEAD_S = 1; // a planned transition must start at least this far ahead of the playhead
export const QUEUE_MAX = 50; // tracks waiting from enqueue() (e.g. picked by the Claude app over MCP)
export const SETLOG_MAX = 1000; // tracks kept for getSetlist() ("Save this set")
export const QUEUE_UNSUPPORTED = 'Queueing specific tracks isn\'t supported with this music source';
export const RESTYLE_UNSUPPORTED = 'Techno style needs your own music or YouTube Music with full mixing';
const RESTYLE_GLIDE_S = 6; // a song takes this long to reach (or leave) the style's speed
// The next song is not ready near the end of this one (encore.js): it jumps back and plays on, in techno style if it fits.
const ENCORE_LEAD_S = 40;   // decide this long before the jump (real seconds), so the style has time to come in
const ENCORE_CALL_S = 1.5;  // hand the jump to the performer this long before it
const ENCORE_MAX = 3;       // per song: then it ends, as it would have
const ENCORE_STYLE = 'techno';
export const RADIO_UNSUPPORTED = 'YouTube Music radio needs YouTube Music as the music source';
const RADIO_RECENT = 10; // recently played tracks offered to discovery when the seed's radio runs out

/**
 * A radio seed ({ id: YouTube video id, title?, artist? }) cleaned up, or null when it is not one.
 * Radio mode: discovery takes YouTube Music's own radio for this song instead of genre searches (catalog.radio).
 */
export function radioSeed(seed) {
  if (!seed || typeof seed !== 'object') return null;
  const id = typeof seed.id === 'string' ? seed.id.trim() : '';
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  const text = (v) => (typeof v === 'string' ? v.trim().slice(0, 200) : '');
  return { id, title: text(seed.title), artist: text(seed.artist) };
}

/**
 * Error codes that say the *playback setup* is broken (capture extension missing/unpaired, deck tab closed, the
 * user's click still pending…), not the track. A track failing with one of these is not marked unplayable: the
 * session waits SETUP_RETRY_MS, shows the error as its status and tries again.
 */
export const SETUP_ERROR_CODES = new Set([
  'EXTENSION_NOT_FOUND', 'EXTENSION_UNAVAILABLE', 'EXTENSION_RESTARTED', 'NOT_PAIRED', 'NO_MEDIA_DEVICES',
  'CAPTURE_FAILED', 'CAPTURE_TIMEOUT', 'NEEDS_GESTURE', 'ALREADY_CAPTURED', 'GET_USER_MEDIA_FAILED',
  'DECK_NOT_OPEN', 'DECK_NOT_READY', 'DECK_CLOSED', 'DECK_DISCONNECTED', 'DECK_LOST', 'STREAM_ENDED',
  'NAVIGATED_AWAY', 'TIMEOUT',
]);
/** Codes for work cancelled on purpose (a newer load, a stop): neither the track's nor the setup's fault. */
const CANCELLED_CODES = new Set(['ABORTED', 'SUPERSEDED', 'SUPERSEDED_LOAD', 'DISPOSED']);
export const SETUP_RETRY_MS = 3000;
const AD_RETRY_S = 8; // an ad on the incoming deck blocked the transition: try again this much later
export const isSetupError = (e) => !!e && (e.setup === true || SETUP_ERROR_CODES.has(e.code));

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const other = (deck) => (deck === 'A' ? 'B' : 'A');
const errText = (e) => (e && e.message) || String(e);

export class DJSession {
  #listeners = new Map();
  #gen = 0;            // bumps on start/stop: async work from an older generation is discarded
  #nextToken = 0;      // bumps whenever the prepared next track is invalidated
  #planning = null;
  #starting = null;
  #moodReq = 0;        // bumps on every setMood(): only the latest request may apply its journey
  #discovery = { inFlight: null, failures: 0, retryAt: 0, segment: null, journey: null, radio: null, hold: false };
  #pool = new Map();
  #unplayable = new Set();
  #playedIds = new Set();
  #history = [];
  #current = null;     // { deck, track, startedAt, lastPos, resumeTried, dropAfter }
  #next = null;        // { deck, track, plan, follow }
  #transitioning = false;
  #rewinding = false;   // a song jumps back on its beat (encore)
  #drums = false;       // the performer's drum machine was started for the current song
  #skipOnArrival = null; // track id disliked/banned while it was mixing in: skipped as soon as it becomes current
  #moves = [];          // what the last transitions were made of (performance.js), newest first
  #mix = null;          // the last (or running) performed transition: { id, moves, label, good: true | false | null }
  #mixCount = 0;
  restyle = null;       // 'techno': every song plays in this style (restyle.js), or null
  #booting = false;
  #lastEmit = 0;
  #pauseStartedAt = 0;
  #pausedTotal = 0;
  #journeyStartActive = 0;
  #journeyOffsetMin = 0;
  #setupBlockedUntil = 0; // clock ms: a setup error (see SETUP_ERROR_CODES) holds new loads until then
  #setupError = null;
  #queue = [];         // Tracks to play next, in order (enqueue); each leaves the queue when it starts playing
  #setLog = [];        // Every track this set played, for "Save this set" (getSetlist); kept after stop()
  #endedActiveMs = null; // active session ms when the set stopped (getSetlist's elapsed after a stop)
  #setLogBaseMs = null;  // active session ms when the first track started: getSetlist's times count from it (00:00)

  /**
   * `remix`: optional remix director (src/engine/remixDirector.js): { tick(snapshot, {force}), substitute(track, {played,
   * target}) -> ready asset | null (synchronous), notePlayed(track), reset(), getState() }. Every call is guarded: a
   * broken director never stops the music, and a deck load never waits on a render.
   */
  constructor({ catalog, performer, planner = null, clock = { now: () => Date.now() }, storage = null, rng = Math.random, log = null, durationMin = 60, taste = null, remix = null } = {}) {
    if (!catalog || !performer) throw new Error('DJSession needs a catalog and a performer');
    this.catalog = catalog;
    this.remix = remix;
    this.taste = taste; // taste model (src/engine/taste.js) or null; see setTaste()
    this.performer = performer;
    this.planner = planner;
    this.clock = clock;
    this.storage = storage;
    this.rng = rng;
    this.logFn = typeof log === 'function' ? log : null;
    this.durationMin = durationMin;

    this.running = false;
    this.paused = false;
    this.moodId = 'club';
    this.text = undefined;
    this.intensity = 0.5;
    this.journey = null;
    this.radio = null;   // { id, title, artist } while YouTube Music radio mode is on (see setRadio)
    this.status = 'Ready';
    this.sessionStartedAt = null;
    this.tracksPlayed = 0;

    performer.onError?.((deck, err) => this.#guard(this.#handleDeckError(deck, err)));
    performer.onEnded?.((deck) => this.#guard(this.#handleEnded(deck)));
  }

  // -------------------------------------------------------------------------------------------------------
  // Events

  on(event, fn) {
    if (!this.#listeners.has(event)) this.#listeners.set(event, new Set());
    this.#listeners.get(event).add(fn);
    return this;
  }

  off(event, fn) {
    this.#listeners.get(event)?.delete(fn);
    return this;
  }

  #fire(event, payload) {
    for (const fn of this.#listeners.get(event) || []) {
      try { fn(payload); } catch { /* a listener's bug must not break the session */ }
    }
  }

  #emit() {
    this.#lastEmit = this.clock.now();
    this.#fire('state', this.getState());
  }

  #log(level, message) {
    try { this.logFn?.({ level, message }); } catch { /* ignore logger failures */ }
    this.#fire('log', { level, message });
  }

  #guard(promise) {
    Promise.resolve(promise).catch((e) => this.#log('error', `Unexpected: ${errText(e)}`));
  }

  // -------------------------------------------------------------------------------------------------------
  // Public controls

  get capabilities() {
    const p = this.performer.capabilities || {};
    const c = this.catalog.capabilities || {};
    return { tempo: Boolean(p.tempo) && c.tempo !== false, eq: Boolean(p.eq) && c.eq !== false, fx: Boolean(p.fx) && c.fx !== false, loops: Boolean(p.loops), reverb: Boolean(p.reverb) };
  }

  /** How early a transition is handed over: a performer that puts it on the exact beat needs a head start. */
  get #startLead() {
    const c = this.performer.capabilities;
    const speed = this.#current ? this.#fit(this.#current.track).rate : 1; // outStart is in track seconds
    return c?.aligned ? (Number.isFinite(c.lead) ? c.lead : ALIGN_LEAD_S) * speed : 0;
  }

  /** Plan the journey, find and start the first track. Resolves once the first track plays (or no track could). */
  async start(options = {}) {
    if (this.running) this.stop();
    const gen = ++this.#gen;
    this.#booting = true;
    try {
      return await this.#boot(gen, options);
    } finally {
      if (gen === this.#gen) this.#booting = false;
    }
  }

  async #boot(gen, { moodId, text, intensity, durationMin, spec, radio }) {
    this.#resetRuntime();
    this.#remixCall('reset');
    const seed = radio ? radioSeed(radio) : null;
    if (radio && !seed) throw new Error('A radio needs a YouTube video id');
    if (seed && this.catalog.radio !== true) throw new Error(RADIO_UNSUPPORTED);
    this.radio = seed;
    this.running = true;
    this.#setMood(moodId, text);
    if (intensity !== undefined) this.intensity = clamp01(Number(intensity) || 0);
    if (durationMin > 0) this.durationMin = durationMin;
    this.sessionStartedAt = this.clock.now();
    this.#setStatus('Planning the journey');

    let restored = {};
    try {
      restored = this.#restoreMemory({ durationMin: durationMin > 0 ? durationMin : undefined });
    } catch (e) {
      this.#log('warn', `Ignoring unusable saved session: ${errText(e)}`);
      restored = {};
    }
    // A journey handed in as a spec (e.g. designed in the Claude app) wins over a restored one.
    if (spec) restored = { ...restored, journey: null, elapsedMin: 0 };
    // Radio mode needs no AI plan: the mood's built-in shape only sets the energy the tracks are ordered by.
    const journey = restored.journey || (await this.#planJourney(spec, { usePlanner: !seed }));
    if (gen !== this.#gen) return false;
    this.journey = journey;
    this.#journeyStartActive = 0;
    this.#journeyOffsetMin = restored.elapsedMin || 0;
    if (restored.journey) this.#log('info', `Continuing the saved "${journey.label}" journey at ${Math.round(this.#journeyOffsetMin)} min`);
    if (seed) {
      this.#log('info', `YouTube Music radio from "${seed.title || seed.id}"`);
      await this.#queueSeed(gen); // the seed song plays first
      if (gen !== this.#gen) return false;
    }

    this.#setStatus('Finding music');
    await this.#ensurePool(gen, { force: true });
    if (gen !== this.#gen) return false;
    return this.#startOnce(gen);
  }

  /** Start a fresh track unless a start is already under way (start(), tick() and recovery may all ask). */
  #startOnce(gen) {
    if (this.#starting?.gen === gen) return this.#starting.promise;
    const entry = { gen };
    entry.promise = this.#startFresh(gen)
      .catch((e) => { this.#log('error', `Starting playback failed: ${errText(e)}`); return false; })
      .finally(() => { if (this.#starting === entry) this.#starting = null; });
    this.#starting = entry;
    return entry.promise;
  }

  stop() {
    this.#gen++;
    this.#nextToken++;
    this.#booting = false;
    if (this.running) {
      this.#saveMemory();
      this.#endedActiveMs = this.#activeMs();
    }
    this.running = false;
    this.paused = false;
    this.#transitioning = false;
    this.#skipOnArrival = null;
    this.#planning = null; // an older generation's planning can no longer touch this session (see #planNext)
    for (const deck of ['A', 'B']) {
      try { this.performer.stop(deck); } catch (e) { this.#log('warn', `Stopping deck ${deck} failed: ${errText(e)}`); }
    }
    this.#current = null;
    this.#next = null;
    this.#queue = [];
    this.radio = null;
    this.#setStatus('Stopped');
  }

  pause() {
    if (!this.running || this.paused) return;
    try { this.performer.pause(); } catch (e) { this.#log('warn', `Pause failed: ${errText(e)}`); }
    this.paused = true;
    this.#pauseStartedAt = this.clock.now();
    this.#setStatus('Paused');
  }

  resume() {
    if (!this.running || !this.paused) return;
    try { this.performer.resume(); } catch (e) { this.#log('warn', `Resume failed: ${errText(e)}`); }
    this.#pausedTotal += this.clock.now() - this.#pauseStartedAt;
    this.paused = false;
    this.#setStatus(this.#current ? `Playing ${this.#current.track.title || ''}`.trim() : 'Resumed');
  }

  /** Move on now with a quick musical transition (next bar line, short overlap). */
  async skip() {
    if (!this.running || !this.#current || this.#transitioning) return false;
    if (this.paused) this.resume();
    const cur = this.#current;
    // Taste (implicit): remember how long it was listened to when the skip was asked for (see #noteOutgoing).
    if (cur.skippedAfterS === undefined) cur.skippedAfterS = this.#listenedS(cur);
    const gen = this.#gen;
    if (!this.#next) {
      this.#setStatus('Skipping: choosing the next track');
      await this.#planNext(gen);
      if (gen !== this.#gen || !this.#next || this.#transitioning) return false;
    }
    const pos = this.#position(this.#current.deck);
    const plan = this.#plan(this.#next.track, { capabilities: this.capabilities, intensity: this.intensity, earliest: pos, quick: true });
    this.#next.plan = plan;
    this.#setStatus(`Skipping: ${describeTransition(plan, this.#next.track)}`);
    if (pos >= plan.outStart) this.#guard(this.#runTransition(gen));
    return true;
  }

  // -------------------------------------------------------------------------------------------------------
  // Taste (src/engine/taste.js): Like / Dislike / Ban, remembered across sessions by the taste store

  /** Use a taste model (or null to stop learning). The selector reads it from the next pick on. */
  setTaste(taste) {
    this.taste = taste && typeof taste.score === 'function' ? taste : null;
    this.#emit();
  }

  /**
   * Like the current track (or `trackId`, a track of this set). `undo: true` clears the rating instead.
   * → { trackId, title, artist, liked: true|null, skipped: false }
   */
  async like({ trackId, undo = false } = {}) {
    const { track } = this.#tasteTarget(trackId);
    const liked = undo ? (this.taste.liked(track.id) === true ? this.taste.clearRating(track) : this.taste.liked(track.id)) : this.taste.like(track);
    if (this.#current?.track.id === track.id) this.#current.rated = true;
    this.#log('info', `${undo ? 'Like removed' : 'Liked'}: ${track.title || track.id}`);
    this.#emit();
    return this.#tasteResult(track, liked, false);
  }

  /**
   * Dislike the current track (or `trackId`): it is not picked again unless nothing else is left. Disliking the
   * playing track also skips it; disliking the prepared next track replaces it. `undo: true` clears the rating.
   * → { trackId, title, artist, liked: false|null, skipped }
   */
  async dislike({ trackId, undo = false } = {}) {
    const { track, where } = this.#tasteTarget(trackId);
    if (undo) {
      const liked = this.taste.liked(track.id) === false ? this.taste.clearRating(track) : this.taste.liked(track.id);
      if (this.#skipOnArrival === track.id && !this.taste.isDisliked(track.id)) this.#skipOnArrival = null;
      this.#emit();
      return this.#tasteResult(track, liked, false);
    }
    this.taste.dislike(track);
    this.#log('info', `Disliked: ${track.title || track.id}`);
    const skipped = await this.#moveAway(track, where);
    this.#emit();
    return this.#tasteResult(track, false, skipped);
  }

  /**
   * Ban the current track (or `trackId`): never picked again (not even when the library runs dry), removed from the
   * pool and the queue, skipped when playing, replaced when prepared next. `undo: true` lifts the ban.
   * → { trackId, title, artist, liked, banned, skipped }
   */
  async ban({ trackId, undo = false } = {}) {
    const { track, where } = this.#tasteTarget(trackId);
    if (undo) {
      this.taste.unban(track);
      if (this.#skipOnArrival === track.id && !this.taste.isDisliked(track.id)) this.#skipOnArrival = null;
      this.#emit();
      return { ...this.#tasteResult(track, this.taste.liked(track.id), false), banned: false };
    }
    this.taste.ban(track);
    if (this.#queue.length) {
      this.#dropQueued(track.id);
      // The banned track must leave DJState.upcoming at once, not when the next track is prepared again.
      if (this.#next && this.#next.track.id !== track.id) this.#next.follow = this.#queuedFollow(this.#next.track.id);
    }
    this.#log('info', `Banned: ${track.title || track.id}`);
    const skipped = await this.#moveAway(track, where);
    this.#emit();
    return { ...this.#tasteResult(track, this.taste.liked(track.id), skipped), banned: true };
  }

  /**
   * The last (or running) mix was good or bad: the moves it was made of are used more or less often from now on.
   * `undo` takes the rating back. `mix` (DJState.mix.id) protects a press that races the next mix.
   * → { mix, label, good: true | false | null }
   */
  async rateMix({ good, mix, undo = false } = {}) {
    if (!this.taste?.rateMix) throw new Error('Taste learning is not available');
    const last = this.running ? this.#mix : null;
    if (!last) throw new Error('There is no mix to rate yet');
    if (mix !== undefined && mix !== null && mix !== last.id) throw new Error('That mix is over: the next one has already begun');
    if (!undo && typeof good !== 'boolean') throw new Error('good must be true or false');
    const rating = undo ? null : good;
    if (rating !== last.good) {
      this.taste.rateMix(last.moves, rating, last.good);
      last.good = rating;
      this.#log('info', `${rating === null ? 'Mix rating removed' : rating ? 'Good mix' : 'Bad mix'}: ${last.label}`);
    }
    this.#emit();
    return { mix: last.id, label: last.label, good: last.good };
  }

  #tasteResult(track, liked, skipped) {
    return { trackId: String(track.id), title: track.title ?? '', artist: track.artist ?? '', liked: liked ?? null, skipped };
  }

  /** Resolves the track a taste command is about: the playing one by default, else any track this set knows. */
  #tasteTarget(trackId) {
    if (!this.taste) throw new Error('Taste learning is not available');
    const cur = this.#current;
    if (trackId === undefined || trackId === null || trackId === '') {
      if (!this.running || !cur) throw new Error('Nothing is playing');
      return { track: cur.track, where: 'current' };
    }
    const id = String(trackId);
    const same = (t) => t && String(t.id) === id;
    if (same(cur?.track)) return { track: cur.track, where: 'current' };
    if (same(this.#next?.track)) return { track: this.#next.track, where: 'next' };
    const known = this.#queue.find(same) || [...this.#pool.values()].find(same) || this.#history.find(same);
    if (!known) throw new Error('That track is not part of this set');
    return { track: known, where: 'other' };
  }

  /**
   * After a dislike/ban: skip the playing track, or replace the prepared next one. When the next track is already
   * mixing in, it can't be replaced: it is skipped as soon as it becomes the current track (#skipOnArrival).
   * → true when it skipped (or will skip on arrival).
   */
  async #moveAway(track, where) {
    if (where === 'current' && this.#current?.track.id === track.id) {
      this.#current.rated = true; // explicit signal: no implicit skip signal on top
      return this.skip();
    }
    if (this.#next?.track.id === track.id) {
      if (this.#transitioning) {
        this.#skipOnArrival = track.id;
        return true;
      }
      this.#invalidateNext();
      this.#guard(this.#planNext(this.#gen));
    }
    return false;
  }

  /** A track disliked/banned during its own mix-in has just become current: move on from it right away. */
  #maybeSkipOnArrival(gen) {
    const id = this.#skipOnArrival;
    if (id === null || !this.#current || this.#current.track.id !== id) return;
    this.#skipOnArrival = null;
    this.#current.rated = true; // explicit signal: no implicit skip signal on top
    this.#log('info', `Skipping ${this.#current.track.title || id}: rated down while it was mixing in`);
    if (gen === this.#gen) this.#guard(this.skip());
  }

  /** Seconds the current track has been heard (wall clock since it started, pauses excluded). */
  #listenedS(cur) {
    const now = this.clock.now();
    const pausedNow = this.paused ? now - this.#pauseStartedAt : 0;
    return Math.max(0, (now - cur.startedAt - (this.#pausedTotal - (cur.pausedBase ?? 0)) - pausedNow) / 1000);
  }

  /** Implicit taste signal for a track that is leaving: skipped early = mild negative, played through = mild positive. */
  #noteOutgoing(cur) {
    if (!this.taste || !cur || cur.rated || cur.noSignal) return;
    try {
      if (cur.skippedAfterS !== undefined) {
        if (cur.skippedAfterS < SKIP_EARLY_S) this.taste.skipped(cur.track);
      } else {
        this.taste.playedThrough(cur.track);
      }
    } catch (e) {
      this.#log('warn', `Taste: ${errText(e)}`);
    }
  }

  #tasteBlocks(id, { dry = false } = {}) {
    if (!this.taste) return false;
    try {
      return dry ? this.taste.isBanned(id) : this.taste.isDisliked(id);
    } catch {
      return false;
    }
  }

  /**
   * Change the mood: replans the journey from now on; the current track keeps playing. With spec (a JourneySpec
   * designed elsewhere, e.g. by the Claude app) that plan is used as is and the planner is not asked.
   */
  async setMood({ moodId, text, spec } = {}) {
    const req = ++this.#moodReq;
    this.#setMood(moodId, text);
    // Picking a mood leaves radio mode: the radio's candidates must not outlive it.
    if (this.radio) this.#endRadio();
    if (!this.running) return;
    const gen = this.#gen;
    // Only the latest mood request may apply its journey (an older, slower planner reply must not win).
    const stale = () => gen !== this.#gen || req !== this.#moodReq;
    this.#setStatus('Re-planning the journey');
    const journey = await this.#planJourney(spec);
    if (stale()) return;
    this.journey = journey;
    this.#journeyStartActive = this.#activeMs();
    this.#journeyOffsetMin = 0;
    this.#discovery.hold = true; // don't pick from the old mood's pool before fresh candidates arrive
    this.#discovery.retryAt = 0;
    this.#invalidateNext();
    this.#log('info', `New journey: ${journey.label}`);
    await this.#ensurePool(gen, { force: true });
    if (stale()) return; // a newer setMood owns discovery.hold and the next track now
    // A discovery for the old journey may have been in flight: ask again for the new one.
    if (this.#discovery.journey !== this.journey) await this.#ensurePool(gen, { force: true });
    if (stale()) return;
    this.#discovery.hold = false;
    await this.#planNext(gen);
    if (stale()) return;
    this.#emit();
  }

  /**
   * YouTube Music radio mode: discovery takes YouTube Music's own radio for `seed` ({ id: video id, title?, artist? })
   * instead of genre searches, and the seed plays next. The journey (energy shape) stays; no planner is asked.
   * `null` ends radio mode and discovery goes back to the mood's searches. Resolves once the next track is prepared.
   */
  async setRadio(seed) {
    const next = seed == null ? null : radioSeed(seed);
    if (seed != null && !next) throw new Error('A radio needs a YouTube video id');
    if (next && this.catalog.radio !== true) throw new Error(RADIO_UNSUPPORTED);
    const req = ++this.#moodReq; // a radio change supersedes an unfinished mood change, and the other way round
    if (this.radio) this.#endRadio();
    this.radio = next;
    this.#log('info', next ? `YouTube Music radio from "${next.title || next.id}"` : 'YouTube Music radio stopped');
    this.#emit();
    if (!this.running) return;
    const gen = this.#gen;
    const stale = () => gen !== this.#gen || req !== this.#moodReq;
    this.#setStatus(next ? 'Tuning in the radio' : 'Back to the mood');
    this.#discovery.hold = true;
    this.#discovery.retryAt = 0;
    this.#invalidateNext();
    if (next) await this.#queueSeed(gen);
    if (stale()) return;
    await this.#ensurePool(gen, { force: true });
    if (stale()) return;
    // A discovery for the old radio (or the mood's searches) may have been in flight: ask again for this one.
    if (this.#discovery.radio !== this.radio?.id) await this.#ensurePool(gen, { force: true });
    if (stale()) return;
    this.#discovery.hold = false;
    await this.#planNext(gen);
    if (stale()) return;
    this.#emit();
  }

  /** Leaves radio mode: unplayed candidates it found and its queued seed go (played ones stay for replays). */
  #endRadio() {
    const seedId = this.radio?.id;
    this.radio = null;
    for (const id of [...this.#pool.keys()]) if (!this.#playedIds.has(id)) this.#pool.delete(id);
    if (seedId) this.#dropQueued(seedId);
  }

  /** Puts the radio seed at the head of the queue (the listener picked it, so it plays next). */
  async #queueSeed(gen) {
    const seed = this.radio;
    if (!seed || typeof this.catalog.lookup !== 'function' || this.#current?.track.id === seed.id) return;
    try {
      const [track] = await this.catalog.lookup([{ id: seed.id, title: seed.title, artist: seed.artist }]);
      if (gen !== this.#gen || this.radio?.id !== seed.id || !track || this.#tasteBlocks(track.id, { dry: true })) return;
      this.#queue = [track, ...this.#queue.filter((t) => t.id !== track.id)].slice(0, QUEUE_MAX);
    } catch (e) {
      this.#log('warn', `Could not queue the radio's seed song: ${errText(e)}`);
    }
  }

  /** The `radio` option for catalog.discover: the seed and recently played video ids, most recent first. */
  #radioQuery() {
    if (!this.radio) return undefined;
    const recent = [this.#current?.track, ...this.#history.slice().reverse()]
      .filter(Boolean).map((t) => String(t.videoId ?? t.id)).filter((id) => id !== this.radio.id);
    return { seed: { ...this.radio }, recent: recent.slice(0, RADIO_RECENT) };
  }

  /**
   * Play specific tracks next (after the current one), in order. `refs` are { id, title?, artist? } resolved by the
   * catalog's optional lookup(refs). `replace` empties the queue first. → { queued, skipped: [{ id, reason }] }
   */
  async enqueue(refs, { replace = false } = {}) {
    if (typeof this.catalog.lookup !== 'function') throw new Error(QUEUE_UNSUPPORTED);
    if (!this.running) throw new Error('Nothing is playing: start a set first');
    const list = Array.isArray(refs) ? refs.filter((r) => r && typeof r.id === 'string' && r.id) : [];
    const gen = this.#gen;
    const found = list.length ? await this.catalog.lookup(list) : [];
    if (gen !== this.#gen || !this.running) throw new Error('The set stopped while the tracks were looked up');
    const byId = new Map();
    for (const t of Array.isArray(found) ? found : []) if (t && t.id != null) byId.set(String(t.id), t);

    const before = this.#queue.length ? this.#queue[0].id : null;
    if (replace) this.#queue = [];
    const skipped = [];
    let queued = 0;
    for (const ref of list) {
      const track = byId.get(ref.id);
      let reason = null;
      if (!track) reason = 'not found';
      else if (this.#unplayable.has(track.id)) reason = 'could not be played earlier';
      else if (this.#tasteBlocks(track.id, { dry: true })) reason = 'banned';
      else if (this.#current?.track.id === track.id) reason = 'playing now';
      else if (this.#queue.some((q) => q.id === track.id)) reason = 'already queued';
      else if (this.#queue.length >= QUEUE_MAX) reason = 'queue full';
      if (reason) { skipped.push({ id: ref.id, reason }); continue; }
      this.#queue.push(track);
      queued++;
    }
    const head = this.#queue.length ? this.#queue[0].id : null;
    // The prepared next track is no longer what plays next: prepare the queue head instead (not mid-transition:
    // the queue is picked up when the incoming track becomes current).
    if (head !== before && this.#next && this.#next.track.id !== head && !this.#transitioning) {
      this.#invalidateNext();
      this.#guard(this.#planNext(this.#gen));
    } else if (this.#next && !this.#transitioning && this.#queue.some((q) => q.id === this.#next.track.id)) {
      this.#next.follow = this.#queuedFollow(this.#next.track.id);
    }
    if (queued) this.#log('info', `Queued ${queued} track${queued === 1 ? '' : 's'}`);
    this.#emit();
    return { queued, skipped };
  }

  /** Tracks waiting in the queue (play order). */
  get queue() {
    return this.#queue.slice();
  }

  setIntensity(v) {
    const value = clamp01(Number(v));
    if (!Number.isFinite(value) || value === this.intensity) return;
    this.intensity = value;
    if (this.#current) this.#current.dropAfter = -Infinity; // drop builds depend on intensity
    if (this.running && !this.#transitioning) {
      this.#invalidateNext();
      this.#guard(this.#planNext(this.#gen));
    }
    this.#emit();
  }

  /** Heartbeat (host calls every ~250 ms). Never throws. */
  tick() {
    try {
      if (!this.running || this.paused) return;
      const gen = this.#gen;
      const setupHold = this.clock.now() < this.#setupBlockedUntil;
      if (!this.#current || this.#current.broken) {
        // Nothing playing (every candidate failed, or discovery is still recovering): keep trying.
        if (this.journey && !this.#booting && !this.#transitioning && !setupHold) this.#startOnce(gen);
        return;
      }
      const cur = this.#current;
      const pos = this.#position(cur.deck);
      cur.lastPos = pos;
      this.#guard(this.#ensurePool(gen));
      if (!this.#next && !this.#transitioning && !this.#discovery.hold && !setupHold) this.#guard(this.#planNext(gen));
      if (this.#next && !this.#transitioning && !this.#rewinding && pos >= this.#next.plan.outStart - this.#startLead) this.#guard(this.#runTransition(gen));
      this.#maybeEncore(pos, gen);
      this.#maybeDropBuild(pos);
      this.#remixTick(false);
      if (this.clock.now() - this.#lastEmit >= STATE_INTERVAL_MS) this.#emit();
    } catch (e) {
      this.#log('error', `tick: ${errText(e)}`);
    }
  }

  getState() {
    const cur = this.#current;
    const pos = cur ? this.#position(cur.deck, cur.lastPos) : 0;
    const target = this.journey ? this.#target() : null;
    const mood = getMood(this.moodId);
    const next = this.#next;
    return {
      running: this.running,
      paused: this.paused,
      provider: this.catalog.id ?? null,
      capabilities: this.capabilities,
      mood: {
        id: this.moodId,
        label: this.moodId === 'custom' || !mood ? this.journey?.label || 'Custom' : mood.label,
        ...(this.text ? { text: this.text } : {}),
      },
      intensity: this.intensity,
      energy: Number.isFinite(cur?.track.energy) ? cur.track.energy : target?.energy ?? 0,
      track: cur ? {
        title: cur.track.title, artist: cur.track.artist, artwork: cur.track.artwork,
        bpm: cur.track.bpm, key: cur.track.key, energy: cur.track.energy,
        position: pos, duration: this.#duration(cur),
      } : null,
      upcoming: next ? [next.track, ...next.follow].slice(0, 3).map((t) => ({
        title: t.title, artist: t.artist, artwork: t.artwork, bpm: t.bpm, key: t.key,
      })) : [],
      transition: next ? {
        inSeconds: this.#transitioning ? 0 : Math.max(0, Math.round(((next.plan.outStart - pos) / this.#fit(cur.track).rate) * 10) / 10),
        style: next.plan.style,
        label: describeTransition(next.plan, next.track),
      } : null,
      session: {
        startedAt: this.sessionStartedAt,
        elapsed: this.sessionStartedAt ? Math.round(this.#activeMs() / 1000) : 0,
        tracksPlayed: this.tracksPlayed,
      },
      status: this.status,
      // YouTube Music radio mode: the seed song ({ id, title, artist }) or null.
      radio: this.radio ? { ...this.radio } : null,
      journey: this.journey ? {
        label: this.journey.label, durationMin: this.journey.durationMin, elapsedMin: this.#journeyElapsedMin(),
        targetEnergy: target.energy, segments: this.journey.segments,
      } : null,
      queue: this.#queue.map((t) => ({ title: t.title, artist: t.artist })),
      // Taste: the playing track's id and explicit rating (true = liked, false = disliked, null = none).
      current: cur ? { trackId: cur.track.id == null ? null : String(cur.track.id), liked: this.#likedOf(cur.track) } : null,
      // The mix that can be rated with rateMix (performed ones only), null when there is none.
      mix: this.running && this.#mix && this.taste?.rateMix ? { id: this.#mix.id, label: this.#mix.label, good: this.#mix.good } : null,
      // Techno style: { style: 'techno' | null, available, state: 'off'|'waiting'|'on'|'unfit', bpm: played tempo | null }.
      restyle: this.#restyleState(),
      // Remix Studio phase 5: { auto, pending, ready, suggestions } from the remix director (null without one).
      remix: this.#remixState(),
    };
  }

  // -------------------------------------------------------------------------------------------------------
  // Remix director hooks (all guarded: a failing director never touches playback)

  #remixCall(name, ...args) {
    const fn = this.remix?.[name];
    if (typeof fn !== 'function') return undefined;
    try {
      const out = fn.apply(this.remix, args);
      if (out && typeof out.catch === 'function') out.catch((e) => this.#log('warn', `Remix ${name}: ${errText(e)}`));
      return out;
    } catch (e) {
      this.#log('warn', `Remix ${name}: ${errText(e)}`);
      return undefined;
    }
  }

  #remixState() {
    const st = this.#remixCall('getState');
    return st && typeof st === 'object' ? st : null;
  }

  #remixTick(force) {
    if (!this.remix || !this.running) return;
    this.#remixCall('tick', () => this.#remixSnapshot(), { force });
  }

  /** What plays after the prepared next track, for the director's lookahead (planLookahead's session input). */
  #remixSnapshot() {
    const cur = this.#current;
    if (!cur || !this.journey) return null;
    const pos = this.#position(cur.deck, cur.lastPos);
    let remainingSec = Math.max(0, this.#duration(cur) - pos);
    const skip = new Set([cur.track.id]);
    const upcoming = [];
    if (this.#next) {
      const nd = this.#next.track.duration > 0 ? this.#next.track.duration : 240;
      remainingSec += Math.max(30, nd - 20); // the next track is already on its deck: prepare the ones after it
      skip.add(this.#next.track.id);
      upcoming.push(...this.#next.follow);
    }
    upcoming.push(...this.#queue);
    const queue = [];
    for (const t of upcoming) if (t && !skip.has(t.id)) { skip.add(t.id); queue.push(t); }
    return {
      queue, remainingSec, journey: this.journey, elapsedMin: this.#journeyElapsedMin(), intensity: this.intensity,
      played: [cur.track, ...this.#history],
    };
  }

  /** A READY remix asset to play instead of `track` (never waits), or null. */
  #remixFor(track, target) {
    if (!this.remix) return null;
    const played = [this.#current?.track, ...this.#history].filter(Boolean);
    const alt = this.#remixCall('substitute', track, { played, target });
    if (!alt || alt.id == null || this.#unplayable.has(alt.id) || this.#playedIds.has(alt.id)) return null;
    return alt;
  }

  #likedOf(track) {
    if (!this.taste) return null;
    try {
      const v = this.taste.liked(track.id);
      return v === true || v === false ? v : null;
    } catch {
      return null;
    }
  }

  /**
   * The tracklist of the current (or last stopped) set, for "Save this set" (src/export/setlist.js):
   * { startedAt (epoch ms) | null, running, provider, mood: { id, label, text? }, journey: label | null,
   *   elapsed (active s), tracks: [{ id, provider, videoId?, title, artist, album, bpm, key, energy, estimated,
   *   duration, at (active s from when the first track started: the first is 0), transition (style that brought it in; null for the first) }] }
   * A new start() clears it; stop() keeps it.
   */
  getSetlist() {
    const mood = getMood(this.moodId);
    const activeMs = this.running || this.#endedActiveMs === null ? this.#activeMs() : this.#endedActiveMs;
    const elapsedMs = Math.max(0, activeMs - (this.#setLogBaseMs ?? 0)); // from the first track, like the `at` times
    return {
      startedAt: this.sessionStartedAt,
      running: this.running,
      provider: this.catalog.id ?? null,
      mood: {
        id: this.moodId,
        label: this.moodId === 'custom' || !mood ? this.journey?.label || 'Custom' : mood.label,
        ...(this.text ? { text: this.text } : {}),
      },
      journey: this.journey?.label ?? null,
      elapsed: this.sessionStartedAt ? Math.round(elapsedMs / 1000) : 0,
      tracks: this.#setLog.map((e) => ({ ...e })),
    };
  }

  #logPlayed(track, { style = null, atMs } = {}) {
    const activeAt = Number.isFinite(atMs) ? atMs : this.#activeMs();
    // Times count from the first track (00:00), not from start(): planning and loading the first track take time.
    if (this.#setLogBaseMs === null) this.#setLogBaseMs = activeAt;
    const at = Math.max(0, activeAt - this.#setLogBaseMs);
    const pick = (x) => (Number.isFinite(x) ? x : null);
    const entry = {
      id: track.id === undefined || track.id === null ? null : String(track.id),
      provider: track.provider ?? this.catalog.id ?? null,
      title: track.title ?? '', artist: track.artist ?? '', album: track.album ?? '',
      bpm: pick(track.bpm), key: track.key ?? null, energy: pick(track.energy), estimated: track.estimated === true,
      duration: track.duration > 0 ? track.duration : null,
      at: Math.round(at / 100) / 10,
      transition: this.#setLog.length ? style : null,
    };
    if (typeof track.videoId === 'string') entry.videoId = track.videoId;
    this.#setLog.push(entry);
    if (this.#setLog.length > SETLOG_MAX) this.#setLog.splice(0, this.#setLog.length - SETLOG_MAX);
  }

  // -------------------------------------------------------------------------------------------------------
  // Journey and time

  #setMood(moodId, text) {
    const t = typeof text === 'string' && text.trim() ? text.trim() : undefined;
    this.text = t;
    this.moodId = getMood(moodId) ? moodId : t ? 'custom' : this.moodId || 'club';
  }

  async #planJourney(given = null, { usePlanner = true } = {}) {
    // Capture the mood now: another setMood() may change it while the planner is thinking.
    const { moodId, text, durationMin } = { moodId: this.moodId, text: this.text, durationMin: this.durationMin };
    const opts = { moodId, text, durationMin };
    if (given && Array.isArray(given.segments) && given.segments.length) return journeyFromSpec(given, opts);
    let spec = null;
    if (usePlanner && this.planner?.planJourney) {
      try {
        spec = await this.planner.planJourney({ moodId, text });
      } catch (e) {
        this.#log('warn', `Planner failed, using the built-in planner: ${errText(e)}`);
      }
    }
    // A theme in the text ("Christmas songs") must survive a planner reply that ignored it (applyThemeToSpec).
    if (spec && Array.isArray(spec.segments) && spec.segments.length) return journeyFromSpec(applyThemeToSpec(spec, text), opts);
    if (text) return journeyFromSpec(parseMoodText(text), opts);
    return journeyFromMood(moodId, opts);
  }

  /** Milliseconds of active (unpaused) session time. */
  #activeMs() {
    if (!this.sessionStartedAt) return 0;
    const now = this.clock.now();
    const pausedNow = this.paused ? now - this.#pauseStartedAt : 0;
    return Math.max(0, now - this.sessionStartedAt - this.#pausedTotal - pausedNow);
  }

  #journeyElapsedMin(aheadMin = 0) {
    return this.#journeyOffsetMin + (this.#activeMs() - this.#journeyStartActive) / 60000 + aheadMin;
  }

  #target(aheadMin = 0) {
    return { ...targetAt(this.journey, this.#journeyElapsedMin(aheadMin), this.intensity), familiarity: this.journey.familiarity };
  }

  #setStatus(status) {
    this.status = status;
    this.#emit();
  }

  // -------------------------------------------------------------------------------------------------------
  // Discovery and candidates

  #unplayedCount() {
    let n = 0;
    for (const t of this.#pool.values()) {
      if (!this.#playedIds.has(t.id) && !this.#unplayable.has(t.id) && !this.#tasteBlocks(t.id)) n++;
    }
    return n;
  }

  /** Track ids discovery should not bring back: banned always, disliked too unless `dry` (everything else heard). */
  #tasteExclude({ dry = false } = {}) {
    if (!this.taste) return [];
    try {
      return [...(dry ? this.taste.bannedIds() : this.taste.dislikedIds())];
    } catch {
      return [];
    }
  }

  /** Top up the candidate pool when low or when the journey enters a new segment; retries with backoff. */
  #ensurePool(gen, { force = false } = {}) {
    const d = this.#discovery;
    if (d.inFlight) return d.inFlight;
    if (!this.journey || this.clock.now() < d.retryAt) return Promise.resolve();
    const target = this.#target();
    const journey = this.journey;
    const radio = this.#radioQuery();
    const sameSegment = target.segmentIndex === d.segment && journey === d.journey && (radio?.seed.id ?? null) === d.radio;
    if (!force && this.#unplayedCount() >= POOL_LOW_WATER && sameSegment) return Promise.resolve();

    d.inFlight = (async () => {
      try {
        const exclude = new Set([...this.#playedIds, ...this.#unplayable, ...this.#tasteExclude()]);
        const tracks = await this.catalog.discover(target, { journey, exclude, limit: DISCOVER_LIMIT, ...(radio ? { radio } : {}) });
        if (gen !== this.#gen) return;
        let added = this.#addToPool(tracks);
        const pooled = this.#candidates();
        if (!added && !pooled.list.some((t) => !this.#playedIds.has(t.id))) {
          // Everything was heard, so only replays are left. Ask the catalog for them too, minus the tracks heard most
          // recently (and banned ones): tracks heard before a reload (restored played ids) never entered this run's
          // pool, and replaying only the pool would ping-pong between its few tracks while those never come back.
          const replays = new Set([...pooled.exclude, ...this.#unplayable, ...this.#tasteExclude({ dry: true })]);
          const again = await this.catalog.discover(target, { journey, exclude: replays, limit: DISCOVER_LIMIT, ...(radio ? { radio } : {}) });
          if (gen !== this.#gen) return;
          added = this.#addToPool(again);
        }
        d.failures = 0;
        // Nothing new: the catalog is exhausted for now, so don't ask again on every tick.
        d.retryAt = added ? 0 : this.clock.now() + EMPTY_DISCOVERY_WAIT_MS;
        d.segment = target.segmentIndex;
        d.journey = journey;
        d.radio = radio?.seed.id ?? null;
        this.#trimPool();
        if (added) this.#log('info', `Found ${added} new candidates`);
      } catch (e) {
        d.failures++;
        const wait = DISCOVERY_BACKOFF_MS[Math.min(d.failures, DISCOVERY_BACKOFF_MS.length) - 1];
        d.retryAt = this.clock.now() + wait;
        this.#log('warn', `Discovery failed (${errText(e)}); retrying in ${wait / 1000} s, using earlier candidates meanwhile`);
      } finally {
        d.inFlight = null;
      }
    })();
    return d.inFlight;
  }

  /** Adds discovered tracks that aren't in the pool yet; returns how many were new. */
  #addToPool(tracks) {
    let added = 0;
    for (const t of Array.isArray(tracks) ? tracks : []) {
      if (t && t.id !== undefined && !this.#pool.has(t.id)) { this.#pool.set(t.id, t); added++; }
    }
    return added;
  }

  #trimPool() {
    if (this.#pool.size <= POOL_MAX) return;
    for (const [id] of this.#pool) {
      if (this.#pool.size <= POOL_MAX) break;
      if (this.#playedIds.has(id) || this.#unplayable.has(id)) this.#pool.delete(id);
    }
  }

  /**
   * Unplayed candidates; when there are none, tracks heard more than 20 tracks ago may come back. A library smaller
   * than that would otherwise fall silent, so the replay window then shrinks until the least recently played tracks
   * qualify (never the current one). `history` is the matching slice for the selector's repeat check.
   */
  #candidates() {
    // Taste: banned tracks never qualify; disliked ones only when nothing else (not even a replay) is left.
    const playable = [...this.#pool.values()].filter((t) => !this.#unplayable.has(t.id) && !this.#tasteBlocks(t.id, { dry: true }));
    const welcome = playable.filter((t) => !this.#tasteBlocks(t.id));
    if (welcome.length === playable.length) return this.#candidatesFrom(playable);
    const preferred = this.#candidatesFrom(welcome);
    return preferred.list.length ? preferred : this.#candidatesFrom(playable);
  }

  #candidatesFrom(playable) {
    const fresh = playable.filter((t) => !this.#playedIds.has(t.id));
    if (fresh.length) return { list: fresh, exclude: this.#playedIds, history: this.#history };
    for (let age = REPLAY_AGE; age >= 1; age--) {
      const recent = new Set(this.#history.slice(-age).map((h) => h.id));
      if (this.#current) recent.add(this.#current.track.id);
      const list = playable.filter((t) => !recent.has(t.id));
      if (list.length || age === 1) return { list, exclude: recent, history: this.#history.slice(-age) };
    }
    return { list: [], exclude: new Set(), history: this.#history };
  }

  /**
   * True when a prepare/load failure is not the track's fault: a cancelled job (ignored) or a broken playback setup
   * (capture extension, pairing, deck tabs). A setup error holds new loads for SETUP_RETRY_MS and becomes the status.
   */
  #notTheTrack(e) {
    if (e && CANCELLED_CODES.has(e.code)) return true;
    if (!isSetupError(e)) return false;
    this.#setupBlockedUntil = this.clock.now() + SETUP_RETRY_MS;
    const message = errText(e);
    if (this.#setupError !== message) this.#log('warn', `Playback setup problem: ${message}`);
    this.#setupError = message;
    this.#setStatus(message);
    return true;
  }

  #markUnplayable(track, err) {
    this.#unplayable.add(track.id);
    const t = this.#pool.get(track.id);
    if (t) this.#pool.set(track.id, { ...t, unplayable: true });
    this.#log('warn', `Skipping "${track.title || track.id}": ${errText(err)}`);
  }

  /**
   * Pick, prepare and load a track on `deck`, trying up to 5 candidates. `makePlan(track)` returns the transition
   * plan (or null for a fresh start); `valid()` is checked after every await so stale work never touches a deck.
   */
  async #acquire(deck, { target, nextTarget, makePlan, valid }) {
    if (this.#queue.length) {
      const queued = await this.#acquireQueued(deck, { makePlan, valid });
      if (queued || !valid()) return queued;
    }
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const { list, exclude, history } = this.#candidates();
      const pick = this.#pick(list, {
        current: this.#current?.track ?? null, target, nextTarget, history, playedIds: exclude,
        capabilities: { tempo: this.capabilities.tempo }, rng: this.rng,
        taste: this.taste ? (t) => this.taste.score(t) : null,
      });
      if (!pick) return null;

      // A ready remix of the pick plays instead of it; any problem with it falls back to the original right away.
      const alt = this.#remixFor(pick.track, target);
      if (alt) {
        try {
          const remixed = { ...alt, ...(await this.catalog.prepare(alt)) };
          if (!valid()) return null;
          const plan = makePlan(remixed);
          await this.performer.load(deck, this.#deckTrack(remixed), { cue: plan?.inCue ?? 0, rate: plan?.inRate ?? this.#fit(remixed).rate });
          if (!valid()) return null;
          this.#setupError = null;
          this.#log('info', `Remix instead of the original: ${remixed.title || remixed.id}`);
          return { track: remixed, plan, follow: pick.plan.slice(1) };
        } catch (e) {
          if (!valid()) return null;
          if (this.#notTheTrack(e)) return null;
          this.#unplayable.add(alt.id);
          this.#log('warn', `Remix "${alt.title || alt.id}" could not be used, the original plays: ${errText(e)}`);
        }
      }

      let track;
      try {
        track = { ...pick.track, ...(await this.catalog.prepare(pick.track)) };
      } catch (e) {
        if (!valid()) return null;
        if (this.#notTheTrack(e)) return null;
        this.#markUnplayable(pick.track, e);
        continue;
      }
      if (!valid()) return null;
      this.#pool.set(track.id, track);
      const plan = makePlan(track);
      try {
        await this.performer.load(deck, this.#deckTrack(track), { cue: plan?.inCue ?? 0, rate: plan?.inRate ?? this.#fit(track).rate });
      } catch (e) {
        if (!valid()) return null;
        if (this.#notTheTrack(e)) return null;
        this.#markUnplayable(track, e);
        continue;
      }
      if (!valid()) return null;
      this.#setupError = null;
      return { track, plan, follow: pick.plan.slice(1) };
    }
    this.#log('warn', `No playable track after ${MAX_ATTEMPTS} attempts`);
    return null;
  }

  /**
   * Prepare and load the queue head (enqueue). A track that fails is dropped from the queue and the next queued one is
   * tried; null when the queue ran out (the caller then picks from the pool) or the work went stale.
   */
  async #acquireQueued(deck, { makePlan, valid }) {
    while (this.#queue.length) {
      const head = this.#queue[0];
      if (this.#current?.track.id === head.id || this.#unplayable.has(head.id)) { this.#queue.shift(); continue; }
      let track;
      try {
        track = { ...head, ...(await this.catalog.prepare(head)) };
      } catch (e) {
        if (!valid()) return null;
        if (this.#notTheTrack(e)) return null;
        this.#markUnplayable(head, e);
        this.#dropQueued(head.id);
        continue;
      }
      if (!valid()) return null;
      this.#pool.set(track.id, track);
      const plan = makePlan(track);
      try {
        await this.performer.load(deck, this.#deckTrack(track), { cue: plan?.inCue ?? 0, rate: plan?.inRate ?? this.#fit(track).rate });
      } catch (e) {
        if (!valid()) return null;
        if (this.#notTheTrack(e)) return null;
        this.#markUnplayable(track, e);
        this.#dropQueued(track.id);
        continue;
      }
      if (!valid()) return null;
      this.#setupError = null;
      return { track, plan, follow: this.#queuedFollow(track.id) };
    }
    return null;
  }

  #dropQueued(id) {
    this.#queue = this.#queue.filter((t) => t.id !== id);
  }

  /** The queued tracks after id (shown as upcoming after the prepared next track). */
  #queuedFollow(id) {
    const i = this.#queue.findIndex((t) => t.id === id);
    return i >= 0 ? this.#queue.slice(i + 1, i + 3) : [];
  }

  // -------------------------------------------------------------------------------------------------------
  // Playback flow

  /** Start a track from scratch on a free deck (session start, or nothing else left to play). */
  async #startFresh(gen) {
    const deck = this.#current ? other(this.#current.deck) : 'A';
    const failed = this.#current;
    if (!this.#candidates().list.length) {
      await this.#ensurePool(gen, { force: true });
      if (gen !== this.#gen || this.#current !== failed) return false;
    }
    const got = await this.#acquire(deck, {
      target: this.#target(), nextTarget: this.#target(TYPICAL_TRACK_MIN), makePlan: () => null,
      valid: () => gen === this.#gen && this.#current === failed,
    });
    if (!got) {
      if (gen === this.#gen) {
        if (this.clock.now() < this.#setupBlockedUntil && this.#setupError) {
          this.#setStatus(this.#setupError); // the tracks are fine: the decks are not (tick retries)
        } else {
          this.#setStatus('Looking for playable music');
          this.#guard(this.#ensurePool(gen, { force: true }));
        }
      }
      return false;
    }
    try {
      this.performer.play(deck);
    } catch (e) {
      this.#markUnplayable(got.track, e);
      return false;
    }
    if (failed) {
      try { this.performer.stop(failed.deck); } catch { /* already broken */ }
    }
    this.#setCurrent(deck, got.track, gen, { style: this.#setLog.length ? 'restart' : null });
    return true;
  }

  /** `how`: { style, atMs } of the transition that brought the track in (for the set log). */
  #setCurrent(deck, track, gen, how = {}) {
    this.#logPlayed(track, how);
    this.#current = { deck, track, startedAt: this.clock.now(), pausedBase: this.#pausedTotal, lastPos: 0, resumeTried: false, dropAfter: -Infinity };
    this.#next = null;
    this.#nextToken++;
    this.#current.speed = how.speed ?? this.#fit(track).rate;
    this.#applyRestyle();
    if (this.#queue.length) this.#dropQueued(track.id);
    this.#history.push(track);
    if (this.#history.length > MEMORY_TRACKS) this.#history.splice(0, this.#history.length - MEMORY_TRACKS);
    this.#playedIds.add(track.id);
    // A remix counts as its sources too: the original never follows its own remix (and vice versa via substitute).
    if (track.remix && Array.isArray(track.remix.sources)) {
      for (const src of track.remix.sources) {
        const id = src && typeof src === 'object' ? src.trackId : src;
        if (id != null) this.#playedIds.add(String(id));
      }
    }
    this.#remixCall('notePlayed', track);
    this.tracksPlayed++;
    this.#saveMemory();
    this.#setStatus(`Playing ${[track.title, track.artist].filter(Boolean).join(' – ')}`);
    this.#guard(this.#planNext(gen));
  }

  #invalidateNext() {
    this.#nextToken++;
    if (this.#next && !this.#transitioning) {
      try { this.performer.stop(this.#next.deck); } catch { /* deck was idle anyway */ }
      this.#next = null;
    }
  }

  /** Choose, prepare and cue the next track on the idle deck, with its transition plan. */
  #planNext(gen) {
    if (this.#planning) return this.#planning;
    if (!this.running || !this.#current || this.#transitioning || this.#next) return Promise.resolve();
    const token = this.#nextToken;
    const cur = this.#current;
    let p = null;
    let settled = false;
    p = (async () => {
      try {
        const a = this.#currentForPlanning();
        const speed = this.#fit(cur.track).rate;
        const pos = this.#position(cur.deck, cur.lastPos);
        const remainingMin = Math.max(0, a.duration - pos) / 60 / speed;
        const opts = { capabilities: this.capabilities, intensity: this.intensity };
        const perform = {
          memory: this.#moves, seed: this.tracksPlayed, moment: setMoment(this.journey, this.#journeyElapsedMin(remainingMin)),
          ...(this.taste?.moveWeight ? { liking: (slot, name) => this.taste.moveWeight(slot, name) } : {}),
        };
        const makePlan = (track) => {
          const plan = this.#plan(track, { ...opts, perform });
          // Too late for the planned phrase (short track, late plan): take the next bar line instead.
          const now = this.#position(cur.deck, cur.lastPos);
          return plan.outStart >= now + MIN_LEAD_S ? plan : this.#plan(track, { ...opts, earliest: now + MIN_LEAD_S * speed, quick: true });
        };
        const valid = () => gen === this.#gen && token === this.#nextToken && this.#current === cur;
        const got = await this.#acquire(other(cur.deck), {
          target: this.#target(remainingMin), nextTarget: this.#target(remainingMin + TYPICAL_TRACK_MIN), makePlan, valid,
        });
        if (!valid()) return;
        if (!got) {
          if (this.clock.now() >= this.#setupBlockedUntil) this.#guard(this.#ensurePool(gen, { force: true }));
          return;
        }
        this.#next = { deck: other(cur.deck), track: got.track, plan: got.plan, follow: got.follow };
        this.#log('info', `Next: ${got.track.title || got.track.id} (${got.plan.style}: ${got.plan.reason})`);
        this.#remixTick(true); // what plays after it changed: look ahead now
        this.#emit();
      } catch (e) {
        this.#log('error', `Planning the next track failed: ${errText(e)}`);
      } finally {
        settled = true;
        // Only clear our own entry: after a stop/start a newer generation's planning may be in flight.
        if (this.#planning === p) this.#planning = null;
        // The plan was invalidated while we worked on it (mood/intensity change): plan again.
        if (token !== this.#nextToken && gen === this.#gen && this.#current && !this.#next && !this.#transitioning && !this.#discovery.hold) {
          this.#guard(this.#planNext(gen));
        }
      }
    })();
    if (!settled) this.#planning = p; // (a synchronous failure must not leave a settled promise parked here)
    return p;
  }

  async #runTransition(gen) {
    const next = this.#next;
    const cur = this.#current;
    if (!next || !cur || this.#transitioning) return;
    const how = { style: next.plan?.style ?? null, atMs: this.#activeMs(), speed: next.plan?.settle?.rate }; // the incoming track starts now
    this.#transitioning = true;
    const lastMix = this.#mix;
    this.#mix = next.plan.moves ? { id: ++this.#mixCount, moves: next.plan.moves, label: describeTransition(next.plan, next.track), good: null } : null;
    this.#setStatus(describeTransition(next.plan, next.track));
    try {
      await this.performer.runTransition(next.plan, { from: cur.deck, to: next.deck });
    } catch (e) {
      if (gen !== this.#gen) return;
      if (this.#current === cur && this.#isPlaying(cur.deck)) this.#mix = lastMix; // this mix did not happen
      if (e?.code === 'AD' && this.#next === next && this.#current === cur && this.#isPlaying(cur.deck)) {
        // An ad is showing on the incoming deck (capture mode): the outgoing track still plays, so keep it and try
        // the transition again a little later instead of cutting into silence.
        const pos = this.#position(cur.deck, cur.lastPos);
        next.plan = this.#plan(next.track, {
          capabilities: this.capabilities, intensity: this.intensity, earliest: pos + AD_RETRY_S, quick: true,
        });
        this.#transitioning = false;
        if (this.#skipOnArrival === next.track.id) {
          // Rated down while mixing in, and the mix did not happen: replace it instead of trying again.
          this.#skipOnArrival = null;
          this.#invalidateNext();
          this.#guard(this.#planNext(gen));
          return;
        }
        this.#log('warn', `An ad is playing on deck ${next.deck}: transition postponed to ${Math.round(next.plan.outStart)} s`);
        this.#setStatus(`Waiting for an ad to finish before ${describeTransition(next.plan, next.track)}`);
        return;
      }
      if (this.#current === cur && this.#isPlaying(cur.deck)) {
        // The performers reject a transition when the *incoming* deck fails and leave the outgoing track playing on
        // purpose: keep it, drop the broken next track and plan another one (a quick mix if time is short).
        this.#transitioning = false;
        let setupProblem = false;
        if (CANCELLED_CODES.has(e?.code)) {
          this.#log('info', `Transition cancelled (${errText(e)}); keeping the current track`);
        } else if (e?.code === 'AD' || isSetupError(e)) {
          setupProblem = isSetupError(e);
          if (setupProblem) this.#notTheTrack(e); // status + SETUP_RETRY_MS hold; tick() plans again afterwards
          this.#log('warn', `Transition failed (${errText(e)}); keeping the current track`);
        } else {
          this.#markUnplayable(next.track, e);
        }
        if (this.#next === next) this.#invalidateNext();
        if (this.#skipOnArrival === next.track.id) this.#skipOnArrival = null;
        if (!setupProblem) {
          this.#setStatus(`Playing ${[cur.track.title, cur.track.artist].filter(Boolean).join(' – ')}`);
          this.#guard(this.#planNext(gen));
        }
        return;
      }
      this.#log('warn', `Transition failed (${errText(e)}); switching directly`);
      try { if (!this.performer.isPlaying(next.deck)) this.performer.play(next.deck); } catch { /* handled by onError */ }
      try { this.performer.stop(cur.deck); } catch { /* deck already gone */ }
    }
    if (gen !== this.#gen) return;
    this.#transitioning = false;
    if (next.plan.moves) this.#moves = [next.plan.moves, ...this.#moves].slice(0, 6);
    this.#noteOutgoing(cur);
    this.#setCurrent(next.deck, next.track, gen, how);
    this.#maybeSkipOnArrival(gen);
  }

  /** Schedule a drop build for the next drop of the current track, when the track and intensity call for it. */
  #maybeDropBuild(pos) {
    const cur = this.#current;
    if (!this.capabilities.fx || this.#transitioning || !cur || pos < cur.dropAfter || this.#fit(cur.track).ok) return; // the drum machine has its own drops
    const build = planDropBuild(cur.track, pos, { intensity: this.intensity });
    if (!build || (this.#next && build.drop + 4 >= this.#next.plan.outStart)) {
      cur.dropAfter = Infinity; // nothing (more) to build on this track unless intensity changes
      return;
    }
    try {
      this.performer.automate(cur.deck, build.events, build.at);
      this.#log('info', `Drop build scheduled at ${Math.round(build.at)} s`);
    } catch (e) {
      this.#log('warn', `Automation failed: ${errText(e)}`);
    }
    cur.dropAfter = build.drop;
  }

  // -------------------------------------------------------------------------------------------------------
  // Recovery

  async #handleDeckError(deck, err) {
    if (!this.running) return;
    const gen = this.#gen;
    if (this.#next && deck === this.#next.deck && !this.#transitioning) {
      if (err && CANCELLED_CODES.has(err.code)) return; // cancelled on purpose: neither the track's nor the deck's fault
      if (isSetupError(err)) {
        // The idle deck itself is broken (e.g. DECK_LOST): keep the track eligible, hold loads for SETUP_RETRY_MS
        // (tick() plans again afterwards).
        this.#notTheTrack(err);
        this.#invalidateNext();
        return;
      }
      this.#markUnplayable(this.#next.track, err || new Error('playback error'));
      this.#invalidateNext();
      return this.#planNext(gen);
    }
    const cur = this.#current;
    if (!cur || deck !== cur.deck || this.#transitioning) return;

    if (!cur.resumeTried) {
      cur.resumeTried = true;
      this.#log('warn', `Playback error on "${cur.track.title || cur.track.id}" (${errText(err)}); resuming at ${Math.round(cur.lastPos)} s`);
      try {
        await this.performer.load(deck, this.#deckTrack(cur.track), { cue: cur.lastPos, rate: this.#fit(cur.track).rate });
        if (gen !== this.#gen || this.#current !== cur) return;
        this.performer.play(deck);
        this.#applyRestyle();
        return;
      } catch (e) {
        if (gen !== this.#gen || this.#current !== cur) return;
        this.#log('warn', `Resume failed: ${errText(e)}`);
      }
    }
    return this.#rescue(gen, cur);
  }

  async #handleEnded(deck) {
    const cur = this.#current;
    if (!this.running || !cur || deck !== cur.deck || this.#transitioning) return;
    const gen = this.#gen;
    if (this.#planning) await this.#planning.catch(() => {});
    if (gen !== this.#gen || this.#current !== cur || this.#transitioning) return;
    if (this.#next) {
      this.#log('info', 'Track ended before the planned transition: starting the next one now');
      const { track, plan } = this.#next;
      this.#next.plan = { ...toTrackTime(planInstantStart(track, { inCue: plan.inCue }), 1, this.#fit(track).rate), inCue: plan.inCue };
      return this.#runTransition(gen);
    }
    return this.#replaceCurrent(gen, cur);
  }

  /** Start the best candidate on the other deck; if there is none yet, keep retrying from tick(). */
  async #replaceCurrent(gen, cur) {
    const ok = await this.#startOnce(gen);
    if (!ok && this.#current === cur) cur.broken = true;
    return ok;
  }

  /** The playing deck failed for good: quick transition to the prepared track, or load the best candidate now. */
  async #rescue(gen, cur) {
    if (this.#planning) await this.#planning.catch(() => {});
    if (gen !== this.#gen || this.#current !== cur || this.#transitioning) return;
    cur.noSignal = true; // a playback failure says nothing about the listener's taste
    if (this.#next) {
      const caps = this.capabilities;
      const plan = this.#plan(this.#next.track, {
        style: caps.eq ? 'echoOut' : 'crossfade', capabilities: caps, intensity: this.intensity, earliest: cur.lastPos, quick: true,
      });
      this.#next.plan = { ...plan, outStart: cur.lastPos, reason: 'Recovering from a playback error' };
      this.#log('warn', 'Switching to the prepared next track');
      return this.#runTransition(gen);
    }
    this.#nextToken++;
    this.#log('warn', 'Nothing prepared: loading the best candidate now');
    return this.#replaceCurrent(gen, cur);
  }

  // -------------------------------------------------------------------------------------------------------
  // Helpers

  #position(deck, fallback = 0) {
    try {
      const p = this.performer.position(deck);
      return Number.isFinite(p) ? p : fallback;
    } catch {
      return fallback;
    }
  }

  #isPlaying(deck) {
    try {
      return Boolean(this.performer.isPlaying(deck));
    } catch {
      return false;
    }
  }

  #duration(cur) {
    let d = 0;
    try { d = this.performer.duration(cur.deck); } catch { /* use metadata */ }
    return d > 0 ? d : cur.track.duration > 0 ? cur.track.duration : 0;
  }

  // Techno style (restyle.js): songs are planned as the listener hears them, sped up and on the drum grid.

  #fit(track) {
    const style = this.restyle ?? (this.#current?.track === track ? this.#current.encoreStyle : null);
    return style && this.restyleAvailable ? fitRestyle(track, style) : { ok: false, rate: 1 };
  }

  /** The track as the performer needs it: with the beats the drum machine counts. */
  #deckTrack(track) { return onDrumGrid(track, this.#fit(track)); }

  /** pickNext; in a style, songs count with the tempo they get and those that cannot take it only when nothing else is left. */
  #pick(list, ctx) {
    if (!this.restyle || !this.restyleAvailable) return pickNext(list, ctx);
    const refused = (t) => ['meter', 'loose'].includes(this.#fit(t).reason);
    const willing = list.filter((t) => !refused(t));
    const heard = (t) => { const fit = this.#fit(t); return fit.ok ? { ...t, bpm: fit.bpm } : t; };
    const pick = pickNext((willing.length ? willing : list).map(heard), { ...ctx, current: ctx.current && heard(ctx.current) });
    const own = (t) => list.find((x) => x.id === t.id) ?? t;
    return pick && { ...pick, track: own(pick.track), plan: pick.plan.map(own) };
  }

  /** planTransition from the current track to `track`; `earliest` and the result are in track seconds. */
  #plan(track, { earliest, ...opts }) {
    const a = this.#currentForPlanning(), from = this.#fit(a), to = this.#fit(track);
    const plan = planTransition(asPlayed(a, from), asPlayed(track, to), { ...opts, ...(earliest === undefined ? {} : { earliest: earliest / from.rate }) });
    return toTrackTime(plan, from.rate, to.rate);
  }

  /** Brings the playing song into the chosen style (or back): its speed, and the drums. */
  #applyRestyle() {
    const cur = this.#current;
    if (!cur || !this.restyleAvailable) return;
    const fit = this.#fit(cur.track);
    if (!this.restyle && !cur.encoreStyle && !cur.styled && cur.speed === 1 && !this.#drums) return;
    try {
      this.performer.restyle(cur.deck, {
        track: this.#deckTrack(cur.track), style: this.restyle ?? cur.encoreStyle ?? null, fit: fit.ok ? fit : null, rate: fit.rate, intensity: this.intensity,
        over: fit.rate === cur.speed ? null : RESTYLE_GLIDE_S,
      });
      cur.speed = fit.rate;
      cur.styled = fit.ok;
      this.#drums = fit.ok;
      if (this.restyle && !fit.ok) this.#log('info', `"${cur.track.title || cur.track.id}" stays as it is: ${{ meter: 'it is not in 4/4', loose: 'its beat wanders too much (played live)' }[fit.reason] ?? 'it has no analysed beat'}`);
    } catch (e) {
      this.#log('warn', `Restyling failed: ${errText(e)}`);
    }
  }

  /**
   * Near the end of the song and nothing to mix into yet (the next one is still being listened to or analysed):
   * plan a jump back on its beat (encore.js), bring the song into techno style meanwhile if it is not, and hand the
   * jump to the performer just before it. Up to ENCORE_MAX times a song; a next song that turns up first wins.
   */
  #maybeEncore(pos, gen) {
    const cur = this.#current;
    if (!cur || this.#next || this.#transitioning || this.#rewinding || (cur.encores ?? 0) >= ENCORE_MAX) return;
    if (typeof this.performer.rewind !== 'function' || this.capabilities.loops !== true) return;
    const speed = this.#fit(cur.track).rate || 1;
    if (cur.encore) {
      if (pos > cur.encore.at) cur.encore = null; // missed (paused, replanned): plan it again
      else if ((cur.encore.at - pos) / speed <= ENCORE_CALL_S) this.#guard(this.#encore(gen, cur));
      return;
    }
    const plan = planEncore(this.#currentForPlanning(), { from: pos + (RESTYLE_GLIDE_S + 4) * speed });
    if (!plan || (plan.at - pos) / speed > ENCORE_LEAD_S) return;
    cur.encore = plan;
    const techno = !this.restyle && !cur.encoreStyle && this.restyleAvailable && fitRestyle(cur.track, ENCORE_STYLE).ok;
    if (techno) {
      cur.encoreStyle = ENCORE_STYLE;
      this.#applyRestyle();
    }
    const styled = Boolean(this.restyle || cur.encoreStyle) && this.#fit(cur.track).ok;
    this.#log('info', `The next song is not ready: "${cur.track.title || cur.track.id}" goes back ${Math.round(plan.at - plan.to)} s at ${Math.round(plan.at)} s${techno ? ', in techno style' : ''}`);
    this.#setStatus(styled ? 'The next song is not ready yet: playing this one on in techno style' : 'The next song is not ready yet: playing this one on');
  }

  async #encore(gen, cur) {
    const plan = cur.encore;
    cur.encore = null;
    cur.encores = (cur.encores ?? 0) + 1;
    this.#rewinding = true;
    try {
      const done = await this.performer.rewind(cur.deck, plan);
      if (gen === this.#gen && this.#current === cur) {
        this.#log('info', `Back at ${Math.round(plan.to)} s on the beat${Number.isFinite(done?.offMs) ? ` (${done.offMs} ms off)` : ''}`);
      }
    } catch (e) {
      if (gen === this.#gen) this.#log('warn', `Could not play the song on: ${errText(e)}`);
    } finally {
      this.#rewinding = false;
    }
  }

  /** Can this music source play songs in another style? */
  get restyleAvailable() {
    return this.performer.capabilities?.restyle === true && this.capabilities.tempo && this.capabilities.eq;
  }

  /**
   * Play every song in a style ('techno') from now on, starting with the one that is playing; null plays them as they
   * are again. → { style }
   */
  async setRestyle(style) {
    const next = style ?? null;
    if (next !== null && !Object.hasOwn(RESTYLES, next)) throw new Error(`Unknown style "${String(next).slice(0, 30)}"`);
    if (next && !this.restyleAvailable) throw new Error(RESTYLE_UNSUPPORTED);
    if (next === this.restyle) return { style: next };
    this.restyle = next;
    this.#log('info', next ? `Songs play in ${next} style` : 'Songs play as they are');
    if (this.running && this.#current && !this.#transitioning) {
      this.#applyRestyle();
      this.#invalidateNext(); // it was planned and loaded for the other speed
      this.#guard(this.#planNext(this.#gen));
    } // during a mix: as soon as the next song has the floor (#setCurrent)
    this.#emit();
    return { style: next };
  }

  #restyleState() {
    const cur = this.#current;
    const fit = cur ? this.#fit(cur.track) : null;
    let drums = false;
    try { drums = this.performer.drumming?.() === true; } catch { /* not this player */ }
    return {
      style: this.restyle, available: this.restyleAvailable,
      state: !this.restyle ? 'off' : !fit ? 'waiting' : !fit.ok ? 'unfit' : drums ? 'on' : 'waiting',
      bpm: fit?.ok ? Math.round(fit.bpm) : null,
    };
  }

  /** The current track with its real (performer-measured) duration. */
  #currentForPlanning() {
    const cur = this.#current;
    const duration = this.#duration(cur);
    return duration > 0 ? { ...cur.track, duration } : cur.track;
  }

  #resetRuntime() {
    this.journey = null;
    this.#pool.clear();
    this.#unplayable.clear();
    this.#playedIds = new Set();
    this.#history = [];
    this.#current = null;
    this.#next = null;
    this.#transitioning = false;
    this.#planning = null;
    this.#starting = null;
    this.#setupBlockedUntil = 0;
    this.#setupError = null;
    this.#queue = [];
    this.#setLog = [];
    this.#endedActiveMs = null;
    this.#setLogBaseMs = null;
    this.#discovery = { inFlight: null, failures: 0, retryAt: 0, segment: null, journey: null, radio: null, hold: false };
    this.paused = false;
    this.#pausedTotal = 0;
    this.#pauseStartedAt = 0;
    this.#mix = null;
    this.tracksPlayed = 0;
  }

  // -------------------------------------------------------------------------------------------------------
  // Memory (storage key 'sonara.session')

  #saveMemory() {
    if (!this.storage || !this.journey) return;
    try {
      this.storage.set(STORAGE_KEY, JSON.stringify({
        savedAt: this.clock.now(),
        moodId: this.moodId,
        text: this.text ?? null,
        journey: this.journey,
        elapsedMin: this.#journeyElapsedMin(),
        playedIds: [...this.#playedIds].slice(-MEMORY_IDS),
        history: this.#history.slice(-MEMORY_TRACKS).map((t) => ({
          id: t.id, artist: t.artist, title: t.title, energy: t.energy, bpm: t.bpm, key: t.key, genres: t.genres, popularity: t.popularity,
        })),
      }));
    } catch (e) {
      this.#log('warn', `Could not save the session: ${errText(e)}`);
    }
  }

  /** Restore played ids/history from an unexpired saved session; the journey too if the mood is unchanged. */
  #restoreMemory({ durationMin } = {}) {
    if (!this.storage) return {};
    let saved;
    try {
      const raw = this.storage.get(STORAGE_KEY);
      saved = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (e) {
      this.#log('warn', `Ignoring unreadable saved session: ${errText(e)}`);
      return {};
    }
    if (!saved || !Number.isFinite(saved.savedAt) || this.clock.now() - saved.savedAt > MEMORY_TTL_MS) return {};
    this.#playedIds = new Set(Array.isArray(saved.playedIds) ? saved.playedIds : []);
    this.#history = Array.isArray(saved.history) ? saved.history.filter((h) => h && h.id !== undefined).slice(-MEMORY_TRACKS) : [];
    const sameMood = saved.moodId === this.moodId && (saved.text ?? undefined) === this.text;
    if (!sameMood || !saved.journey) return {};
    const journey = restoredJourney(saved.journey, durationMin);
    if (!journey) {
      this.#log('warn', 'Ignoring the saved journey: it is not in a usable shape');
      return {};
    }
    return { journey, elapsedMin: Math.max(0, Number(saved.elapsedMin) || 0) };
  }
}

const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const finitePair = (a) => Array.isArray(a) && a.length >= 2 && finite(a[0]) && finite(a[1]);

/**
 * Rebuild a journey read from storage (it may be corrupt, hand-edited or from an older build): every field the
 * engine reads is checked and copied, unknown fields are dropped. Returns null when it is not usable.
 * `durationMin`, when given, replaces the saved length (the caller asked for a set of that length).
 */
function restoredJourney(saved, durationMin) {
  if (!saved || typeof saved !== 'object' || !Array.isArray(saved.segments) || !saved.segments.length) return null;
  const segments = [];
  for (const s of saved.segments) {
    if (!s || typeof s !== 'object' || !finite(s.from) || !finite(s.to) || !finitePair(s.energy) || !finitePair(s.bpm)) return null;
    const from = clamp01(s.from);
    const to = clamp01(s.to);
    if (to < from) return null;
    segments.push({
      from, to,
      genres: Array.isArray(s.genres) ? s.genres.filter((g) => typeof g === 'string').slice(0, 20) : [],
      energy: [clamp01(s.energy[0]), clamp01(s.energy[1])],
      bpm: [Math.max(1, s.bpm[0]), Math.max(1, s.bpm[1])],
    });
  }
  const savedDuration = finite(saved.durationMin) && saved.durationMin > 0 ? saved.durationMin : 60;
  const journey = {
    moodId: typeof saved.moodId === 'string' ? saved.moodId : 'custom',
    label: typeof saved.label === 'string' && saved.label.trim() ? saved.label.slice(0, 60) : 'Saved journey',
    durationMin: Math.min(24 * 60, Math.max(5, finite(durationMin) && durationMin > 0 ? durationMin : savedDuration)),
    segments,
    familiarity: finite(saved.familiarity) ? clamp01(saved.familiarity) : 0.5,
    searchQueries: Array.isArray(saved.searchQueries) ? saved.searchQueries.filter((q) => typeof q === 'string').slice(0, 20) : [],
  };
  if (typeof saved.text === 'string' && saved.text.trim()) journey.text = saved.text.slice(0, 500);
  try {
    // Final proof: the engine's own reader must accept it across the timeline.
    for (const t of [0, journey.durationMin / 2, journey.durationMin * 2]) targetAt(journey, t, 0.5);
  } catch {
    return null;
  }
  return journey;
}
