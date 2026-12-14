// The MCP tools the Claude app sees (docs/FREE-AI.md §3.5). Pure: every handler talks to SONARA only through the
// injected `link` (server/mcp-link.js), so tests drive them with a fake. Names are final.

import { z } from 'zod';
import { MOOD_IDS, SYSTEM_PROMPT } from '../src/ai/journeySpec.js';
import { MOODS } from '../src/engine/moods.js';
import { messagesFor } from './mcp-link.js';

export const FX_NAMES = ['reverb', 'delay', 'width', 'compressor', 'loudness', 'filter'];
export const TOOL_NAMES = [
  'get_status', 'list_moods', 'search_library', 'search_youtube', 'start_set', 'set_source', 'stop_set', 'pause', 'resume',
  'skip_track', 'set_vibe', 'plan_journey', 'queue_tracks', 'set_intensity', 'set_style', 'set_volume', 'set_sound',
  'set_auto_remix', 'play_remix', 'start_radio', 'stop_radio',
];
export const SOURCE_IDS = ['local', 'youtube', 'youtube-capture'];
export const REMIX_AUTO_LEVELS = ['off', 'suggest', 'auto'];
export const GUIDE_URI = 'sonara://guide/journey-planning';

/** A failure with a plain sentence for the person using the Claude app. */
export class ToolError extends Error {}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === 'string' ? v : '');
/** Adds the host's notice (e.g. "click the page to enable audio") to a tool result. */
const withNotice = (out, ack) => (isObj(ack?.result) && typeof ack.result.notice === 'string' ? { ...out, notice: ack.result.notice } : out);
const round = (v, digits = 2) => (num(v) === null ? null : Math.round(v * 10 ** digits) / 10 ** digits);

// ---------------------------------------------------------------- schemas

const sourceId = z.enum(SOURCE_IDS).describe('Music source: local ("Your music"), youtube (simple) or youtube-capture (full mixing, needs the extension)');
const moodId = z.enum(MOOD_IDS).describe(`A SONARA mood preset: ${MOOD_IDS.join(', ')} ("custom" needs text)`);
const vibeText = z.string().max(500).describe('Free-text description of the music, e.g. "warm deep house building into melodic techno"');
const unit = (what) => z.number().min(0).max(1).describe(what);
const db = (band) => z.number().min(-12).max(12).optional().describe(`${band} in dB, -12..+12`);

const segmentSchema = z.object({
  share: z.number().describe('Fraction of the set this segment lasts, 0..1; all shares sum to 1'),
  genres: z.array(z.string()).describe('1-4 lower-case genre tags a music search understands, e.g. "melodic techno", "deep house"'),
  energyStart: z.number().describe('Energy at the start of the segment, 0..1 (0.2 calm, 0.5 warm groove, 0.75 peak floor, 0.95 all-out)'),
  energyEnd: z.number().describe('Energy at the end of the segment, 0..1'),
  bpmMin: z.number().describe('Lowest tempo in this segment (BPM); keep the window about 4-12 BPM wide'),
  bpmMax: z.number().describe('Highest tempo in this segment (BPM)'),
});

export const journeySpecSchema = z.object({
  label: z.string().describe('Short evocative name for the set, at most 6 words'),
  segments: z.array(segmentSchema).min(1).max(8).describe('2-6 segments in playing order'),
  familiarity: z.number().describe('0..1: 0.2 underground, 0.5 balanced, 0.8 crowd-pleasers'),
  searchQueries: z.array(z.string()).describe('6-12 YouTube Music searches for individual songs: artist, artist + track, or a precise sub-genre phrase'),
});

// ---------------------------------------------------------------- descriptions (Claude reads these)

