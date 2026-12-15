// SONARA interface languages: English (default, and the fallback for any missing key) and Hungarian.
// Dependency-free and DOM-free at import time, so Node tests can use it. app.js calls initLanguage() at boot (stored
// choice, else the browser/device language: hu* -> Hungarian). Nothing here changes text that goes to phones or the
// server: commands, protocol fields and track titles stay as they are.
//
//   t(key, vars)      -> string in the current language, {var} interpolated; vars.count picks a plural form
//   L(key, vars)      -> a label marker: h() turns it into text / an attribute that follows language changes
//   localizeMessage() -> a known English message from the server, the DJ engine or a provider, in the current language

import en from './en.js';
import hu from './hu.js';

export const LANGUAGES = Object.freeze(['en', 'hu']);
export const DEFAULT_LANGUAGE = 'en';
export const LANG_KEY = 'sonara.lang';
/** What the EN | HU switch shows (each language's own name). */
export const LANGUAGE_NAMES = Object.freeze({ en: 'English', hu: 'Magyar' });

export const DICTIONARIES = Object.freeze({ en, hu });

let current = DEFAULT_LANGUAGE;
const listeners = new Set();

// ---------------------------------------------------------------- language choice

export const isLanguage = (v) => typeof v === 'string' && LANGUAGES.includes(v);

export function getLanguage() { return current; }

/** BCP 47 locale for number / date formatting in the current language. */
export function locale(lang = current) { return lang === 'hu' ? 'hu-HU' : 'en-US'; }

/**
 * The language a browser / device asks for: the first of navigator.languages (then navigator.language) that SONARA
 * has; hu, hu-HU, HU… -> 'hu'. Anything else -> 'en'.
 */
export function detectLanguage(nav = globalThis.navigator) {
  const list = [];
  try {
    if (Array.isArray(nav?.languages)) list.push(...nav.languages);
    if (typeof nav?.language === 'string') list.push(nav.language);
  } catch { /* unreadable navigator: default */ }
  for (const tag of list) {
    const base = String(tag || '').trim().toLowerCase().split(/[-_]/)[0];
    if (isLanguage(base)) return base;
  }
  return DEFAULT_LANGUAGE;
}

/** The remembered choice ({ get } storage with JSON values, like app.js's), or null. */
export function storedLanguage(storage) {
  try {
    const v = storage?.get(LANG_KEY);
    return isLanguage(v) ? v : null;
  } catch { return null; }
}

/**
 * Boot: the remembered choice, else the browser language. Sets <html lang> when a document is given.
 * -> the language in use
 */
export function initLanguage({ storage = null, navigator: nav = globalThis.navigator, document: doc = null } = {}) {
  const lang = storedLanguage(storage) || detectLanguage(nav);
  setLanguage(lang, { doc });
  return current;
}

/**
 * Switches the interface language: remembers it in `storage` (when given), updates every bound label and <html lang>,
 * then tells the listeners (views re-render their dynamic text). Unknown languages are ignored. -> the language in use
 */
export function setLanguage(lang, { storage = null, doc = globalThis.document } = {}) {
  if (!isLanguage(lang)) return current;
  if (storage) {
    try { storage.set(LANG_KEY, lang); } catch { /* storage disabled: the choice lasts for this page */ }
  }
  const changed = lang !== current;
  current = lang;
  try { if (doc?.documentElement) doc.documentElement.lang = lang; } catch { /* no document */ }
  if (!changed) return current;
  refreshBindings();
  for (const fn of [...listeners]) {
    try { fn(current); } catch { /* a broken view must not stop the switch */ }
  }
  return current;
}

/** fn(lang) after every language change. -> unsubscribe */
export function onLanguageChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// ---------------------------------------------------------------- lookup

const PLACEHOLDER = /\{(\w+)\}/g;
const pluralRules = new Map();

function pluralCategory(lang, n) {
  if (!pluralRules.has(lang)) {
    try { pluralRules.set(lang, new Intl.PluralRules(locale(lang))); } catch { pluralRules.set(lang, null); }
  }
  const rules = pluralRules.get(lang);
  if (rules) return rules.select(n);
  return n === 1 ? 'one' : 'other';
}

