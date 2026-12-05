// Remix director (Remix Studio phase 5): decisions with fake services and a fake clock.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as advisor from '../src/engine/remixAdvisor.js';
import { createRemixDirector, normalizeAsset, LOOKAHEAD_INTERVAL_MS } from '../src/engine/remixDirector.js';

const vocal = (id, o = {}) => ({
  id, provider: 'local', title: `Song ${id}`, artist: `Artist ${id}`, genres: ['pop'], duration: 200, bpm: 120, key: '8A',
  energy: 0.5, danceability: 0.6, estimated: false, vocalRegions: [{ start: 20, end: 140 }], ...o,
});
const TARGET = { energy: 0.7, bpm: [120, 128], genres: ['house'] };
const readyRemix = (srcId, o = {}) => ({
  ...vocal(`rx-${srcId}`), title: `Song ${srcId} (House Remix)`,
  remix: { kind: 'vocal-remix', style: 'house', sources: [srcId], status: 'ready' }, ...o,
});

function setup({ auto = 'auto', assets = [], jobsList = [] } = {}) {
  let t = 1_000_000;
  const calls = { create: [], invalidate: 0, save: [] };
  const state = { auto, assets, jobs: jobsList, refuse: null };
  const services = {
    getSettings: async () => ({ settings: { auto: state.auto } }),
    saveSettings: async (patch) => { calls.save.push(patch); state.auto = patch.auto; return { settings: { auto: state.auto } }; },
    runtime: async () => ({ runtime: { installed: true, speed: 20 } }),
    jobs: async () => ({ jobs: state.jobs }),
    readyAssets: async () => state.assets,
    invalidate: async () => { calls.invalidate++; },
    createRemix: async (body) => {
      calls.create.push(body);
      if (state.refuse) throw new Error(state.refuse);
      const job = { id: `job-${calls.create.length}`, state: 'queued', percent: 0, title: body.trackId };
      state.jobs = [job, ...state.jobs];
      return { job };
    },
  };
  const director = createRemixDirector({ services, advisor, now: () => t });
  const snap = (queue, o = {}) => ({ queue, remainingSec: 300, target: TARGET, played: [], ...o });
  return { director, calls, state, snap, advance: (ms) => { t += ms; } };
}

