// Audio file metadata readers: ID3v2.2/2.3/2.4 (MP3), FLAC Vorbis comments + pictures,
// and duration from MP3 (Xing/Info/VBRI or CBR), FLAC STREAMINFO and WAV headers.
// Pure functions over Buffers, so they're testable with synthetic data.

export const ID3V1_GENRES = [
  'Blues', 'Classic Rock', 'Country', 'Dance', 'Disco', 'Funk', 'Grunge', 'Hip-Hop', 'Jazz', 'Metal',
  'New Age', 'Oldies', 'Other', 'Pop', 'R&B', 'Rap', 'Reggae', 'Rock', 'Techno', 'Industrial',
  'Alternative', 'Ska', 'Death Metal', 'Pranks', 'Soundtrack', 'Euro-Techno', 'Ambient', 'Trip-Hop', 'Vocal', 'Jazz+Funk',
  'Fusion', 'Trance', 'Classical', 'Instrumental', 'Acid', 'House', 'Game', 'Sound Clip', 'Gospel', 'Noise',
  'Alternative Rock', 'Bass', 'Soul', 'Punk', 'Space', 'Meditative', 'Instrumental Pop', 'Instrumental Rock', 'Ethnic', 'Gothic',
  'Darkwave', 'Techno-Industrial', 'Electronic', 'Pop-Folk', 'Eurodance', 'Dream', 'Southern Rock', 'Comedy', 'Cult', 'Gangsta',
  'Top 40', 'Christian Rap', 'Pop/Funk', 'Jungle', 'Native American', 'Cabaret', 'New Wave', 'Psychedelic', 'Rave', 'Showtunes',
  'Trailer', 'Lo-Fi', 'Tribal', 'Acid Punk', 'Acid Jazz', 'Polka', 'Retro', 'Musical', 'Rock & Roll', 'Hard Rock',
  'Folk', 'Folk-Rock', 'National Folk', 'Swing', 'Fast Fusion', 'Bebop', 'Latin', 'Revival', 'Celtic', 'Bluegrass',
  'Avantgarde', 'Gothic Rock', 'Progressive Rock', 'Psychedelic Rock', 'Symphonic Rock', 'Slow Rock', 'Big Band', 'Chorus', 'Easy Listening', 'Acoustic',
  'Humour', 'Speech', 'Chanson', 'Opera', 'Chamber Music', 'Sonata', 'Symphony', 'Booty Bass', 'Primus', 'Porn Groove',
  'Satire', 'Slow Jam', 'Club', 'Tango', 'Samba', 'Folklore', 'Ballad', 'Power Ballad', 'Rhythmic Soul', 'Freestyle',
  'Duet', 'Punk Rock', 'Drum Solo', 'A Cappella', 'Euro-House', 'Dance Hall', 'Goa', 'Drum & Bass', 'Club-House', 'Hardcore',
  'Terror', 'Indie', 'BritPop', 'Negerpunk', 'Polsk Punk', 'Beat', 'Christian Gangsta Rap', 'Heavy Metal', 'Black Metal', 'Crossover',
  'Contemporary Christian', 'Christian Rock', 'Merengue', 'Salsa', 'Thrash Metal', 'Anime', 'JPop', 'Synthpop',
];

const syncsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);

/** Total size in bytes of the ID3v2 tag at the start of `head` (header + body + footer), or 0. */
export function id3TagSize(head) {
  if (head.length < 10 || head.toString('latin1', 0, 3) !== 'ID3') return 0;
  const footer = head[5] & 0x10 ? 10 : 0;
  return 10 + syncsafe(head, 6) + footer;
}

/** Reverses ID3 unsynchronisation (every 0xFF 0x00 becomes 0xFF). */
export function removeUnsync(buf) {
  const out = Buffer.alloc(buf.length);
  let j = 0;
  for (let i = 0; i < buf.length; i++) {
    out[j++] = buf[i];
    if (buf[i] === 0xff && buf[i + 1] === 0x00) i++;
  }
  return out.subarray(0, j);
}

function decodeUtf16(buf) {
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return decodeUtf16BE(buf.subarray(2));
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  return buf.toString('utf16le');
}

function decodeUtf16BE(buf) {
  const swapped = Buffer.from(buf.subarray(0, buf.length & ~1));
  swapped.swap16();
  return swapped.toString('utf16le');
}

