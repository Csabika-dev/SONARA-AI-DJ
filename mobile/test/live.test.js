// Run: node --test mobile/test/
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CommandError } from '../src/client.js';
import en from '../src/i18n/en.js';
import {
  FEEDBACK_COMMANDS,
  isUnknownCommandError,
  likedOf,
  listeningAhead,
  plannerLabel,
  ratingAfter,
  ratingKey,
  mixCommand,
  styleCommand,
  tasteCommand,
  tasteToast,
} from '../src/live.js';

describe('likedOf', () => {
  test('reads DJState.current.liked first, then track.liked', () => {
    assert.equal(likedOf({ current: { liked: true } }), true);
    assert.equal(likedOf({ current: { liked: false }, track: { liked: true } }), false);
    assert.equal(likedOf({ track: { title: 'x', liked: true } }), true);
  });

  test('null when the computer does not report it', () => {
    assert.equal(likedOf(null), null);
    assert.equal(likedOf({}), null);
    assert.equal(likedOf({ track: { title: 'x' } }), null);
    assert.equal(likedOf({ current: { liked: 'yes' } }), null);
    assert.equal(likedOf({ current: null, track: null }), null);
  });
});

describe('isUnknownCommandError', () => {
  test('matches the desktop ack for a command it does not know', () => {
    // web/controller.js answers { ok: false, error: 'Unknown command "like"' }; the client turns it into a CommandError.
    assert.equal(isUnknownCommandError(new CommandError('Unknown command "like"', 'rejected', 'like')), true);
    assert.equal(isUnknownCommandError('unknown command "dislike"'), true);
  });

  test('other failures are not "unsupported"', () => {
    assert.equal(isUnknownCommandError(new CommandError('The DJ is not running', 'rejected', 'like')), false);
    assert.equal(isUnknownCommandError(new CommandError('Not connected to your computer.', 'offline', 'like')), false);
    assert.equal(isUnknownCommandError(null), false);
    assert.equal(isUnknownCommandError({}), false);
  });

  test('like and dislike are the feedback commands', () => {
    assert.deepEqual([...FEEDBACK_COMMANDS], ['like', 'dislike']);
  });
});

describe('listeningAhead', () => {
  const next = (analysis, extra = {}) => ({ next: { title: 'Song B', artist: 'Artist B', analysis, ...extra } });

  test('nothing to show without DJState.next or with an unknown status', () => {
    assert.equal(listeningAhead(null), null);
    assert.equal(listeningAhead({}), null);
    assert.equal(listeningAhead({ next: null }), null);
    assert.equal(listeningAhead({ next: { title: 'x' } }), null);
    assert.equal(listeningAhead(next({ status: 'weird' })), null);
  });

  test('pending: waiting, busy, no detail', () => {
    const v = listeningAhead(next({ status: 'pending', progress: 0, phase: null, bpm: null, key: null, partial: false }));
    assert.equal(v.status, 'pending');
    assert.equal(v.busy, true);
    assert.equal(v.progress, 0);
    assert.match(v.label, /Waiting/);
    assert.equal(v.title, 'Song B');
    assert.equal(v.artist, 'Artist B');
  });

  test('running: phase word and whole-percent progress', () => {
    const v = listeningAhead(next({ status: 'running', progress: 0.42, phase: 'listening', bpm: null, key: null, partial: false }));
    assert.equal(v.label, 'Listening · 42%');
    assert.equal(v.progress, 0.42);
    assert.equal(v.busy, true);
    const noProgress = listeningAhead(next({ status: 'running', progress: null, phase: null }));
    assert.equal(noProgress.label, 'Listening ahead');
    assert.equal(noProgress.progress, null);
    const clamped = listeningAhead(next({ status: 'running', progress: 7, phase: 'analysing' }));
    assert.equal(clamped.progress, 1);
    assert.equal(clamped.label, 'Analysing · 100%');
  });

  test('ready shows measured bpm and key; partial pass is named', () => {
    const v = listeningAhead(next({ status: 'ready', progress: 1, phase: null, bpm: 124.4, key: '8A', partial: false }));
    assert.equal(v.label, 'Ready to mix');
    assert.equal(v.detail, '124 BPM · 8A');
    assert.equal(v.busy, false);
    assert.equal(v.progress, null);
    const partial = listeningAhead(next({ status: 'ready', bpm: 128, key: null, partial: true }));
    assert.match(partial.label, /quick listen/);
    assert.equal(partial.detail, '128 BPM');
  });

  test('estimated is marked approximate; failed explains', () => {
    const est = listeningAhead(next({ status: 'estimated', progress: null, bpm: 122, key: null }));
    assert.match(est.label, /Estimated/);
    assert.equal(est.detail, '~122 BPM');
    assert.equal(listeningAhead(next({ status: 'estimated', bpm: null })).detail, '');
    const failed = listeningAhead(next({ status: 'failed', progress: null }));
    assert.match(failed.label, /another/);
    assert.equal(failed.busy, false);
  });

  test('missing title falls back', () => {
    const v = listeningAhead({ next: { analysis: { status: 'running' } } });
    assert.equal(v.title, 'Unknown title');
    assert.equal(v.artist, '');
  });
});

