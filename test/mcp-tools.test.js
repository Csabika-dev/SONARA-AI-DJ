// MCP tools over a fake link: validation, mapping to host commands, error texts (docs/FREE-AI.md §3.5).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { GUIDE_URI, TOOL_NAMES, callTool, createTools, planningGuide, toStatus } from '../server/mcp-tools.js';
import { MESSAGES } from '../server/mcp-link.js';

function fakeLink({ acks = {}, status = null, routes = {} } = {}) {
  const commands = [];
  const gets = [];
  return {
    commands,
    gets,
    async command(cmd, args) {
      commands.push([cmd, args]);
      const a = acks[cmd];
      return typeof a === 'function' ? a(args) : a || { ok: true };
    },
    async status() { return status || { server: true, host: true, state: null }; },
    async get(path) {
      gets.push(path);
      const route = Object.keys(routes).find((p) => path.startsWith(p));
      if (!route) throw new Error(MESSAGES.serverDown);
      return routes[route];
    },
  };
}

function tools(link) {
  return Object.fromEntries(createTools(link).map((t) => [t.name, t]));
}

/** Validates args with the tool's zod shape (as the MCP SDK does) and runs it. */
async function call(link, name, args = {}) {
  const tool = tools(link)[name];
  const parsed = z.object(tool.inputSchema).safeParse(args);
  if (!parsed.success) return { invalid: true, issues: parsed.error.issues };
  return callTool(tool, parsed.data);
}

const SPEC = {
  label: 'Sunset to midnight',
  segments: [
    { share: 0.4, genres: ['deep house'], energyStart: 0.35, energyEnd: 0.55, bpmMin: 118, bpmMax: 123 },
    { share: 0.6, genres: ['melodic techno'], energyStart: 0.55, energyEnd: 0.85, bpmMin: 122, bpmMax: 126 },
  ],
  familiarity: 0.5,
  searchQueries: ['Bicep Glue', 'afro house vocal'],
};

describe('tool table', () => {
  test('exactly the contract tools, each with a title, a description and a zod shape', () => {
    const list = createTools(fakeLink());
    assert.deepEqual(list.map((t) => t.name), TOOL_NAMES);
    assert.equal(TOOL_NAMES.length, 21);
    for (const t of list) {
      assert.ok(t.title && t.description.length > 20, t.name);
      assert.equal(typeof t.inputSchema, 'object');
      for (const v of Object.values(t.inputSchema)) assert.ok(v instanceof z.ZodType, `${t.name} input is zod`);
    }
  });

  test("plan_journey's description teaches the planning rules", () => {
    const d = tools(fakeLink()).plan_journey.description;
    for (const needle of ['SONARA picks, beat-matches and mixes the tracks; you design the arc', '2-6 segments', 'sum to 1',
      'deep house 118-124', '6-12', 'energyStart', GUIDE_URI]) {
      assert.ok(d.includes(needle), needle);
    }
  });

  test('the planning guide lists the moods, the schema and the rules', () => {
    const g = planningGuide();
    assert.match(g, /deep-house \(Deep House\)/);
    assert.match(g, /"searchQueries"/);
    assert.match(g, /Shares must sum to 1/);
  });
});

