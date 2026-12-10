// Deck doctor (web/deckDoctor.js), inbox names (server/library.js), the YouTube "not the song" filter, power source
// parsing and the browser GPU check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDeckDoctor, isStuck } from '../web/deckDoctor.js';
import { cleanSongName } from '../server/library.js';
import { isNotTheSong } from '../src/providers/youtubeCatalog.js';
import { parseBatteryStatus } from '../server/power.js';
import { browserOffNvidia } from '../web/browserGpu.js';

const flush = () => new Promise((r) => setImmediate(r));

const DEAD = 'Deck A is not responding yet (tab still loading?).';

test('isStuck: only a deck problem in the status counts, never a slow start', () => {
  assert.equal(isStuck({ running: true, paused: false, track: null, status: DEAD }), true);
  assert.equal(isStuck({ running: true, paused: false, track: { title: 'x' }, status: 'The tab "SONARA Deck B" stopped responding; reloading it.' }), true);
  assert.equal(isStuck({ running: true, paused: true, track: null, status: DEAD }), false);
  assert.equal(isStuck({ running: true, paused: false, track: null, status: 'Planning the journey' }), false);
  assert.equal(isStuck({ running: true, paused: false, track: null, status: 'Finding music' }), false);
  assert.equal(isStuck({ running: false, track: null, status: DEAD }), false);
});

test('deck doctor escalates: soft repair, hard repair, then fallback', async () => {
  let t = 0;
  const calls = [];
  const doctor = createDeckDoctor({
    clock: { now: () => t },
    repair: async ({ hard }) => { calls.push(hard ? 'hard' : 'soft'); },
    fallback: async () => { calls.push('fallback'); },
    notify: (k) => calls.push(`notify:${k}`),
    softAfterMs: 10, hardAfterMs: 20, fallbackAfterMs: 30,
  });
  const stuck = { running: true, paused: false, track: null, status: DEAD };
  for (t = 0; t <= 40; t += 5) { doctor.check(stuck); await flush(); }
  assert.deepEqual(calls, ['notify:repairing', 'soft', 'notify:resetting', 'hard', 'notify:fallback', 'fallback']);
});

test('deck doctor keeps escalating while the status flickers between retries', async () => {
  let t = 0;
  const calls = [];
  const doctor = createDeckDoctor({
    clock: { now: () => t }, repair: async ({ hard }) => calls.push(hard ? 'hard' : 'soft'), fallback: async () => calls.push('fallback'),
    softAfterMs: 10, hardAfterMs: 20, fallbackAfterMs: 30, clearAfterMs: 8,
  });
  for (t = 0; t <= 40; t += 2) {
    doctor.check({ running: true, paused: false, track: null, status: t % 4 ? 'Looking for playable music' : DEAD });
    await flush();
  }
  assert.deepEqual(calls, ['soft', 'hard', 'fallback']);
  assert.equal(doctor.stage, 3);
});

test('deck doctor resets when a track plays, and does nothing for other sources', async () => {
  let t = 0;
  const calls = [];
  const doctor = createDeckDoctor({
    clock: { now: () => t }, repair: async () => calls.push('repair'), fallback: async () => calls.push('fallback'),
    notify: (k) => calls.push(k), softAfterMs: 10, hardAfterMs: 20, fallbackAfterMs: 30, clearAfterMs: 5,
  });
  const stuck = { running: true, paused: false, track: null, status: DEAD };
  doctor.check(stuck); t = 12; doctor.check(stuck); await flush();
  t = 14; doctor.check({ running: true, paused: false, track: { title: 'ok' }, status: 'Playing ok' });
  assert.equal(doctor.stage, 1, 'a short flicker does not count as fixed');
  t = 20; doctor.check({ running: true, paused: false, track: { title: 'ok' }, status: 'Playing ok' });
  assert.deepEqual(calls, ['repairing', 'repair', 'fixed']);
  assert.equal(doctor.stage, 0);
  t = 100;
  doctor.check(stuck, { capture: false });
  t = 200;
  doctor.check(stuck, { capture: false });
  assert.equal(doctor.stage, 0);
});

