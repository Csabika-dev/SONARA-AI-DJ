// web/ui/saveSetDialog.js: the pure parts of the Live view's "Save set" dialog (the DOM part needs a browser).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildExports, fetchLocalPaths, linkLabel, showLastSet, mountLastSetOnStart } from '../web/ui/saveSetDialog.js';
import { setLanguage } from '../web/i18n/index.js';
import { DJSession } from '../src/engine/session.js';
import { createFakeDocument, FakeElement } from './ytm-helpers.js';

const flush = async (rounds = 30) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
};

function makeTrack(id) {
  return {
    id, provider: 'local', title: `Song ${id}`, artist: `Artist ${id}`, album: 'LP', duration: 300, artwork: null,
    genres: ['techno'], bpm: 128, key: '8A', energy: 0.65, danceability: 0.75, popularity: 0.3, estimated: false,
    structure: { beatOffset: 0, introEnd: 30, outroStart: 240, drops: [], breakdowns: [], phraseBeats: 32 },
  };
}

class FakeCatalog {
  id = 'local';
  capabilities = { tempo: true, eq: true, fx: true };
  constructor(tracks) { this.tracks = tracks; }
  async discover(target, { exclude, limit = 40 }) { return this.tracks.filter((t) => !exclude.has(t.id)).slice(0, limit); }
  async prepare(track) { return { ...this.tracks.find((t) => t.id === track.id) }; }
}

class FakePerformer {
  capabilities = { tempo: true, eq: true, fx: true };
  decks = { A: { track: null, pos: 0, playing: false }, B: { track: null, pos: 0, playing: false } };
  async load(deck, track, { cue = 0 } = {}) { this.decks[deck] = { track, pos: cue, playing: false }; }
  play(deck) { this.decks[deck].playing = true; }
  pause() {}
  resume() {}
  stop(deck) { this.decks[deck].playing = false; }
  position(deck) { return this.decks[deck].pos; }
  duration(deck) { return this.decks[deck].track?.duration ?? 0; }
  isPlaying(deck) { return this.decks[deck].playing; }
  async runTransition(plan, { from, to }) { this.decks[to].playing = true; this.decks[to].pos = plan.inCue; this.decks[from].playing = false; }
  automate() {}
  onError() {}
  onEnded() {}
  liveDeck() { return ['A', 'B'].find((d) => this.decks[d].playing); }
}

const set = {
  startedAt: new Date(2026, 11, 4, 22, 0).getTime(),
  running: true,
  mood: { id: 'techno', label: 'Techno' },
  elapsed: 3725,
  tracks: [
    { id: 'aaaaaaaaaaaaaaaa', provider: 'local', title: 'One', artist: 'A', bpm: 130, key: '5A', at: 0 },
    { id: 'dQw4w9WgXcQ', provider: 'youtube', title: 'Two', artist: 'B', at: 200, transition: 'crossfade' },
    { id: 'aaaaaaaaaaaaaaaa', provider: 'local', title: 'One', artist: 'A', bpm: 130, key: '5A', at: 500, transition: 'blend' },
  ],
};

describe('save set dialog: exports', () => {
  test('summary, text, json, links and the local ids to look up', () => {
    const x = buildExports(set);
    assert.equal(x.empty, false);
    assert.equal(x.title, 'SONARA set · Techno · 4 Dec 2026');
    assert.equal(x.summary, '3 tracks · 1:02:05 · Techno');
    assert.match(x.text, /^02\. B - Two 03:20 \[Crossfade\]$/m);
    assert.equal(JSON.parse(x.json).tracks.length, 3);
    assert.deepEqual(x.ids, ['dQw4w9WgXcQ']);
    assert.equal(x.links.length, 1);
    assert.equal(x.links[0].url, 'https://www.youtube.com/watch_videos?video_ids=dQw4w9WgXcQ');
    assert.deepEqual(x.localIds, ['aaaaaaaaaaaaaaaa']);
  });

  test('the dialog title follows the UI language; the exported files keep the English title', () => {
    const late = { ...set, mood: { id: 'late-night', label: 'Late night' } };
    assert.equal(buildExports(late).displayTitle, 'SONARA set · Late Night · 4 Dec 2026');
    setLanguage('hu', { doc: null });
    try {
      const x = buildExports(late);
      assert.equal(x.title, 'SONARA set · Late night · 4 Dec 2026', 'files stay English');
      assert.match(x.displayTitle, /^SONARA szett · Késő este · 2026\. dec\.? 4\.$/);
      assert.doesNotMatch(x.displayTitle, /Late night|Late Night|Dec 2026/i);
      assert.equal(buildExports({ ...late, startedAt: null }).displayTitle, 'SONARA szett · Késő este');
      assert.equal(buildExports({ ...late, mood: { id: 'custom', label: 'Custom' } }).displayTitle.split(' · ')[1], 'Egyéni');
      assert.equal(buildExports({ ...late, title: 'My set' }).displayTitle, 'My set', 'a title of its own is kept');
    } finally {
      setLanguage('en', { doc: null });
    }
  });

  test('nothing played yet', () => {
    const x = buildExports(null);
    assert.equal(x.empty, true);
    assert.equal(x.summary, '0 tracks');
    assert.deepEqual(x.links, []);
  });

  test('link labels name the part when a set needs several', () => {
    assert.equal(linkLabel({ from: 1, to: 20 }, 1), 'Open as YouTube playlist');
    assert.equal(linkLabel({ from: 51, to: 100 }, 3), 'Open as YouTube playlist, part 2 (videos 51–100)');
  });
});