describe('commands', () => {
  test('simple tools map to host commands and return { ok: true }', async () => {
    const link = fakeLink();
    for (const [name, cmd] of [['stop_set', 'stop'], ['pause', 'pause'], ['resume', 'resume'], ['skip_track', 'skip']]) {
      const res = await call(link, name);
      assert.deepEqual(res.structuredContent, { ok: true });
      assert.deepEqual(link.commands.at(-1), [cmd, {}]);
    }
  });

  test('set_auto_remix and play_remix forward to the remix commands; get_status shows remix', async () => {
    const link = fakeLink({ acks: { 'remix.setAuto': { ok: true, result: { auto: 'auto' } }, 'remix.enqueue': { ok: true, result: { queued: 1, skipped: [] } } } });
    assert.deepEqual((await call(link, 'set_auto_remix', { level: 'auto' })).structuredContent, { auto: 'auto' });
    assert.deepEqual(link.commands.at(-1), ['remix.setAuto', { auto: 'auto' }]);
    assert.ok((await call(link, 'set_auto_remix', { level: 'always' })).invalid);
    assert.deepEqual((await call(link, 'play_remix', { id: 'rx-1' })).structuredContent, { queued: 1, skipped: [] });
    assert.deepEqual(link.commands.at(-1), ['remix.enqueue', { id: 'rx-1' }]);
    const st = toStatus({ server: true, host: true, state: { remix: { auto: 'suggest', pending: [{ trackId: 't', action: 'vocal-remix', status: 'running', percent: 5 }], ready: ['rx-1'], prepared: [], suggestions: [] } } });
    assert.deepEqual(st.remix, { auto: 'suggest', pending: [{ trackId: 't', action: 'vocal-remix', status: 'running', percent: 5 }], ready: ['rx-1'], prepared: [] });
    assert.equal(toStatus({ server: true, host: true, state: {} }).remix, null);
  });

  test('start_set passes mood and text; set_vibe needs one of them', async () => {
    const link = fakeLink();
    await call(link, 'start_set', { mood: 'techno' });
    assert.deepEqual(link.commands.at(-1), ['start', { mood: 'techno' }]);
    await call(link, 'start_set', {});
    assert.deepEqual(link.commands.at(-1), ['start', {}]);
    assert.ok((await call(link, 'start_set', { mood: 'polka' })).invalid);

    const none = await call(link, 'set_vibe', {});
    assert.equal(none.isError, true);
    assert.match(none.content[0].text, /mood preset or a text/);
    await call(link, 'set_vibe', { text: 'rainy afternoon jazz' });
    assert.deepEqual(link.commands.at(-1), ['setMood', { mood: 'custom', text: 'rainy afternoon jazz' }]);
    await call(link, 'set_vibe', { mood: 'house' });
    assert.deepEqual(link.commands.at(-1), ['setMood', { mood: 'house' }]);
  });

  test('plan_journey sends setJourney and returns the ack result', async () => {
    const link = fakeLink({ acks: { setJourney: { ok: true, result: { label: 'Sunset to midnight', segments: 2, started: true } } } });
    const res = await call(link, 'plan_journey', { spec: SPEC, text: 'sunset' });
    assert.deepEqual(link.commands.at(-1), ['setJourney', { spec: SPEC, text: 'sunset' }]);
    assert.deepEqual(res.structuredContent, { label: 'Sunset to midnight', segments: 2, started: true });
    assert.equal(JSON.parse(res.content[0].text).label, 'Sunset to midnight');
    assert.ok((await call(link, 'plan_journey', { spec: { label: 'x' } })).invalid, 'schema enforced');
    assert.ok((await call(link, 'plan_journey', { spec: { ...SPEC, segments: [] } })).invalid, 'at least one segment');
  });

  test('queue_tracks maps to queueTracks; empty without replace is refused', async () => {
    const link = fakeLink({ acks: { queueTracks: { ok: true, result: { queued: 1, skipped: [], queueLength: 1 } } } });
    const res = await call(link, 'queue_tracks', { tracks: [{ id: 'abcdefghijk', title: 'T', artist: 'A' }] });
    assert.deepEqual(link.commands.at(-1), ['queueTracks', { tracks: [{ id: 'abcdefghijk', title: 'T', artist: 'A' }], replace: false }]);
    assert.deepEqual(res.structuredContent, { queued: 1, skipped: [], queueLength: 1 });
    const empty = await call(link, 'queue_tracks', { tracks: [] });
    assert.equal(empty.isError, true);
    await call(link, 'queue_tracks', { tracks: [], replace: true });
    assert.deepEqual(link.commands.at(-1), ['queueTracks', { tracks: [], replace: true }]);
    assert.ok((await call(link, 'queue_tracks', { tracks: Array.from({ length: 21 }, () => ({ id: 'x' })) })).invalid);
  });

  test('set_style turns techno on and off', async () => {
    const link = fakeLink();
    await call(link, 'set_style', { style: 'techno' });
    await call(link, 'set_style', { style: 'normal' });
    assert.deepEqual(link.commands.slice(-2), [['setStyle', { style: 'techno' }], ['setStyle', { style: null }]]);
    assert.ok((await call(link, 'set_style', { style: 'polka' })).invalid);
  });

  test('set_intensity / set_volume take 0..1', async () => {
    const link = fakeLink();
    await call(link, 'set_intensity', { value: 0.8 });
    assert.deepEqual(link.commands.at(-1), ['setIntensity', { value: 0.8 }]);
    await call(link, 'set_volume', { value: 0.3 });
    assert.deepEqual(link.commands.at(-1), ['setVolume', { value: 0.3 }]);
    assert.ok((await call(link, 'set_volume', { value: 1.5 })).invalid);
    assert.ok((await call(link, 'set_intensity', {})).invalid);
  });

  test('set_sound applies profile, eq, bass boost, fx in order and stops at the first failure', async () => {
    const link = fakeLink();
    const res = await call(link, 'set_sound', {
      fx: [{ name: 'reverb', enabled: true, amount: 0.2 }], bassBoost: { enabled: true }, eq: { bass: 3 }, profile: 'club',
    });
    assert.deepEqual(link.commands.map((c) => c[0]), ['setProfile', 'setEq', 'setBassBoost', 'setFx']);
    assert.deepEqual(link.commands[0][1], { id: 'club' });
    assert.deepEqual(link.commands[3][1], { name: 'reverb', enabled: true, amount: 0.2 });
    assert.deepEqual(res.structuredContent, { applied: ['profile club', 'eq', 'bassBoost', 'fx reverb'] });

    const youtube = 'Sound shaping needs "Your music": YouTube audio can\'t be processed outside its player.';
    const failing = fakeLink({ acks: { setEq: { ok: false, error: youtube } } });
    const out = await call(failing, 'set_sound', { profile: 'club', eq: { treble: -2 }, bassBoost: { amount: 0.5 } });
    assert.equal(out.isError, true);
    assert.equal(out.content[0].text, `${youtube} (already applied: profile club)`);
    assert.deepEqual(failing.commands.map((c) => c[0]), ['setProfile', 'setEq']);

    const only = fakeLink({ acks: { setProfile: { ok: false, error: youtube } } });
    assert.equal((await call(only, 'set_sound', { profile: 'club' })).content[0].text, youtube, 'passed through as-is');
    assert.equal((await call(fakeLink(), 'set_sound', {})).isError, true);
    assert.ok((await call(fakeLink(), 'set_sound', { eq: { bass: 20 } })).invalid);
    assert.ok((await call(fakeLink(), 'set_sound', { fx: [{ name: 'flanger' }] })).invalid);
  });

  test('SONARA errors become isError with the plain message', async () => {
    const link = fakeLink({ acks: { skip: { ok: false, error: MESSAGES.serverDown } } });
    const res = await call(link, 'skip_track');
    assert.deepEqual(res, { isError: true, content: [{ type: 'text', text: MESSAGES.serverDown }] });
  });
});