test('cleanSongName strips site prefixes, video noise and bad characters', () => {
  assert.equal(cleanSongName('savemp3.net - Wham! - Last Christmas (Official Video) [128 kbps]'), 'Wham! - Last Christmas');
  assert.equal(cleanSongName('Mariah_Carey_-_All_I_Want_For_Christmas_Is_You_(Lyrics)'), 'Mariah Carey - All I Want For Christmas Is You');
  assert.equal(cleanSongName('y2mate.com - Pentatonix - Hallelujah (Official Audio)'), 'Pentatonix - Hallelujah');
  assert.equal(cleanSongName('Frank Sinatra - Jingle Bells'), 'Frank Sinatra - Jingle Bells');
  assert.equal(cleanSongName('a:b?c'), 'abc');
  assert.equal(cleanSongName(''), 'Untitled');
});

test('isNotTheSong skips karaoke, covers and background-music uploads', () => {
  assert.equal(isNotTheSong({ title: 'Holly Jolly Christmas (Karaoke Version)', artist: 'Sing King' }), true);
  assert.equal(isNotTheSong({ title: 'Last Christmas (Cover)', artist: 'Someone' }), true);
  assert.equal(isNotTheSong({ title: 'WITHOUT YOU | Relax R&B Soul Hip-Hop Rap', artist: 'Alexander Music' }), true);
  assert.equal(isNotTheSong({ title: 'Deep House Mix - 1 Hour Loop', artist: 'DJ' }), true);
  assert.equal(isNotTheSong({ title: '【90s r&b playlist】r and b r&b music smooth rnb soul chill playlist', artist: 'Tokyo R&B Vibes Chill Soul Playlist 90s' }), true);
  assert.equal(isNotTheSong({ title: 'Kill Bill (vocal)', artist: 'Party Tyme' }), true);
  assert.equal(isNotTheSong({ title: 'Kill Bill', artist: 'SZA' }), false);
  // Practice uploads: the backing-track channel, the phrase anywhere in the title, versions without an instrument.
  assert.equal(isNotTheSong({ title: 'Am - Heavy Metal Classic', artist: 'Guitar Backing Tracks' }), true);
  assert.equal(isNotTheSong({ title: 'Heavy Metal Backing Track in E minor', artist: 'Someone' }), true);
  assert.equal(isNotTheSong({ title: 'Enter Sandman (Drumless)', artist: 'Drum Channel' }), true);
  assert.equal(isNotTheSong({ title: 'Paranoid - No Vocals', artist: 'Someone' }), true);
  assert.equal(isNotTheSong({ title: 'Back in Black', artist: 'AC/DC' }), false);
  assert.equal(isNotTheSong({ title: 'Master of Puppets (Remastered)', artist: 'Metallica' }), false);
  assert.equal(isNotTheSong({ title: 'The Trooper', artist: 'Iron Maiden' }), false);
  assert.equal(isNotTheSong({ title: 'All I Want for Christmas Is You (Official Video)', artist: 'Mariah Carey' }), false);
  assert.equal(isNotTheSong({ title: 'Right Now (Na Na Na)', artist: 'Akon' }), false);
  for (const [title, artist] of [['Chain Reaction', 'Diana Ross'], ['Nonstop', 'Drake'], ['24 Hours', 'x'], ['Tribute', 'Tenacious D'],
    ['Karaoke', 'Drake'], ['The Summoning', 'Sleep Token'], ['Cover Me', 'Bruce Springsteen'], ['Study', 'x'], ['Hold On - Radio Edit', 'x']]) {
    assert.equal(isNotTheSong({ title, artist }), false, title);
  }
});

test('parseBatteryStatus', () => {
  assert.equal(parseBatteryStatus('1\r\n'), 'battery');
  assert.equal(parseBatteryStatus('2'), 'ac');
  assert.equal(parseBatteryStatus('none'), 'ac');
  assert.equal(parseBatteryStatus(''), 'unknown');
});

test('browserOffNvidia', () => {
  const nv = [{ name: 'NVIDIA GeForce RTX 5070 Ti Laptop GPU', vendor: 'nvidia' }, { name: 'AMD Radeon(TM) Graphics', vendor: 'amd' }];
  assert.equal(browserOffNvidia('ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', nv), true);
  assert.equal(browserOffNvidia('ANGLE (NVIDIA, NVIDIA GeForce RTX 5070 Ti Laptop GPU Direct3D11)', nv), false);
  assert.equal(browserOffNvidia('ANGLE (Intel, Intel(R) UHD Graphics)', [{ vendor: 'intel' }]), false);
  assert.equal(browserOffNvidia('', nv), false);
});
