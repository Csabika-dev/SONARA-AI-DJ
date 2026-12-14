// Turns a drum recipe (src/remix/kit.js) into samples: the browser's counterpart of the Remix Studio worker's
// `synth_voice`. Pure JavaScript, no samples, nothing to download.

function biquad(x, { type, hz, q = 0.7 }, sampleRate) {
  const w = (2 * Math.PI * Math.min(hz, sampleRate * 0.45)) / sampleRate, c = Math.cos(w), alpha = Math.sin(w) / (2 * q);
  const b = type === 'lp' ? [(1 - c) / 2, 1 - c, (1 - c) / 2] : type === 'hp' ? [(1 + c) / 2, -1 - c, (1 + c) / 2] : [alpha, 0, -alpha];
  const a0 = 1 + alpha, a1 = -2 * c, a2 = 1 - alpha;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const y = (b[0] * x[i] + b[1] * x1 + b[2] * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = y;
    x[i] = y;
  }
}

function oscillator(layer, n, sampleRate, pitch, duration) {
  const out = new Float32Array(n);
  if (layer.osc === 'noise') {
    let seed = (Math.imul((layer.seed || 0) + 1, 48271) >>> 0) % 2147483646 + 1;
    const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    for (let i = 0; i < n; i++) out[i] = (random() + random() + random() - 1.5) * 2; // close to normal, deviation 1
    return out;
  }
  const f0 = layer.freq * pitch, f1 = (layer.freqEnd ?? layer.freq) * pitch;
  const ratios = layer.osc === 'metal' ? layer.ratios ?? [1] : null;
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const f = layer.freqEnd === undefined ? f0 : layer.sweep ? f1 + (f0 - f1) * Math.exp(-t / layer.sweep) : f0 + ((f1 - f0) * t) / duration;
    phase += (2 * Math.PI * f) / sampleRate;
    if (ratios) { for (const r of ratios) out[i] += Math.sign(Math.sin(phase * r)) / ratios.length; }
    else out[i] = layer.osc === 'triangle' ? (2 / Math.PI) * Math.asin(Math.sin(phase)) : Math.sin(phase);
  }
  return out;
}

/** One mono one-shot. `pitch` multiplies the oscillators; `length` (s) sets the duration of a sustained voice. */
export function renderVoice(recipe, sampleRate, { pitch = 1, length } = {}) {
  const duration = Math.min(60, Math.max(0.01, recipe.sustain && length ? length : recipe.duration || 0.5));
  const n = Math.max(1, Math.floor(duration * sampleRate));
  const out = new Float32Array(n);
  for (const layer of recipe.layers) {
    const x = oscillator(layer, n, sampleRate, pitch, duration);
    if (layer.filter) biquad(x, layer.filter, sampleRate);
    const { attack = 0, decay = 0, rise = 0, level = 1, bursts = [0] } = layer;
    const envelope = (t) => (t < 0 ? 0 : (attack > 0 ? Math.min(1, t / attack) : 1)
      * (decay > 0 ? Math.exp(-Math.max(0, t - attack) / decay) : 1) * (rise ? Math.min(1, t / duration) ** rise : 1));
    for (let i = 0; i < n; i++) out[i] += x[i] * level * bursts.reduce((s, at) => s + envelope(i / sampleRate - at), 0);
  }
  if (recipe.drive > 0) {
    const k = 1 + 4 * recipe.drive;
    for (let i = 0; i < n; i++) out[i] = Math.tanh(out[i] * k) / Math.tanh(k);
  }
  const peak = out.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const gain = peak > 0 ? 10 ** ((recipe.gainDb || 0) / 20) / peak : 0;
  const fade = Math.min(n, Math.round(0.002 * sampleRate));
  for (let i = 0; i < n; i++) out[i] *= gain * Math.min(1, (n - i) / fade);
  return out;
}