const PLAN_DESCRIPTION = `Hand SONARA a complete journey plan that you designed. SONARA picks, beat-matches and mixes the tracks; you design the arc. Starts the set if nothing is playing, otherwise the new journey takes over from the current track.

Planning rules:
- 2-6 segments in playing order; shares sum to 1 (the set is about 60 minutes and the last segment keeps going).
- Each segment: 1-4 lower-case genre tags and a realistic, narrow BPM window (about 4-12 BPM). Typical tempos: hip-hop 85-100, r&b 65-100, lo-fi 70-90, downtempo/chill 90-110, deep house 118-124, house 120-128, tech house 124-128, progressive house 122-128, melodic techno 120-126, techno 128-138, hard techno 140-155, trance 136-142, edm/big room 126-130, drum and bass 170-176, dubstep 140, afrobeats 100-115, reggaeton 88-100, disco/funk 110-125.
- Energy 0..1 shaped like a real DJ arc (warm-up that builds, plateau, waves, or a gentle descent). Neighbouring segments connect: next energyStart close to the previous energyEnd; tempo moves at most about 6% per segment unless a deliberate switch is wanted.
- familiarity 0..1 (0.2 underground, 0.5 balanced, 0.8 crowd-pleasers).
- searchQueries: 6-12 searches that surface individual songs (not DJ mixes, compilations or "1 hour" videos), mixing defining artists/tracks with deeper picks and covering every segment.
Read the resource ${GUIDE_URI} for the full guide.`;

// ---------------------------------------------------------------- output shaping

/** DJState → the Status the Claude app sees (no artwork URLs, no tokens). */
export function toStatus({ server, host, state }) {
  const s = isObj(state) ? state : {};
  const track = isObj(s.track) ? s.track : null;
  return {
    connected: { server: server === true, host: host === true },
    running: s.running === true,
    paused: s.paused === true,
    provider: str(s.provider) || null,
    mood: isObj(s.mood) ? { id: s.mood.id ?? null, label: str(s.mood.label), ...(s.mood.text ? { text: str(s.mood.text) } : {}) } : null,
    intensity: num(s.intensity),
    energy: round(s.energy),
    status: str(s.status),
    track: track ? {
      title: str(track.title), artist: str(track.artist), bpm: round(track.bpm, 1), key: track.key ?? null,
      energy: round(track.energy), position: round(track.position, 0), duration: round(track.duration, 0),
    } : null,
    upcoming: (Array.isArray(s.upcoming) ? s.upcoming : []).filter(isObj).map((t) => ({
      title: str(t.title), artist: str(t.artist), bpm: round(t.bpm, 1), key: t.key ?? null,
    })),
    queue: (Array.isArray(s.queue) ? s.queue : []).filter(isObj).map((t) => ({ title: str(t.title), artist: str(t.artist) })),
    transition: isObj(s.transition) ? { inSeconds: num(s.transition.inSeconds), style: str(s.transition.style), label: str(s.transition.label) } : null,
    journey: isObj(s.journey) ? s.journey : null,
    radio: isObj(s.radio) && typeof s.radio.id === 'string' ? { id: s.radio.id, title: str(s.radio.title), artist: str(s.radio.artist) } : null,
    sound: {
      volume: num(s.volume), profile: s.profile ?? null,
      eq: isObj(s.eq) ? s.eq : null, bassBoost: isObj(s.bassBoost) ? s.bassBoost : null, fx: isObj(s.fx) ? s.fx : null,
    },
    profiles: (Array.isArray(s.profiles) ? s.profiles : []).filter(isObj).map((p) => ({ id: str(p.id), name: str(p.name) })),
    remix: isObj(s.remix) ? {
      auto: REMIX_AUTO_LEVELS.includes(s.remix.auto) ? s.remix.auto : 'off',
      pending: (Array.isArray(s.remix.pending) ? s.remix.pending : []).filter(isObj).map((p) => ({
        trackId: p.trackId ?? null, action: str(p.action), status: str(p.status), percent: num(p.percent),
      })),
      ready: (Array.isArray(s.remix.ready) ? s.remix.ready : []).filter((x) => typeof x === 'string'),
      prepared: (Array.isArray(s.remix.prepared) ? s.remix.prepared : []).filter((x) => typeof x === 'string'),
    } : null,
  };
}