describe('mixCommand', () => {
  test('rates the mix on screen, a second press undoes, nothing without a mix', () => {
    const state = (good) => ({ running: true, track: { title: 'x' }, mix: { id: 4, label: 'Blend', good } });
    assert.deepEqual(mixCommand(true, state(null)), { cmd: 'rateMix', args: { mix: 4, good: true } });
    assert.deepEqual(mixCommand(false, state(true)), { cmd: 'rateMix', args: { mix: 4, good: false } });
    assert.deepEqual(mixCommand(false, state(false)), { cmd: 'rateMix', args: { mix: 4, undo: true } });
    assert.equal(mixCommand(true, { running: true, track: {} }), null);
    assert.equal(mixCommand(true, null), null);
  });
});

describe('styleCommand', () => {
  test('switches techno style on and off, only where the computer can do it', () => {
    const state = (restyle) => ({ running: true, restyle });
    assert.deepEqual(styleCommand(state({ style: null, available: true })), { cmd: 'setStyle', args: { style: 'techno' } });
    assert.deepEqual(styleCommand(state({ style: 'techno', available: true })), { cmd: 'setStyle', args: { style: null } });
    assert.equal(styleCommand(state({ style: null, available: false })), null);
    assert.equal(styleCommand({ running: true }), null, 'an older computer');
  });
});

describe('tasteCommand', () => {
  const playing = (current = {}, track = { title: 'A', artist: 'X' }) => ({ running: true, track, current });

  test('sends the trackId of the track the phone shows, like the desktop buttons', () => {
    assert.deepEqual(tasteCommand('like', playing({ trackId: 'lib:a', liked: null })), {
      cmd: 'like', args: { trackId: 'lib:a' }, undo: false,
    });
    assert.deepEqual(tasteCommand('dislike', playing({ trackId: 'lib:a' })), {
      cmd: 'dislike', args: { trackId: 'lib:a' }, undo: false,
    });
  });

  test('no trackId reported (older desktop): empty args', () => {
    assert.deepEqual(tasteCommand('like', playing()).args, {});
    assert.deepEqual(tasteCommand('like', playing({ trackId: '' })).args, {});
    assert.deepEqual(tasteCommand('like', playing({ trackId: 42 })).args, {});
  });

  test('pressing a set rating again sends undo', () => {
    assert.deepEqual(tasteCommand('like', playing({ trackId: 'a', liked: true })).args, { trackId: 'a', undo: true });
    assert.deepEqual(tasteCommand('dislike', playing({ trackId: 'a', liked: false })).args, { trackId: 'a', undo: true });
    // The other button replaces the rating instead of undoing it.
    assert.deepEqual(tasteCommand('dislike', playing({ trackId: 'a', liked: true })).args, { trackId: 'a' });
    assert.deepEqual(tasteCommand('like', playing({ trackId: 'a', liked: false })).args, { trackId: 'a' });
  });

  test('local fallback rating is used only when DJState does not report one', () => {
    assert.equal(tasteCommand('like', playing(), true).undo, true);
    assert.equal(tasteCommand('dislike', playing(), false).undo, true);
    assert.equal(tasteCommand('like', playing({ liked: false }), true).undo, false);
  });

  test('null when nothing is playing or for another command', () => {
    assert.equal(tasteCommand('like', null), null);
    assert.equal(tasteCommand('like', { running: false, track: { title: 'A' } }), null);
    assert.equal(tasteCommand('like', { running: true, track: null }), null);
    assert.equal(tasteCommand('ban', playing()), null);
  });
});

describe('ratingKey', () => {
  test('prefers trackId, falls back to title + artist', () => {
    assert.equal(ratingKey({ current: { trackId: 'x' }, track: { title: 'A' } }), 'id:x');
    assert.equal(ratingKey({ track: { title: 'A', artist: 'B' } }), 't:A\u0000B');
    assert.equal(ratingKey(null), '');
    assert.equal(ratingKey({}), '');
  });
});

