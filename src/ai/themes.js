// Seasonal and occasion themes ("Christmas songs", "karácsonyi zenék", "Halloween party", "wedding").
// A theme is about the songs, not a club style: it brings its own genre tags, a wide tempo window, high
// familiarity and search queries that name well-known individual songs. Shared by the free-text parser
// (src/engine/journey.js), the AI prompt (journeySpec.js), the AI plan merge (applyThemeToSpec) and track
// selection (title words). Environment-neutral: no imports.

const HU_LETTERS = 'a-záéíóöőúüű';

/**
 * Each theme:
 *   id, tag            the word used to flavour a named genre ("christmas house")
 *   words              English words/phrases in the listener's text (lower case, whole words)
 *   huWords            Hungarian stems (any suffix allowed), translated to `en` by journey.js
 *   genres             genre tags for a set of the theme's own songs; chillGenres / partyGenres by energy
 *   bpm                a realistic, wide tempo window for those songs
 *   energy             the default energy level when the text names none
 *   familiarity        crowd-pleasers
 *   queries            artist + song searches (well-known songs, no "1 hour mix" videos)
 *   chillQueries       softer picks for a calm set (optional)
 *   huQueries          songs for Hungarian text (optional)
 *   titleWords         words in a track's title/album that mark it as belonging to the theme (optional)
 */
export const THEMES = [
  {
    id: 'christmas', tag: 'christmas', en: 'christmas',
    // "holiday", "festive", "santa" and "noel" alone also mean a vacation, Santa Monica or Noel Gallagher: only
    // phrases that clearly mean the season count.
    words: ['christmas', 'xmas', 'x-mas', 'x mas', 'navidad', 'yuletide', 'holiday season', 'holiday songs', 'holiday song',
      'holiday music', 'holiday classics', 'holiday hits', 'holiday party', 'holiday playlist', 'happy holidays',
      'festive songs', 'festive music', 'festive season'],
    huWords: ['karácsony', 'mikulás', 'szenteste'],
    genres: ['christmas pop', 'christmas classics'],
    chillGenres: ['christmas classics', 'christmas jazz'],
    partyGenres: ['christmas pop', 'christmas party'],
    bpm: [88, 140], energy: 0.6, familiarity: 0.85,
    queries: [
      'Mariah Carey All I Want for Christmas Is You', 'Wham! Last Christmas', 'Brenda Lee Rockin Around the Christmas Tree',
      'Bobby Helms Jingle Bell Rock', 'Ariana Grande Santa Tell Me', 'Michael Buble It\'s Beginning to Look a Lot Like Christmas',
      'Shakin Stevens Merry Christmas Everyone', 'Chris Rea Driving Home for Christmas', 'Jose Feliciano Feliz Navidad',
      'Band Aid Do They Know It\'s Christmas', 'Justin Bieber Mistletoe', 'Kelly Clarkson Underneath the Tree',
    ],
    chillQueries: [
      'Nat King Cole The Christmas Song', 'Bing Crosby White Christmas', 'Michael Buble Have Yourself a Merry Little Christmas',
      'Frank Sinatra Let It Snow', 'Dean Martin Baby It\'s Cold Outside', 'Norah Jones Christmas Calling',
      'Chris Rea Driving Home for Christmas', 'Ella Fitzgerald Sleigh Ride',
    ],
    huQueries: ['Kis karácsony nagy karácsony', 'Mennyből az angyal', 'Csendes éj'],
    titleWords: ['christmas', 'xmas', 'x-mas', 'santa', 'jingle', 'sleigh', 'mistletoe', 'reindeer', 'navidad', 'noel',
      'let it snow', 'winter wonderland', 'silent night', 'karácsony', 'mikulás', 'csendes éj'],
  },
  {
    id: 'halloween', tag: 'halloween', en: 'halloween',
    words: ['halloween', 'spooky', 'spooktacular'],
    genres: ['halloween party', 'halloween pop', 'pop'],
    bpm: [90, 135], energy: 0.7, familiarity: 0.8,
    queries: [
      'Michael Jackson Thriller', 'Ray Parker Jr. Ghostbusters', 'Bobby Pickett Monster Mash', 'Rockwell Somebody\'s Watching Me',
      'Oingo Boingo Dead Man\'s Party', 'Warren Zevon Werewolves of London', 'Blue Oyster Cult Don\'t Fear the Reaper',
      'Siouxsie and the Banshees Spellbound', 'Billie Eilish bury a friend', 'Kanye West Monster',
    ],
    titleWords: ['halloween', 'spooky', 'monster', 'ghost', 'zombie', 'thriller', 'witch', 'vampire', 'werewolf'],
  },
  {
    id: 'new-years-eve', tag: 'new years eve', en: 'new years eve',
    // Not "new year" alone ("new year new me workout").
    words: ['new year\'s eve', 'new years eve', 'new year eve', 'nye', 'silvester', 'countdown party', 'new year\'s party',
      'new years party', 'new year party'],
    huWords: ['szilveszter', 'újév', 'évbúcsúztató'],
    genres: ['new years eve party', 'party anthems', 'dance pop'],
    bpm: [100, 130], energy: 0.8, familiarity: 0.85,
    queries: [
      'Kool & The Gang Celebration', 'Prince 1999', 'Black Eyed Peas I Gotta Feeling', 'Avicii Levels',
      'Daft Punk One More Time', 'Pitbull Give Me Everything', 'Calvin Harris Feel So Close', 'ABBA Happy New Year',
      'Mark Ronson Uptown Funk', 'Swedish House Mafia Don\'t You Worry Child',
    ],
    titleWords: ['new year', 'auld lang syne', 'szilveszter', 'boldog új év'],
  },
  {
    id: 'wedding', tag: 'wedding', en: 'wedding',
    words: ['wedding', 'weddings', 'wedding party'],
    huWords: ['lagzi', 'esküvő', 'lakodalom', 'lakodalmas'],
    genres: ['wedding songs', 'dance pop', 'disco'],
    bpm: [90, 130], energy: 0.7, familiarity: 0.9,
    queries: [
      'Kool & The Gang Celebration', 'Bruno Mars Marry You', 'Earth Wind & Fire September', 'ABBA Dancing Queen',
      'Whitney Houston I Wanna Dance with Somebody', 'Justin Timberlake Can\'t Stop the Feeling', 'Pharrell Williams Happy',
      'Ed Sheeran Perfect', 'Shania Twain Man! I Feel Like a Woman', 'Beyonce Crazy in Love',
    ],
  },
  {
    id: 'birthday', tag: 'birthday', en: 'birthday',
    words: ['birthday', 'birthday party', 'bday', 'b-day'],
    huWords: ['szülinap', 'születésnap'],
    genres: ['birthday party', 'party pop', 'dance pop'],
    bpm: [95, 130], energy: 0.72, familiarity: 0.85,
    queries: [
      'Stevie Wonder Happy Birthday', '50 Cent In Da Club', 'Katy Perry Birthday', 'Kool & The Gang Celebration',
      'Pharrell Williams Happy', 'Mark Ronson Uptown Funk', 'Black Eyed Peas I Gotta Feeling', 'The Beatles Birthday',
    ],
    titleWords: ['birthday', 'szülinap', 'születésnap'],
  },
];

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = (w) => new RegExp(`(^|[^a-z${HU_LETTERS.slice(3)}])${escapeRegExp(w)}(?=[^a-z${HU_LETTERS.slice(3)}]|$)`);
const huRe = (stem) => new RegExp(`(^|[^${HU_LETTERS}])${escapeRegExp(stem)}[${HU_LETTERS}-]*(?=[^${HU_LETTERS}]|$)`);

