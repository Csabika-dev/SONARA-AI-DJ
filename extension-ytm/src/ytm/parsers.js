// Pure parsers for YouTube Music `youtubei/v1` responses (search, browse, next, continuations, library).
// The response shapes change often, so every parser looks for renderer keys anywhere in the tree (depth-first)
// instead of following one fixed path.
//
// YtmItem = { videoId, title, artists: [{ name, id }], album?, duration, thumbnail, videoType, setVideoId? }

const VIDEO_ID = /^[\w-]{11}$/;
const TIME = /^\d{1,2}:\d{2}(:\d{2})?$/;
const SEPARATORS = new Set([' • ', ' · ', '•']);
const ARTIST_JOINERS = /^\s*(,|&|and|x|×|feat\.?|ft\.?)\s*$/i;
const TYPE_LABELS = new Set(['song', 'video', 'episode', 'single', 'ep', 'album', 'playlist', 'artist', 'podcast']);
const COUNT_TEXT = /\b(views?|plays?|likes?|subscribers?|listeners?)\b/i;
const YEAR = /^(19|20)\d{2}$/;

/** First value stored under `key` anywhere in `obj` (depth-first, document order). */
export function findFirst(obj, key) {
  const stack = [obj];
  while (stack.length) {
    const o = stack.pop();
    if (!o || typeof o !== 'object') continue;
    if (!Array.isArray(o) && Object.prototype.hasOwnProperty.call(o, key)) return o[key];
    const vals = Array.isArray(o) ? o : Object.values(o);
    for (let i = vals.length - 1; i >= 0; i--) {
      const v = vals[i];
      if (v && typeof v === 'object') stack.push(v);
    }
  }
  return undefined;
}

/** Every value stored under `key` (document order). Does not descend into a match. */
export function findAll(obj, key) {
  const out = [];
  const stack = [obj];
  while (stack.length) {
    const o = stack.pop();
    if (!o || typeof o !== 'object') continue;
    if (!Array.isArray(o) && Object.prototype.hasOwnProperty.call(o, key)) {
      out.push(o[key]);
      continue;
    }
    const vals = Array.isArray(o) ? o : Object.values(o);
    for (let i = vals.length - 1; i >= 0; i--) {
      const v = vals[i];
      if (v && typeof v === 'object') stack.push(v);
    }
  }
  return out;
}

/** Plain text of a `{ runs }` / `{ simpleText }` / `{ content }` holder. */
export function textOf(holder) {
  if (!holder) return '';
  if (typeof holder === 'string') return holder;
  if (Array.isArray(holder.runs)) return holder.runs.map((r) => r?.text ?? '').join('');
  if (typeof holder.simpleText === 'string') return holder.simpleText;
  if (typeof holder.content === 'string') return holder.content;
  return '';
}

/** '4:01' → 241, '1:02:03' → 3723; null when not a duration. */
export function parseDuration(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!TIME.test(t)) return null;
  return t.split(':').reduce((s, part) => s * 60 + Number(part), 0);
}

function videoTypeOf(obj) {
  const t = findFirst(obj, 'musicVideoType');
  if (typeof t !== 'string') return null;
  if (t.endsWith('_ATV')) return 'ATV';
  if (t.endsWith('_OMV')) return 'OMV';
  if (t.endsWith('_UGC')) return 'UGC';
  return null;
}

function bestThumbnail(obj) {
  const list = findFirst(obj, 'thumbnails');
  if (!Array.isArray(list) || !list.length) return null;
  let best = list[0];
  for (const t of list) if ((t?.width || 0) > (best?.width || 0)) best = t;
  return typeof best?.url === 'string' ? best.url : null;
}

function pageTypeOf(run) {
  return run?.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType || null;
}

function browseIdOf(run) {
  return run?.navigationEndpoint?.browseEndpoint?.browseId || null;
}

