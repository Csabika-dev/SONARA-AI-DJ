// Cheap tag reading on the phone: title / artist / album / genres / BPM / key from the first bytes of a file
// (ID3v2.2-2.4 for MP3, AAC and WAV with ID3; FLAC Vorbis comments and STREAMINFO duration). Pictures are skipped.
// A Uint8Array port of server/tags.js (which uses Node Buffers): pure JavaScript, no React Native imports.

export const HEAD_BYTES = 64 * 1024; // what the library scan reads of each new file

// ID3v1 genre numbers, as far as dance music needs them (server/tags.js has the full table; unknown numbers drop).
const ID3V1_GENRES = {
  0: 'Blues', 1: 'Classic Rock', 2: 'Country', 3: 'Dance', 4: 'Disco', 5: 'Funk', 7: 'Hip-Hop', 8: 'Jazz', 9: 'Metal',
  12: 'Other', 13: 'Pop', 14: 'R&B', 15: 'Rap', 16: 'Reggae', 17: 'Rock', 18: 'Techno', 24: 'Soundtrack', 25: 'Euro-Techno',
  26: 'Ambient', 27: 'Trip-Hop', 31: 'Trance', 32: 'Classical', 34: 'Acid', 35: 'House', 41: 'Bass', 42: 'Soul',
  52: 'Electronic', 54: 'Eurodance', 63: 'Jungle', 68: 'Rave', 71: 'Lo-Fi', 84: 'Acid Jazz', 109: 'Slow Jam', 112: 'Club',
  125: 'Euro-House', 126: 'Dance Hall', 127: 'Goa', 128: 'Drum & Bass', 129: 'Club-House', 130: 'Hardcore',
};

