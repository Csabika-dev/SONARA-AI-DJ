// Pure: understand what the user pasted as a music source.
//   → { kind: 'playlist', id } | { kind: 'video', id } | { kind: 'liked' } | null

const VIDEO_ID = /^[\w-]{11}$/;
// Playlist ids: user (PL), album (OLAK5uy_), curated (RDCLAK5uy_), channel uploads (UU), favourites (FL), others.
const PLAYLIST_ID = /^(PL|OLAK5uy_|RDCLAK5uy_|UU|FL|OL|LL|PU)[\w-]{8,}$/;
const LIKED_IDS = new Set(['LM', 'LL', 'VLLM']);
const HOSTS = new Set(['music.youtube.com', 'www.youtube.com', 'youtube.com', 'm.youtube.com', 'youtu.be', 'www.youtube-nocookie.com']);

function classifyList(list, videoId) {
  if (!list) return null;
  if (LIKED_IDS.has(list)) return { kind: 'liked' };
  const id = list.startsWith('VL') ? list.slice(2) : list;
  if (LIKED_IDS.has(id)) return { kind: 'liked' };
  // Auto-generated mixes (RD + video id, RDAMVM…, RDMM…) can't be browsed as playlists; use the radio of the video.
  if (/^RD/.test(id) && !id.startsWith('RDCLAK5uy_')) {
    const seed = videoId || (VIDEO_ID.test(id.slice(-11)) ? id.slice(-11) : null);
    return seed ? { kind: 'video', id: seed } : null;
  }
  if (PLAYLIST_ID.test(id)) return { kind: 'playlist', id };
  return null;
}

/** Parse a pasted YouTube / YouTube Music link or bare id. */
export function parseSourceUrl(text) {
  if (typeof text !== 'string') return null;
  const raw = text.trim();
  if (!raw || raw.length > 2048) return null;

  // Bare ids.
  if (LIKED_IDS.has(raw)) return { kind: 'liked' };
  if (!/[/.:?]/.test(raw)) {
    const bare = raw.startsWith('VL') ? raw.slice(2) : raw;
    if (LIKED_IDS.has(bare)) return { kind: 'liked' };
    if (PLAYLIST_ID.test(bare)) return { kind: 'playlist', id: bare };
    return null;
  }

  let url;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw.replace(/^\/\//, '')}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (!HOSTS.has(host)) return null;

  const list = url.searchParams.get('list');
  const v = url.searchParams.get('v');
  const path = url.pathname;

  if (host === 'youtu.be') {
    const id = path.slice(1).split('/')[0];
    const fromList = classifyList(list, VIDEO_ID.test(id) ? id : null);
    if (fromList) return fromList;
    return VIDEO_ID.test(id) ? { kind: 'video', id } : null;
  }

  const browse = /^\/browse\/([\w-]+)/.exec(path);
  if (browse) return classifyList(browse[1], null);

  if (list) {
    const fromList = classifyList(list, v && VIDEO_ID.test(v) ? v : null);
    if (fromList) return fromList;
  }
  if (path === '/watch' && v && VIDEO_ID.test(v)) return { kind: 'video', id: v };
  const short = /^\/(?:shorts|embed|live)\/([\w-]{11})/.exec(path);
  if (short) return { kind: 'video', id: short[1] };
  return null;
}
