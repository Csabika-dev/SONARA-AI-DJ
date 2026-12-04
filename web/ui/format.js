// Pure presentation helpers shared by the views (no DOM, Node-testable). Text follows the UI language (web/i18n).

import { getLanguage, t, tFor, lm } from '../i18n/index.js';

/** 83 -> "1:23", 3725 -> "1:02:05". Negative / unknown -> "0:00". */
export function formatTime(seconds) {
  const s = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** Plain-language up-next line: "Smooth blend into Strobe in 0:42" (or "… now" when it is happening). */
export function transitionSentence(transition) {
  if (!transition || !transition.label) return '';
  const secs = Math.round(transition.inSeconds);
  const label = lm(transition.label);
  return secs > 0 ? t('live.transitionIn', { label, time: formatTime(secs) }) : t('live.transitionNow', { label });
}

/** Session time in seconds. `elapsed` is taken as seconds (the contract does not give a unit). */
export function sessionSeconds(session) {
  return session && Number.isFinite(session.elapsed) ? Math.max(0, session.elapsed) : 0;
}

/** "128 BPM · 8A" from whatever is known. */
export function trackMeta(track) {
  if (!track) return '';
  const parts = [];
  if (Number.isFinite(track.bpm) && track.bpm > 0) parts.push(`${Math.round(track.bpm)} BPM`);
  if (track.key) parts.push(track.key);
  return parts.join(' · ');
}

/** "+3 dB", "−4.5 dB", "0 dB" with a real minus sign. */
export function formatDb(db) {
  if (!Number.isFinite(db)) return '−∞ dB';
  const r = Math.round(db * 10) / 10;
  if (r === 0) return '0 dB';
  return `${r > 0 ? '+' : '−'}${Math.abs(r)} dB`;
}

/** 31 -> "31", 1000 -> "1k", 16000 -> "16k". */
export function formatHz(hz) {
  return hz >= 1000 ? `${+(hz / 1000).toFixed(1)}k` : String(Math.round(hz));
}

// Frequency sliders are logarithmic (each octave gets the same travel), position 0..1000 <-> 20..20000 Hz.
const LOG_MIN = Math.log10(20);
const LOG_SPAN = Math.log10(20000) - LOG_MIN;

export function sliderToFreq(pos) {
  const p = Math.min(1000, Math.max(0, Number(pos) || 0));
  return Math.round(10 ** (LOG_MIN + (p / 1000) * LOG_SPAN));
}

export function freqToSlider(hz) {
  const f = Math.min(20000, Math.max(20, Number(hz) || 1000));
  return Math.round(((Math.log10(f) - LOG_MIN) / LOG_SPAN) * 1000);
}

/** Output meter fill 0..1 for a peak level, over a −48..0 dBFS range. */
export function meterFill(peakDb, floorDb = -48) {
  if (!Number.isFinite(peakDb)) return 0;
  return Math.min(1, Math.max(0, (peakDb - floorDb) / -floorDb));
}

/** Deterministic 32-bit FNV-1a hash of a string. */
export function hashString(text) {
  let h = 0x811c9dc5;
  for (const ch of String(text ?? '')) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Generated cover art for tracks without artwork: two hues and an angle derived from the title, so the same track
 * always gets the same art. Returns a CSS background value. Hues stay in the indigo-to-violet band (ART_HUE_MIN..MAX)
 * so generated covers match SONARA's black + purple identity (no pink, red or green covers).
 */
export const ART_HUE_MIN = 225;
export const ART_HUE_MAX = 285;
export function gradientArt(title, artist = '') {
  const h = hashString(`${title}|${artist}`);
  const span = ART_HUE_MAX - ART_HUE_MIN + 1;
  const hue1 = ART_HUE_MIN + (h % span);
  const hue2 = ART_HUE_MIN + ((hue1 - ART_HUE_MIN + 15 + ((h >>> 9) % 30)) % span);
  const angle = (h >>> 17) % 360;
  const glowX = 20 + ((h >>> 5) % 60);
  const glowY = 20 + ((h >>> 13) % 60);
  return `radial-gradient(circle at ${glowX}% ${glowY}%, hsl(${hue2} 90% 65% / .55), transparent 55%), `
    + `linear-gradient(${angle}deg, hsl(${hue1} 75% 22%), hsl(${hue2} 80% 45%))`;
}

/** Up to two initials for the generated art ("Daft Punk" -> "DP"). */
export function initials(text) {
  const words = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  return words.slice(0, 2).map((w) => [...w][0].toUpperCase()).join('') || '♪';
}

/** Status text for the analysis queue (in `lang`, default the UI language). */
export function analysisStatus(done, total, lang = getLanguage()) {
  if (!total) return tFor(lang, 'library.empty');
  if (done >= total) return tFor(lang, 'library.allAnalysed', { count: total });
  return tFor(lang, 'library.analysing', { done, total });
}

/**
 * "Listening ahead" line for the Up-next card from DJState.next.analysis:
 * "Analysing next track… 45%", "Estimated from genre", "Ready: 126 BPM · 8A". '' when there is nothing to say.
 */
export function analysisLabel(analysis) {
  if (!analysis || typeof analysis !== 'object') return '';
  const pct = Number.isFinite(analysis.progress) ? Math.round(Math.min(1, Math.max(0, analysis.progress)) * 100) : null;
  switch (analysis.status) {
    case 'pending': return t('analysis.pending');
    case 'running': {
      const what = analysis.phase === 'listening' ? t('analysis.listening') : t('analysis.running');
      return pct === null ? what : `${what} ${pct}%`;
    }
    case 'ready': {
      const meta = trackMeta(analysis);
      const line = meta ? t('analysis.readyMeta', { meta }) : t('analysis.ready');
      return analysis.partial ? t('analysis.partial', { line }) : line;
    }
    case 'estimated': return t('analysis.estimated');
    case 'failed': return t('analysis.failed');
    default: return '';
  }
}

/** Hex "#8b5cf6" -> "139 92 246" (for rgb(var / alpha) CSS); falls back to the accent. */
export function hexToRgbTriplet(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex ?? ''));
  if (!m) return '139 92 246'; // primary purple #8b5cf6
  const n = parseInt(m[1], 16);
  return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`;
}
