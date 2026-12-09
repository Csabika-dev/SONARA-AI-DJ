// Casting the live mix from the computer (docs/CAST.md). The SONARA page encodes its master output (WebM/Opus,
// MediaRecorder) and uploads it here in small chunks; a Chromecast on the same network plays it from
// GET /api/cast/live.webm?t=<stream token>. The stream token is random per cast, only reaches the Chromecast inside
// the media URL, and dies with the cast; it grants nothing but this one audio stream.
//
//   POST /api/cast/start   (host page only)  → { url, urls, token }   a new stream; the previous one ends
//   POST /api/cast/chunk   (host page only)  raw WebM bytes, in order → { ok, listeners }
//   POST /api/cast/stop    (host page only)  → { ok }
//   GET  /api/cast/live.webm?t=…  (the network)  audio/webm, live, until the cast stops

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError, readBody, sendJson } from './http-util.js';
import { createLiveRelay } from '../src/cast/webmLive.js';

export const MAX_CHUNK_BYTES = 512 * 1024;
export const MAX_LISTENERS = 4;
export const STREAM_PATH = '/api/cast/live.webm';
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024; // a listener this far behind is dropped (it would only fall further)

function sameToken(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/**
 * createCastHub({ requireHost(req, url), lanUrls(port) → string[], log, random })
 * → { routes: [[method, regexp, handler]], active(), stop() }
 */
export function createCastHub({ requireHost, lanUrls, log = () => {}, random = (n) => randomBytes(n) }) {
  let stream = null; // { token, relay, startedAt }

  function end() {
    if (!stream) return;
    stream.relay.end();
    stream = null;
  }

  async function start(req, res, url) {
    requireHost(req, url);
    end();
    const token = random(16).toString('hex');
    stream = { token, relay: createLiveRelay(), startedAt: Date.now() };
    const path = `${STREAM_PATH}?t=${token}`;
    const urls = lanUrls(req.socket.localPort).map((base) => `${base}${path}`);
    if (!urls.length) log('warn', 'Casting: this computer has no network address a Chromecast could reach');
    sendJson(res, 200, { token, url: urls[0] || null, urls });
  }

  async function chunk(req, res, url) {
    requireHost(req, url);
    if (!stream) throw new HttpError(409, 'No cast is running');
    const body = await readBody(req, MAX_CHUNK_BYTES);
    try {
      stream.relay.push(new Uint8Array(body.buffer, body.byteOffset, body.length));
    } catch (err) {
      end();
      throw new HttpError(400, err.message);
    }
    sendJson(res, 200, { ok: true, listeners: stream.relay.listeners() });
  }

  async function stop(req, res, url) {
    requireHost(req, url);
    end();
    sendJson(res, 200, { ok: true });
  }

  async function live(req, res, url) {
    if (!stream || !sameToken(url.searchParams.get('t'), stream.token)) throw new HttpError(404, 'No such stream');
    if (stream.relay.listeners() >= MAX_LISTENERS) throw new HttpError(503, 'Too many listeners');
    res.writeHead(200, {
      'Content-Type': 'audio/webm',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*', // the Cast receiver page may fetch the media with CORS
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') { res.end(); return; }
    res.socket?.setNoDelay?.(true);
    let unsubscribe = () => {};
    const finish = () => { unsubscribe(); if (!res.writableEnded) res.end(); };
    unsubscribe = stream.relay.subscribe((bytes) => {
      if (res.writableLength > MAX_BUFFERED_BYTES) { finish(); return; }
      res.write(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length));
    }, finish);
    req.on('close', () => unsubscribe());
    log('info', `Casting: a player joined from ${req.socket.remoteAddress || 'the network'}`);
  }

  return {
    routes: [
      ['POST', /^\/api\/cast\/start$/, start],
      ['POST', /^\/api\/cast\/chunk$/, chunk],
      ['POST', /^\/api\/cast\/stop$/, stop],
      ['GET', /^\/api\/cast\/live\.webm$/, live],
    ],
    active: () => !!stream,
    stop: end,
  };
}