describe('remix director', () => {
  test('off: no suggestions, no jobs, never substitutes', async () => {
    const { director, calls, snap } = setup({ auto: 'off', assets: [readyRemix('p1')] });
    await director.tick(snap([vocal('p1'), vocal('p2')]), { force: true });
    assert.equal(calls.create.length, 0);
    assert.deepEqual(director.getState().suggestions, []);
    assert.equal(director.substitute(vocal('p1'), { target: TARGET }), null);
  });

  test('suggest: lists suggestions but submits nothing and plays originals', async () => {
    const { director, calls, snap } = setup({ auto: 'suggest', assets: [readyRemix('p9')] });
    await director.tick(snap([vocal('p2'), vocal('p3')]), { force: true });
    assert.equal(calls.create.length, 0);
    const st = director.getState();
    assert.equal(st.auto, 'suggest');
    assert.ok(st.suggestions.some((s) => s.trackId === 'p2' && s.action === 'vocal-remix'), JSON.stringify(st.suggestions));
    assert.deepEqual(st.ready, ['rx-p9']);
    assert.equal(director.substitute(vocal('p9'), { target: TARGET }), null);
  });

  test('auto: one job at a time; the next is submitted only after the first finished', async () => {
    const { director, calls, state, snap, advance } = setup();
    const queue = [vocal('p1'), vocal('p2')];
    await director.tick(snap(queue), { force: true });
    assert.deepEqual(calls.create, [{ kind: 'vocal-remix', trackId: 'p1', style: 'house' }]);
    assert.deepEqual(director.getState().pending, [{ trackId: 'p1', action: 'vocal-remix', status: 'queued', percent: 0 }]);

    advance(LOOKAHEAD_INTERVAL_MS);
    await director.tick(snap(queue));
    assert.equal(calls.create.length, 1, 'still running: no second job');

    state.jobs = state.jobs.map((j) => ({ ...j, state: 'done', percent: 100 }));
    state.assets = [readyRemix('p1')];
    advance(LOOKAHEAD_INTERVAL_MS);
    await director.tick(snap(queue));
    assert.equal(calls.invalidate, 1, 'the library is re-read once the render is done');
    assert.deepEqual(director.getState().pending, []);
    advance(LOOKAHEAD_INTERVAL_MS);
    await director.tick(snap(queue));
    assert.equal(calls.create.length, 1, 'p1 will play as a remix: p2 is inside its cooldown');
    advance(LOOKAHEAD_INTERVAL_MS);
    await director.tick(snap([vocal('p3')]));
    assert.equal(calls.create.length, 2);
    assert.equal(calls.create[1].trackId, 'p3', 'the next job once the first one finished');
  });

  test('auto: never submits while another job runs on the server, nor for YouTube or capture tracks', async () => {
    const busy = setup({ jobsList: [{ id: 'job-user', state: 'running', percent: 40 }] });
    await busy.director.tick(busy.snap([vocal('p1')]), { force: true });
    assert.equal(busy.calls.create.length, 0);

    const yt = setup();
    await yt.director.tick(yt.snap([vocal('yt-abc', { provider: 'youtube' }), vocal('c1', { provider: 'youtube-capture' })]), { force: true });
    assert.equal(yt.calls.create.length, 0);
    assert.equal(yt.director.substitute(vocal('yt-abc', { provider: 'youtube' }), { target: TARGET }), null);
  });

  test('auto: a refused track is not asked again this set', async () => {
    const { director, calls, state, snap, advance } = setup();
    state.refuse = 'HTTP 409 no-vocals';
    await director.tick(snap([vocal('p1')]), { force: true });
    advance(LOOKAHEAD_INTERVAL_MS);
    await director.tick(snap([vocal('p1')]));
    assert.equal(calls.create.length, 1);
  });

  test('substitute: ready asset plays, not-ready falls back to the original (null), synchronously', async () => {
    const { director, snap } = setup({ assets: [readyRemix('p1')] });
    await director.tick(snap([]), { force: true });
    const alt = director.substitute(vocal('p1'), { target: TARGET });
    assert.equal(alt?.id, 'rx-p1');
    assert.equal(alt.remixOf, 'p1');
    assert.equal(director.substitute(vocal('p2'), { target: TARGET }), null, 'no ready asset: the original plays');
    assert.equal(director.substitute(vocal('p1', { genres: ['folk'], energy: 0.2 }), { target: { energy: 0.3 } }), null, 'calm journey: original');
  });

  test('cooldown and cap: after a remix played, the next one waits for the cooldown', async () => {
    const { director, snap, advance } = setup({ assets: [readyRemix('p1'), readyRemix('p2')] });
    await director.tick(snap([]), { force: true });
    const first = director.substitute(vocal('p1'), { target: TARGET });
    director.notePlayed(first);
    assert.equal(director.substitute(vocal('p2'), { target: TARGET }), null, 'within 20 min of the last remix');
    advance(21 * 60_000);
    assert.equal(director.substitute(vocal('p2'), { target: TARGET })?.id, 'rx-p2');
    assert.equal(director.substitute(vocal('p1'), { target: TARGET }), null, 'the same asset never plays twice');
  });

  test('ready mashups play only with the track as vocals, and never after their other source was heard', async () => {
    const mash = { ...vocal('rx-m1'), title: 'Mashup',
      remix: { kind: 'mashup', status: 'ready', score: 0.8, sources: [{ trackId: 'p1', role: 'vocals' }, { trackId: 'i9', role: 'instrumental' }] } };
    const { director, snap } = setup({ assets: [mash] });
    await director.tick(snap([]), { force: true });
    assert.equal(director.substitute(vocal('p1'), { target: TARGET })?.id, 'rx-m1');
    assert.equal(director.substitute(vocal('p1'), { target: TARGET, played: [vocal('i9')] }), null, 'instrumental already played');
    assert.equal(director.substitute(vocal('i9'), { target: TARGET }), null, 'not the vocal source');
  });

  test('setAuto validates, persists and is reported in the state', async () => {
    const { director, calls } = setup({ auto: 'suggest' });
    await director.setAuto('auto');
    assert.deepEqual(calls.save, [{ auto: 'auto' }]);
    assert.equal(director.getState().auto, 'auto');
    await assert.rejects(director.setAuto('always'), /auto must be/);
  });

  test('auto: a job the user cancelled is not submitted again this set (also after a page reload)', async () => {
    const { director, calls, state, snap, advance } = setup();
    await director.tick(snap([vocal('p1')]), { force: true });
    assert.equal(calls.create.length, 1);
    state.jobs = state.jobs.map((j) => ({ ...j, state: 'cancelled', trackId: 'p1', finishedAt: Date.now() + 10 ** 7 }));
    for (let i = 0; i < 3; i++) { advance(LOOKAHEAD_INTERVAL_MS); await director.tick(snap([vocal('p1')])); }
    assert.equal(calls.create.length, 1, 'cancelled: not asked again');

    const reload = setup({ jobsList: [{ id: 'job-old', trackId: 'p1', state: 'cancelled', finishedAt: 2_000_000 }] });
    await reload.director.tick(reload.snap([vocal('p1')]), { force: true });
    assert.equal(reload.calls.create.length, 0, 'a cancel this set seen in the server list is respected');
    const old = setup({ jobsList: [{ id: 'job-old', trackId: 'p1', state: 'cancelled', finishedAt: 5 }] });
    await old.director.tick(old.snap([vocal('p1')]), { force: true });
    assert.equal(old.calls.create.length, 1, 'a cancel from an earlier set does not block');
  });

  test('auto: when the own job finishes, the same lookahead sees the new asset (no duplicate job) and lists it as prepared', async () => {
    const { director, calls, state, snap, advance } = setup();
    await director.tick(snap([vocal('p1')]), { force: true });
    assert.equal(calls.create.length, 1);
    state.jobs = state.jobs.map((j) => ({ ...j, state: 'done', percent: 100, trackId: 'p1', assetId: 'rx-p1' }));
    state.assets = [readyRemix('p1'), readyRemix('old')];
    advance(LOOKAHEAD_INTERVAL_MS);
    await director.tick(snap([vocal('p1')]));
    assert.equal(calls.create.length, 1, 'p1 is ready now: not submitted again');
    assert.deepEqual(director.getState().prepared, ['rx-p1'], 'only what this set made, not every library remix');
    director.reset();
    assert.deepEqual(director.getState().prepared, []);
  });

  test('auto on a CPU engine: lists suggestions but submits nothing (CPU jobs wait until the set stops)', async () => {
    const calls = { create: [] };
    const snap = (queue) => ({ queue, remainingSec: 300, target: TARGET, played: [] });
    const services = { runtime: async () => ({ runtime: { installed: true, speed: 20, device: 'cpu' } }), getSettings: async () => ({ settings: { auto: 'auto' } }),
      jobs: async () => ({ jobs: [] }), readyAssets: async () => [], createRemix: async () => { calls.create.push(1); return { job: { id: 'j' } }; } };
    const d = createRemixDirector({ services, advisor, now: () => 1_000_000 });
    await d.tick(snap([vocal('p1')]), { force: true });
    assert.equal(calls.create.length, 0);
    assert.ok(d.getState().suggestions.length > 0);
  });

  test('substitute: a played mashup counts its sources as heard (raw { trackId, role } history)', async () => {
    const m2 = { ...vocal('rx-m2'), title: 'Mashup 2',
      remix: { kind: 'mashup', status: 'ready', score: 0.8, sources: [{ trackId: 'd1', role: 'vocals' }, { trackId: 'b1', role: 'instrumental' }] } };
    const m1 = { ...vocal('rx-m1'), remix: { kind: 'mashup', status: 'ready', sources: [{ trackId: 'a1', role: 'vocals' }, { trackId: 'b1', role: 'instrumental' }] } };
    const { director, snap } = setup({ assets: [m2] });
    await director.tick(snap([]), { force: true });
    assert.equal(director.substitute(vocal('d1'), { target: TARGET })?.id, 'rx-m2');
    assert.equal(director.substitute(vocal('d1'), { target: TARGET, played: [m1] }), null, 'B was heard inside mashup M1');
    assert.deepEqual(advisor.rootIds(m1), ['a1', 'b1']);
  });

  test('normalizeAsset flattens { trackId, role } sources for the advisor', () => {
    const a = normalizeAsset({ id: 'x', remix: { kind: 'mashup', sources: [{ trackId: 'a', role: 'vocals' }, { trackId: 'b', role: 'instrumental' }] } });
    assert.deepEqual(a.remix.sources, ['a', 'b']);
    assert.ok(advisor.sameSong(a, { id: 'b' }));
  });
});