describe('save set after Stop: the Start view offers the last set', () => {
  test('showLastSet: only a stopped set with tracks', () => {
    assert.equal(showLastSet({ running: false }, { tracks: [{}] }), true);
    assert.equal(showLastSet({ running: true }, { tracks: [{}] }), false);
    assert.equal(showLastSet({ running: false }, { tracks: [] }), false);
    assert.equal(showLastSet({ running: false }, null), false);
  });

  test('a real DJSession: play, Stop, then open the dialog from the Start view', async () => {
    const doc = createFakeDocument();
    const savedDoc = globalThis.document;
    const savedNode = globalThis.Node;
    globalThis.document = doc;
    globalThis.Node = FakeElement;
    FakeElement.prototype.showModal ??= function showModal() { this.open = true; };
    FakeElement.prototype.close ??= function close() { this.open = false; };
    try {
      const clock = { t: 7_000_000, now() { return this.t; } };
      const performer = new FakePerformer();
      const tracks = Array.from({ length: 6 }, (_, i) => makeTrack(`t${i + 1}`));
      const session = new DJSession({ catalog: new FakeCatalog(tracks), performer, clock, rng: () => 0.5 });
      const controller = { session };

      // The Start view as app.js builds it: a section with the .start-head header first.
      const startEl = doc.createElement('section');
      const head = doc.createElement('header');
      head.className = 'start-head';
      startEl.append(head);
      doc.body.append(startEl);
      const lastSet = mountLastSetOnStart(startEl, { controller, fetchPaths: async () => ({}) });
      assert.ok(startEl.contains(lastSet.el));

      lastSet.update({ running: false });
      assert.equal(lastSet.el.hidden, true, 'nothing played yet');

      await session.start({ moodId: 'techno' });
      await flush();
      clock.t += 200_000;
      await flush();
      performer.decks[performer.liveDeck()].pos = 295;
      session.tick();
      await flush();
      lastSet.update(session.getState());
      assert.equal(lastSet.el.hidden, true, 'while it runs the Live view has the button');

      session.stop();
      const state = session.getState();
      assert.equal(state.running, false);
      lastSet.update(state);
      assert.equal(lastSet.el.hidden, false, 'after Stop the Start view offers the set');
      assert.match(lastSet.el.textContent, /Your last set: 2 tracks/);

      lastSet.button.el.click();
      const { dialog } = lastSet.button;
      assert.equal(dialog.open, true);
      assert.ok(doc.body.contains(dialog));
      const list = dialog.querySelector('textarea');
      assert.match(list.value, /^01\. Artist t\d - Song t\d .*00:00$/m);
      assert.match(list.value, /^02\. .* 03:20 \[/m);
      const note = dialog.querySelector('p.hint');
      assert.equal(note.hidden, true, 'no "still playing" note after Stop');

      // A new START clears it: the line goes away.
      await session.start({ moodId: 'house' });
      await flush();
      lastSet.update(session.getState());
      assert.equal(lastSet.el.hidden, true);
    } finally {
      globalThis.document = savedDoc;
      globalThis.Node = savedNode;
    }
  });
});

describe('save set dialog: local file paths', () => {
  test('asks for the host token, then posts the ids with it', async () => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, init });
      if (url === '/api/host-token') return { ok: true, status: 200, json: async () => ({ token: 'host-tok' }) };
      return { ok: true, status: 200, json: async () => ({ paths: { aaaaaaaaaaaaaaaa: '/m/one.mp3' } }) };
    };
    const paths = await fetchLocalPaths(['aaaaaaaaaaaaaaaa'], { fetchImpl });
    assert.deepEqual(paths, { aaaaaaaaaaaaaaaa: '/m/one.mp3' });
    assert.equal(calls[1].url, '/api/setlist/paths');
    assert.equal(calls[1].init.method, 'POST');
    assert.equal(calls[1].init.headers.Authorization, 'Bearer host-tok');
    assert.deepEqual(JSON.parse(calls[1].init.body), { ids: ['aaaaaaaaaaaaaaaa'] });
  });

  test('no ids: no request; a refusal is an error', async () => {
    let called = false;
    assert.deepEqual(await fetchLocalPaths([], { fetchImpl: async () => { called = true; } }), {});
    assert.equal(called, false);
    await assert.rejects(fetchLocalPaths(['x'], { fetchImpl: async () => ({ ok: false, status: 403 }) }), /403/);
  });
});
