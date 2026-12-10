// YouTube Music radio on the phone: pure helpers for the Mood screen's "Radio from a song" card (RadioCard.js).
// The commands are the host's (web/controller.js): radio.search { q, limit } -> { results }, radio.start { id, title,
// artist }, radio.stop. DJState.radio is the seed song while radio mode is on.

export const RADIO_QUERY_MAX = 200;
export const RADIO_RESULTS = 8;

/** "Title · Artist" (or whichever part is known) for a seed or a search result. */
export function radioLabel(song) {
  if (!song || typeof song !== 'object') return '';
  const title = typeof song.title === 'string' ? song.title.trim() : '';
  const artist = typeof song.artist === 'string' ? song.artist.trim() : '';
  return [title, artist].filter(Boolean).join(' · ') || (typeof song.id === 'string' ? song.id : '');
}

/** radio.search arguments for what was typed, or null when there is nothing to search for. */
export function radioSearchArgs(text) {
  const q = String(text ?? '').trim().slice(0, RADIO_QUERY_MAX);
  return q ? { q, limit: RADIO_RESULTS } : null;
}

/** radio.start arguments for a search result. */
export function radioStartArgs(song) {
  return { id: song.id, title: song.title || '', artist: song.artist || '' };
}

/** The search results from a radio.search ack (anything malformed is left out). */
export function radioResults(result) {
  const list = Array.isArray(result?.results) ? result.results : [];
  return list.filter((r) => r && typeof r.id === 'string' && r.id).slice(0, RADIO_RESULTS);
}
