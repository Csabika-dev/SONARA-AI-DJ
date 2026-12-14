// Controller: like / dislike / ban commands, their acks and DJState.current (ARCHITECTURE §4).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS, TASTE_UNAVAILABLE_MESSAGE, createController } from '../web/controller.js';
import { DJSession } from '../src/engine/session.js';
import { createTasteModel } from '../src/engine/taste.js';
import { FakeSession, fakeEngine, fakeProfiles, memoryStorage, fakeSocket, manualTime } from './web-fakes.js';

class TasteSession extends FakeSession {
  taste = null;
  setTaste(t) { this.record('setTaste'); this.taste = t; }
  async like(ref) { this.record('like', ref); this.state.current.liked = ref.undo ? null : true; this.change({}); return { trackId: 'x', title: 'Strobe', artist: 'deadmau5', liked: this.state.current.liked, skipped: false }; }
  async dislike(ref) { this.record('dislike', ref); this.state.current.liked = false; this.change({}); return { trackId: 'x', title: 'Strobe', artist: 'deadmau5', liked: false, skipped: true }; }
  async ban(ref) { this.record('ban', ref); if (ref.trackId === 'gone') throw new Error('That track is not part of this set'); return { trackId: 'x', liked: null, skipped: true, banned: true }; }
}

function setup({ SessionClass = TasteSession, taste = null } = {}) {
  const session = new SessionClass({ provider: 'local' });
  const socket = fakeSocket();
  const time = manualTime(10_000);
  const controller = createController({
    session, engine: fakeEngine(), storage: memoryStorage(), socket, profiles: fakeProfiles(), clock: time.clock, timers: time.timers, taste,
  });
  return { controller, session, socket, time };
}

async function playing(env) {
  await env.controller.dispatch('start', { mood: 'techno' });
  env.session.change({
    track: { id: 'x', title: 'Strobe', artist: 'deadmau5', position: 10, duration: 600 },
    current: { trackId: 'x', liked: null },
  });
}

describe('taste commands', () => {
  test('are protocol commands', () => {
    for (const c of ['like', 'dislike', 'ban']) assert.ok(COMMANDS.includes(c), c);
  });

  test('like {} rates the current track and acks with the result', async () => {
    const env = setup();
    await playing(env);
    await env.controller.handleMessage({ type: 'command', id: 'c1', cmd: 'like', args: {} });
    const ack = env.socket.sent.find((m) => m.type === 'ack' && m.id === 'c1');
    assert.deepEqual(ack, {
      type: 'ack', id: 'c1', ok: true,
      result: { trackId: 'x', title: 'Strobe', artist: 'deadmau5', liked: true, skipped: false },
    });
    assert.deepEqual(env.session.calls.find((c) => c[0] === 'like'), ['like', {}]);
    assert.deepEqual(env.controller.getState().current, { trackId: 'x', liked: true });
  });

  test('dislike {} reports the skip; args are validated', async () => {
    const env = setup();
    await playing(env);
    const r = await env.controller.dispatch('dislike', {});
    assert.equal(r.ok, true);
    assert.equal(r.result.liked, false);
    assert.equal(r.result.skipped, true);
    assert.equal(env.controller.getState().current.liked, false);

    assert.match((await env.controller.dispatch('like', { trackId: 5 })).error, /trackId/);
    assert.match((await env.controller.dispatch('like', { trackId: 'x'.repeat(129) })).error, /trackId/);
    assert.match((await env.controller.dispatch('like', { undo: 'yes' })).error, /undo/);
    const ok = await env.controller.dispatch('like', { trackId: ' x ', undo: true });
    assert.equal(ok.ok, true);
    assert.deepEqual(env.session.calls.filter((c) => c[0] === 'like').at(-1), ['like', { trackId: 'x', undo: true }]);
  });

  test('ban acks banned: true; session errors become ack errors', async () => {
    const env = setup();
    await playing(env);
    const r = await env.controller.dispatch('ban', {});
    assert.deepEqual(r.result, { trackId: 'x', title: '', artist: '', liked: null, skipped: true, banned: true });
    const bad = await env.controller.dispatch('ban', { trackId: 'gone' });
    assert.deepEqual(bad, { ok: false, error: 'That track is not part of this set' });
  });

  test('need a running set and a session that supports taste', async () => {
    const env = setup();
    assert.match((await env.controller.dispatch('like', {})).error, /Nothing is playing/);
    const plain = setup({ SessionClass: FakeSession });
    await playing(plain);
    assert.deepEqual(await plain.controller.dispatch('dislike', {}), { ok: false, error: TASTE_UNAVAILABLE_MESSAGE });
  });

  test('the taste store is handed to every attached session', () => {
    const taste = createTasteModel();
    const env = setup({ taste });
    assert.equal(env.session.taste, taste);
    const next = new TasteSession({ provider: 'local' });
    env.controller.attachSession(next);
    assert.equal(next.taste, taste);
  });
});