describe('reading', () => {
  test('get_status maps DJState and drops artwork', async () => {
    const state = {
      running: true, paused: false, provider: 'local', mood: { id: 'techno', label: 'Techno' }, intensity: 0.5, energy: 0.7123,
      status: 'Playing', track: { title: 'T', artist: 'A', artwork: '/api/artwork/x', bpm: 128.04, key: '8A', energy: 0.7, position: 42.4, duration: 300 },
      upcoming: [{ title: 'U', artist: 'B', artwork: 'http://img', bpm: 126, key: '9A' }], queue: [{ title: 'Q', artist: 'C' }],
      transition: { inSeconds: 20, style: 'blend', label: 'Blend into U' }, journey: { label: 'J', segments: [] },
      volume: 0.8, profile: 'club', eq: { bass: 0, mid: 0, treble: 0 }, bassBoost: { enabled: false, amount: 0.5 }, fx: {},
      profiles: [{ id: 'club', name: 'Club', custom: false }],
    };
    const res = await call(fakeLink({ status: { server: true, host: true, state } }), 'get_status');
    const s = res.structuredContent;
    assert.deepEqual(s.connected, { server: true, host: true });
    assert.deepEqual(s.track, { title: 'T', artist: 'A', bpm: 128, key: '8A', energy: 0.7, position: 42, duration: 300 });
    assert.deepEqual(s.upcoming, [{ title: 'U', artist: 'B', bpm: 126, key: '9A' }]);
    assert.deepEqual(s.queue, [{ title: 'Q', artist: 'C' }]);
    assert.deepEqual(s.profiles, [{ id: 'club', name: 'Club' }]);
    assert.equal(s.sound.profile, 'club');
    assert.ok(!JSON.stringify(s).includes('artwork'));
  });

  test('get_status explains what to start when SONARA or its page is missing', async () => {
    const down = await call(fakeLink({ status: { server: false, host: false, state: null, error: MESSAGES.serverDown } }), 'get_status');
    assert.deepEqual(down.structuredContent, { connected: { server: false, host: false }, running: false, message: MESSAGES.serverDown });
    assert.ok(!down.isError);
    const noPage = await call(fakeLink({ status: { server: true, host: false, state: null } }), 'get_status');
    assert.equal(noPage.structuredContent.message, MESSAGES.hostMissing);
    assert.deepEqual(toStatus({ server: true, host: false, state: null }).connected, { server: true, host: false });
  });

  test('list_moods works without SONARA', async () => {
    const res = await call(fakeLink(), 'list_moods');
    const ids = res.structuredContent.moods.map((m) => m.id);
    assert.ok(ids.includes('deep-house') && ids.includes('custom'));
    assert.ok(res.structuredContent.moods[0].label);
  });

  test('search_library filters by words and BPM', async () => {
    const tracks = [
      { id: 'a', title: 'Glue', artist: 'Bicep', album: 'Bicep', genres: ['electronic'], bpm: 130, duration: 269, file: 'secret' },
      { id: 'b', title: 'Opus', artist: 'Eric Prydz', genres: ['progressive house'], bpm: 126 },
      { id: 'c', title: 'Untagged', artist: 'Nobody', genres: [] },
    ];
    const link = fakeLink({ routes: { '/api/library': { tracks } } });
    let res = await call(link, 'search_library', { query: 'bicep GLUE' });
    assert.deepEqual(res.structuredContent, { tracks: [{ id: 'a', title: 'Glue', artist: 'Bicep', album: 'Bicep', genres: ['electronic'], bpm: 130, duration: 269 }], total: 1 });
    res = await call(link, 'search_library', { query: 'house' });
    assert.deepEqual(res.structuredContent.tracks.map((t) => t.id), ['b']);
    res = await call(link, 'search_library', { bpmMin: 125, bpmMax: 128 });
    assert.deepEqual(res.structuredContent.tracks.map((t) => t.id), ['b']);
    res = await call(link, 'search_library', { limit: 1 });
    assert.equal(res.structuredContent.tracks.length, 1);
    assert.equal(res.structuredContent.total, 3);
  });

  test('search_youtube calls the search route and trims results', async () => {
    const link = fakeLink({ routes: { '/api/yt/search': [{ id: 'abcdefghijk', title: 'T', artist: 'A', duration: 200, artwork: 'x' }] } });
    const res = await call(link, 'search_youtube', { query: 'bicep glue', limit: 5 });
    assert.equal(link.gets.at(-1), '/api/yt/search?q=bicep%20glue&limit=5');
    assert.deepEqual(res.structuredContent, { tracks: [{ id: 'abcdefghijk', title: 'T', artist: 'A', duration: 200 }] });
    assert.ok((await call(link, 'search_youtube', { query: '' })).invalid);
  });

  test('search errors become a plain isError', async () => {
    const res = await call(fakeLink(), 'search_library', {});
    assert.equal(res.isError, true);
    assert.equal(res.content[0].text, MESSAGES.serverDown);
  });
});

describe('origin-aware messages and host notices', () => {
  test('get_status without the page names the SONARA_URL port', async () => {
    const link = { ...fakeLink({ status: { server: true, host: false, state: null } }), origin: 'http://127.0.0.1:5000' };
    const res = await call(link, 'get_status');
    assert.equal(res.structuredContent.message, 'Open http://localhost:5000 in your browser; the DJ runs in that page.');
  });

  test('a host notice (audio still blocked) reaches Claude from start_set, resume and plan_journey', async () => {
    const notice = 'Click once in the SONARA page to enable audio (the browser blocks sound until you do).';
    const link = fakeLink({ acks: {
      start: { ok: true, result: { notice } },
      resume: { ok: true, result: { notice } },
      setJourney: { ok: true, result: { label: 'x', segments: 2, started: true, notice } },
      skip: { ok: true },
    } });
    assert.equal((await call(link, 'start_set', { mood: 'focus' })).structuredContent.notice, notice);
    assert.equal((await call(link, 'resume')).structuredContent.notice, notice);
    assert.equal((await call(link, 'plan_journey', { spec: SPEC })).structuredContent.notice, notice);
    assert.deepEqual((await call(link, 'skip_track')).structuredContent, { ok: true });
  });
});