/** A dictionary entry is a string or plural forms { one, other, … }. -> the string for `vars.count`. */
function pickForm(entry, lang, vars) {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return null;
  const n = Number(vars?.count);
  const cat = Number.isFinite(n) ? pluralCategory(lang, n) : 'other';
  return entry[cat] ?? entry.other ?? entry.one ?? null;
}

export function interpolate(template, vars) {
  if (!vars) return template;
  return template.replace(PLACEHOLDER, (m, name) => (vars[name] === undefined || vars[name] === null ? m : String(vars[name])));
}

/** Is there an entry for `key` in `lang` (no English fallback)? */
export function hasKey(key, lang = current) {
  return Object.hasOwn(DICTIONARIES[lang] || {}, key);
}

/** `key` in `lang`, falling back to English, then to the key itself. */
export function tFor(lang, key, vars) {
  const dict = DICTIONARIES[lang] || DICTIONARIES[DEFAULT_LANGUAGE];
  let text = Object.hasOwn(dict, key) ? pickForm(dict[key], lang, vars) : null;
  if (text === null && lang !== DEFAULT_LANGUAGE && Object.hasOwn(en, key)) text = pickForm(en[key], DEFAULT_LANGUAGE, vars);
  if (text === null) return key;
  return interpolate(text, vars);
}

export function t(key, vars) { return tFor(current, key, vars); }

/** Every {placeholder} an entry uses (all plural forms together). */
export function placeholders(entry) {
  const forms = typeof entry === 'string' ? [entry] : entry && typeof entry === 'object' ? Object.values(entry) : [];
  const out = new Set();
  for (const f of forms) for (const m of String(f).matchAll(PLACEHOLDER)) out.add(m[1]);
  return [...out].sort();
}

/** 1234 -> "1,234" (en) / "1 234" (hu). */
export function formatNumber(n, lang = current) {
  const v = Number(n);
  if (!Number.isFinite(v)) return String(n);
  try { return v.toLocaleString(locale(lang)); } catch { return String(v); }
}

// ---------------------------------------------------------------- moods

/**
 * A preset mood's display name in the UI language (by id: genre names such as Techno or R&B stay as they are, the
 * descriptive ones are translated). Custom moods and unknown ids keep the label they carry (a journey label, the
 * listener's own words).
 */
export function moodName(mood) {
  if (!mood) return '';
  const key = `mood.${mood.id}`;
  if (mood.id && mood.id !== 'custom' && hasKey(key, DEFAULT_LANGUAGE)) return t(key);
  if (mood.id === 'custom' && (!mood.label || mood.label === 'Custom')) return t('mood.custom');
  return mood.label || '';
}

/** A preset mood's one-line description in the UI language (else the description it carries). */
export function moodDescription(mood) {
  if (!mood) return '';
  const key = `mood.${mood.id}.desc`;
  return mood.id && hasKey(key, DEFAULT_LANGUAGE) ? t(key) : (mood.description || '');
}

// ---------------------------------------------------------------- labels that follow language changes

const LABEL = Symbol('sonara.label');

/** A label marker for h(): text (child) or attribute (prop value) that is re-translated on every language change. */
export function L(key, vars) { return { [LABEL]: true, key, vars }; }

/** A computed label: fn() is called for the text now and after every language change (e.g. a mood name by id). */
export function Lx(fn) { return { [LABEL]: true, fn }; }

export const isLabel = (v) => Boolean(v && typeof v === 'object' && v[LABEL] === true);

/** Marker -> its current text; anything else -> unchanged. */
export function resolveLabel(v) {
  if (!isLabel(v)) return v;
  if (typeof v.fn === 'function') return String(v.fn() ?? '');
  return t(v.key, typeof v.vars === 'function' ? v.vars() : v.vars);
}

const bindings = new Set();
const makeRef = (node) => (typeof WeakRef === 'function' ? new WeakRef(node) : { deref: () => node });

/**
 * Keeps `node` in step with the language: apply(node, text) runs now and after every change, while the node exists.
 * -> unbind()
 */
export function bindLabel(node, label, apply) {
  const entry = { ref: makeRef(node), label, apply };
  bindings.add(entry);
  apply(node, resolveLabel(label));
  return () => bindings.delete(entry);
}