/** Decodes ID3 text with the given encoding byte (0 latin1, 1 UTF-16+BOM, 2 UTF-16BE, 3 UTF-8). */
export function decodeId3Text(buf, encoding) {
  switch (encoding) {
    case 1: return decodeUtf16(buf);
    case 2: return decodeUtf16BE(buf);
    case 3: return buf.toString('utf8');
    default: return buf.toString('latin1');
  }
}

/** Index of the string terminator (1 zero byte, or 2 aligned zero bytes for UTF-16), or -1. */
function terminatorIndex(buf, start, encoding) {
  if (encoding === 1 || encoding === 2) {
    for (let i = start; i + 1 < buf.length; i += 2) if (buf[i] === 0 && buf[i + 1] === 0) return i;
    return -1;
  }
  return buf.indexOf(0, start);
}

/** Text frame values (ID3v2.4 allows several, separated by NUL). */
function textValues(data) {
  if (!data.length) return [];
  const text = decodeId3Text(data.subarray(1), data[0]);
  return text.split('\0').map((s) => s.trim()).filter(Boolean);
}

function parsePicture(data, v22) {
  const encoding = data[0];
  let pos;
  let mime;
  if (v22) {
    const format = data.toString('latin1', 1, 4).toUpperCase();
    mime = format === 'PNG' ? 'image/png' : 'image/jpeg';
    pos = 4;
  } else {
    const end = data.indexOf(0, 1);
    if (end < 0) return null;
    mime = data.toString('latin1', 1, end).toLowerCase() || 'image/jpeg';
    if (!mime.includes('/')) mime = `image/${mime === 'jpg' ? 'jpeg' : mime}`;
    pos = end + 1;
  }
  const pictureType = data[pos];
  const descEnd = terminatorIndex(data, pos + 1, encoding);
  if (descEnd < 0) return null;
  const imageStart = descEnd + (encoding === 1 || encoding === 2 ? 2 : 1);
  const image = data.subarray(imageStart);
  if (!image.length) return null;
  return { mime, pictureType, data: Buffer.from(image) };
}

/** Expands ID3 genre strings: "(17)", "17", "(17)Rock", "(RX)", "Techno\0House". */
export function parseGenres(values) {
  const out = [];
  for (const value of values) {
    let rest = value;
    const refs = rest.match(/^(\((\d+|RX|CR)\))+/);
    if (refs) {
      for (const [, ref] of refs[0].matchAll(/\((\d+|RX|CR)\)/g)) {
        if (ref === 'RX') out.push('Remix');
        else if (ref === 'CR') out.push('Cover');
        else if (ID3V1_GENRES[+ref]) out.push(ID3V1_GENRES[+ref]);
      }
      rest = rest.slice(refs[0].length);
    }
    if (/^\d+$/.test(rest.trim()) && ID3V1_GENRES[+rest.trim()]) out.push(ID3V1_GENRES[+rest.trim()]);
    else if (rest.trim()) out.push(...rest.split(/[;/,]/).map((s) => s.trim()).filter(Boolean));
  }
  return [...new Set(out.map((g) => g.toLowerCase()))];
}

const FRAME_NAMES = {
  TIT2: 'title', TPE1: 'artist', TALB: 'album', TCON: 'genre', TBPM: 'bpm', TKEY: 'key',
  TT2: 'title', TP1: 'artist', TAL: 'album', TCO: 'genre', TBP: 'bpm', TKE: 'key',
};

/** Reads frames of the tag body; yields { id, data }. */
function* id3Frames(body, version) {
  const v22 = version === 2;
  const headerSize = v22 ? 6 : 10;
  let pos = 0;
  while (pos + headerSize <= body.length) {
    const id = body.toString('latin1', pos, pos + (v22 ? 3 : 4));
    if (!/^[A-Z0-9]{3,4}$/.test(id)) break; // padding or garbage
    let size;
    if (v22) size = body.readUIntBE(pos + 3, 3);
    else if (version === 4) size = syncsafe(body, pos + 4);
    else size = body.readUInt32BE(pos + 4);
    const flags = v22 ? 0 : body.readUInt16BE(pos + 8);
    const start = pos + headerSize;
    if (size <= 0 || start + size > body.length) break;
    let data = body.subarray(start, start + size);
    pos = start + size;
    if (version === 4) {
      if (flags & 0x000c) continue; // compressed or encrypted: skip
      if (flags & 0x0001) data = data.subarray(4); // data length indicator
      if (flags & 0x0002) data = removeUnsync(data);
    } else if (version === 3 && flags & 0x00c0) {
      continue; // v2.3 compressed or encrypted
    }
    yield { id, data };
  }
}

