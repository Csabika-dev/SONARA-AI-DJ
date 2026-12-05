// Remix Studio page (web/remixStudio.js, web/ui/remixView.js): the pure engine-box / job-row / request helpers, and the
// view on a fake DOM with fake services (no server): setup, create, poll, a newly finished job, add to set, Hungarian.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDocument, FakeElement } from './ytm-helpers.js';
import { setLanguage } from '../web/i18n/index.js';
import en from '../web/i18n/en.js';
import hu from '../web/i18n/hu.js';
import {
  anyActive, buildRemixRequest, buildVocalRemixRequest, filterSources, formatSize, gainLabel, jobStatusText, jobView,
  percentLabel, remixLabel, remixSources, runtimeView, serverError, styleChoices, tempoHint, JOB_ERRORS, MIX_BLOCKS, REMIX_MODES,
  SETUP_ERRORS, SETUP_STAGES, STYLE_IDS,
} from '../web/remixStudio.js';

const LOCAL = 'aaaaaaaaaaaaaaaa';
const LOCAL2 = 'bbbbbbbbbbbbbbbb';
const RX = 'rx-cccccccccccccccc';

describe('remixStudio helpers', () => {
  afterEach(() => setLanguage('en', { doc: null }));

  test('formatSize and gainLabel', () => {
    assert.equal(formatSize(3_800_000_000), '3.8 GB');
    assert.equal(formatSize(84_000_000), '84 MB');
    assert.equal(formatSize(0), '0 MB');
    assert.equal(gainLabel(-60), 'off');
    assert.equal(gainLabel(0), '0 dB');
    assert.equal(gainLabel(3), '+3 dB');
    assert.equal(gainLabel(-6), '−6 dB');
  });

  test('remixSources: own files only (no YouTube, no remixes, no unplayable), sorted; filterSources by words', () => {
    const list = remixSources([
      { id: LOCAL2, provider: 'local', artist: 'Zed', title: 'Last', bpm: 120 },
      { id: LOCAL, provider: 'local', artist: 'Abba', title: 'First' },
      { id: 'yt-dQw4w9WgXcQ', provider: 'youtube', artist: 'A', title: 'Video' },
      { id: RX, provider: 'local', artist: 'Abba', title: 'First (Instrumental)', remix: { kind: 'stem-edit' } },
      { id: 'dddddddddddddddd', provider: 'local', artist: 'X', title: 'Broken', unplayable: true },
    ]);
    assert.deepEqual(list.map((s) => s.id), [LOCAL, LOCAL2]);
    assert.equal(list[0].analysed, false);
    assert.equal(list[1].analysed, true);
    assert.deepEqual(filterSources(list, 'zed LAST').map((s) => s.id), [LOCAL2]);
    assert.equal(filterSources(list, '').length, 2);
    assert.deepEqual(remixSources(null), []);
  });

  test('buildRemixRequest: only the fields the preset needs; bad input refused', () => {
    assert.deepEqual(buildRemixRequest({ trackId: LOCAL, preset: 'instrumental', gains: { vocals: 3 }, introBars: 16, quality: 'fast' }),
      { ok: true, body: { trackId: LOCAL, preset: 'instrumental', quality: 'fast' } });
    const re = buildRemixRequest({ trackId: LOCAL, preset: 'rebalance', gains: { vocals: 3, drums: -3, bass: 0, other: 0 }, quality: 'high' });
    assert.equal(re.ok, true);
    assert.equal(re.body.gains.vocals, 3);
    assert.equal(re.body.quality, 'high');
    const intro = buildRemixRequest({ trackId: LOCAL, preset: 'extended-intro', introBars: 16, quality: 'fast' });
    assert.equal(intro.body.introBars, 16);
    assert.equal(buildRemixRequest({ trackId: '', preset: 'instrumental' }).ok, false);
    assert.equal(buildRemixRequest({ trackId: LOCAL, preset: 'nightcore' }).ok, false);
    assert.equal(buildRemixRequest({ trackId: LOCAL, preset: 'rebalance', gains: { vocals: -60, drums: -60, bass: -60, other: -60 } }).ok, false);
  });

  test('runtimeView: not installed, running setup, error, manual uv, cancelled, ready (GPU and CPU)', () => {
    assert.equal(runtimeView(null).button, 'hidden');
    const fresh = runtimeView({ installed: false, download: { bytes: 3.8e9, gpu: true }, setup: { state: 'idle' } });
    assert.equal(fresh.button, 'start');
    assert.match(fresh.notice, /3\.8 GB/);
    assert.match(fresh.notice, /graphics card/);
    const busy = runtimeView({ installed: false, download: { bytes: 9e8 }, setup: { state: 'running', stage: 'download-uv', percent: 12, completed: 5e6, total: 2e7, cancellable: true } });
    assert.equal(busy.busy, true);
    assert.equal(busy.button, 'hidden');
    assert.equal(busy.showCancel, true);
    assert.match(busy.stage, /5 MB of 20 MB/);
    const err = runtimeView({ installed: false, setup: { state: 'error', error: { code: 'torch', message: 'pip failed' } } });
    assert.equal(err.kind, 'error');
    assert.equal(err.button, 'continue');
    assert.match(err.result, /PyTorch could not be installed \(pip failed\)/);
    const manual = runtimeView({ installed: false, setup: { state: 'manual', manual: { url: 'https://docs.astral.sh/uv/' } } });
    assert.equal(manual.kind, 'manual');
    assert.match(manual.result, /docs\.astral\.sh/);
    assert.equal(runtimeView({ installed: false, setup: { state: 'cancelled' } }).button, 'continue');
    const gpu = runtimeView({ installed: true, device: 'cuda', speed: 42.4, setup: { state: 'done' } });
    assert.equal(gpu.kind, 'ok');
    assert.match(gpu.result, /graphics card, about 42× real time/);
    const cpu = runtimeView({ installed: true, device: 'cpu', setup: { state: 'done' } });
    assert.equal(cpu.cpu, true);
    assert.match(cpu.result, /processor/);
  });

  test('jobView / jobStatusText / anyActive', () => {
    const wait = jobView({ state: 'queued', waiting: 'set-running', spec: { preset: 'acapella' } });
    assert.equal(wait.showRunNow, true);
    assert.equal(wait.showCancel, true);
    assert.equal(wait.presetLabel, 'Acapella');
    assert.match(wait.status, /set stops/);
    const run = jobView({ state: 'running', stage: 'separate', percent: 40 });
    assert.equal(run.percent, 40);
    assert.match(run.status, /Separating/);
    assert.equal(jobView({ state: 'done' }).tone, 'ok');
    assert.equal(jobView({ state: 'done' }).percent, null);
    assert.match(jobStatusText({ state: 'done', existing: true }), /made earlier/);
    assert.match(jobStatusText({ state: 'error', error: { code: 'low-vram', message: 'x' } }), /graphics memory/);
    assert.match(jobStatusText({ state: 'error', error: { message: 'Set up the remix engine first' } }), /Set up the remix engine first/);
    assert.equal(anyActive([{ state: 'done' }, { state: 'queued' }]), true);
    assert.equal(anyActive([{ state: 'done' }]), false);
    assert.equal(anyActive(null), false);
  });

  test('Hungarian: the all-off Rebalance and unexpected job errors are plain translated text, never raw English', () => {
    setLanguage('hu', { doc: null });
    const off = buildRemixRequest({ trackId: LOCAL, preset: 'rebalance', gains: { vocals: -60, drums: -60, bass: -60, other: -60 } });
    assert.equal(off.ok, false);
    assert.equal(off.error, hu['msg.srv.remixAllOff']);
    for (const code of ['internal', 'bad-request', 'setting-up', undefined]) {
      const text = jobStatusText({ state: 'error', error: { code, message: 'The separated stems are incomplete' } });
      assert.doesNotMatch(text, /separated|stems/, String(code));
      assert.ok(text.includes(hu['remix.err.internal']), String(code));
    }
    assert.ok(jobStatusText({ state: 'error', error: { code: 'model', message: 'Could not download the separation model: x' } }).includes(hu['remix.err.model']));
    assert.ok(jobStatusText({ state: 'error', error: { code: 'too-long', message: 'x' } }).includes(hu['remix.err.too-long']));
    // A known server message without a code is still shown (translated).
    assert.ok(jobStatusText({ state: 'error', error: { message: 'Set up the remix engine first' } }).includes(hu['msg.srv.remixEngineMissing']));
  });

  test('serverError takes the server text out of the API error and shows it in the UI language', () => {
    setLanguage('hu', { doc: null });
    const err = new Error('POST /api/remix failed: HTTP 400 (Remix Studio works only with your own music files)');
    assert.equal(serverError(err), 'A Remix Stúdió csak a saját zenefájljaiddal működik');
    assert.equal(serverError(new Error('Tracks longer than 20 minutes can\'t be remixed yet')), '20 percnél hosszabb számokból egyelőre nem készíthető remix');
  });

  test('vocal remix helpers: style choices per tempo, tempo hint, request, labels', () => {
    assert.deepEqual(REMIX_MODES, ['edit', 'vocal']);
    const at124 = styleChoices({ id: LOCAL, bpm: 124 });
    assert.equal(at124.length, 9);
    assert.deepEqual(at124.filter((c) => c.disabled).map((c) => c.id), ['drum-and-bass', 'hip-hop']);
    assert.equal(at124.find((c) => c.id === 'house').label, 'House');
    assert.equal(at124.find((c) => c.id === 'techno').label, 'Techno – 125 BPM');
    assert.equal(at124.find((c) => c.id === 'rnb').label, 'R&B – half time');
    assert.match(at124.find((c) => c.id === 'hip-hop').label, /doesn’t fit/);
    assert.ok(styleChoices({ id: LOCAL, bpm: null }).every((c) => !c.disabled), 'unknown tempo: the server decides');
    assert.equal(tempoHint({ bpm: 124 }, 'house'), 'The remix plays at 124 BPM, like the track.');
    assert.match(tempoHint({ bpm: 116 }, 'tech-house'), /122 BPM \(the track: 116 BPM\)/);
    assert.match(tempoHint({ bpm: 124 }, 'drum-and-bass'), /pick another style/);
    assert.equal(tempoHint({}, 'house'), '');
    const req = buildVocalRemixRequest({ trackId: LOCAL, style: 'techno', intensity: 0.8, vocalLevel: 2, beatIntensity: 0.6, effects: 0.4, energy: 0.9, length: 'extended', drums: 'enhance', quality: 'high', bypass: { reverb: false, limiter: true } });
    assert.equal(req.ok, true, req.error);
    assert.deepEqual(req.body, {
      trackId: LOCAL, kind: 'vocal-remix', style: 'techno', quality: 'high', intensity: 0.8, beatIntensity: 0.6, effects: 0.4, energy: 0.9,
      vocalLevel: 2, length: 'extended', drums: 'enhance', seed: 1, mix: { reverb: { on: false } },
    });
    assert.equal(buildVocalRemixRequest({ trackId: '', style: 'house' }).ok, false);
    assert.equal(buildVocalRemixRequest({ trackId: LOCAL, style: 'polka' }).ok, false);
    assert.equal(percentLabel(0.65), '65%');
    assert.equal(remixLabel({ kind: 'vocal-remix', bpm: 124, settings: { kind: 'vocal-remix', style: 'deep-house' } }), 'Deep house – 124 BPM');
    assert.equal(remixLabel({ kind: 'stem-edit', settings: { preset: 'acapella' } }), 'Acapella');
    const run = jobView({ state: 'running', kind: 'vocal-remix', stage: 'arrange', spec: { kind: 'vocal-remix', style: 'techno' } });
    assert.match(run.status, /Arranging/);
    assert.equal(run.presetLabel, 'Techno');
    assert.match(jobStatusText({ state: 'running', kind: 'vocal-remix', stage: 'analyse' }), /new beat grid/);
    assert.match(jobStatusText({ state: 'error', error: { code: 'style-tempo', message: 'x' } }), /does not fit/);
    for (const id of STYLE_IDS) for (const d of [en, hu]) assert.ok(d[`remix.style.${id}`], id);
    for (const b of MIX_BLOCKS) for (const d of [en, hu]) assert.ok(d[`remix.block.${b}`], b);
  });

  test('Hungarian: vocal remix refusals from the server are translated', () => {
    setLanguage('hu', { doc: null });
    assert.equal(serverError(new Error('POST /api/remix failed: HTTP 409 (This style does not fit the track’s tempo: pick another style)')), hu['msg.srv.remixStyleTempo']);
    assert.equal(serverError(new Error('HTTP 409 (No vocals were found in this track: a vocal remix needs a track with vocals)')), hu['msg.srv.remixNoVocals']);
    assert.equal(tempoHint({ bpm: 124 }, 'house'), 'A remix 124 BPM-es lesz, mint a szám.');
    assert.equal(styleChoices({ bpm: 124 }).find((c) => c.id === 'rnb').label, 'R&B – fél tempó');
  });

  test('every setup stage, setup error and job error has EN and HU text', () => {
    for (const s of SETUP_STAGES) for (const d of [en, hu]) assert.ok(d[`remix.setup.stage.${s}`], s);
    for (const e of SETUP_ERRORS) for (const d of [en, hu]) assert.ok(d[`remix.setup.err.${e}`], e);
    for (const e of JOB_ERRORS) for (const d of [en, hu]) assert.ok(d[`remix.err.${e}`], e);
  });
});