describe('Live view Like / Dislike buttons (tasteCommand)', () => {
  test('rate the playing track by id; a second press undoes; nothing while stopped', async () => {
    const { tasteCommand } = await import('../web/ui/liveView.js');
    const state = (liked, extra = {}) => ({ running: true, track: { title: 'A' }, current: { trackId: 'x', liked }, ...extra });
    assert.deepEqual(tasteCommand('like', state(null)), { cmd: 'like', args: { trackId: 'x' } });
    assert.deepEqual(tasteCommand('like', state(true)), { cmd: 'like', args: { trackId: 'x', undo: true } });
    assert.deepEqual(tasteCommand('like', state(false)), { cmd: 'like', args: { trackId: 'x' } }, 'like over a dislike');
    assert.deepEqual(tasteCommand('dislike', state(null)), { cmd: 'dislike', args: { trackId: 'x' } });
    assert.deepEqual(tasteCommand('dislike', state(false)), { cmd: 'dislike', args: { trackId: 'x', undo: true } });
    assert.deepEqual(tasteCommand('like', { running: true, track: { title: 'A' }, current: null }), { cmd: 'like', args: {} });
    assert.equal(tasteCommand('like', state(null, { running: false })), null);
    assert.equal(tasteCommand('like', state(null, { track: null })), null);
    assert.equal(tasteCommand('like', null), null);
  });

  test('Never play is pinned to the playing track too, and never sends undo by itself', async () => {
    const { tasteCommand } = await import('../web/ui/liveView.js');
    const state = (liked) => ({ running: true, track: { title: 'A' }, current: { trackId: 'x', liked } });
    assert.deepEqual(tasteCommand('ban', state(null)), { cmd: 'ban', args: { trackId: 'x' } });
    assert.deepEqual(tasteCommand('ban', state(false)), { cmd: 'ban', args: { trackId: 'x' } });
    assert.deepEqual(tasteCommand('ban', state(true)), { cmd: 'ban', args: { trackId: 'x' } });
  });

  test('a Dislike or Ban that took effect offers an Undo pinned to the rated track', async () => {
    const { undoCommand } = await import('../web/ui/liveView.js');
    const ok = (r) => ({ ok: true, result: r });
    assert.deepEqual(undoCommand('ban', { trackId: 'x' }, ok({ trackId: 'x', title: 'Glue', banned: true })),
      { message: '“Glue” will never play again', cmd: 'ban', args: { trackId: 'x', undo: true } });
    assert.deepEqual(undoCommand('dislike', {}, ok({ trackId: 'y', title: '' })),
      { message: 'Track disliked and skipped', cmd: 'dislike', args: { trackId: 'y', undo: true } });
    assert.equal(undoCommand('dislike', { trackId: 'x', undo: true }, ok({ trackId: 'x' })), null, 'an undo needs no undo');
    assert.equal(undoCommand('like', { trackId: 'x' }, ok({ trackId: 'x' })), null);
    assert.equal(undoCommand('ban', { trackId: 'x' }, { ok: false, error: 'nope' }), null);
  });
});