/**
 * Parses an ID3v2 tag from the beginning of `buf`.
 * → { title, artist, album, genres: [], bpm, key, picture: { mime, data } | null } or null if no tag.
 */
export function parseId3(buf) {
  const total = id3TagSize(buf);
  if (!total) return null;
  const version = buf[3];
  if (version < 2 || version > 4) return null;
  const flags = buf[5];
  let body = buf.subarray(10, Math.min(buf.length, total - (flags & 0x10 ? 10 : 0)));
  if (version < 4 && flags & 0x80) body = removeUnsync(body);
  if (version >= 3 && flags & 0x40) {
    // Extended header: v2.4 size includes itself (syncsafe); v2.3 size excludes its 4 bytes.
    const ext = version === 4 ? syncsafe(body, 0) : body.readUInt32BE(0) + 4;
    body = body.subarray(ext);
  }

  const result = { title: null, artist: null, album: null, genres: [], bpm: null, key: null, picture: null };
  for (const { id, data } of id3Frames(body, version)) {
    const field = FRAME_NAMES[id];
    if (field) {
      const values = textValues(data);
      if (!values.length) continue;
      if (field === 'genre') result.genres = parseGenres(values);
      else if (field === 'bpm') result.bpm = parseBpm(values[0]);
      else if (field === 'artist') result.artist = values.join(', ');
      else result[field] = values[0];
    } else if (id === 'APIC' || id === 'PIC') {
      const pic = parsePicture(data, id === 'PIC');
      // Prefer the front cover (type 3); otherwise keep the first picture.
      if (pic && (!result.picture || (pic.pictureType === 3 && result.picture.pictureType !== 3))) result.picture = pic;
    }
  }
  if (result.picture) result.picture = { mime: result.picture.mime, data: result.picture.data };
  return result;
}

export function parseBpm(value) {
  const bpm = Number.parseFloat(String(value).replace(',', '.'));
  return Number.isFinite(bpm) && bpm >= 40 && bpm <= 300 ? Math.round(bpm * 100) / 100 : null;
}

// ---------------------------------------------------------------- FLAC

/**
 * Parses FLAC metadata blocks. `buf` must contain the start of the file through the last
 * metadata block. → { title, artist, album, genres, bpm, key, picture, duration } or null.
 */
export function parseFlac(buf) {
  if (buf.length < 8 || buf.toString('latin1', 0, 4) !== 'fLaC') return null;
  const result = { title: null, artist: null, album: null, genres: [], bpm: null, key: null, picture: null, duration: null };
  let pos = 4;
  let last = false;
  while (!last && pos + 4 <= buf.length) {
    last = (buf[pos] & 0x80) !== 0;
    const type = buf[pos] & 0x7f;
    const size = buf.readUIntBE(pos + 1, 3);
    const block = buf.subarray(pos + 4, pos + 4 + size);
    pos += 4 + size;
    if (block.length < size) break;
    if (type === 0) result.duration = flacDuration(block);
    else if (type === 4) applyVorbisComments(result, block);
    else if (type === 6 && !result.picture) result.picture = parseFlacPicture(block);
  }
  return result;
}

/** Bytes needed to hold every FLAC metadata block, given the file start (or null if unknown yet). */
export function flacMetadataEnd(buf) {
  let pos = 4;
  while (pos + 4 <= buf.length) {
    const last = (buf[pos] & 0x80) !== 0;
    pos += 4 + buf.readUIntBE(pos + 1, 3);
    if (last) return pos;
  }
  return null;
}

function flacDuration(info) {
  if (info.length < 18) return null;
  // STREAMINFO: 20-bit sample rate, 3-bit channels, 5-bit depth, 36-bit total samples.
  const sampleRate = (info[10] << 12) | (info[11] << 4) | (info[12] >> 4);
  const totalSamples = (info[13] & 0x0f) * 2 ** 32 + info.readUInt32BE(14);
  return sampleRate && totalSamples ? totalSamples / sampleRate : null;
}

