// YouTube Music API client over InnerTube: songs search, playlists (with continuations), Liked songs,
// library playlists, radio and per-artist songs; createPlaylist for "Save set to YouTube Music"; likeSong for the
// opt-in "Also like it on YouTube Music".

import {
  parseSearchPage,
  parseSearchContinuation,
  parsePlaylistPage,
  parsePlaylistContinuation,
  parseNext,
  parseNextContinuation,
  parseLibraryPlaylists,
} from './parsers.js';
import { isVideoId, ytmCreatePlaylistBody, ytmAddVideosBody, YTM_CREATE_MAX } from '../../../src/export/setlist.js';

/** `params` for the "Songs" filter of music search. */
export const SONGS_PARAMS = 'EgWKAQIIAWoMEA4QChADEAQQCRAF';
const MAX_PAGES = 40;

/** Errors carry a code and an i18n key (src/i18n/strings.js); the English message is for logs. */
function codedError(message, code, i18nKey) {
  return Object.assign(new Error(message), { code, i18nKey });
}

const authError = (message, i18nKey) => codedError(message, 'AUTH', i18nKey);

/** Lower-case, trimmed, diacritics stripped, collapsed whitespace. */
function nameKey(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function addUnique(target, seen, items) {
  let added = 0;
  for (const it of items) {
    if (!it || seen.has(it.videoId)) continue;
    seen.add(it.videoId);
    target.push(it);
    added++;
  }
  return added;
}

/**
 * @param {{ innertube: { call(endpoint, body): Promise<object>, config?(): object }, log?: (level, message) => void }} deps
 */
export function createYtmApi({ innertube, log = () => {} }) {
  if (!innertube || typeof innertube.call !== 'function') throw new Error('createYtmApi: innertube is required');

  function signedIn() {
    try {
      return Boolean(innertube.config?.().loggedIn);
    } catch {
      return false;
    }
  }

  async function search(query, { limit = 20 } = {}) {
    const q = String(query || '').trim();
    if (!q) return [];
    const first = parseSearchPage(await innertube.call('search', { query: q, params: SONGS_PARAMS }));
    const items = [];
    const seen = new Set();
    addUnique(items, seen, first.items);
    let token = first.continuation;
    let pages = 0;
    while (token && items.length < limit && pages < 4) {
      pages++;
      const page = parseSearchContinuation(await innertube.call('search', { continuation: token }));
      if (!addUnique(items, seen, page.items)) break;
      token = page.continuation;
    }
    return items.slice(0, limit);
  }

  /** Pages through `next` with the playlist id (fallback when browse stops early). */
  async function playlistViaNext(id, items, seen, max) {
    let json = await innertube.call('next', { playlistId: id, enablePersistentPlaylistPanel: true, isAudioOnly: true });
    let page = parseNext(json);
    addUnique(items, seen, page.items);
    let pages = 0;
    while (page.continuation && items.length < max && pages < MAX_PAGES) {
      pages++;
      json = await innertube.call('next', { continuation: page.continuation, playlistId: id, enablePersistentPlaylistPanel: true, isAudioOnly: true });
      page = parseNextContinuation(json);
      if (!addUnique(items, seen, page.items)) break;
    }
  }

  async function playlist(id, { max = 500 } = {}) {
    let pid = String(id || '').trim();
    if (pid.startsWith('VL')) pid = pid.slice(2);
    if (!pid) throw new Error('No playlist id');
    const first = parsePlaylistPage(await innertube.call('browse', { browseId: `VL${pid}` }));
    const items = [];
    const seen = new Set();
    addUnique(items, seen, first.items);
    let token = first.continuation;
    let pages = 0;
    while (token && items.length < max && pages < MAX_PAGES) {
      pages++;
      const page = parsePlaylistContinuation(await innertube.call('browse', { continuation: token }));
      if (!addUnique(items, seen, page.items)) break;
      token = page.continuation;
    }
    // Some playlists stop after the first 100 rows without a continuation; the watch queue still has them all.
    if (!token && first.count && first.count > items.length + 5 && items.length < max && pid !== 'LM') {
      try {
        await playlistViaNext(pid, items, seen, Math.min(max, first.count));
      } catch (e) {
        log('warn', `Could not read the rest of playlist ${pid}: ${e?.message || e}`);
      }
    }
    if (!items.length && !first.title) {
      throw codedError('That playlist is empty or private', 'NOT_FOUND', 'err.ytm.notFound');
    }
    return { title: first.title || 'Playlist', count: first.count ?? items.length, items: items.slice(0, max) };
  }

  async function liked({ max = 1000 } = {}) {
    if (!signedIn()) throw authError('Sign in to YouTube Music to use your Liked songs', 'err.ytm.signInLiked');
    try {
      const res = await playlist('LM', { max });
      return { ...res, title: 'Liked songs' };
    } catch (e) {
      if (e?.code === 'AUTH' || e?.code === 'NOT_FOUND') throw authError('Sign in to YouTube Music to use your Liked songs', 'err.ytm.signInLiked');
      throw e;
    }
  }

  async function libraryPlaylists() {
    if (!signedIn()) throw authError('Sign in to YouTube Music to use your playlists', 'err.signInPlaylists');
    const json = await innertube.call('browse', { browseId: 'FEmusic_liked_playlists' });
    return parseLibraryPlaylists(json)
      .filter((p) => p.id !== 'LM' && p.id !== 'SE')
      .map(({ id, title, count, thumbnail }) => ({ id, title, count: count ?? null, thumbnail: thumbnail ?? null }));
  }

  async function radio(videoId, { max = 50 } = {}) {
    if (!/^[\w-]{11}$/.test(String(videoId || ''))) throw new Error('Invalid video id');
    const playlistId = `RDAMVM${videoId}`;
    let page = parseNext(
      await innertube.call('next', { videoId, playlistId, isAudioOnly: true, enablePersistentPlaylistPanel: true, tunerSettingValue: 'AUTOMIX_SETTING_NORMAL' }),
    );
    const items = [];
    const seen = new Set([videoId]); // the seed itself is not a recommendation
    addUnique(items, seen, page.items);
    let pages = 0;
    while (page.continuation && items.length < max && pages < 6) {
      pages++;
      page = parseNextContinuation(
        await innertube.call('next', { continuation: page.continuation, playlistId, isAudioOnly: true, enablePersistentPlaylistPanel: true }),
      );
      if (!addUnique(items, seen, page.items)) break;
    }
    return items.slice(0, max);
  }

  async function artistSongs(name, { limit = 20 } = {}) {
    const key = nameKey(name);
    if (!key) return [];
    const hits = await search(name, { limit: Math.max(limit * 2, 20) });
    const exact = hits.filter((it) => (it.artists || []).some((a) => nameKey(a.name) === key));
    return exact.slice(0, limit);
  }

  /**
   * Creates a PRIVATE playlist in the signed-in user's library ("Save set to YouTube Music"), with the videos in
   * order: up to YTM_CREATE_MAX with playlist/create, the rest through browse/edit_playlist in batches. Never
   * retried automatically (a retry after a lost answer would make a second playlist).
   * → { playlistId, url, added, failed }
   */
  async function createPlaylist({ title, description = '', videoIds = [] } = {}) {
    if (!signedIn()) throw authError('Sign in to YouTube Music to save the set as a playlist', 'err.signInSave');
    const ids = [...new Set((Array.isArray(videoIds) ? videoIds : []).filter(isVideoId))];
    if (!ids.length) throw codedError('This set has no YouTube Music tracks to save', 'EMPTY', 'err.ytm.nothingToSave');
    const body = ytmCreatePlaylistBody({ title, description, videoIds: ids });
    let res;
    try {
      res = await innertube.call('playlist/create', body, { retry: false });
    } catch (e) {
      if (e?.code === 'AUTH') throw authError('YouTube Music refused: sign in again and retry', 'err.ytm.refusedSave');
      throw e;
    }
    const playlistId = typeof res?.playlistId === 'string' && /^[\w-]+$/.test(res.playlistId) ? res.playlistId : null;
    if (!playlistId) {
      throw codedError('YouTube Music did not create the playlist', 'BAD_RESPONSE', 'err.ytm.notCreated');
    }
    let added = Math.min(ids.length, YTM_CREATE_MAX);
    let failed = 0;
    for (let i = YTM_CREATE_MAX; i < ids.length; i += YTM_CREATE_MAX) {
      const batch = ids.slice(i, i + YTM_CREATE_MAX);
      try {
        await innertube.call('browse/edit_playlist', ytmAddVideosBody(playlistId, batch), { retry: false });
        added += batch.length;
      } catch (e) {
        failed += batch.length;
        log('warn', `Could not add ${batch.length} tracks to the saved set: ${e?.message || e}`);
      }
    }
    return { playlistId, url: `https://music.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`, added, failed };
  }

  /**
   * Likes one song on YouTube Music (the same request as YT Music's own thumbs-up). Only called when the user
   * turned on "Also like it on YouTube Music" AND pressed Like. Never retried. → { ok: true }
   */
  async function likeSong(videoId) {
    if (!signedIn()) throw authError('Sign in to YouTube Music to like songs there', 'err.ytm.signInLike');
    if (!isVideoId(videoId)) throw new Error('Invalid video id');
    try {
      await innertube.call('like/like', { target: { videoId } }, { retry: false });
    } catch (e) {
      if (e?.code === 'AUTH') throw authError('YouTube Music refused the like: sign in again', 'err.ytm.refusedLike');
      throw e;
    }
    return { ok: true };
  }

  return { search, playlist, liked, libraryPlaylists, radio, artistSongs, signedIn, createPlaylist, likeSong };
}
