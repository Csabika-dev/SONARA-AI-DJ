// Seasonal and occasion themes ("Christmas songs", "karácsonyi zenék"): the parser, the AI prompt and the merge of
// an AI plan, and track selection by title.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { applyThemeToSpec, journeyFromSpec, parseMoodText } from '../src/engine/journey.js';
import { THEMES, detectTheme, themeBpmFor, trackMatchesTheme } from '../src/ai/themes.js';
import { scoreCandidate } from '../src/engine/selector.js';
import { prefilter } from '../src/providers/localCatalog.js';
import { LOCAL_SYSTEM_PROMPT, SYSTEM_PROMPT, buildUserMessage, normalizeSpec } from '../src/ai/journeySpec.js';
import { DJSession } from '../src/engine/session.js';

const allGenres = (spec) => new Set(spec.segments.flatMap((g) => g.genres));
const avgEnergy = (spec) => spec.segments.reduce((s, g) => s + g.share * (g.energyStart + g.energyEnd) / 2, 0);
const XMAS_BPM = THEMES.find((t) => t.id === 'christmas').bpm;
const CLUB = new Set(['house', 'melodic techno', 'techno', 'tech house', 'deep house', 'melodic house']);

describe('themes: detection', () => {
  test('Christmas words in English and Hungarian', () => {
    for (const text of ['Christmas songs', 'xmas party', 'X-mas hits', 'holiday music', 'Happy holidays!', 'karácsonyi zenék',
      'Karácsony', 'mikulás buli', 'festive songs']) {
      assert.equal(detectTheme(text)?.id, 'christmas', text);
    }
  });

  test('other occasions, and no theme for ordinary vibes', () => {
    assert.equal(detectTheme('Halloween party')?.id, 'halloween');
    assert.equal(detectTheme("New Year's Eve bangers")?.id, 'new-years-eve');
    assert.equal(detectTheme('szilveszteri buli')?.id, 'new-years-eve');
    assert.equal(detectTheme('lagzi')?.id, 'wedding');
    assert.equal(detectTheme('esküvői zenék')?.id, 'wedding');
    assert.equal(detectTheme('szülinapi buli')?.id, 'birthday');
    for (const text of ['deep house', 'late-night drive', 'an adventure soundtrack', 'nyugis', 'sunday morning']) {
      assert.equal(detectTheme(text), null, text);
    }
  });

  test('words that also mean something else do not start a theme on their own', () => {
    for (const text of ['summer holiday beach vibes', 'holiday in ibiza deep house', 'santa monica sunset drive',
      'santa cruz surf rock', 'noel gallagher oasis britpop', 'festive techno', 'hotel reception lounge',
      'new year new me workout']) {
      assert.equal(detectTheme(text), null, text);
      assert.ok(![...allGenres(parseMoodText(text))].some((g) => /christmas|wedding|new years/.test(g)), text);
    }
  });
});