for (const th of THEMES) {
  // Longest first, so "new year's eve" is removed before "new year".
  th.wordRes = [...th.words].sort((a, b) => b.length - a.length).map((w) => [w, wordRe(w)]);
  th.huRes = (th.huWords || []).map(huRe);
  th.titleRes = (th.titleWords || []).map(wordRe);
}

/** Hungarian theme stems → the English theme word (used by journey.js' Hungarian table). */
export const HUNGARIAN_THEME_SYNONYMS = THEMES.flatMap((th) => (th.huWords || []).map((stem) => [stem, th.en]));

const lower = (text) => String(text || '').toLowerCase().replace(/[’`]/g, '\'');

/** The theme a vibe text names (English or Hungarian), or null. First listed theme wins. */
export function detectTheme(text) {
  const t = ` ${lower(text)} `;
  return THEMES.find((th) => th.wordRes.some(([, re]) => re.test(t)) || th.huRes.some((re) => re.test(t))) || null;
}

/** True when the text uses one of the theme's Hungarian words (for Hungarian song suggestions). */
export function themeIsHungarian(theme, text) {
  return Boolean(theme?.huRes?.some((re) => re.test(` ${lower(text)} `)));
}

/** The text with the theme's words removed (so "christmas house" leaves "house"). */
export function stripThemeWords(theme, text) {
  let out = ` ${lower(text)} `;
  for (const [, re] of theme.wordRes) out = out.replace(new RegExp(re.source, 'g'), '$1 ');
  return out.replace(/\s+/g, ' ').trim();
}

// Plain genres a theme set also uses; they never mark a theme on their own ("party pop" is also an ordinary party tag).
const GENERIC = new Set(['pop', 'dance pop', 'disco', 'party pop', 'party anthems']);

// Song genres (not club styles): "christmas pop" or "christmas jazz" means the theme's own songs in that style,
// not remixes of them. Only dance genres get the remix treatment ("christmas house").
const SONG_GENRES = new Set(['pop', 'dance pop', 'jazz', 'r&b', 'soul', 'neo soul', 'funk', 'hip-hop', 'rap', 'indie',
  'indie electronic', 'latin', 'reggaeton', 'afrobeats', 'rock', 'country', 'folk', 'classical', 'acoustic', 'swing',
  'gospel', 'blues']);
// Companion tags the parser adds next to a song genre ("pop" gives "pop, dance pop"): no theme tag of their own.
const SONG_COMPANIONS = new Set(['dance pop', 'neo soul', 'indie electronic', 'reggaeton']);

/** True for a song style ("pop", "jazz", "r&b") as opposed to a dance genre ("house", "techno"). */
export function isSongGenre(genre) {
  return SONG_GENRES.has(String(genre || '').toLowerCase());
}

/** The tags that mark a theme's own songs ("christmas pop", "halloween party"). */
function themeTags(theme) {
  return [...theme.genres, ...(theme.chillGenres || []), ...(theme.partyGenres || [])].filter((g) => !GENERIC.has(g));
}

/** The theme a list of genre tags belongs to ("christmas pop", "christmas house"), or null. */
export function themeOfGenres(genres) {
  const list = (Array.isArray(genres) ? genres : []).map((g) => String(g || '').toLowerCase());
  return THEMES.find((th) => list.some((g) => themeTags(th).includes(g) || g.startsWith(`${th.tag} `))) || null;
}

/** True when a genre tag is one of a theme's own song tags, also in a song style ("christmas r&b"), not a dance genre. */
export function isPureThemeGenre(genre) {
  const g = String(genre || '').toLowerCase();
  return THEMES.some((th) => themeTags(th).includes(g)
    || (g.startsWith(`${th.tag} `) && SONG_GENRES.has(g.slice(th.tag.length + 1))));
}

/** The wide tempo window of the theme whose own song tags appear in `genres`, or null. */
export function themeBpmFor(genres) {
  for (const g of Array.isArray(genres) ? genres : []) {
    if (!isPureThemeGenre(g)) continue;
    const th = themeOfGenres([g]);
    if (th) return [...th.bpm];
  }
  return null;
}

/**
 * True when the track's title or album names the theme that the target genres ask for
 * ("Last Christmas" for a Christmas set). Library files are rarely tagged "christmas pop".
 */
export function trackMatchesTheme(track, targetGenres) {
  const th = themeOfGenres(targetGenres);
  if (!th || !th.titleRes.length || !track) return false;
  const text = ` ${lower(`${track.title || ''} ${track.album || ''}`)} `;
  return th.titleRes.some((re) => re.test(text));
}

/** Genre tags for a theme at an energy level, flavouring any genres the listener named ("christmas house"). */
export function themeGenres(theme, named = [], energy = theme.energy) {
  const flavour = (g) => (g.startsWith(`${theme.tag} `) ? g : `${theme.tag} ${g}`);
  const dance = named.filter((g) => !isSongGenre(g));
  if (dance.length) {
    const flavoured = dance.slice(0, 3).map(flavour);
    return [...new Set([...flavoured, ...dance])];
  }
  // A song style ("christmas pop", "christmas jazz") leads the theme's own tags.
  const styles = named.filter((g) => !SONG_COMPANIONS.has(g)).slice(0, 2).map(flavour);
  let base = theme.genres;
  if (energy < 0.42 && theme.chillGenres) base = theme.chillGenres;
  else if (energy > 0.75 && theme.partyGenres) base = theme.partyGenres;
  return [...new Set([...styles, ...base])];
}

/** Search queries for a theme: famous songs, or remixes of them when a dance genre was named. */
export function themeQueries(theme, { named: namedIn = [], energy = theme.energy, hungarian = false, max = 12 } = {}) {
  const out = [];
  const named = namedIn.filter((g) => !isSongGenre(g));
  if (named.length) {
    for (const g of named.slice(0, 2)) out.push(`${theme.tag} ${g} remix`, `${theme.tag} ${g}`);
    for (const q of theme.queries.slice(0, 4)) out.push(`${q} ${named[0]} remix`);
  } else {
    if (hungarian && theme.huQueries) out.push(...theme.huQueries);
    const songs = energy < 0.42 && theme.chillQueries ? [...theme.chillQueries, ...theme.queries] : theme.queries;
    out.push(...songs);
  }
  return [...new Set(out)].slice(0, max);
}