describe('Remix Studio view (fake DOM, fake services)', () => {
  let saved;
  beforeEach(() => {
    saved = { document: globalThis.document, Node: globalThis.Node };
    const doc = createFakeDocument();
    const make = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
      const el = make(tag);
      if (el.style && typeof el.style.setProperty !== 'function') el.style.setProperty = (k, v) => { el.style[k] = v; };
      if (typeof el.toggleAttribute !== 'function') {
        el.toggleAttribute = (name, on) => { if (on) el.setAttribute(name, ''); else el.removeAttribute(name); return on; };
      }
      return el;
    };
    globalThis.document = doc;
    globalThis.Node = FakeElement;
  });
  afterEach(() => {
    setLanguage('en', { doc: null });
    globalThis.document = saved.document;
    globalThis.Node = saved.Node;
  });

  function fakeServices() {
    const calls = [];
    const world = {
      runtime: { installed: true, device: 'cuda', speed: 30, download: { bytes: 3.8e9, gpu: true }, setup: { state: 'done' } },
      jobs: [],
      assets: [],
    };
    const services = {
      runtime: async () => ({ runtime: world.runtime }),
      setup: async () => { calls.push(['setup']); return { setup: { state: 'running', stage: 'check', percent: 0 } }; },
      cancelSetup: async () => { calls.push(['cancelSetup']); return {}; },
      jobs: async () => ({ jobs: world.jobs }),
      assets: async () => ({ assets: world.assets }),
      create: async (body) => {
        calls.push(['create', body]);
        const job = { id: 'job-000000000001', state: 'queued', title: 'Abba – First (Instrumental)', spec: { preset: body.preset } };
        world.jobs = [job];
        return { job };
      },
      cancelJob: async (id) => { calls.push(['cancelJob', id]); return {}; },
      runNow: async (id) => { calls.push(['runNow', id]); return {}; },
      deleteAsset: async (id) => { calls.push(['deleteAsset', id]); world.assets = []; return { ok: true }; },
      library: async () => ({ tracks: [{ id: LOCAL, provider: 'local', artist: 'Abba', title: 'First', bpm: 120 }, { id: 'yt-dQw4w9WgXcQ', provider: 'youtube' }] }),
      trackUrl: (id) => `/api/track/${id}?token=t`,
      addToSet: async (id) => { calls.push(['addToSet', id]); return { ok: true, result: { queued: 1 } }; },
      onReady: async () => { calls.push(['onReady']); },
    };
    return { calls, world, services };
  }
  const controller = (running = false) => ({ getState: () => ({ running }), dispatch: async () => ({ ok: true }) });
  const find = (el, pred) => {
    if (pred(el)) return el;
    for (const c of el.children || []) { const f = find(c, pred); if (f) return f; }
    return null;
  };
  const findAll = (el, pred, out = []) => {
    if (pred(el)) out.push(el);
    for (const c of el.children || []) findAll(c, pred, out);
    return out;
  };
  const button = (el, text) => find(el, (n) => n.tagName?.toLowerCase() === 'button' && n.textContent === text);

  test('attach: sources from the library, Create posts the request, a finished job reloads the library once', async () => {
    const { createRemixView } = await import('../web/ui/remixView.js');
    const { calls, world, services } = fakeServices();
    const view = createRemixView({ controller: controller(), services, pollMs: 60_000 });
    try {
      await view.attach();
      const text = view.el.textContent;
      assert.match(text, /Remix Studio/);
      assert.match(text, /graphics card, about 30× real time/);
      assert.match(text, /personal use only/);
      const options = findAll(view.el, (n) => n.tagName?.toLowerCase() === 'option' && n.getAttribute('value') === LOCAL);
      assert.equal(options.length, 1, 'only the local track is a source');
      const create = find(view.el, (n) => n.className?.includes?.('remix-create'));
      assert.ok(create);
      create.dispatchEvent(new Event('click'));
      await new Promise((r) => setTimeout(r, 10));
      const made = calls.find((c) => c[0] === 'create');
      assert.ok(made, 'create was called');
      assert.equal(made[1].trackId, LOCAL);
      assert.equal(made[1].preset, 'instrumental');
      assert.equal(view.jobs.length, 1);
      // The job finishes: the next poll tells the app to reload the library (once).
      world.jobs = [{ ...world.jobs[0], state: 'done', assetId: RX }];
      world.assets = [{ id: RX, title: 'Abba – First (Instrumental)', settings: { preset: 'instrumental' }, status: 'ready' }];
      await view.attach();
      await view.attach();
      assert.equal(calls.filter((c) => c[0] === 'onReady').length, 1);
      assert.match(view.el.textContent, /Abba – First \(Instrumental\)/);
    } finally {
      view.stop();
    }
  });

  test('a done job seen on the first poll does not reload the library; not installed: Create is off', async () => {
    const { createRemixView } = await import('../web/ui/remixView.js');
    const { calls, world, services } = fakeServices();
    world.runtime = { installed: false, download: { bytes: 9e8, gpu: false }, setup: { state: 'idle' } };
    world.jobs = [{ id: 'job-000000000002', state: 'done', title: 'Old' }];
    const view = createRemixView({ controller: controller(), services, pollMs: 60_000 });
    try {
      await view.attach();
      assert.equal(calls.filter((c) => c[0] === 'onReady').length, 0);
      const create = find(view.el, (n) => n.className?.includes?.('remix-create'));
      assert.equal(create.disabled, true);
      assert.match(view.el.textContent, /Set up the remix engine first/);
      assert.match(view.el.textContent, /900 MB \(processor only\)/);
    } finally {
      view.stop();
    }
  });

  test('Add to set works only while a set runs; preview is off then', async () => {
    const { createRemixView } = await import('../web/ui/remixView.js');
    const { calls, world, services } = fakeServices();
    world.assets = [{ id: RX, title: 'Song (Acapella)', settings: { preset: 'acapella' }, status: 'ready' }];
    const view = createRemixView({ controller: controller(false), services, pollMs: 60_000 });
    try {
      await view.attach();
      assert.equal(button(view.el, 'Add to set').disabled, true);
      view.update({ running: true });
      const add = button(view.el, 'Add to set');
      assert.equal(add.disabled, false);
      assert.equal(button(view.el, 'Listen').disabled, true);
      add.dispatchEvent(new Event('click'));
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(calls.find((c) => c[0] === 'addToSet'), ['addToSet', RX]);
    } finally {
      view.stop();
    }
  });

  test('polls patch the rows in place: a focused button survives; only state changes are announced', async () => {
    const { createRemixView } = await import('../web/ui/remixView.js');
    const { world, services } = fakeServices();
    world.jobs = [{ id: 'job-000000000004', state: 'running', stage: 'separate', percent: 10, title: 'Song A', spec: { preset: 'acapella' } }];
    world.assets = [{ id: RX, title: 'Song (Acapella)', settings: { preset: 'acapella' }, status: 'ready' }];
    const view = createRemixView({ controller: controller(), services, pollMs: 60_000 });
    try {
      await view.attach();
      const cancel = button(view.el, 'Cancel');
      const listen = button(view.el, 'Listen');
      assert.ok(cancel && listen);
      const jobList = find(view.el, (n) => n.className?.includes?.('remix-jobs'));
      assert.equal(jobList.getAttribute('aria-live'), null, 'the rebuilt-every-second list is not a live region');
      world.jobs = [{ ...world.jobs[0], percent: 55 }, { id: 'job-000000000005', state: 'queued', title: 'Song B', spec: { preset: 'instrumental' } }];
      await view.attach();
      assert.equal(button(view.el, 'Cancel'), cancel, 'the same element: keyboard focus stays on it');
      assert.equal(button(view.el, 'Listen'), listen);
      assert.equal(jobList.children.length, 2);
      assert.equal(jobList.children[0].textContent.includes('Song A'), true, 'order kept (server order)');
      const bar = find(jobList.children[0], (n) => n.className?.includes?.('progress-fill'));
      assert.equal(bar.style.transform, 'scaleX(0.55)');
      const live = find(view.el, (n) => n.getAttribute?.('aria-live') === 'polite' && n.className?.includes?.('visually-hidden'));
      assert.equal(live.textContent, '');
      world.jobs = [{ ...world.jobs[0], state: 'done', percent: 100 }, world.jobs[1]];
      await view.attach();
      assert.match(live.textContent, /Song A: Ready/);
      assert.equal(cancel.hidden, true, 'a finished job has no Cancel');
    } finally {
      view.stop();
    }
  });

  test('Delete asks first, and is off while a set plays (the set may be playing that remix)', async () => {
    const { createRemixView } = await import('../web/ui/remixView.js');
    const { calls, world, services } = fakeServices();
    world.assets = [{ id: RX, title: 'Song (Acapella)', settings: { preset: 'acapella' }, status: 'ready' }];
    const savedConfirm = globalThis.confirm;
    const asked = [];
    let answer = false;
    globalThis.confirm = (q) => { asked.push(q); return answer; };
    const view = createRemixView({ controller: controller(true), services, pollMs: 60_000 });
    try {
      await view.attach();
      const del = button(view.el, 'Delete');
      assert.equal(del.disabled, true);
      assert.match(del.getAttribute('title'), /after the set/);
      view.update({ running: false });
      assert.equal(del.disabled, false);
      del.dispatchEvent(new Event('click'));
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(asked.length, 1);
      assert.match(asked[0], /Song \(Acapella\)/);
      assert.equal(calls.filter((c) => c[0] === 'deleteAsset').length, 0, 'declined: nothing deleted');
      answer = true;
      del.dispatchEvent(new Event('click'));
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(calls.find((c) => c[0] === 'deleteAsset'), ['deleteAsset', RX]);
    } finally {
      globalThis.confirm = savedConfirm;
      view.stop();
    }
  });

  test('vocal remix mode: style picker fitted to the track, sliders, Advanced bypass switches; Create posts a vocal-remix request', async () => {
    const { createRemixView } = await import('../web/ui/remixView.js');
    const { calls, world, services } = fakeServices();
    services.library = async () => ({ tracks: [{ id: LOCAL, provider: 'local', artist: 'Abba', title: 'First', bpm: 124, analyzed: true }] });
    const view = createRemixView({ controller: controller(), services, pollMs: 60_000 });
    try {
      await view.attach();
      const vocalBox = find(view.el, (n) => n.className?.includes?.('remix-vocal'));
      assert.equal(vocalBox.hidden, true, 'stem edits first');
      button(view.el, 'Vocal remix').dispatchEvent(new Event('click'));
      assert.equal(vocalBox.hidden, false);
      assert.equal(find(view.el, (n) => n.className?.includes?.('remix-edit')).hidden, true);
      const styleSelect = find(view.el, (n) => n.id === 'remix-style');
      const opts = styleSelect.children;
      assert.equal(opts.length, 9);
      assert.equal(opts.find((o) => o.getAttribute('value') === 'hip-hop').disabled, true, 'does not fit 124 BPM');
      assert.match(view.el.textContent, /The remix plays at 124 BPM/);
      // sliders and an Advanced switch
      const intensity = find(view.el, (n) => n.id === 'remix-intensity');
      intensity.value = '0.9';
      intensity.dispatchEvent(new Event('input'));
      const level = find(view.el, (n) => n.id === 'remix-vocal-level');
      level.value = '3';
      level.dispatchEvent(new Event('input'));
      assert.match(view.el.textContent, /\+3 dB/);
      const switches = findAll(view.el, (n) => n.className?.includes?.('switch') && n.tagName?.toLowerCase() === 'input');
      assert.equal(switches.length, MIX_BLOCKS.length);
      switches[MIX_BLOCKS.indexOf('delay')].checked = false;
      switches[MIX_BLOCKS.indexOf('delay')].dispatchEvent(new Event('change'));
      button(view.el, 'Extended').dispatchEvent(new Event('click'));
      styleSelect.value = 'techno';
      styleSelect.dispatchEvent(new Event('change'));
      assert.match(view.el.textContent, /125 BPM \(the track: 124 BPM\)/);
      world.jobs = [];
      const create = find(view.el, (n) => n.className?.includes?.('remix-create'));
      assert.equal(create.disabled, false);
      create.dispatchEvent(new Event('click'));
      await new Promise((r) => setTimeout(r, 10));
      const made = calls.find((c) => c[0] === 'create');
      assert.ok(made);
      assert.deepEqual(made[1], {
        trackId: LOCAL, kind: 'vocal-remix', style: 'techno', quality: 'fast', intensity: 0.9, beatIntensity: 0.7, effects: 0.5,
        energy: 0.6, vocalLevel: 3, length: 'extended', drums: 'auto', seed: 1, mix: { delay: { on: false } },
      });
    } finally {
      view.stop();
    }
  });

  test('vocal remix mode: an unanalysed track cannot be remixed yet (hint, Create off); vocal remix rows show style and tempo', async () => {
    const { createRemixView } = await import('../web/ui/remixView.js');
    const { world, services } = fakeServices();
    services.library = async () => ({ tracks: [{ id: LOCAL, provider: 'local', artist: 'Abba', title: 'First' }] });
    world.assets = [{ id: RX, kind: 'vocal-remix', bpm: 126, title: 'First (Tech house Remix)', settings: { kind: 'vocal-remix', style: 'tech-house' }, status: 'ready' }];
    world.jobs = [{ id: 'job-000000000009', kind: 'vocal-remix', state: 'running', stage: 'arrange', percent: 60, title: 'First (Tech house Remix)', spec: { kind: 'vocal-remix', style: 'tech-house' } }];
    const view = createRemixView({ controller: controller(), services, pollMs: 60_000 });
    try {
      await view.attach();
      button(view.el, 'Vocal remix').dispatchEvent(new Event('click'));
      assert.equal(find(view.el, (n) => n.className?.includes?.('remix-create')).disabled, true);
      assert.match(view.el.textContent, /A vocal remix needs the track’s beat grid/);
      assert.match(view.el.textContent, /Tech house – 126 BPM/);
      assert.match(view.el.textContent, /Arranging the remix/);
    } finally {
      view.stop();
    }
  });

  test('in Hungarian the page has no English UI words left', async () => {
    setLanguage('hu', { doc: null });
    const { createRemixView } = await import('../web/ui/remixView.js');
    const { world, services } = fakeServices();
    world.assets = [{ id: RX, title: 'Song (Acapella)', settings: { preset: 'acapella' }, status: 'ready' }];
    world.jobs = [{ id: 'job-000000000003', state: 'running', stage: 'render', percent: 50, title: 'Song', spec: { preset: 'acapella' } }];
    const view = createRemixView({ controller: controller(), services, pollMs: 60_000 });
    try {
      await view.attach();
      const text = view.el.textContent;
      for (const s of ['Remix Stúdió', 'Remixmotor', 'Új remix', 'Remix készítése', 'A remixeid', 'Az új változat keverése', 'Hozzáadás a szetthez', 'Csak saját használatra',
        'Vokálos remix', 'Stílus', 'A remix erőssége', 'Haladó', 'Eredeti dobok', 'Keverési lánc', 'Csúcslimiter (−1 dBTP)']) {
        assert.ok(text.includes(s), s);
      }
      assert.doesNotMatch(text, /\b(Settings|Choose|Source|Library|Create remix|Add to set|Delete|Cancel|Listen|Your remixes|Quality)\b/);
    } finally {
      view.stop();
    }
  });
});