/** Split runs into segments at ' • ' separators. */
function segments(runs) {
  const out = [[]];
  for (const r of runs || []) {
    if (!r || typeof r.text !== 'string') continue;
    if (SEPARATORS.has(r.text) || r.text.trim() === '•') {
      out.push([]);
      continue;
    }
    out[out.length - 1].push(r);
  }
  return out.filter((s) => s.length);
}

const isArtistRun = (r) => {
  const p = pageTypeOf(r);
  return p === 'MUSIC_PAGE_TYPE_ARTIST' || p === 'MUSIC_PAGE_TYPE_USER_CHANNEL';
};
const isAlbumRun = (r) => pageTypeOf(r) === 'MUSIC_PAGE_TYPE_ALBUM';

function artistsFromSegment(seg) {
  const out = [];
  for (const r of seg) {
    const text = r.text;
    if (ARTIST_JOINERS.test(text)) continue;
    if (!r.navigationEndpoint) {
      // Unlinked names inside an artist segment: "A, B & C".
      for (const part of text.split(/\s*(?:,|&|\band\b)\s*/)) {
        const name = part.trim();
        if (name && !ARTIST_JOINERS.test(name)) out.push({ name, id: null });
      }
      continue;
    }
    if (isArtistRun(r) || !pageTypeOf(r)) out.push({ name: text.trim(), id: browseIdOf(r) });
  }
  return dedupeArtists(out);
}