describe('DJState.current', () => {
  test('null while stopped or between tracks; { trackId, liked } while a track plays', async () => {
    const env = setup();
    assert.equal(env.controller.getState().current, null);
    await env.controller.dispatch('start', { mood: 'techno' });
    assert.equal(env.controller.getState().current, null, 'no track yet');
    env.session.change({ track: { title: 'A', artist: 'B', position: 1, duration: 10 } });
    assert.deepEqual(env.controller.getState().current, { trackId: null, liked: null }, 'session without taste fields');
    env.session.change({ current: { trackId: 'abc', liked: false, junk: 1 } });
    assert.deepEqual(env.controller.getState().current, { trackId: 'abc', liked: false });
    env.session.change({ current: { trackId: 7, liked: 'yes' } });
    assert.deepEqual(env.controller.getState().current, { trackId: null, liked: null });
    await env.controller.dispatch('stop');
    assert.equal(env.controller.getState().current, null);
  });

  test('end to end with a real DJSession and taste model', async () => {
    const tracks = ['a', 'b', 'c', 'd'].map((id) => ({
      id, title: `Song ${id}`, artist: `Artist ${id}`, genres: ['techno'], bpm: 128, key: '8A', energy: 0.65, duration: 300,
      structure: { beatOffset: 0, introEnd: 30, outroStart: 240, drops: [], breakdowns: [], phraseBeats: 32 },
    }));
    const catalog = {
      id: 'local', capabilities: { tempo: true, eq: true, fx: true },
      discover: async (t, { exclude }) => tracks.filter((x) => !exclude.has(x.id)),
      prepare: async (t) => ({ ...t }),
    };
    const decks = { A: { pos: 0, playing: false }, B: { pos: 0, playing: false } };
    const performer = {
      capabilities: { tempo: true, eq: true, fx: true },
      load: async (d, t, { cue = 0 } = {}) => { decks[d] = { pos: cue, playing: false, track: t }; },
      play: (d) => { decks[d].playing = true; }, pause() {}, resume() {}, stop: (d) => { decks[d].playing = false; },
      position: (d) => decks[d].pos, duration: () => 300, isPlaying: (d) => decks[d].playing,
      runTransition: async (plan, { from, to }) => { decks[to].playing = true; decks[from].playing = false; },
      automate() {}, onError() {}, onEnded() {},
    };
    const taste = createTasteModel();
    const session = new DJSession({ catalog, performer, rng: () => 0.5 });
    const env = { controller: createController({ session, engine: fakeEngine(), storage: memoryStorage(), socket: fakeSocket(), profiles: fakeProfiles(), taste }) };
    await session.start({ moodId: 'techno' });
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    const id = env.controller.getState().current.trackId;
    assert.ok(id);
    const r = await env.controller.dispatch('like', {});
    assert.equal(r.ok, true);
    assert.equal(r.result.trackId, id);
    assert.deepEqual(env.controller.getState().current, { trackId: id, liked: true });
    assert.equal(taste.liked(id), true);
    const d = await env.controller.dispatch('dislike', {});
    assert.equal(d.result.liked, false);
    assert.equal(d.result.skipped, true);
    env.controller.dispose();
    session.stop();
  });
});

describe('rateMix', () => {
  test('validates, passes the rating on and reports DJState.mix', async () => {
    class MixSession extends TasteSession {
      async rateMix(ref) { this.record('rateMix', ref); this.change({ mix: { id: 3, label: 'Blend', good: ref.undo ? null : ref.good } }); return { mix: 3, label: 'Blend', good: ref.undo ? null : ref.good }; }
    }
    const env = setup({ SessionClass: MixSession });
    assert.ok(COMMANDS.includes('rateMix'));
    assert.equal((await env.controller.dispatch('rateMix', { good: true })).ok, false, 'nothing plays');
    await playing(env);
    assert.equal(env.controller.getState().mix, null);
    const r = await env.controller.dispatch('rateMix', { good: false, mix: 3 });
    assert.deepEqual(r.result, { mix: 3, label: 'Blend', good: false });
    assert.deepEqual(env.controller.getState().mix, { id: 3, label: 'Blend', good: false });
    assert.equal((await env.controller.dispatch('rateMix', { undo: true })).result.good, null);
    for (const bad of [{}, { good: 'yes' }, { good: true, mix: 'x' }]) assert.equal((await env.controller.dispatch('rateMix', bad)).ok, false);
    assert.deepEqual(env.session.calls.filter((c) => c[0] === 'rateMix').map((c) => c[1]), [{ good: false, mix: 3 }, { undo: true }]);
  });
});