describe('parseMoodText: themes', () => {
  test('"Christmas songs" plans Christmas pop, not a house / melodic techno set', () => {
    const spec = parseMoodText('Christmas songs');
    const g = allGenres(spec);
    assert.ok(g.has('christmas pop'), [...g].join(','));
    for (const club of CLUB) assert.ok(!g.has(club), `no ${club}`);
    assert.ok(spec.familiarity >= 0.8, 'crowd-pleasers');
    for (const s of spec.segments) {
      assert.ok(s.bpmMin <= 92 && s.bpmMax >= 135, `wide tempo window, got ${s.bpmMin}-${s.bpmMax}`);
    }
    assert.ok(spec.searchQueries.some((q) => /Mariah Carey All I Want for Christmas/i.test(q)));
    assert.ok(spec.searchQueries.some((q) => /Wham! Last Christmas/i.test(q)));
    assert.ok(spec.searchQueries.every((q) => !/\b(mix|1 hour|hour)\b/i.test(q)), 'individual songs, not mixes');
    assert.equal(spec.label, 'Christmas songs');
  });

  test('xmas, x-mas and holiday give the same Christmas plan', () => {
    for (const text of ['xmas', 'x-mas songs', 'holiday music']) {
      assert.ok(allGenres(parseMoodText(text)).has('christmas pop'), text);
    }
  });

  test('Hungarian "karácsonyi zenék" plans Christmas songs with Hungarian classics first', () => {
    const spec = parseMoodText('karácsonyi zenék');
    assert.ok(allGenres(spec).has('christmas pop'));
    assert.equal(spec.label, 'Karácsonyi zenék');
    assert.match(spec.searchQueries[0], /karácsony|angyal|Csendes/i);
    assert.ok(spec.searchQueries.some((q) => /Last Christmas/.test(q)), 'international hits too');
    assert.ok(!parseMoodText('Christmas songs').searchQueries.some((q) => /Mennyből/.test(q)), 'English text: no Hungarian songs');
  });

  test('"christmas house" is Christmas-flavoured house with remix queries and a house tempo', () => {
    const spec = parseMoodText('christmas house');
    const g = allGenres(spec);
    assert.ok(g.has('christmas house') && g.has('house'), [...g].join(','));
    assert.ok(spec.searchQueries.includes('christmas house remix'));
    assert.ok(spec.searchQueries.some((q) => /Last Christmas house remix/.test(q)));
    for (const s of spec.segments) assert.ok(s.bpmMin >= 110 && s.bpmMax <= 135, `${s.bpmMin}-${s.bpmMax}`);
  });

  test('"chill christmas" (and "nyugis karácsonyi zenék") is softer: classics, calm queries', () => {
    for (const text of ['chill christmas', 'nyugis karácsonyi zenék']) {
      const spec = parseMoodText(text);
      assert.ok(avgEnergy(spec) < avgEnergy(parseMoodText('christmas songs')) - 0.15, text);
      assert.ok(allGenres(spec).has('christmas classics'), text);
      assert.ok(spec.searchQueries.some((q) => /White Christmas|The Christmas Song/.test(q)), text);
    }
  });

  test('"xmas party" lifts the energy; phases still work with a theme', () => {
    assert.ok(avgEnergy(parseMoodText('xmas party')) > avgEnergy(parseMoodText('xmas')));
    const spec = parseMoodText('start with chill christmas songs and build into christmas house');
    assert.ok(spec.segments[0].genres.includes('christmas classics'));
    assert.ok(spec.segments.at(-1).genres.includes('christmas house'));
    assert.ok(spec.segments.at(-1).energyEnd > spec.segments[0].energyStart);
    assert.ok(spec.searchQueries.some((q) => /remix/.test(q)) && spec.searchQueries.some((q) => /White Christmas|Christmas Song/.test(q)));
  });

  test('a song style with the theme ("christmas pop", "christmas jazz") means the theme songs, not remixes', () => {
    for (const [text, tag] of [['christmas pop', 'christmas pop'], ['christmas jazz', 'christmas jazz'], ['christmas rnb', 'christmas r&b']]) {
      const spec = parseMoodText(text);
      assert.ok(allGenres(spec).has(tag), text);
      assert.ok(!spec.searchQueries.some((q) => /remix/.test(q)), `${text}: no remixes`);
      assert.ok(spec.familiarity >= 0.8, text);
      assert.ok(spec.segments.every((s) => s.bpmMin <= 92 && s.bpmMax >= 135), text);
    }
    assert.ok(parseMoodText('christmas pop').searchQueries.some((q) => /Mariah Carey All I Want for Christmas Is You$/.test(q)));
  });

  test('in a two-part set the theme stays with the part that names it', () => {
    for (const text of ['start with deep house and build into christmas songs', 'kezdj deep house-zal aztán karácsonyi zenék']) {
      const spec = parseMoodText(text);
      assert.deepEqual(spec.segments[0].genres, ['deep house'], text);
      assert.ok(spec.segments.at(-1).genres.includes('christmas pop'), text);
      assert.ok(spec.searchQueries.includes('deep house'), text);
      assert.ok(!spec.searchQueries.some((q) => /deep house remix/.test(q)), text);
    }
  });

  test('between two parts of the same theme the bridge stays in the theme, and a pushed-up part gets party tags', () => {
    const spec = parseMoodText('start with christmas classics then build into christmas dance');
    for (const s of spec.segments) assert.ok(s.genres.every((g) => g.startsWith('christmas ')), s.genres.join(','));
    assert.ok(spec.segments.at(-1).genres.includes('christmas party'));
  });

  test('other occasions: Halloween, New Year\'s Eve, wedding, birthday', () => {
    assert.ok(parseMoodText('Halloween party').searchQueries.some((q) => /Thriller/.test(q)));
    assert.ok(allGenres(parseMoodText('szilveszteri buli')).has('party anthems'));
    assert.ok(parseMoodText('lagzi').familiarity >= 0.85);
    assert.ok(parseMoodText('birthday party').searchQueries.some((q) => /Birthday/.test(q)));
  });

  test('a themed spec becomes a valid journey and ordinary texts are unchanged', () => {
    const j = journeyFromSpec(parseMoodText('Christmas songs'), { moodId: 'custom', text: 'Christmas songs' });
    assert.ok(j.segments.every((s) => s.genres.includes('christmas pop') && s.bpm[0] <= 92 && s.bpm[1] >= 135));
    assert.ok(j.familiarity >= 0.8);
    assert.deepEqual([...allGenres(parseMoodText('deep house'))], ['deep house']);
  });
});