const latin1 = (b, start = 0, end = b.length) => {
  let s = '';
  for (let i = start; i < end && i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
};

function utf8(b, start = 0, end = b.length) {
  const bytes = b.subarray(start, Math.min(end, b.length));
  if (typeof TextDecoder === 'function') {
    try {
      return new TextDecoder('utf-8').decode(bytes);
    } catch {
      /* fall through */
    }
  }
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (c < 0x80) s += String.fromCharCode(c);
    else if (c >= 0xc0 && c < 0xe0 && i + 1 < bytes.length) s += String.fromCharCode(((c & 0x1f) << 6) | (bytes[++i] & 0x3f));
    else if (c >= 0xe0 && c < 0xf0 && i + 2 < bytes.length) {
      s += String.fromCharCode(((c & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f));
      i += 2;
    } else if (c >= 0xf0 && i + 3 < bytes.length) {
      const cp = ((c & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      s += String.fromCodePoint(cp);
      i += 3;
    }
  }
  return s;
}

function utf16(b, bigEndian) {
  let s = '';
  for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode(bigEndian ? (b[i] << 8) | b[i + 1] : b[i] | (b[i + 1] << 8));
  return s;
}

function decodeText(b, encoding) {
  if (encoding === 1) {
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return utf16(b.subarray(2), true);
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return utf16(b.subarray(2), false);
    return utf16(b, false);
  }
  if (encoding === 2) return utf16(b, true);
  if (encoding === 3) return utf8(b);
  return latin1(b);
}

const syncsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
const u32be = (b, o) => ((b[o] << 24) >>> 0) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);
const u24be = (b, o) => (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];
const u32le = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + ((b[o + 3] << 24) >>> 0);

function removeUnsync(b) {
  const out = new Uint8Array(b.length);
  let j = 0;
  for (let i = 0; i < b.length; i++) {
    out[j++] = b[i];
    if (b[i] === 0xff && b[i + 1] === 0x00) i++;
  }
  return out.subarray(0, j);
}

/** Expands ID3 genre strings: "(17)", "17", "(17)Rock", "Techno;House" -> lower-case list. */
export function parseGenres(values) {
  const out = [];
  for (const value of values) {
    let rest = String(value);
    const refs = rest.match(/^(\((\d+|RX|CR)\))+/);
    if (refs) {
      for (const [, ref] of refs[0].matchAll(/\((\d+|RX|CR)\)/g)) {
        if (ref === 'RX') out.push('Remix');
        else if (ref === 'CR') out.push('Cover');
        else if (ID3V1_GENRES[+ref]) out.push(ID3V1_GENRES[+ref]);
      }
      rest = rest.slice(refs[0].length);
    }
    const trimmed = rest.trim();
    if (/^\d+$/.test(trimmed)) {
      if (ID3V1_GENRES[+trimmed]) out.push(ID3V1_GENRES[+trimmed]);
    } else if (trimmed) out.push(...rest.split(/[;/,]/).map((s) => s.trim()).filter(Boolean));
  }
  return [...new Set(out.map((g) => g.toLowerCase()))];
}

export function parseBpm(value) {
  const bpm = Number.parseFloat(String(value).replace(',', '.'));
  return Number.isFinite(bpm) && bpm >= 40 && bpm <= 300 ? Math.round(bpm * 100) / 100 : null;
}

const FRAME_NAMES = {
  TIT2: 'title', TPE1: 'artist', TALB: 'album', TCON: 'genre', TBPM: 'bpm', TKEY: 'key',
  TT2: 'title', TP1: 'artist', TAL: 'album', TCO: 'genre', TBP: 'bpm', TKE: 'key',
};

/** Total size of the ID3v2 tag at the start of `head`, or 0. */
export function id3TagSize(head) {
  if (!head || head.length < 10 || latin1(head, 0, 3) !== 'ID3') return 0;
  return 10 + syncsafe(head, 6) + (head[5] & 0x10 ? 10 : 0);
}

/** ID3v2 text frames from the start of `buf` -> { title, artist, album, genres, bpm, key } or null. */
export function parseId3(buf) {
  const total = id3TagSize(buf);
  if (!total) return null;
  const version = buf[3];
  if (version < 2 || version > 4) return null;
  const flags = buf[5];
  let body = buf.subarray(10, Math.min(buf.length, total - (flags & 0x10 ? 10 : 0)));
  if (version < 4 && flags & 0x80) body = removeUnsync(body);
  if (version >= 3 && flags & 0x40 && body.length >= 4) body = body.subarray(version === 4 ? syncsafe(body, 0) : u32be(body, 0) + 4);
  const result = { title: null, artist: null, album: null, genres: [], bpm: null, key: null };
  const v22 = version === 2;
  const headerSize = v22 ? 6 : 10;
  let pos = 0;
  while (pos + headerSize <= body.length) {
    const id = latin1(body, pos, pos + (v22 ? 3 : 4));
    if (!/^[A-Z0-9]{3,4}$/.test(id)) break;
    const size = v22 ? u24be(body, pos + 3) : version === 4 ? syncsafe(body, pos + 4) : u32be(body, pos + 4);
    const fflags = v22 ? 0 : (body[pos + 8] << 8) | body[pos + 9];
    const start = pos + headerSize;
    if (size <= 0 || start + size > body.length) break;
    let data = body.subarray(start, start + size);
    pos = start + size;
    if (version === 4) {
      if (fflags & 0x000c) continue;
      if (fflags & 0x0001) data = data.subarray(4);
      if (fflags & 0x0002) data = removeUnsync(data);
    } else if (version === 3 && fflags & 0x00c0) continue;
    const field = FRAME_NAMES[id];
    if (!field || !data.length) continue;
    const values = decodeText(data.subarray(1), data[0]).split('\0').map((s) => s.trim()).filter(Boolean);
    if (!values.length) continue;
    if (field === 'genre') result.genres = parseGenres(values);
    else if (field === 'bpm') result.bpm = parseBpm(values[0]);
    else if (field === 'artist') result.artist = values.join(', ');
    else result[field] = values[0];
  }
  return result;
}

/** FLAC metadata blocks in `buf` -> { title, artist, album, genres, bpm, key, duration } or null. */
export function parseFlac(buf) {
  if (!buf || buf.length < 8 || latin1(buf, 0, 4) !== 'fLaC') return null;
  const result = { title: null, artist: null, album: null, genres: [], bpm: null, key: null, duration: null };
  let pos = 4;
  let last = false;
  while (!last && pos + 4 <= buf.length) {
    last = (buf[pos] & 0x80) !== 0;
    const type = buf[pos] & 0x7f;
    const size = u24be(buf, pos + 1);
    const block = buf.subarray(pos + 4, pos + 4 + size);
    pos += 4 + size;
    if (block.length < size) break;
    if (type === 0 && block.length >= 18) {
      const rate = (block[10] << 12) | (block[11] << 4) | (block[12] >> 4);
      const samples = (block[13] & 0x0f) * 2 ** 32 + u32be(block, 14);
      result.duration = rate && samples ? samples / rate : null;
    } else if (type === 4) {
      vorbisComments(result, block);
    }
  }
  return result;
}

function vorbisComments(result, block) {
  if (block.length < 8) return;
  let pos = 4 + u32le(block, 0);
  if (pos + 4 > block.length) return;
  const count = u32le(block, pos);
  pos += 4;
  const genres = [];
  for (let i = 0; i < count && pos + 4 <= block.length; i++) {
    const len = u32le(block, pos);
    const entry = utf8(block, pos + 4, pos + 4 + len);
    pos += 4 + len;
    const eq = entry.indexOf('=');
    if (eq < 0) continue;
    const name = entry.slice(0, eq).toUpperCase();
    const value = entry.slice(eq + 1).trim();
    if (!value) continue;
    if (name === 'TITLE') result.title ??= value;
    else if (name === 'ARTIST') result.artist = result.artist ? `${result.artist}, ${value}` : value;
    else if (name === 'ALBUM') result.album ??= value;
    else if (name === 'GENRE') genres.push(value);
    else if (name === 'BPM' || name === 'TEMPO') result.bpm ??= parseBpm(value);
    else if (name === 'INITIALKEY' || name === 'KEY') result.key ??= value;
  }
  result.genres = parseGenres(genres);
}

/** Tags of a file from its first bytes: -> { tags, duration } (tags null when the file has none we read). */
export function readHeadTags(head, ext) {
  const bytes = head instanceof Uint8Array ? head : new Uint8Array(head || []);
  try {
    if (ext === 'flac' || latin1(bytes, 0, 4) === 'fLaC') {
      const flac = parseFlac(bytes);
      if (flac) {
        const { duration, ...tags } = flac;
        return { tags, duration };
      }
    }
    const id3 = parseId3(bytes);
    return { tags: id3, duration: null };
  } catch {
    return { tags: null, duration: null };
  }
}