function applyVorbisComments(result, block) {
  let pos = 0;
  const vendorLen = block.readUInt32LE(pos);
  pos += 4 + vendorLen;
  if (pos + 4 > block.length) return;
  const count = block.readUInt32LE(pos);
  pos += 4;
  const genres = [];
  for (let i = 0; i < count && pos + 4 <= block.length; i++) {
    const len = block.readUInt32LE(pos);
    const entry = block.toString('utf8', pos + 4, pos + 4 + len);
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

function parseFlacPicture(block) {
  let pos = 4; // picture type
  const mimeLen = block.readUInt32BE(pos);
  const mime = block.toString('latin1', pos + 4, pos + 4 + mimeLen) || 'image/jpeg';
  pos += 4 + mimeLen;
  const descLen = block.readUInt32BE(pos);
  pos += 4 + descLen + 16; // description, width, height, depth, colours
  const dataLen = block.readUInt32BE(pos);
  const data = block.subarray(pos + 4, pos + 4 + dataLen);
  return data.length ? { mime, data: Buffer.from(data) } : null;
}

// ---------------------------------------------------------------- durations

const MPEG_BITRATES = {
  // kbps by [version group][layer], index 1..14
  'V1L1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  'V1L2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  'V1L3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  'V2L1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  'V2L2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
MPEG_BITRATES.V2L3 = MPEG_BITRATES.V2L2;
const MPEG_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/** Decodes the 4-byte MPEG audio frame header at `pos`, or null. */
export function mpegFrameHeader(buf, pos) {
  if (pos + 4 > buf.length || buf[pos] !== 0xff || (buf[pos + 1] & 0xe0) !== 0xe0) return null;
  const versionBits = (buf[pos + 1] >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
  const layerBits = (buf[pos + 1] >> 1) & 3; // 3 = layer I, 2 = II, 1 = III
  const bitrateIndex = buf[pos + 2] >> 4;
  const rateIndex = (buf[pos + 2] >> 2) & 3;
  if (versionBits === 1 || layerBits === 0 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const layer = 4 - layerBits;
  const table = MPEG_BITRATES[`${versionBits === 3 ? 'V1' : 'V2'}L${layer}`];
  const sampleRate = MPEG_RATES[versionBits][rateIndex];
  const samplesPerFrame = layer === 1 ? 384 : layer === 3 && versionBits !== 3 ? 576 : 1152;
  const mono = (buf[pos + 3] >> 6) === 3;
  return { versionBits, layer, bitrate: table[bitrateIndex] * 1000, sampleRate, samplesPerFrame, mono };
}

/**
 * MP3 duration in seconds from the first audio frame: exact when a Xing/Info or VBRI header
 * gives the frame count, otherwise estimated from the bitrate (CBR) and the audio byte count.
 */
export function mp3Duration(buf, audioOffset, fileSize) {
  let pos = audioOffset;
  const limit = Math.min(buf.length - 4, audioOffset + 64 * 1024);
  let header = null;
  while (pos < limit && !(header = mpegFrameHeader(buf, pos))) pos++;
  if (!header) return null;

  // Xing/Info sits after the side information; VBRI 32 bytes after the header.
  const sideInfo = header.versionBits === 3 ? (header.mono ? 17 : 32) : (header.mono ? 9 : 17);
  const xing = pos + 4 + sideInfo;
  const tag = buf.toString('latin1', xing, xing + 4);
  if ((tag === 'Xing' || tag === 'Info') && buf[xing + 7] & 1) {
    const frames = buf.readUInt32BE(xing + 8);
    return (frames * header.samplesPerFrame) / header.sampleRate;
  }
  if (buf.toString('latin1', pos + 36, pos + 40) === 'VBRI') {
    const frames = buf.readUInt32BE(pos + 36 + 14);
    return (frames * header.samplesPerFrame) / header.sampleRate;
  }
  return ((fileSize - pos) * 8) / header.bitrate;
}

/** WAV duration from the fmt and data chunks, or null. */
export function wavDuration(buf, fileSize) {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return null;
  let pos = 12;
  let byteRate = 0;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('latin1', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (id === 'fmt ' && pos + 20 <= buf.length) byteRate = buf.readUInt32LE(pos + 16);
    if (id === 'data') {
      const dataBytes = Math.min(size, fileSize - pos - 8);
      return byteRate ? dataBytes / byteRate : null;
    }
    pos += 8 + size + (size & 1);
  }
  return null;
}