describe('AI planner: themes', () => {
  // What the live set got for "Christmas songs": the generic club answer.
  const CLUB_SPEC = {
    label: 'Warm groove',
    segments: [
      { share: 0.5, genres: ['house'], energyStart: 0.5, energyEnd: 0.65, bpmMin: 120, bpmMax: 126 },
      { share: 0.5, genres: ['melodic techno'], energyStart: 0.65, energyEnd: 0.75, bpmMin: 122, bpmMax: 126 },
    ],
    familiarity: 0.4,
    searchQueries: ['deep house', 'Bicep Glue'],
  };

  test('the system prompt explains seasonal and occasion themes', () => {
    for (const prompt of [SYSTEM_PROMPT, LOCAL_SYSTEM_PROMPT]) {
      assert.match(prompt, /Christmas/);
      assert.match(prompt, /christmas pop/);
      assert.match(prompt, /karácsony/);
      assert.match(prompt, /christmas house remix/);
      assert.match(prompt, /familiarity around 0\.8/);
    }
  });

  test('the user message names the theme (also for Hungarian text); ordinary text has no theme line', () => {
    assert.match(buildUserMessage({ moodId: 'custom', text: 'Christmas songs' }), /Theme: christmas\./);
    assert.match(buildUserMessage({ moodId: 'club', text: 'karácsonyi zenék' }), /Theme: christmas\./);
    assert.doesNotMatch(buildUserMessage({ moodId: 'custom', text: 'deep house' }), /Theme:/);
  });

  test('validation keeps theme genres, wide tempo windows and song queries', () => {
    const spec = normalizeSpec({
      label: 'Xmas', familiarity: 0.9, searchQueries: ['Wham! Last Christmas'],
      segments: [{ share: 1, genres: ['Christmas Pop', 'christmas classics'], energyStart: 0.5, energyEnd: 0.6, bpmMin: 90, bpmMax: 140 }],
    });
    assert.deepEqual(spec.segments[0].genres, ['christmas pop', 'christmas classics']);
    assert.deepEqual([spec.segments[0].bpmMin, spec.segments[0].bpmMax], [90, 140]);
    const j = journeyFromSpec(applyThemeToSpec(spec, 'Christmas songs'), { moodId: 'custom', text: 'Christmas songs' });
    assert.deepEqual(j.segments[0].genres, ['christmas pop', 'christmas classics']);
    assert.deepEqual(j.segments[0].bpm, XMAS_BPM);
  });

  test('a plan that ignored the theme is replaced by the themed plan', () => {
    const merged = applyThemeToSpec(CLUB_SPEC, 'Christmas songs');
    const g = allGenres(merged);
    assert.ok(g.has('christmas pop') && !g.has('house') && !g.has('melodic techno'), [...g].join(','));
    assert.ok(merged.familiarity >= 0.8);
    assert.ok(merged.searchQueries.some((q) => /Last Christmas/.test(q)));
  });

  test('a themed AI plan is kept and gains the theme\'s songs, tempo window and familiarity', () => {
    const ai = {
      label: 'Sleigh bells', familiarity: 0.5, searchQueries: ['Pentatonix Hallelujah', 'Mariah Carey All I Want for Christmas Is You'],
      segments: [{ share: 1, genres: ['christmas pop'], energyStart: 0.5, energyEnd: 0.7, bpmMin: 110, bpmMax: 120 }],
    };
    const merged = applyThemeToSpec(ai, 'xmas');
    assert.equal(merged.label, 'Sleigh bells');
    assert.equal(merged.searchQueries[0], 'Pentatonix Hallelujah', 'the AI picks come first');
    assert.ok(merged.searchQueries.some((q) => /Wham! Last Christmas/.test(q)));
    assert.ok(merged.searchQueries.length <= 12);
    assert.deepEqual([merged.segments[0].bpmMin, merged.segments[0].bpmMax], XMAS_BPM);
    assert.ok(merged.familiarity >= 0.7);
    assert.equal(ai.segments[0].bpmMin, 110, 'the input is not mutated');
  });

  test('a house plan with a few Christmas searches is replaced for a pure theme request', () => {
    const ai = { ...CLUB_SPEC, searchQueries: ['Wham! Last Christmas', 'Mariah Carey All I Want for Christmas Is You'] };
    const merged = applyThemeToSpec(ai, 'Christmas songs');
    const g = allGenres(merged);
    assert.ok(g.has('christmas pop') && !g.has('house'), [...g].join(','));
    assert.deepEqual([merged.segments[0].bpmMin, merged.segments[0].bpmMax], XMAS_BPM);
  });

  test('"christmas house" from the AI keeps its house tempo; texts without a theme pass through untouched', () => {
    const ai = {
      label: 'Xmas house', familiarity: 0.5, searchQueries: ['christmas house remix', 'Last Christmas house remix'],
      segments: [{ share: 1, genres: ['christmas house', 'house'], energyStart: 0.6, energyEnd: 0.75, bpmMin: 122, bpmMax: 126 }],
    };
    const merged = applyThemeToSpec(ai, 'christmas house');
    assert.deepEqual([merged.segments[0].bpmMin, merged.segments[0].bpmMax], [122, 126]);
    assert.equal(merged.familiarity, 0.5);
    assert.equal(applyThemeToSpec(CLUB_SPEC, 'deep house'), CLUB_SPEC);
  });

  test('the session applies the theme to a planner reply that ignored it', async () => {
    const tracks = Array.from({ length: 8 }, (_, i) => ({
      id: `t${i}`, provider: 'local', title: `Song ${i}`, artist: `Artist ${i}`, album: '', duration: 300, artwork: null,
      genres: ['pop'], bpm: 110, key: '8A', energy: 0.6, danceability: 0.7, popularity: 0.5, estimated: false,
      structure: { beatOffset: 0, introEnd: 30, outroStart: 240, drops: [], breakdowns: [], phraseBeats: 32 },
    }));
    const catalog = {
      id: 'local', capabilities: { tempo: true, eq: true, fx: true },
      discover: async (target, { exclude }) => tracks.filter((t) => !exclude.has(t.id)),
      prepare: async (t) => ({ ...t, prepared: true }), lookup: async () => [],
    };
    const decks = { A: { track: null, pos: 0, playing: false }, B: { track: null, pos: 0, playing: false } };
    const performer = {
      capabilities: { tempo: true, eq: true, fx: true }, decks,
      async load(deck, track, { cue = 0 } = {}) { decks[deck] = { track, pos: cue, playing: false }; },
      play(d) { decks[d].playing = true; }, pause() {}, resume() {}, stop(d) { decks[d].playing = false; },
      position(d) { return decks[d].pos; }, duration(d) { return decks[d].track?.duration ?? 0; }, isPlaying(d) { return decks[d].playing; },
      runTransition() { return Promise.resolve(); }, automate() {}, onError() {}, onEnded() {},
    };
    const planner = { planJourney: async () => CLUB_SPEC };
    let t = 1_000_000;
    const session = new DJSession({ catalog, performer, planner, clock: { now: () => t }, rng: () => 0.5 });
    await session.start({ moodId: 'custom', text: 'Christmas songs' });
    const genres = new Set(session.journey.segments.flatMap((s) => s.genres));
    assert.ok(genres.has('christmas pop') && !genres.has('house'), [...genres].join(','));
    session.stop();
  });
});