function dedupeArtists(list) {
  const seen = new Set();
  return list.filter((a) => {
    const k = a.name.toLowerCase();
    if (!a.name || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function segmentText(seg) {
  return seg.map((r) => r.text).join('').trim();
}

/** Classify byline segments into artists, album, duration (search rows, panel rows and playlist rows all differ). */
function readByline(segs) {
  let artists = [];
  let album = null;
  let duration = null;
  for (const seg of segs) {
    const text = segmentText(seg);
    if (!text) continue;
    if (seg.some(isAlbumRun)) {
      if (!album) album = text;
      continue;
    }
    const d = parseDuration(text);
    if (d !== null) {
      if (duration === null) duration = d;
      continue;
    }
    if (seg.some(isArtistRun)) {
      artists = dedupeArtists([...artists, ...artistsFromSegment(seg)]);
      continue;
    }
    if (TYPE_LABELS.has(text.toLowerCase()) || COUNT_TEXT.test(text) || YEAR.test(text)) continue;
    if (!artists.length) artists = artistsFromSegment(seg);
  }
  return { artists, album, duration };
}

function isGreyedOut(r) {
  return r?.musicItemRendererDisplayPolicy === 'MUSIC_ITEM_RENDERER_DISPLAY_POLICY_GREY_OUT';
}

/** A `musicResponsiveListItemRenderer` (search row, playlist row) → YtmItem, or null when it isn't a playable song. */
export function parseSongItem(r) {
  if (!r || typeof r !== 'object' || isGreyedOut(r)) return null;
  const cols = (r.flexColumns || []).map((c) => c?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || []);
  const titleRuns = cols[0] || [];
  const videoId =
    r.playlistItemData?.videoId ||
    titleRuns.find((x) => x?.navigationEndpoint?.watchEndpoint?.videoId)?.navigationEndpoint.watchEndpoint.videoId ||
    findFirst(r.overlay, 'watchEndpoint')?.videoId ||
    null;
  if (!videoId || !VIDEO_ID.test(videoId)) return null;
  const title = titleRuns.map((x) => x.text).join('').trim();
  if (!title) return null;

  const segs = cols.slice(1).flatMap((runs) => segments(runs));
  const { artists, album, duration: bylineDuration } = readByline(segs);
  let duration = bylineDuration;
  if (duration === null) {
    for (const fc of r.fixedColumns || []) {
      const d = parseDuration(textOf(fc?.musicResponsiveListItemFixedColumnRenderer?.text));
      if (d !== null) {
        duration = d;
        break;
      }
    }
  }
  const item = {
    videoId,
    title,
    artists,
    album: album || null,
    duration: duration ?? 0,
    thumbnail: bestThumbnail(r.thumbnail),
    videoType: videoTypeOf(r.overlay) || videoTypeOf(titleRuns),
  };
  if (r.playlistItemData?.playlistSetVideoId) item.setVideoId = r.playlistItemData.playlistSetVideoId;
  return item;
}

/** A `playlistPanelVideoRenderer` (watch queue / radio row) → YtmItem or null. */
export function parsePanelItem(p) {
  if (!p || typeof p !== 'object') return null;
  if (p.playlistPanelVideoWrapperRenderer) p = findFirst(p.playlistPanelVideoWrapperRenderer.primaryRenderer, 'playlistPanelVideoRenderer');
  if (!p) return null;
  if (p.unplayableText) return null;
  const videoId = p.videoId || p.navigationEndpoint?.watchEndpoint?.videoId;
  if (!videoId || !VIDEO_ID.test(videoId)) return null;
  const title = textOf(p.title).trim();
  if (!title) return null;
  const { artists, album, duration: bylineDuration } = readByline(segments(p.longBylineText?.runs || p.shortBylineText?.runs || []));
  const duration = parseDuration(textOf(p.lengthText)) ?? bylineDuration ?? 0;
  const item = {
    videoId,
    title,
    artists,
    album: album || null,
    duration,
    thumbnail: bestThumbnail(p.thumbnail),
    videoType: videoTypeOf(p.navigationEndpoint),
  };
  if (p.playlistSetVideoId) item.setVideoId = p.playlistSetVideoId;
  return item;
}

function uniqueItems(items) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    if (!it || seen.has(it.videoId)) continue;
    seen.add(it.videoId);
    out.push(it);
  }
  return out;
}

function listItems(contents) {
  return uniqueItems(
    (contents || []).map((c) => (c?.musicResponsiveListItemRenderer ? parseSongItem(c.musicResponsiveListItemRenderer) : null)),
  );
}

function continuationOf(holder) {
  if (!holder) return null;
  const conts = holder.continuations;
  if (Array.isArray(conts)) {
    for (const c of conts) {
      const token = c?.nextContinuationData?.continuation || c?.nextRadioContinuationData?.continuation;
      if (token) return token;
    }
  }
  const contents = holder.contents || holder.continuationItems;
  if (Array.isArray(contents)) {
    const last = contents[contents.length - 1];
    const token = last?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
    if (token) return token;
  }
  return null;
}

/** Songs-filtered search response → items. */
export function parseSearch(json) {
  const shelves = findAll(json?.contents ?? json, 'musicShelfRenderer');
  return uniqueItems(shelves.flatMap((s) => listItems(s?.contents)));
}

/** Search page → { items, continuation } (continuation of the songs shelf). */
export function parseSearchPage(json) {
  const shelves = findAll(json?.contents ?? json, 'musicShelfRenderer');
  const items = uniqueItems(shelves.flatMap((s) => listItems(s?.contents)));
  const continuation = shelves.map(continuationOf).find(Boolean) || null;
  return { items, continuation };
}

/** Search continuation (`continuationContents.musicShelfContinuation`) → { items, continuation }. */
export function parseSearchContinuation(json) {
  const shelf = json?.continuationContents?.musicShelfContinuation || findFirst(json, 'musicShelfContinuation');
  if (!shelf) return { items: [], continuation: null };
  return { items: listItems(shelf.contents), continuation: continuationOf(shelf) };
}

function countFrom(text) {
  const m = /([\d][\d,.\s]*)\s*(songs?|tracks?|videos?|episodes?)/i.exec(text || '');
  if (!m) return null;
  const n = Number(m[1].replace(/[^\d]/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** Playlist page (`browse` VL…) → { title, count, items, continuation }. */
export function parsePlaylistPage(json) {
  const editable = findFirst(json, 'musicEditablePlaylistDetailHeaderRenderer');
  const header =
    findFirst(json, 'musicResponsiveHeaderRenderer') ||
    (editable && findFirst(editable.header, 'musicResponsiveHeaderRenderer')) ||
    findFirst(json, 'musicDetailHeaderRenderer') ||
    null;
  let title = textOf(header?.title).trim();
  if (!title) title = String(json?.microformat?.microformatDataRenderer?.title || '').trim();
  const count = countFrom(textOf(header?.secondSubtitle)) ?? countFrom(textOf(header?.subtitle)) ?? null;
  const shelf = findFirst(json?.contents ?? json, 'musicPlaylistShelfRenderer') || findFirst(json?.contents ?? json, 'musicShelfRenderer');
  return {
    title,
    count,
    items: listItems(shelf?.contents),
    continuation: continuationOf(shelf),
  };
}

/** Playlist continuation → { items, continuation } (2025 `appendContinuationItemsAction` and the legacy shape). */
export function parsePlaylistContinuation(json) {
  const actions = Array.isArray(json?.onResponseReceivedActions) ? json.onResponseReceivedActions : [];
  for (const a of actions) {
    const items = a?.appendContinuationItemsAction?.continuationItems;
    if (Array.isArray(items)) return { items: listItems(items), continuation: continuationOf({ contents: items }) };
  }
  const legacy = json?.continuationContents?.musicPlaylistShelfContinuation || json?.continuationContents?.musicShelfContinuation;
  if (legacy) return { items: listItems(legacy.contents), continuation: continuationOf(legacy) };
  return { items: [], continuation: null };
}

function panelItems(panel) {
  return uniqueItems(
    (panel?.contents || []).map((c) => {
      if (c?.playlistPanelVideoRenderer) return parsePanelItem(c.playlistPanelVideoRenderer);
      if (c?.playlistPanelVideoWrapperRenderer) return parsePanelItem(c);
      return null;
    }),
  );
}

/** `next` response (watch queue / radio) → { items, continuation }. */
export function parseNext(json) {
  const panel = findFirst(json?.contents ?? json, 'playlistPanelRenderer');
  if (!panel) return { items: [], continuation: null };
  return { items: panelItems(panel), continuation: continuationOf(panel) };
}

/** `next` continuation (`continuationContents.playlistPanelContinuation`) → { items, continuation }. */
export function parseNextContinuation(json) {
  const panel = json?.continuationContents?.playlistPanelContinuation || findFirst(json, 'playlistPanelContinuation');
  if (!panel) return { items: [], continuation: null };
  return { items: panelItems(panel), continuation: continuationOf(panel) };
}

/** Library playlists (`browse` FEmusic_liked_playlists) → [{ id (without VL), title, count?, thumbnail }]. */
export function parseLibraryPlaylists(json) {
  const out = [];
  const seen = new Set();
  const add = (browseId, title, subtitle, thumbObj) => {
    if (typeof browseId !== 'string' || !browseId.startsWith('VL')) return;
    const id = browseId.slice(2);
    if (!id || seen.has(id)) return;
    seen.add(id);
    const entry = { id, title: title || id, thumbnail: bestThumbnail(thumbObj) };
    const count = countFrom(subtitle);
    if (count !== null) entry.count = count;
    out.push(entry);
  };
  for (const r of findAll(json, 'musicTwoRowItemRenderer')) {
    add(r?.navigationEndpoint?.browseEndpoint?.browseId, textOf(r?.title).trim(), textOf(r?.subtitle), r?.thumbnailRenderer);
  }
  for (const r of findAll(json, 'musicResponsiveListItemRenderer')) {
    const cols = (r?.flexColumns || []).map((c) => textOf(c?.musicResponsiveListItemFlexColumnRenderer?.text));
    add(r?.navigationEndpoint?.browseEndpoint?.browseId, (cols[0] || '').trim(), cols.slice(1).join(' • '), r?.thumbnail);
  }
  return out;
}