/** Everything Claude needs to plan well: moods, the JourneySpec schema and the planning rules SONARA's own AI uses. */
export function planningGuide() {
  const moods = MOODS.filter((m) => m.id !== 'custom').map((m) =>
    `- ${m.id} (${m.label}): ${m.description} Genres: ${m.genres.join(', ')}; ${m.bpm[0]}-${m.bpm[1]} BPM.`);
  return [
    '# Planning a SONARA journey',
    '',
    'SONARA is an autonomous DJ running on this computer. You can either pick a mood preset (start_set / set_vibe) and let',
    "SONARA's own planner shape the set, or design the whole journey yourself and hand it over with plan_journey.",
    'SONARA then finds, beat-matches and mixes individual tracks to follow your arc. Use queue_tracks to pin specific',
    'songs (ids from search_library or search_youtube) to play next.',
    '',
    '## Mood presets',
    ...moods,
    '- custom: describe the vibe in text.',
    '',
    '## JourneySpec (plan_journey `spec`)',
    '```json',
    JSON.stringify({
      label: 'Sunset to midnight',
      segments: [
        { share: 0.4, genres: ['deep house'], energyStart: 0.35, energyEnd: 0.55, bpmMin: 118, bpmMax: 123 },
        { share: 0.6, genres: ['melodic techno'], energyStart: 0.55, energyEnd: 0.85, bpmMin: 122, bpmMax: 126 },
      ],
      familiarity: 0.5,
      searchQueries: ['Bicep Glue', 'afro house vocal', 'Ben Bohmer', 'Anyma', 'melodic techno', 'deep house sunset'],
    }, null, 2),
    '```',
    '',
    '## Planning rules (the same ones SONARA gives its own AI planner)',
    '',
    SYSTEM_PROMPT,
    '',
    '## Live controls',
    '- set_intensity 0..1 shifts the whole energy curve (0.5 = as planned).',
    '- set_volume 0..1; set_sound changes the sound profile, 3-band EQ, bass boost and effects (only with "Your music" or YouTube capture; plain YouTube playback cannot be processed).',
    '- get_status shows the current track, what comes next, the queue and where the journey is.',
  ].join('\n');
}

// ---------------------------------------------------------------- tools

function libraryMatch(track, terms) {
  if (!terms.length) return true;
  const hay = [track.title, track.artist, track.album, ...(Array.isArray(track.genres) ? track.genres : [])]
    .filter((v) => typeof v === 'string').join(' \u0000 ').toLowerCase();
  return terms.every((t) => hay.includes(t));
}

/**
 * createTools(link) → [{ name, title, description, inputSchema (zod raw shape), handler(args) → Promise<object> }]
 * Handlers throw ToolError (plain sentence) on failure.
 */