describe('ratingAfter / tasteToast', () => {
  const ack = (result) => ({ ok: true, result });

  test('like and undo like', () => {
    assert.equal(ratingAfter('like', false, ack({ liked: true, skipped: false })), true);
    assert.equal(tasteToast('like', false, ack({ liked: true })), 'Liked. The DJ will play more like this.');
    assert.equal(ratingAfter('like', true, ack({ liked: null })), null);
    assert.equal(tasteToast('like', true, ack({ liked: null })), 'Like removed.');
  });

  test('without a result the meaning of the command is used', () => {
    assert.equal(ratingAfter('like', false, { ok: true }), true);
    assert.equal(ratingAfter('like', true, { ok: true }), null);
    assert.equal(ratingAfter('dislike', false, null), false);
    assert.equal(tasteToast('like', true, { ok: true }), 'Like removed.');
  });

  test('dislike says whether it skipped', () => {
    assert.match(tasteToast('dislike', false, ack({ liked: false, skipped: true })), /skipped/);
    const kept = tasteToast('dislike', false, ack({ liked: false, skipped: false }));
    assert.doesNotMatch(kept, /skipped/);
    assert.match(kept, /undo/);
    assert.equal(tasteToast('dislike', true, ack({ liked: null, skipped: false })), 'Dislike removed.');
  });
});

describe('plannerLabel', () => {
  test('null with the current desktop (no journey.source) or when stopped', () => {
    assert.equal(plannerLabel(null), null);
    assert.equal(plannerLabel({ running: true, journey: { label: 'x', segments: [] } }), null);
    assert.equal(plannerLabel({ running: false, journey: { source: 'claude' } }), null);
    assert.equal(plannerLabel({ running: true, journey: { source: 'mystery' } }), null);
  });

  test('reads only journey.source, no guessed fields', () => {
    assert.equal(plannerLabel({ running: true, journey: { source: 'claude' } }), 'Claude');
    assert.equal(plannerLabel({ running: true, journey: { source: 'local' } }), 'Local AI');
    assert.equal(plannerLabel({ running: true, journey: { source: 'builtin' } }), 'Built-in planner');
    assert.equal(plannerLabel({ running: true, journey: { planner: 'builtin' } }), null);
    assert.equal(plannerLabel({ running: true, planner: { provider: 'claude' } }), null);
    assert.equal(plannerLabel({ running: true, plannedBy: 'claude' }), null);
  });

  test('README does not promise "Planned by" before the desktop sends it', () => {
    const readme = readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');
    assert.doesNotMatch(readme, /Planned by/);
  });
});

describe('screens wire the new features', () => {
  const read = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');

  test('Play screen shows like/dislike, listening ahead and the planner', () => {
    const play = read('../src/screens/PlayScreen.js');
    assert.match(play, /<FeedbackButtons /);
    assert.match(play, /<ListeningAhead /);
    assert.match(play, /<PlannerTag /);
    const extras = read('../src/components/LiveExtras.js');
    assert.doesNotMatch(extras, /client\.send\(cmd, \{\}\)/);
    assert.match(extras, /tasteCommand\(kind, state, localLiked\)/);
    assert.match(extras, /client\.send\(command\.cmd, command\.args\)/);
    // Labels live in src/i18n (English shown here, Hungarian in hu.js).
    assert.match(extras, /t\('feedback\.dislikeA11y'\)/);
    assert.match(extras, /t\('feedback\.removeLikeA11y'\)/);
    assert.match(extras, /t\('feedback\.removeDislikeA11y'\)/);
    assert.equal(en['feedback.dislikeA11y'], 'Dislike and skip this song');
    assert.equal(en['feedback.removeLikeA11y'], 'Remove like');
    assert.equal(en['feedback.removeDislikeA11y'], 'Remove dislike');
    assert.match(extras, /send\('like'\)/);
    assert.match(extras, /send\('dislike'\)/);
    assert.match(extras, /isUnknownCommandError/);
  });

  test('Mood screen has the "Describe a vibe" box sending setMood/start with mood custom + text', () => {
    const mood = read('../src/screens/MoodScreen.js');
    assert.match(mood, /t\('mood\.describeTitle'\)/);
    assert.equal(en['mood.describeTitle'], 'Describe a vibe');
    assert.match(mood, /choose\('custom', custom\.trim\(\)\)/);
    assert.match(mood, /running \? 'setMood' : 'start'/);
  });

  test('no pink or magenta in the new UI', () => {
    const extras = read('../src/components/LiveExtras.js');
    assert.doesNotMatch(extras, /#(?:ec4899|f472b6|db2777|ff00ff|d946ef|e879f9)/i);
    assert.doesNotMatch(extras, /pink|magenta/i);
  });
});