describe('selection: theme by title', () => {
  const target = { genres: ['christmas pop', 'christmas classics'], bpm: XMAS_BPM, energy: 0.6 };
  const track = (title, genres = ['pop'], album = '') => ({ id: title, title, artist: 'X', album, genres, bpm: 110, energy: 0.6 });

  test('a title naming the theme counts as a genre match', () => {
    assert.ok(trackMatchesTheme(track('Last Christmas'), target.genres));
    assert.ok(trackMatchesTheme(track('Jingle Bell Rock'), target.genres));
    assert.ok(trackMatchesTheme(track('Song', ['pop'], 'Merry Christmas'), target.genres), 'album title');
    assert.ok(!trackMatchesTheme(track('Blinding Lights'), target.genres));
    assert.ok(!trackMatchesTheme(track('Last Christmas'), ['house']), 'no theme asked for');
    assert.equal(scoreCandidate(track('Last Christmas'), { target }).parts.genre, 1);
    assert.ok(scoreCandidate(track('Blinding Lights'), { target }).parts.genre < 1);
  });

  test('library prefilter puts Christmas titles in the first tier', () => {
    const lib = [track('Blinding Lights', ['synthwave']), track('Levels', ['edm']), track('Last Christmas', ['rock']), track('Santa Tell Me', ['r&b'])];
    const pool = prefilter(lib, target, 2, () => 0.5);
    assert.deepEqual(pool.map((t) => t.title).sort(), ['Last Christmas', 'Santa Tell Me']);
  });

  test('theme tempo windows only apply to the theme\'s own tags', () => {
    assert.deepEqual(themeBpmFor(['christmas pop']), XMAS_BPM);
    assert.equal(themeBpmFor(['christmas house', 'house']), null);
    assert.equal(themeBpmFor(['pop', 'dance pop']), null);
  });
});