export function createTools(link) {
  async function run(cmd, args = {}) {
    const ack = await link.command(cmd, args);
    if (!ack || ack.ok !== true) throw new ToolError(ack?.error || `SONARA could not ${cmd}`);
    return ack;
  }
  const simple = (cmd) => async () => withNotice({ ok: true }, await run(cmd));
  async function get(path) {
    try {
      return await link.get(path);
    } catch (err) {
      throw new ToolError(err?.message || String(err));
    }
  }

  return [
    {
      name: 'get_status',
      title: 'Now playing',
      description: 'What SONARA is doing right now: whether it runs, the current track (title, artist, BPM, key, energy, position), what plays next, the queue, the next transition, the journey (segments and where the set is) and the sound settings. Call this first.',
      inputSchema: {},
      async handler() {
        const st = await link.status();
        if (!st.server) return { connected: { server: false, host: false }, running: false, message: st.error };
        const out = toStatus(st);
        if (!st.host) out.message = messagesFor(link.origin).hostMissing;
        return out;
      },
    },
    {
      name: 'list_moods',
      title: 'Mood presets',
      description: 'The mood presets SONARA knows (id, label, description, genres, BPM range). Use an id with start_set or set_vibe.',
      inputSchema: {},
      async handler() {
        return {
          moods: MOODS.map((m) => ({ id: m.id, label: m.label, description: m.description, genres: m.genres.slice(), bpm: m.bpm.slice() })),
        };
      },
    },
    {
      name: 'search_library',
      title: 'Search my music',
      description: "Search the user's own music library (\"Your music\") by title, artist, album or genre, optionally within a BPM range. Returns track ids usable with queue_tracks when the source is Your music.",
      inputSchema: {
        query: z.string().max(200).optional().describe('Words that must all appear in title, artist, album or genres (case-insensitive); empty lists everything'),
        bpmMin: z.number().min(0).max(300).optional().describe('Only tracks at or above this BPM'),
        bpmMax: z.number().min(0).max(300).optional().describe('Only tracks at or below this BPM'),
        limit: z.number().int().min(1).max(50).optional().describe('How many tracks to return (1-50, default 20)'),
      },
      async handler({ query = '', bpmMin, bpmMax, limit = 20 } = {}) {
        const body = await get('/api/library');
        const list = Array.isArray(body) ? body : Array.isArray(body?.tracks) ? body.tracks : [];
        const terms = String(query).toLowerCase().split(/\s+/).filter(Boolean);
        const matches = list.filter((t) => isObj(t) && libraryMatch(t, terms)).filter((t) => {
          if (bpmMin === undefined && bpmMax === undefined) return true;
          const bpm = num(t.bpm);
          return bpm !== null && (bpmMin === undefined || bpm >= bpmMin) && (bpmMax === undefined || bpm <= bpmMax);
        });
        return {
          tracks: matches.slice(0, limit).map((t) => ({
            id: String(t.id), title: str(t.title), artist: str(t.artist), album: str(t.album),
            genres: Array.isArray(t.genres) ? t.genres.filter((g) => typeof g === 'string') : [],
            bpm: num(t.bpm), duration: num(t.duration),
          })),
          total: matches.length,
        };
      },
    },
    {
      name: 'search_youtube',
      title: 'Search YouTube Music',
      description: 'Search YouTube Music for songs. Returns video ids usable with queue_tracks when SONARA plays from YouTube.',
      inputSchema: {
        query: z.string().min(1).max(200).describe('Search text: an artist, artist + track, or a precise sub-genre phrase'),
        limit: z.number().int().min(1).max(25).optional().describe('How many results (1-25, default 10)'),
      },
      async handler({ query, limit = 10 }) {
        const body = await get(`/api/yt/search?q=${encodeURIComponent(query)}&limit=${limit}`);
        const list = Array.isArray(body) ? body : Array.isArray(body?.results) ? body.results : [];
        return {
          tracks: list.filter((r) => isObj(r) && r.id).slice(0, limit)
            .map((r) => ({ id: String(r.id), title: str(r.title), artist: str(r.artist), duration: num(r.duration) })),
        };
      },
    },
    {
      name: 'start_set',
      title: 'Start the set',
      description: "Start DJing with a mood preset and/or a free-text vibe (SONARA's own planner shapes the journey). With neither, the last used mood is reused. To design the journey yourself, use plan_journey instead.",
      inputSchema: { mood: moodId.optional(), text: vibeText.optional(), source: sourceId.optional() },
      async handler({ mood, text, source } = {}) {
        if (source) await run('setSource', { source });
        const args = {};
        if (mood) args.mood = mood;
        if (text) args.text = text;
        const ack = await run('start', args);
        return withNotice({ ok: true }, ack);
      },
    },
    {
      name: 'set_source',
      title: 'Music source',
      description: 'Where the music comes from: local = the music folder on this computer ("Your music", full mixing), youtube = YouTube Music in simple mode (crossfades only, no extension needed), youtube-capture = YouTube Music with full mixing (needs the SONARA Capture extension and both deck tabs connected). Only while no set is playing: stop_set first.',
      inputSchema: { source: sourceId },
      async handler({ source }) {
        const ack = await run('setSource', { source });
        return { ok: true, source: ack.result?.source ?? source };
      },
    },
    { name: 'stop_set', title: 'Stop the set', description: 'Stop the DJ set (the music stops).', inputSchema: {}, handler: simple('stop') },
    { name: 'pause', title: 'Pause', description: 'Pause the music; resume continues where it stopped.', inputSchema: {}, handler: simple('pause') },
    { name: 'resume', title: 'Resume', description: 'Resume after a pause.', inputSchema: {}, handler: simple('resume') },
    { name: 'skip_track', title: 'Skip track', description: 'Move on to the next track now, with a quick musical transition.', inputSchema: {}, handler: simple('skip') },
    {
      name: 'set_vibe',
      title: 'Change the vibe',
      description: "Change the mood while playing (or set it for the next start): a preset id and/or a free-text description. SONARA's own planner (local AI, Claude API or the built-in parser) reshapes the journey; the current track keeps playing. Give mood or text (or both).",
      inputSchema: { mood: moodId.optional(), text: vibeText.optional() },
      async handler({ mood, text } = {}) {
        if (!mood && !text) throw new ToolError('Give a mood preset or a text description of the vibe.');
        await run('setMood', { mood: mood || 'custom', ...(text ? { text } : {}) });
        return { ok: true };
      },
    },
    {
      name: 'plan_journey',
      title: 'Play my journey plan',
      description: PLAN_DESCRIPTION,
      inputSchema: {
        spec: journeySpecSchema,
        text: z.string().max(500).optional().describe('Optional one-line description of the set, shown in SONARA'),
      },
      async handler({ spec, text }) {
        const ack = await run('setJourney', { spec, ...(text ? { text } : {}) });
        return ack.result || { ok: true };
      },
    },
    {
      name: 'queue_tracks',
      title: 'Queue tracks',
      description: 'Play specific tracks next (after the current one), in order. ids come from search_library (Your music) or search_youtube (YouTube); give title and artist for YouTube ids. replace: true clears the queue first (tracks: [] with replace: true just clears it). Needs a running set.',
      inputSchema: {
        tracks: z.array(z.object({
          id: z.string().min(1).max(128).describe('Library track id or YouTube video id'),
          title: z.string().max(200).optional(),
          artist: z.string().max(200).optional(),
        })).max(20).describe('1-20 tracks in play order'),
        replace: z.boolean().optional().describe('Clear the queue first'),
      },
      async handler({ tracks, replace = false }) {
        if (!tracks.length && !replace) throw new ToolError('Give 1 to 20 tracks (or replace: true with no tracks to clear the queue).');
        const ack = await run('queueTracks', { tracks, replace });
        return ack.result || { ok: true };
      },
    },
    {
      name: 'set_intensity',
      title: 'Intensity',
      description: 'How hard the set pushes, 0..1 (0.5 = as planned; higher lifts the energy curve, lower calms it).',
      inputSchema: { value: unit('Intensity 0..1') },
      async handler({ value }) { await run('setIntensity', { value }); return { ok: true }; },
    },
    {
      name: 'set_style',
      title: 'Techno style',
      description: 'Play every song as techno from now on (club speed, live drums and bass on its own beat), starting with the playing one; "normal" plays songs as they are again. Needs local music or YouTube Music full mixing.',
      inputSchema: { style: z.enum(['techno', 'normal']).describe('techno or normal') },
      async handler({ style }) { const ack = await run('setStyle', { style: style === 'normal' ? null : style }); return ack.result || { ok: true }; },
    },
    {
      name: 'set_volume',
      title: 'Volume',
      description: "SONARA's master volume, 0..1 (the listener's level; sound profiles never change it).",
      inputSchema: { value: unit('Volume 0..1') },
      async handler({ value }) { await run('setVolume', { value }); return { ok: true }; },
    },
    {
      name: 'set_sound',
      title: 'Sound',
      description: 'Shape the sound: a sound profile id (see get_status profiles, e.g. club, techno, festival, night), a 3-band EQ in dB, bass boost and effects. Applied in that order; stops at the first failure. Only works with "Your music" or YouTube capture.',
      inputSchema: {
        profile: z.string().min(1).max(80).optional().describe('Sound profile id from get_status.profiles'),
        eq: z.object({ bass: db('Bass'), mid: db('Mids'), treble: db('Treble') }).optional(),
        bassBoost: z.object({
          enabled: z.boolean().optional(),
          amount: z.number().min(0).max(1).optional().describe('0..1'),
        }).optional(),
        fx: z.array(z.object({
          name: z.enum(FX_NAMES).describe(`Effect: ${FX_NAMES.join(', ')}`),
          enabled: z.boolean().optional(),
          amount: z.number().min(0).max(1).optional().describe('0..1'),
        })).max(FX_NAMES.length).optional(),
      },
      async handler({ profile, eq, bassBoost, fx } = {}) {
        const steps = [];
        if (profile) steps.push(['setProfile', { id: profile }, `profile ${profile}`]);
        if (eq && Object.values(eq).some((v) => v !== undefined)) steps.push(['setEq', eq, 'eq']);
        if (bassBoost && Object.values(bassBoost).some((v) => v !== undefined)) steps.push(['setBassBoost', bassBoost, 'bassBoost']);
        for (const f of fx || []) {
          if (f.enabled === undefined && f.amount === undefined) continue;
          steps.push(['setFx', f, `fx ${f.name}`]);
        }
        if (!steps.length) throw new ToolError('Nothing to change: give a profile, eq, bassBoost or fx.');
        const applied = [];
        for (const [cmd, args, label] of steps) {
          const ack = await link.command(cmd, args);
          if (!ack || ack.ok !== true) {
            const why = ack?.error || `SONARA could not ${cmd}`;
            throw new ToolError(applied.length ? `${why} (already applied: ${applied.join(', ')})` : why);
          }
          applied.push(label);
        }
        return { applied };
      },
    },
    {
      name: 'set_auto_remix',
      title: 'Automatic remixes',
      description: 'How far SONARA goes on its own with remixes: off (never), suggest (lists fitting remixes, makes and plays nothing; the default) or auto (makes remixes of upcoming tracks on a GPU and may play a ready remix or mashup instead of the original). Saved on the host. The current level is get_status remix.auto.',
      inputSchema: { level: z.enum(REMIX_AUTO_LEVELS).describe('off, suggest or auto') },
      async handler({ level }) {
        const ack = await run('remix.setAuto', { auto: level });
        return ack.result || { auto: level };
      },
    },
    {
      name: 'play_remix',
      title: 'Play a remix',
      description: 'Play a ready remix or mashup next (after the current track). id is a remix asset id (rx-…) from get_status remix.ready or search_library. Needs a running set.',
      inputSchema: { id: z.string().min(1).max(128).describe('Remix asset id (rx-…)') },
      async handler({ id }) {
        const ack = await run('remix.enqueue', { id });
        return ack.result || { ok: true };
      },
    },
    {
      name: 'start_radio',
      title: 'YouTube Music radio',
      description: "Play YouTube Music's own radio for a seed song: SONARA takes the tracks YouTube Music recommends after that song (and, when those run out, after recently played ones) and still orders, beat-matches and mixes them. No AI planning. Give id (a video id from search_youtube, with title and artist) or query (SONARA searches YouTube Music and uses the first song; an artist name works). Starts the set if nothing is playing; otherwise the seed plays next. Needs the YouTube source (set_source youtube or youtube-capture). get_status radio shows the seed.",
      inputSchema: {
        id: z.string().regex(/^[A-Za-z0-9_-]{11}$/).optional().describe('YouTube video id of the seed song'),
        title: z.string().max(200).optional(),
        artist: z.string().max(200).optional(),
        query: z.string().min(1).max(200).optional().describe('Search text for the seed: artist + track, or an artist'),
      },
      async handler({ id, title, artist, query } = {}) {
        let seed = id ? { id, ...(title ? { title } : {}), ...(artist ? { artist } : {}) } : null;
        if (!seed) {
          if (!query) throw new ToolError('Give the seed song: id (from search_youtube) or query.');
          const body = await get(`/api/yt/search?q=${encodeURIComponent(query)}&limit=5`);
          const list = Array.isArray(body) ? body : Array.isArray(body?.results) ? body.results : [];
          const first = list.find((r) => isObj(r) && typeof r.id === 'string');
          if (!first) throw new ToolError(`YouTube Music found no song for "${query}".`);
          seed = { id: first.id, title: str(first.title), artist: str(first.artist) };
        }
        const ack = await run('radio.start', seed);
        return withNotice({ ok: true, radio: { id: seed.id, title: seed.title || '', artist: seed.artist || '' }, started: ack.result?.started === true }, ack);
      },
    },
    {
      name: 'stop_radio',
      title: 'Stop the radio',
      description: "Leave YouTube Music radio mode: the music keeps playing and SONARA goes back to finding tracks for the mood.",
      inputSchema: {},
      async handler() {
        const ack = await run('radio.stop', {});
        return { ok: true, stopped: ack.result?.stopped === true };
      },
    },
  ];
}

/** MCP CallTool result for a successful handler. */
export function toolResult(result) {
  return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
}

/** MCP CallTool result for a failure: a plain sentence. */
export function toolError(err) {
  const text = err instanceof ToolError ? err.message : `Something went wrong: ${err?.message || err}`;
  return { isError: true, content: [{ type: 'text', text }] };
}

/** Runs a tool handler and wraps the outcome as an MCP result (never throws). */
export async function callTool(tool, args) {
  try {
    return toolResult(await tool.handler(args ?? {}));
  } catch (err) {
    return toolError(err);
  }
}
