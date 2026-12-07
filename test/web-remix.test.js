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
  SETUP_ERRORS, SETUP_STAGES, STYLE_IDS, AUTO_LEVELS, MASHUP_REASONS, ARRANGEMENT_SECTIONS, arrangementBlocks, assetDetails,
  autoLevelOf, autoRows, buildMashupRequest, engineDeviceLine, engineDeviceName, mashupView, originalOf, reasonText, semitoneLabel, tempoChangeLabel,
  jobStages, sourceFacts,
} from '../web/remixStudio.js';
import { MASHUP_ERRORS, MASHUP_REFUSALS } from '../src/remix/mashupPlan.js';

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
    assert.match(cpu.result, /Processor/);
  });

  test('jobStages: the job’s own plan and stage, never estimated; sourceFacts: tempo and beat grid of the chosen track', () => {
    const st = (job) => jobStages(job).map((x) => `${x.id}:${x.state}`).join(' ');
    assert.equal(st({ state: 'running', stage: 'render', plan: ['separate', 'arrange', 'render', 'analyse', 'register'] }),
      'separate:done arrange:done render:current analyse:todo register:todo');
    assert.equal(st({ state: 'queued', spec: { preset: 'acapella' } }), 'separate:todo render:todo analyse:todo register:todo', 'stem edits have no arrange step');
    assert.equal(st({ state: 'queued', kind: 'mashup' }).split(' ').length, 5);
    assert.equal(st({ state: 'error', stage: 'arrange', kind: 'vocal-remix' }), 'separate:done arrange:error render:todo analyse:todo register:todo');
    assert.equal(st({ state: 'cancelled', stage: 'separate' }), 'separate:stopped render:todo analyse:todo register:todo');
    assert.ok(jobStages({ state: 'done', existing: true }).every((x) => x.state === 'done'));
    assert.equal(jobStages({ state: 'running', stage: 'render' })[1].label, 'Render');
    assert.deepEqual(sourceFacts(null), []);
    assert.deepEqual(sourceFacts({ bpm: 124, analysed: true }).map((f) => f.text), ['124 BPM', 'Beat grid ready']);
    assert.deepEqual(sourceFacts({ bpm: null, analysed: false }).map((f) => [f.text, f.tone]), [['Not analysed yet', 'wait']]);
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
    assert.deepEqual(REMIX_MODES, ['edit', 'vocal', 'mashup', 'auto']);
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

  test('mashup helpers: meter, key shift, tempo change, reasons, request', () => {
    const c = { score: 0.734, rate: 1.04, semitones: -1, targetBpm: 126, reasons: [{ code: 'key-shift', text: 'x' }, { code: 'energy-far', text: 'y' }] };
    const v = mashupView(c);
    assert.equal(v.ok, true);
    assert.equal(v.percent, 73);
    assert.equal(v.meterLabel, 'Fit 73%');
    assert.equal(v.key, 'Key: −1 semitone');
    assert.equal(v.tempo, 'Tempo: +4 % → 126 BPM');
    assert.deepEqual(v.reasons.map((r) => [r.text, r.tone]), [['Keys match after a pitch shift', 'good'], ['Energy levels differ a lot', 'bad']]);
    const refused = mashupView({ ok: false, score: 0, refuse: 'key-clash', reasons: [{ code: 'key-clash' }] });
    assert.equal(refused.ok, false);
    assert.equal(refused.percent, 0);
    assert.match(refused.refuse, /Keys clash/);
    assert.equal(semitoneLabel(0), 'Key: no change');
    assert.equal(semitoneLabel(2), 'Key: +2 semitones');
    assert.equal(tempoChangeLabel(1, 124), 'Tempo: no change (124 BPM)');
    assert.equal(reasonText({ code: 'weird', text: 'Something new' }), 'Something new');
    assert.deepEqual(buildMashupRequest({ vocalTrackId: LOCAL, instTrackId: LOCAL2, quality: 'high', vocalLevel: 3, effects: 0.4 }),
      { ok: true, body: { kind: 'mashup', vocalTrackId: LOCAL, instTrackId: LOCAL2, quality: 'high', vocalLevel: 3, effects: 0.4 } });
    assert.equal(buildMashupRequest({ vocalTrackId: LOCAL, instTrackId: LOCAL2, vocalLevel: -40 }).body.vocalLevel, -12);
    assert.equal(buildMashupRequest({ vocalTrackId: LOCAL, instTrackId: '' }).ok, false);
    assert.equal(buildMashupRequest({ vocalTrackId: LOCAL, instTrackId: LOCAL }).ok, false);
    assert.equal(remixLabel({ kind: 'mashup' }), 'Mashup');
  });

  test('automatic mode, asset manager, arrangement strip and engine device helpers', () => {
    assert.deepEqual(AUTO_LEVELS, ['off', 'suggest', 'auto']);
    assert.equal(autoLevelOf({ auto: 'auto' }), 'auto');
    assert.equal(autoLevelOf({ settings: { auto: 'off' } }), 'off');
    assert.equal(autoLevelOf({}), 'suggest');
    assert.equal(autoLevelOf({ auto: 'always' }), 'suggest');
    const rows = autoRows({ pending: [{ trackId: LOCAL, action: 'mashup', status: 'running', percent: 42.4 }, { trackId: LOCAL2, action: 'vocal-remix', status: 'queued' }, null], ready: [RX] },
      (id) => ({ [LOCAL]: 'Abba – First', [LOCAL2]: 'Zed – Last', [RX]: 'First (House remix)' })[id]);
    assert.deepEqual(rows.map((r) => [r.title, r.status, r.ready]), [
      ['Abba – First · Mashup', 'Being made… 42%', false], ['Zed – Last · Vocal remix', 'Waiting…', false], ['First (House remix)', 'Ready', true]]);
    assert.deepEqual(autoRows({ pending: [], ready: [RX, 'rx-old'], prepared: [RX] }).map((r) => r.id), [`r:${RX}`], 'only what this set prepared');
    const sug = autoRows({ pending: [], prepared: [], suggestions: [{ trackId: LOCAL, title: 'Song', action: 'vocal-remix', reasons: [] }] });
    assert.equal(sug.length, 1);
    assert.equal(sug[0].ready, false);
    assert.match(sug[0].title, /^Song · /);
    assert.equal(sug[0].status, en['remix.auto.suggested']);
    assert.deepEqual(autoRows(undefined), []);
    const d = assetDetails({ kind: 'mashup', duration: 245.3, bytes: 25e6, sources: [{ trackId: LOCAL, role: 'vocals' }, { trackId: LOCAL2, role: 'instrumental', title: 'Zed – Last' }] },
      (id) => (id === LOCAL ? 'Abba – First' : ''));
    assert.equal(d.line, 'Mashup · vocals: Abba – First + music: Zed – Last · 4:05 · 25 MB');
    assert.equal(assetDetails({ kind: 'stem-edit' }).line, 'Stem edit');
    const blocks = arrangementBlocks([{ section: 'intro', startBar: 0, bars: 16 }, { section: 'drop', startBar: 16, bars: 48 }, { section: 'bogus', startBar: 64, bars: 8 }]);
    assert.deepEqual(blocks, [{ section: 'intro', left: 0, width: 25 }, { section: 'drop', left: 25, width: 75 }]);
    assert.deepEqual(arrangementBlocks(null), []);
    assert.equal(engineDeviceLine({ installed: true, device: 'cuda', gpu: 'NVIDIA GeForce RTX 5070 Ti', speed: 42.4 }), 'Runs on: NVIDIA GeForce RTX 5070 Ti · about 42× real time');
    assert.equal(engineDeviceLine({ installed: true, device: 'cpu', speed: null }), 'Runs on: Processor');
    // Without a working NVIDIA card: the device the setup measured fastest, and what it measured.
    const accel = { igpu: { ok: true, present: true, name: 'Intel Arc 140T GPU (16GB)', speed: 14.9 }, npu: { ok: true, present: true, name: 'Intel AI Boost', speed: 3.44, slower: false } };
    assert.equal(engineDeviceLine({ installed: true, device: 'igpu', gpu: 'Intel Arc 140T GPU (16GB)', speed: 14.9, cpuSpeed: 2.64, accel }),
      'Runs on: Intel Arc graphics · about 15× real time · measured: Intel Arc graphics 15×, NPU 3.4×, Processor 2.6×');
    assert.equal(engineDeviceLine({ installed: true, device: 'npu', speed: 3.4, cpuSpeed: 2.6, accel: { igpu: { ok: false, present: true, name: 'Intel Iris Xe Graphics' }, npu: accel.npu } }),
      'Runs on: NPU · about 3.4× real time · measured: Intel Iris graphics did not work, NPU 3.4×, Processor 2.6×');
    assert.equal(engineDeviceName({ device: 'mps' }), 'Apple graphics');
    assert.equal(engineDeviceName({ device: 'cuda' }), 'NVIDIA graphics card');
    setLanguage('hu', { doc: null });
    try {
      assert.equal(engineDeviceName({ device: 'igpu', gpu: 'Intel Arc 140T GPU' }), 'Intel Arc grafika');
      assert.equal(engineDeviceName({ device: 'cpu' }), 'Processzor');
      assert.equal(engineDeviceName({ device: 'npu' }), 'NPU');
    } finally { setLanguage('en', { doc: null }); }
    assert.equal(engineDeviceLine({ installed: false }), '');
    assert.equal(originalOf({ sources: [{ trackId: LOCAL2, role: 'instrumental' }, { trackId: LOCAL, role: 'vocals' }] }), LOCAL);
    assert.equal(originalOf({}), null);
  });

  test('every mashup reason, auto level and arrangement section has EN and HU text; Hungarian reasons and refusals', () => {
    for (const code of MASHUP_REASONS) for (const d of [en, hu]) assert.ok(d[`msg.mashup.${code}`], code);
    for (const l of AUTO_LEVELS) for (const d of [en, hu]) for (const k of [`remix.auto.level.${l}`, `remix.auto.hint.${l}`]) assert.ok(d[k], k);
    for (const sec of ARRANGEMENT_SECTIONS) for (const d of [en, hu]) assert.ok(d[`remix.section.${sec}`], sec);
    for (const m of REMIX_MODES) for (const d of [en, hu]) assert.ok(d[`remix.mode.${m}`] && d[`remix.modeHint.${m}`], m);
    const keys = (d) => Object.keys(d).filter((k) => k.startsWith('remix.') || k.startsWith('msg.mashup.')).sort();
    assert.deepEqual(keys(hu), keys(en), 'EN and HU Remix Studio keys in parity');
    setLanguage('hu', { doc: null });
    assert.equal(reasonText({ code: 'key-clash', text: 'Keys clash even after a pitch shift of up to 2 semitones' }), hu['msg.mashup.key-clash']);
    assert.equal(semitoneLabel(-2), 'Hangnem: −2 félhang');
    // a 409 refusal with the scorer's English text is shown in Hungarian
    assert.equal(serverError(new Error('POST /api/remix failed: HTTP 409 (Tempos too far apart (more than 12 % stretch))')), hu['msg.mashup.tempo-too-far']);
    assert.equal(serverError(new Error('POST /api/remix failed: HTTP 409 (' + MASHUP_ERRORS['key-clash'] + ')')), hu['msg.mashup.key-clash']);
    // a mashup job that fails in the arrange stage with a scorer code is told in plain words, in both languages
    for (const code of MASHUP_REFUSALS) {
      assert.equal(MASHUP_ERRORS[code], en[`msg.mashup.${code}`], code);
      const want = JOB_ERRORS.includes(code) ? hu[`remix.err.${code}`] : hu[`msg.mashup.${code}`];
      assert.ok(jobView({ state: 'error', kind: 'mashup', error: { code, message: MASHUP_ERRORS[code] } }).status.includes(want), code);
    }
  });

  test('arrangementBlocks also draws a mashup arrangement (seconds and roles)', () => {
    const b = arrangementBlocks([{ start: 0, end: 10, role: 'intro', section: 'intro', phrases: 1 }, { start: 10, end: 30, role: 'vocal', section: 'verse', phrases: 2 },
      { start: 30, end: 40, role: 'instrumental', section: 'chorus', phrases: 1 }]);
    assert.deepEqual(b, [{ section: 'intro', left: 0, width: 25 }, { section: 'main', left: 25, width: 50 }, { section: 'breakdown', left: 75, width: 25 }]);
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
      // Ready: one device line (no second "ready … × real time" line) and a Ready badge.
      assert.match(text, /Runs on: NVIDIA graphics card · about 30× real time/);
      assert.doesNotMatch(text, /Remix engine ready/);
      assert.match(text, /personal use only/);
      const sourceSelect = find(view.el, (n) => n.getAttribute?.('id') === 'remix-source');
      const options = findAll(sourceSelect, (n) => n.tagName?.toLowerCase() === 'option' && n.getAttribute('value') === LOCAL);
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
  function mashupServices() {
    const ctx = fakeServices();
    const { calls, world, services } = ctx;
    services.library = async () => ({ tracks: [
      { id: LOCAL, provider: 'local', artist: 'Abba', title: 'First', bpm: 124, analyzed: true },
      { id: LOCAL2, provider: 'local', artist: 'Zed', title: 'Last', bpm: 126, analyzed: true },
      { id: 'dddddddddddddddd', provider: 'local', artist: 'New', title: 'Not analysed yet' },
    ] });
    world.score = { ok: true, score: 0.81, rate: 1.016, semitones: 1, targetBpm: 126, reasons: [{ code: 'key-shift', text: 'Keys match after a pitch shift' }, { code: 'vocals-ok', text: 'Plenty of vocals' }] };
    world.settings = { auto: 'suggest' };
    services.mashupCandidates = async (q) => {
      calls.push(['candidates', q]);
      return { candidates: [{
        vocal: { id: LOCAL, title: 'First', artist: 'Abba', bpm: 124, key: '8A' }, inst: { id: LOCAL2, title: 'Last', artist: 'Zed', bpm: 126, key: '9A' },
        score: 0.81, rate: 1.016, semitones: 1, targetBpm: 126, reasons: [{ code: 'tempo-close', text: 'Tempos match closely' }, { code: 'genre-far', text: 'Genres are far apart' }],
      }] };
    };
    services.mashupScore = async (v, i) => { calls.push(['score', v, i]); return world.score; };
    services.createMashup = async (body) => {
      calls.push(['createMashup', body]);
      const job = { id: 'job-000000000009', state: 'queued', title: 'Abba – First × Zed – Last', kind: 'mashup', spec: { kind: 'mashup' } };
      world.jobs = [job];
      return { job };
    };
    services.getSettings = async () => { calls.push(['getSettings']); return { ...world.settings }; };
    services.saveSettings = async (patch) => { calls.push(['saveSettings', patch]); Object.assign(world.settings, patch); return { ...world.settings }; };
    return ctx;
  }
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const byClass = (el, cls) => find(el, (n) => n.className?.split?.(/\s+/).includes(cls));

  for (const lang of ['en', 'hu']) {
    test(`every mode renders in ${lang}: Edit, Vocal remix, Mashup, Automatic (only its own box shown)`, async () => {
      setLanguage(lang, { doc: null });
      const d = lang === 'hu' ? hu : en;
      const { createRemixView } = await import('../web/ui/remixView.js');
      const { services } = mashupServices();
      const view = createRemixView({ controller: controller(), services, pollMs: 60_000 });
      try {
        await view.attach();
        const boxes = { edit: 'remix-edit', vocal: 'remix-vocal', mashup: 'remix-mashup', auto: 'remix-auto' };
        for (const mode of REMIX_MODES) {
          button(view.el, d[`remix.mode.${mode}`]).dispatchEvent(new Event('click'));
          await tick();
          assert.equal(view.mode, mode);
          for (const [m, cls] of Object.entries(boxes)) assert.equal(byClass(view.el, cls).hidden, m !== mode, `${mode}: ${cls}`);
          assert.ok(view.el.textContent.includes(d[`remix.modeHint.${mode}`]), `${mode} hint`);
          assert.equal(byClass(view.el, 'remix-create').hidden, mode === 'auto');
        }
        if (lang === 'hu') {
          for (const k of ['remix.mashup.suggest', 'remix.mashup.vocal', 'remix.mashup.inst', 'remix.auto.level.suggest', 'remix.auto.list']) assert.ok(view.el.textContent.includes(hu[k]), k);
          assert.doesNotMatch(view.el.textContent, /\b(Suggest pairs|Vocals from|Music from|Automatic remixes|Prepared for the set)\b/);
        }
      } finally {
        view.stop();
      }
    });
  }

  test('mashup: pickers list analysed own tracks; Suggest lists ranked pairs with meter, key, tempo and reasons; Choose scores the pair live; Create posts a mashup', async () => {
    const { createRemixView } = await import('../web/ui/remixView.js');
    const { calls, services } = mashupServices();
    const view = createRemixView({ controller: controller(), services, pollMs: 60_000 });
    try {
      await view.attach();
      button(view.el, 'Mashup').dispatchEvent(new Event('click'));
      const vocalSel = find(view.el, (n) => n.id === 'remix-mashup-vocal');
      assert.deepEqual(vocalSel.children.map((o) => o.getAttribute('value')), ['', LOCAL, LOCAL2], 'any + analysed tracks only');
      assert.equal(byClass(view.el, 'remix-create').disabled, true, 'no pair yet');
      button(view.el, 'Suggest pairs').dispatchEvent(new Event('click'));
      await tick();
      assert.deepEqual(calls.find((c) => c[0] === 'candidates')[1], { vocal: undefined, inst: undefined, limit: 8 });
      const pair = byClass(view.el, 'remix-pair');
      assert.ok(pair);
      assert.match(pair.textContent, /Abba – First over Zed – Last/);
      assert.match(pair.textContent, /Fit 81%/);
      assert.match(pair.textContent, /Key: \+1 semitone/);
      assert.match(pair.textContent, /Tempo: \+1\.6 % → 126 BPM/);
      assert.match(pair.textContent, /Tempos match closely/);
      assert.match(pair.textContent, /Genres are far apart/);
      const meter = find(pair, (n) => n.getAttribute?.('role') === 'meter');
      assert.equal(meter.getAttribute('aria-valuenow'), '81');
      // Choose: both pickers set, the pair scored live
      button(pair, 'Choose').dispatchEvent(new Event('click'));
      await tick();
      assert.equal(vocalSel.value, LOCAL);
      assert.equal(find(view.el, (n) => n.id === 'remix-mashup-inst').value, LOCAL2);
      assert.deepEqual(calls.filter((c) => c[0] === 'score').at(-1), ['score', LOCAL, LOCAL2]);
      const score = byClass(view.el, 'remix-score');
      assert.equal(score.hidden, false);
      assert.match(score.textContent, /Fit 81%/);
      const create = byClass(view.el, 'remix-create');
      assert.equal(create.disabled, false);
      assert.equal(create.textContent, 'Create mashup');
      create.dispatchEvent(new Event('click'));
      await tick();
      assert.deepEqual(calls.find((c) => c[0] === 'createMashup')[1], { kind: 'mashup', vocalTrackId: LOCAL, instTrackId: LOCAL2, quality: 'fast', effects: 0.3 });
    } finally {
      view.stop();
    }
  });

  test('mashup: a refused manual pair shows the reason in plain words and Create stays off', async () => {
    const { createRemixView } = await import('../web/ui/remixView.js');
    const { world, services } = mashupServices();
    world.score = { ok: false, score: 0, refuse: 'key-clash', rate: 1, semitones: 0, targetBpm: 126, reasons: [{ code: 'key-clash', text: 'Keys clash even after a pitch shift of up to 2 semitones' }] };
    const view = createRemixView({ controller: controller(), services, pollMs: 60_000 });
    try {
      await view.attach();
      button(view.el, 'Mashup').dispatchEvent(new Event('click'));
      const v = find(view.el, (n) => n.id === 'remix-mashup-vocal');
      const i = find(view.el, (n) => n.id === 'remix-mashup-inst');
      v.value = LOCAL; v.dispatchEvent(new Event('change'));
      i.value = LOCAL2; i.dispatchEvent(new Event('change'));
      await tick();
      const score = byClass(view.el, 'remix-score');
      assert.match(score.textContent, /This pair doesn’t work: Keys clash/);
      assert.match(score.textContent, /Fit 0%/);
      assert.equal(byClass(view.el, 'remix-create').disabled, true);
    } finally {
      view.stop();
    }
  });

  test('automatic mode: the level is loaded and saved; pending and ready automatic remixes come from DJ state and patch in place', async () => {
    const { createRemixView } = await import('../web/ui/remixView.js');
    const { calls, world, services } = mashupServices();
    world.assets = [{ id: RX, kind: 'vocal-remix', title: 'First (House remix)', status: 'ready', settings: { kind: 'vocal-remix', style: 'house' } }];
    const view = createRemixView({ controller: controller(), services, pollMs: 60_000 });
    try {
      await view.attach();
      button(view.el, 'Automatic').dispatchEvent(new Event('click'));
      await tick();
      const box = byClass(view.el, 'remix-auto');
      const radio = (label) => find(box, (n) => n.tagName?.toLowerCase() === 'button' && n.textContent === label);
      assert.equal(radio('Suggest').getAttribute('aria-checked'), 'true', 'default suggest from the server');
      assert.match(box.textContent, /Nothing is made or played until you make it/);
      radio('Automatic').dispatchEvent(new Event('click'));
      await tick();
      assert.deepEqual(calls.find((c) => c[0] === 'saveSettings'), ['saveSettings', { auto: 'auto' }]);
      assert.equal(radio('Automatic').getAttribute('aria-checked'), 'true');
      assert.match(box.textContent, /If one is not ready in time, the original plays/);
      assert.match(box.textContent, /Nothing prepared right now/);
      view.update({ running: true, remix: { auto: 'auto', pending: [{ trackId: LOCAL2, action: 'mashup', status: 'running', percent: 30 }], ready: [RX] } });
      const list = byClass(box, 'remix-auto-list');
      assert.equal(list.children.length, 2);
      assert.match(list.textContent, /Zed – Last · Mashup/);
      assert.match(list.textContent, /Being made… 30%/);
      assert.match(list.textContent, /First \(House remix\)/);
      const first = list.children[0];
      view.update({ running: true, remix: { auto: 'auto', pending: [{ trackId: LOCAL2, action: 'mashup', status: 'running', percent: 70 }], ready: [RX] } });
      assert.equal(list.children[0], first, 'patched in place, not rebuilt');
      assert.match(list.textContent, /Being made… 70%/);
    } finally {
      view.stop();
    }
  });

  test('job rows show their steps (current, failed) and percent; mode tabs and other radio groups move with the arrow keys', async () => {
    const { createRemixView } = await import('../web/ui/remixView.js');
    const { world, services } = fakeServices();
    world.jobs = [
      { id: 'job-00000000000a', kind: 'vocal-remix', state: 'running', stage: 'render', percent: 58.4, title: 'A', plan: ['separate', 'arrange', 'render', 'analyse', 'register'] },
      { id: 'job-00000000000b', state: 'queued', title: 'B', spec: { preset: 'instrumental' } },
      { id: 'job-00000000000c', kind: 'mashup', state: 'error', stage: 'arrange', title: 'C', error: { code: 'drift' } },
    ];
    const view = createRemixView({ controller: controller(), services, pollMs: 60_000 });
    try {
      await view.attach();
      const rows = byClass(view.el, 'remix-jobs').children;
      const states = (r) => byClass(r, 'remix-stages').children.map((li) => li.dataset.state);
      assert.deepEqual(states(rows[0]), ['done', 'done', 'current', 'todo', 'todo']);
      assert.equal(byClass(rows[0], 'remix-stages').children[2].getAttribute('aria-current'), 'step');
      assert.equal(byClass(rows[0], 'remix-pct').textContent, '58%');
      assert.deepEqual(states(rows[1]), ['todo', 'todo', 'todo', 'todo']);
      assert.equal(byClass(rows[1], 'remix-progress').hidden, true, 'a waiting job shows its steps, not an empty bar');
      assert.deepEqual(states(rows[2]), ['done', 'error', 'todo', 'todo', 'todo']);
      // the job moves on: patched in place
      const first = byClass(rows[0], 'remix-stages').children[0];
      world.jobs = [{ ...world.jobs[0], stage: 'analyse', percent: 80 }];
      await view.attach();
      assert.equal(byClass(rows[0], 'remix-stages').children[0], first);
      assert.deepEqual(states(rows[0]), ['done', 'done', 'done', 'current', 'todo']);
      world.jobs = [{ ...world.jobs[0], state: 'done', percent: 100 }];
      await view.attach();
      assert.equal(byClass(rows[0], 'remix-steps').hidden, true, 'a finished job needs no steps');
      // roving radio groups: one tab stop; arrow keys change the mode
      const modes = byClass(view.el, 'remix-modes');
      assert.deepEqual(modes.children.map((b) => b.getAttribute('tabindex')), ['0', '-1', '-1', '-1']);
      const key = (k) => { const e = new Event('keydown'); e.key = k; modes.dispatchEvent(e); };
      key('ArrowRight');
      assert.equal(view.mode, 'vocal');
      assert.deepEqual(modes.children.map((b) => b.getAttribute('tabindex')), ['-1', '0', '-1', '-1']);
      key('End');
      assert.equal(view.mode, 'auto');
      key('ArrowRight');
      assert.equal(view.mode, 'edit', 'wraps around');
      key('ArrowLeft');
      assert.equal(view.mode, 'auto');
    } finally {
      view.stop();
    }
  });

  test('asset manager and preview: details, arrangement strip, Original/Remix A/B on the page audio; off while a set plays', async () => {
    const { createRemixView } = await import('../web/ui/remixView.js');
    const { world, services } = mashupServices();
    world.runtime = { ...world.runtime, gpu: 'NVIDIA GeForce RTX 5070 Ti', speed: 42.4 };
    world.assets = [{
      id: RX, kind: 'vocal-remix', title: 'First (House remix)', status: 'ready', duration: 300, bytes: 3e7, settings: { kind: 'vocal-remix', style: 'house' },
      sources: [{ trackId: LOCAL, role: 'full', title: 'Abba – First' }],
      arrangement: [{ section: 'intro', startBar: 0, bars: 32 }, { section: 'build', startBar: 32, bars: 8 }, { section: 'main', startBar: 40, bars: 64 }, { section: 'drop', startBar: 104, bars: 16 }, { section: 'outro', startBar: 120, bars: 8 }],
    }];
    const view = createRemixView({ controller: controller(), services, pollMs: 60_000 });
    try {
      await view.attach();
      assert.match(view.el.textContent, /Runs on: NVIDIA GeForce RTX 5070 Ti · about 42× real time/);
      const row = byClass(view.el, 'remix-assets').children[0];
      assert.match(row.textContent, /Vocal remix · Abba – First · 5:00 · 30 MB/);
      const strip = byClass(row, 'remix-strip');
      assert.equal(strip.hidden, false);
      assert.deepEqual(strip.children.map((c) => c.dataset.section), ['intro', 'build', 'main', 'drop', 'outro']);
      assert.equal(strip.children[0].style.width, '25%');
      const ab = byClass(row, 'remix-ab');
      assert.equal(ab.hidden, true, 'A/B only while listening');
      const audio = find(view.el, (n) => n.tagName?.toLowerCase() === 'audio');
      button(row, 'Listen').dispatchEvent(new Event('click'));
      assert.equal(ab.hidden, false);
      assert.match(audio.src, new RegExp(RX));
      button(ab, 'Original').dispatchEvent(new Event('click'));
      assert.match(audio.src, new RegExp(`/api/track/${LOCAL}`));
      assert.equal(button(ab, 'Original').getAttribute('aria-checked'), 'true');
      button(ab, 'Remix').dispatchEvent(new Event('click'));
      assert.match(audio.src, new RegExp(RX));
      // a set starts: preview stops, A/B hidden, Listen off
      view.update({ running: true });
      assert.equal(ab.hidden, true);
      assert.equal(button(row, 'Listen').disabled, true);
      assert.equal(button(ab, 'Original').disabled, true);
    } finally {
      view.stop();
    }
  });
});