function refreshBindings() {
  for (const entry of [...bindings]) {
    const node = entry.ref.deref();
    if (!node) { bindings.delete(entry); continue; }
    try { entry.apply(node, resolveLabel(entry.label)); } catch { bindings.delete(entry); }
  }
}

/**
 * index.html's static text: [data-i18n="key"] sets the text, [data-i18n-attr="attr:key;attr2:key2"] attributes.
 * Bound, so they follow later language changes.
 */
export function applyDocumentLabels(root) {
  if (!root?.querySelectorAll) return;
  for (const el of root.querySelectorAll('[data-i18n]')) {
    bindLabel(el, L(el.getAttribute('data-i18n')), (n, text) => { if (n.textContent !== text) n.textContent = text; });
  }
  for (const el of root.querySelectorAll('[data-i18n-attr]')) {
    for (const pair of el.getAttribute('data-i18n-attr').split(';')) {
      const [attr, key] = pair.split(':').map((s) => s.trim());
      if (attr && key) bindLabel(el, L(key), (n, text) => n.setAttribute(attr, text));
    }
  }
}

// ---------------------------------------------------------------- messages written in English elsewhere

// Messages the UI shows as they come from the DJ engine (status line, transition sentences), the controller (failed
// commands), providers (YouTube Music capture) and the server (HTTP errors). Their source text stays English (phones
// and the protocol rely on it); the host page translates the ones it knows by pattern. Captured groups become {a},
// {b}, … and are themselves localised when they are a known message (e.g. a transition inside a status line).
// Track titles inside captures are kept as they are. Order matters: first match wins.
const MESSAGE_PATTERNS = [
  // DJ session status line (src/engine/session.js)
  [/^Ready$/, 'msg.ready'],
  [/^Planning the journey$/, 'msg.planning'],
  [/^Re-planning the journey$/, 'msg.replanning'],
  [/^Finding music$/, 'msg.findingMusic'],
  [/^Tuning in the radio$/, 'msg.radioTuning'],
  [/^Back to the mood$/, 'msg.radioBackToMood'],
  [/^Looking for playable music$/, 'msg.lookingPlayable'],
  [/^Stopped$/, 'msg.stopped'],
  [/^Paused$/, 'msg.paused'],
  [/^Resumed$/, 'msg.resumed'],
  [/^Skipping: choosing the next track$/, 'msg.skippingChoosing'],
  [/^Skipping: (.+)$/s, 'msg.skipping', ['transition']],
  [/^Waiting for an ad to finish before (.+)$/s, 'msg.waitingAd', ['transition']],
  [/^The next song is not ready yet: playing this one on in techno style$/, 'msg.encoreTechno'],
  [/^The next song is not ready yet: playing this one on$/, 'msg.encore'],
  [/^Playing (.+)$/s, 'msg.playing', ['raw']],
  [/^Picking the first track…$/, 'msg.pickingFirst'],
  // Transition sentences (src/engine/transitions.js describeTransition)
  [/^Smooth blend into (.+)$/s, 'msg.tr.blend', ['title']],
  [/^Bass swap into (.+)$/s, 'msg.tr.bassSwap', ['title']],
  [/^Filter sweep into (.+)$/s, 'msg.tr.filter', ['title']],
  [/^Echo out, then (.+)$/s, 'msg.tr.echoOut', ['title']],
  [/^Straight cut into (.+)$/s, 'msg.tr.cut', ['title']],
  [/^Crossfade into (.+)$/s, 'msg.tr.crossfade', ['title']],
  [/^Mixing into (.+)$/s, 'msg.tr.mixing', ['title']],
  // Controller (web/controller.js) and session errors
  [/^Click once in the SONARA page to enable audio \(the browser blocks sound until you do\)\.$/, 'msg.audioLocked'],
  [/^Sound shaping needs "Your music": YouTube audio can't be processed outside its player\.$/, 'msg.youtubeSound'],
  [/^The DJ is not ready yet$/, 'msg.notReady'],
  [/^Nothing is playing — start a session first$/, 'msg.nothingPlaying'],
  [/^Nothing is playing: start a set first$/, 'msg.nothingPlaying'],
  [/^Nothing is playing$/, 'msg.nothingPlayingShort'],
  [/^Taste learning isn't available on this host$/, 'msg.tasteUnavailable'],
  [/^Taste learning is not available$/, 'msg.tasteUnavailable'],
  [/^That track is not part of this set$/, 'msg.notInSet'],
  [/^Queueing specific tracks isn't supported with this music source$/, 'msg.queueUnsupported'],
  [/^A custom mood needs a description in text$/, 'msg.customNeedsText'],
  [/^YouTube Music radio needs YouTube Music as the music source$/, 'msg.radioUnsupported'],
  [/^YouTube search is not available here$/, 'msg.radioSearchUnavailable'],
  [/^That name is taken by a built-in profile$/, 'msg.profileNameTaken'],
  [/^name is required$/, 'msg.profileNameRequired'],
  [/^Only saved custom profiles can be deleted$/, 'msg.onlyCustomDelete'],
  [/^Choosing an output device isn’t available on this host$/, 'msg.outputUnavailable'],
  [/^Couldn't (start|setMood|setJourney|stop|pause|resume|skip|radio\.start|radio\.stop): (.+)$/s, 'msg.couldntCommand', ['cmd', 'detail']],
  // Audio output (web/output.js)
  [/^This browser can’t choose an audio output for SONARA \(Chrome 110 or later can\)\.$/, 'msg.out.unsupported'],
  [/^Device names need microphone permission once\. SONARA never records you\.$/, 'msg.out.permission'],
  [/^Device names need microphone permission once \((.+)\)\. SONARA never records you\.$/s, 'msg.out.permissionDetail', ['raw']],
  [/^This browser can’t show device names\.$/, 'msg.out.noNames'],
  [/^That output device is not connected$/, 'msg.out.notConnected'],
  [/^“(.*)” is not available, so SONARA plays on the system default output\.$/s, 'msg.out.lost', ['raw']],
  [/^Couldn’t switch to “(.*)” \((.*)\); playing on the system default output\.$/s, 'msg.out.switchFailed', ['raw', 'raw']],
  // YouTube Music (full mixing) capture performer (src/providers/capturePerformer.js)
  [/^Click the SONARA icon on Deck ([AB]) \(the tab "SONARA Deck [AB]"\), or press Alt\+Shift\+S there, to connect it\.$/, 'msg.cap.clickIcon', ['raw']],
  [/^Deck ([AB]) left YouTube Music\. Click the SONARA icon on Deck [AB] .*$/s, 'msg.cap.leftYtm', ['raw']],
  [/^Deck ([AB]) disconnected \(tab reloading\?\)\. Waiting for it to come back\.$/, 'msg.cap.disconnected', ['raw']],
  [/^Deck ([AB]) stopped responding; the extension reloads it\.$/, 'msg.cap.lost', ['raw']],
  [/^The deck tabs were closed: click "Open decks" to mix YouTube Music again\.$/, 'msg.cap.decksClosed'],
  [/^SONARA Capture extension not detected: install it and reload SONARA\.$/, 'msg.cap.notFound'],
  [/^SONARA Capture was reloaded or removed: reload (?:SONARA|this page)\.$/, 'msg.cap.unavailable'],
  [/^Another SONARA page controls the decks: click the SONARA icon while this page is in front\.$/, 'msg.cap.notPaired'],
  [/^The deck tabs are closed: click "Open decks"\.$/, 'msg.cap.closed'],
  [/^Deck ([AB]) is not responding yet \(tab still loading\?\)\.$/, 'msg.cap.notResponding', ['raw']],
  [/^A deck tab is not responding yet \(still loading\?\)\.$/, 'msg.cap.notRespondingAny'],
  [/^Chrome blocked playback on Deck ([AB]): click play once in the tab "SONARA Deck [AB]"\.$/, 'msg.cap.autoplay', ['raw']],
  // Recording (src/audio/mixRecorder.js recordingSupport)
  [/^YouTube \(simple\) plays inside YouTube's own player, so its sound never reaches SONARA's mixer\. Switch to Your music or YouTube Music \(full mixing\) to record\.$/, 'msg.rec.youtube'],
  [/^The audio engine is not available in this browser, so the mix cannot be recorded\.$/, 'msg.rec.noEngine'],
  [/^This browser cannot record audio\.$/, 'msg.rec.noRecorder'],
  [/^Start a set to record it\.$/, 'msg.rec.startFirst'],
  // Journey labels the engine makes up (custom moods without words of their own, restored sets)
  [/^Custom$/, 'mood.custom'],
  [/^Saved journey$/, 'msg.savedJourney'],
  // YouTube Music (full mixing) checklist reasons (web/captureSetup.js before the UI language was known)
  [/^YouTube Music \(full mixing\) is not available in this build: (.+)\.$/s, 'msg.cap.missingBuild', ['raw']],
  [/^the SONARA Capture bridge could not start in this browser$/, 'msg.cap.bridge'],
  [/^Still looking for the SONARA Capture extension…$/, 'msg.cap.stillLooking'],
  [/^YouTube Music \(full mixing\) needs the SONARA Capture extension in Chrome\.$/, 'msg.cap.needsExtension'],
  [/^Another SONARA page controls the decks: click the SONARA icon in Chrome’s toolbar while this page is in front\.$/, 'msg.cap.notPairedToolbar'],
  [/^Open the two YouTube Music decks first \(Open decks\)\.$/, 'msg.cap.openFirst'],
  [/^Connect Deck ([AB]) and Deck ([AB]): switch to the tab “SONARA Deck [AB]” and click the SONARA icon \(or press Alt\+Shift\+S\)\.$/, 'msg.cap.connectBoth', ['raw', 'raw']],
  [/^Connect Deck ([AB]): switch to the tab “SONARA Deck [AB]” and click the SONARA icon \(or press Alt\+Shift\+S\)\.$/, 'msg.cap.connectOne', ['raw']],
  [/^Another SONARA page controls the decks\. Click the SONARA icon in Chrome’s toolbar while this page is in front, then try again\.$/, 'msg.cap.notPairedRetry'],
  [/^The SONARA Capture extension was not detected\. Install it \(see extension\/README\.md\) and reload this page\.$/, 'msg.cap.notDetected'],
  [/^Deck ([AB]) stopped responding\. SONARA is reloading “SONARA Deck [AB]”; connect it again once it is back\.$/, 'msg.cap.reloading', ['raw']],
  [/^“SONARA Deck ([AB])” left YouTube Music\. Go back to music\.youtube\.com in that tab, then connect it again\.$/, 'msg.cap.navigatedAway', ['raw']],
  [/^Deck ([AB]) was not connected in time\. Click Connect, then the SONARA icon on “SONARA Deck [AB]”\.$/, 'msg.cap.notInTime', ['raw']],
  [/^SONARA Capture did not answer in time\. Try again\.$/, 'msg.cap.noAnswer'],
  [/^A deck tab was closed\. Click Open decks to open it again\.$/, 'msg.cap.tabClosed'],
  [/^“SONARA Deck ([AB])” is still loading\. Wait a moment and try again\.$/, 'msg.cap.stillLoading', ['raw']],
  [/^This browser can’t receive tab audio\. Use Chrome 116 or later\.$/, 'msg.cap.noTabAudio'],
  [/^Chrome refused to capture “SONARA Deck ([AB])”( \(.*\))?\. Click Connect to try again\.$/s, 'msg.cap.refused', ['raw', 'raw']],
  [/^Something went wrong with the YouTube Music decks\.$/, 'msg.cap.generic'],
  // Server answers (server/api.js, server/ai.js, server/ollama-setup.js, server/hub.js)
  [/^Folder not found or not readable$/, 'msg.srv.folderNotFound'],
  [/^path must be an absolute folder path$/, 'msg.srv.absolutePath'],
  [/^Missing or invalid token$/, 'msg.srv.badToken'],
  [/^Host token required$/, 'msg.srv.badToken'],
  [/^Only available on this computer$/, 'msg.srv.localOnly'],
  [/^YouTube search failed$/, 'msg.srv.youtubeSearch'],
  [/^A test is already running$/, 'msg.srv.testRunning'],
  [/^Local AI is not available$/, 'msg.srv.localAiUnavailable'],
  [/^Ollama is not running: start it first$/, 'msg.srv.ollamaNotRunning'],
  [/^Ollama is not installed on this computer$/, 'msg.srv.ollamaNotInstalled'],
  // Remix Studio (server/remix/jobs.js, server/api.js)
  [/^Remix Studio works only with your own music files$/, 'msg.srv.remixNotLocal'],
  [/^A remix can['’]t be the source of another remix yet$/, 'msg.srv.remixNoRemix'],
  [/^Set up the remix engine first$/, 'msg.srv.remixEngineMissing'],
  [/^The remix queue is full: wait for a job to finish$/, 'msg.srv.remixQueueFull'],
  [/^The remix engine is working on a job: wait for it to finish$/, 'msg.srv.remixEngineBusy'],
  [/^That remix is being made right now$/, 'msg.srv.remixBeingMade'],
  [/^The extended intro needs the track['’]s beat grid: let SONARA analyse the track first$/, 'msg.srv.remixNeedsAnalysis'],
  [/^The track is too short for an extended intro$/, 'msg.srv.remixTooShort'],
  [/^Tracks longer than (\d+) minutes can['’]t be remixed yet$/, 'msg.srv.remixTooLong', ['raw']],
  [/^Unknown remix job$/, 'msg.srv.remixUnknownJob'],
  [/^Unknown remix$/, 'msg.srv.remixUnknown'],
  [/^Remix Studio is not enabled$/, 'msg.srv.remixOff'],
  [/^At least one stem must stay on$/, 'msg.srv.remixAllOff'],
  [/^Remixes can be deleted after the set: the set may be playing this one$/, 'msg.srv.remixDeleteInSet'],
  [/^A vocal remix needs the track['’]s beat grid: let SONARA analyse the track first$/, 'msg.srv.remixVocalNeedsAnalysis'],
  [/^This track['’]s tempo drifts \(a live or unquantised recording\): a remix beat would not stay in time$/, 'msg.srv.remixDrift'],
  [/^SONARA is not sure about this track['’]s time signature, so it can['’]t replace its drums$/, 'msg.srv.remixMeter'],
  [/^SONARA is not sure about this track['’]s time signature, so a new beat would not stay in time$/, 'msg.srv.remixMeterBeat'],
  [/^This style does not fit the track['’]s tempo: pick another style$/, 'msg.srv.remixStyleTempo'],
  [/^No vocals were found in this track: a vocal remix needs a track with vocals$/, 'msg.srv.remixNoVocals'],
  [/^Changing the tempo needs a newer remix engine: set up the remix engine again$/, 'msg.srv.remixStretch'],
  [/^Unknown track$/, 'msg.srv.unknownTrack'],
  [/^The Ollama address must be on this computer$/, 'msg.srv.ollamaAddress'],
  [/^A download is already running$/, 'msg.srv.downloadRunning'],
  [/^Ollama sent no progress$/, 'msg.srv.noProgress'],
  [/^The download stopped before it finished\. Press Download again to resume$/, 'msg.srv.downloadStopped'],
  [/^Ollama did not answer within (\d+) s\. Try starting it from the Start menu or Applications$/, 'msg.srv.ollamaTimeout', ['raw']],
  [/^The built-in planner is selected: there is no AI to test$/, 'msg.srv.builtinNoTest'],
  [/^The local model replied with JSON that does not match the plan schema$/, 'msg.srv.badSchema'],
  [/^The local model returned a plan with no usable segment$/, 'msg.srv.noSegment'],
  [/^Cancelled$/, 'msg.srv.cancelled'],
  [/^Host disconnected$/, 'msg.srv.hostDisconnected'],
  [/^Host not connected$/, 'msg.srv.hostNotConnected'],
  [/^Not found$/, 'msg.srv.notFound'],
  [/^(?:\/[\w/.-]+) answered (\d{3})$/, 'msg.srv.answered', ['raw']],
  [/^Failed to fetch$|^NetworkError when attempting to fetch resource\.$|^Load failed$/, 'msg.srv.network'],
];

const COMMAND_KEYS = {
  start: 'msg.cmd.start', setMood: 'msg.cmd.setMood', setJourney: 'msg.cmd.setJourney', stop: 'msg.cmd.stop',
  pause: 'msg.cmd.pause', resume: 'msg.cmd.resume', skip: 'msg.cmd.skip',
  'radio.start': 'msg.cmd.radioStart', 'radio.stop': 'msg.cmd.radioStop',
};
const VAR_NAMES = ['a', 'b', 'c', 'd'];

/**
 * A message written in English elsewhere (server, engine, provider), in `lang`. Known messages are translated, with
 * the parts that vary (track titles, deck letters, details) kept; unknown ones come back unchanged. English: as is.
 */
export function localizeMessage(message, lang = current) {
  if (typeof message !== 'string' || !message || lang === DEFAULT_LANGUAGE) return message;
  for (const [re, key, kinds = []] of MESSAGE_PATTERNS) {
    const m = re.exec(message);
    if (!m) continue;
    const vars = {};
    m.slice(1).forEach((part, i) => {
      const kind = kinds[i] || 'raw';
      const v = part ?? '';
      vars[VAR_NAMES[i]] = kind === 'cmd' ? tFor(lang, COMMAND_KEYS[v] || v)
        : kind === 'transition' || kind === 'detail' ? localizeMessage(v, lang)
          : kind === 'title' && v === 'the next track' ? tFor(lang, 'msg.tr.nextTrack')
            : kind === 'title' ? trackText(v, 'title', lang)
              : v;
    });
    return tFor(lang, key, vars);
  }
  return fromEnglishText(message, lang) ?? message;
}

// Reverse lookup: text that was made with the English dictionary (tFor('en', …), e.g. the library line in the
// broadcast status, which phones read in English) is matched against every English entry and re-made in `lang` with
// the same values. Entries must have enough literal text to be unambiguous.
// Only groups whose English text is deliberately made for others (status lines that phones also read).
const REVERSE_PREFIXES = ['library.', 'msg.'];
let reverseIndex = null;
const reverseCache = new Map();

function buildReverseIndex() {
  const out = [];
  for (const [key, entry] of Object.entries(en)) {
    if (!REVERSE_PREFIXES.some((p) => key.startsWith(p))) continue;
    const forms = typeof entry === 'string' ? [entry] : Object.values(entry || {});
    for (const form of forms) {
      if (typeof form !== 'string' || form.replace(PLACEHOLDER, '').trim().length < 4) continue;
      const names = [];
      const source = form.split(PLACEHOLDER).map((part, i) => {
        if (i % 2 === 1) { names.push(part); return '(.+?)'; }
        return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }).join('');
      out.push({ key, re: new RegExp(`^${source}$`, 's'), names });
    }
  }
  return out;
}

function fromEnglishText(message, lang) {
  const cacheKey = `${lang}\u0000${message}`;
  if (reverseCache.has(cacheKey)) return reverseCache.get(cacheKey);
  reverseIndex ??= buildReverseIndex();
  let result = null;
  for (const { key, re, names } of reverseIndex) {
    const m = re.exec(message);
    if (!m) continue;
    const vars = {};
    names.forEach((name, i) => {
      const v = m[i + 1];
      vars[name] = name === 'count' && /^\d+$/.test(v) ? Number(v) : v;
    });
    result = tFor(lang, key, vars);
    break;
  }
  if (reverseCache.size > 500) reverseCache.clear();
  reverseCache.set(cacheKey, result);
  return result;
}

// Placeholders the controller puts into DJState when a track has no title / artist tag. DJState keeps them in English
// (phones read it); the host page shows them in the UI language. Only the exact placeholder is replaced, so a real
// track title is never translated.
export const UNKNOWN_TRACK_TEXT = Object.freeze({ title: 'Unknown title', artist: 'Unknown artist' });
const UNKNOWN_TRACK_KEYS = { title: 'live.unknownTitle', artist: 'live.unknownArtist' };

/** A track's title (field 'title') or artist (field 'artist') for display: the placeholder in lang, else as is. */
export function trackText(value, field = 'title', lang = current) {
  return UNKNOWN_TRACK_KEYS[field] && value === UNKNOWN_TRACK_TEXT[field] ? tFor(lang, UNKNOWN_TRACK_KEYS[field]) : value;
}

/** The message in the current language (shorthand used by toasts and status lines). */
export const lm = (message) => localizeMessage(message, current);
