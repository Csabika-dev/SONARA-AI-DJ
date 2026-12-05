# SONARA Remix Studio sidecar (docs/REMIX.md). Started by server/remix/runtime.js inside the managed Python runtime.
#
# Protocol: one JSON object per line on stdin ({"id", "cmd", "args"}), one JSON object per line on stdout:
#   {"id", "type": "progress", "stage", "frac"}   any number, while a command runs
#   {"id", "type": "result", "result": {...}}      the command finished
#   {"id", "type": "error", "code", "message"}     the command failed (the worker keeps running)
# Commands run one at a time: ping, selftest, separate, render (stem-edit and vocal-remix plans), pcm, quit.
# No network port is opened. The only network access is the first-use download of the Demucs weights
# (selftest/separate), from the original Meta URL with the SHA-256 check torch.hub does (falling back to the author's
# own Hugging Face repository). A vocal-remix render synthesises its drums from code (no samples, no downloads).
#
# Demucs code is MIT. The pretrained weights' license is not stated by their author (trained partly on research-only
# data): they are downloaded on first use for personal use only and never bundled with SONARA.
#
# This file is part of SONARA (GPL-3.0-only).

import json
import math
import os
import sys
import time
import traceback

PROTOCOL = 1
STEMS = ("vocals", "drums", "bass", "other")
MIN_FREE_VRAM = 1.5 * 1024 ** 3

# Library output (tqdm, warnings, prints) goes to stderr: stdout carries the protocol only.
_out = sys.stdout
sys.stdout = sys.stderr


class WorkerError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def send(obj):
    _out.write(json.dumps(obj, separators=(",", ":")) + "\n")
    _out.flush()


def progress(req_id, stage, frac):
    send({"id": req_id, "type": "progress", "stage": stage, "frac": max(0.0, min(1.0, float(frac)))})


# ---------------------------------------------------------------------------------------------------- torch / model

_models = {}


def torch_info():
    import torch
    info = {"torch": torch.__version__, "cuda": getattr(torch.version, "cuda", None), "device": "cpu", "gpu": None}
    if torch.cuda.is_available():
        try:
            x = torch.ones(8, device="cuda")
            float((x * 2).sum().item())  # fails here when the wheel has no kernels for this GPU
            info["device"] = "cuda"
            info["gpu"] = torch.cuda.get_device_name(0)
            cap = torch.cuda.get_device_capability(0)
            info["computeCap"] = "%d.%d" % cap
        except Exception as exc:  # noqa: BLE001
            info["cudaError"] = str(exc)[:200]
    elif getattr(getattr(torch, "backends", None), "mps", None) is not None and torch.backends.mps.is_available():
        info["device"] = "mps"
    return info


def pick_device(wanted):
    """'cpu', or the device the setup tested ('cuda'/'mps'): never a silent fallback to the processor (the server
    lets processor jobs wait while a set plays), or 'auto' (the best one available)."""
    if wanted == "cpu":
        return "cpu"
    info = torch_info()
    if wanted in ("cuda", "mps") and info["device"] != wanted:
        raise WorkerError("cuda", "The graphics card is not available right now (%s)" % (str(info.get("cudaError") or "not found")[:120],))
    return info["device"]


def load_model(name):
    """The pretrained model, from the original Meta URL first (torch.hub checks the SHA-256 in the file name)."""
    if name in _models:
        return _models[name]
    if name not in ("htdemucs", "htdemucs_ft"):
        raise WorkerError("bad-request", "Unknown model")
    from demucs import pretrained as P
    model = None
    source = None
    try:
        files = P._parse_remote_files(P.REMOTE_ROOT / "files.txt")
        remote = P.RemoteRepo(files)
        model = P.AnyModelRepo(remote, P.BagOnlyRepo(P.REMOTE_ROOT, remote)).get_model(name)
        source = "dl.fbaipublicfiles.com"
    except Exception as exc:  # noqa: BLE001
        print("original model source failed: %r; trying the author's Hugging Face repository" % (exc,), file=sys.stderr)
        try:
            model = P.get_model(name)
            source = "huggingface.co/adefossez"
        except Exception as exc2:  # noqa: BLE001
            raise WorkerError("model", "Could not download the separation model: %s" % (str(exc2)[:200],))
    model.eval()
    _models[name] = (model, source)
    return _models[name]


def separate_tensor(model, wav, device, req_id, stage="separate", shifts=0):
    """wav: torch tensor [channels, samples] at model.samplerate → tensor [stems, channels, samples]."""
    import torch
    from demucs.apply import apply_model, BagOfModels

    n_models = len(model.models) if isinstance(model, BagOfModels) else 1
    segment = float(getattr(model, "segment", None) or (model.max_allowed_segment if isinstance(model, BagOfModels) else 7.8))
    if not math.isfinite(segment) or segment <= 0:
        segment = 7.8
    stride = int(0.75 * int(model.samplerate * segment)) or 1
    chunks = max(1, math.ceil(wav.shape[-1] / stride)) * max(1, shifts or 1) * n_models
    done = [0]
    last = [0.0]

    def callback(d):
        if d.get("state") != "end":
            return
        done[0] += 1
        now = time.monotonic()
        if now - last[0] > 0.25 or done[0] >= chunks:
            last[0] = now
            progress(req_id, stage, done[0] / chunks)

    ref = wav.mean(0)
    mean = ref.mean()
    std = ref.std() + 1e-8
    x = (wav - mean) / std
    with torch.no_grad():
        try:
            out = apply_model(model, x[None], device=device, shifts=shifts, split=True, overlap=0.25,
                              progress=False, num_workers=0, callback=callback)[0]
        except TypeError:
            # demucs without the progress callback (older than 4.1): no fine progress.
            out = apply_model(model, x[None], device=device, shifts=shifts, split=True, overlap=0.25, progress=False)[0]
    out = out * std + mean
    return out


# ---------------------------------------------------------------------------------------------------- audio I/O

def read_audio(path):
    """→ (numpy float32 [channels, samples], samplerate). Any format sphn (Demucs' reader) or soundfile decodes."""
    errors = []
    try:
        import sphn
        data, sr = sphn.read(str(path))
        import numpy as np
        return np.asarray(data, dtype="float32"), int(sr)
    except Exception as exc:  # noqa: BLE001
        errors.append("sphn: %s" % (str(exc)[:120],))
    try:
        import soundfile as sf
        data, sr = sf.read(str(path), dtype="float32", always_2d=True)
        return data.T.copy(), int(sr)
    except Exception as exc:  # noqa: BLE001
        errors.append("soundfile: %s" % (str(exc)[:120],))
    try:
        from pedalboard.io import AudioFile
        with AudioFile(str(path)) as f:
            sr = int(f.samplerate)
            data = f.read(f.frames)
        return data.astype("float32"), sr
    except Exception as exc:  # noqa: BLE001
        errors.append("pedalboard: %s" % (str(exc)[:120],))
    raise WorkerError("decode", "Could not decode the audio file (" + "; ".join(errors) + ")")


def probe_seconds(path):
    """The length in seconds from the file header (no decoding), or None when no reader knows it."""
    try:
        import soundfile as sf
        info = sf.info(str(path))
        if info.samplerate > 0 and info.frames > 0:
            return info.frames / float(info.samplerate)
    except Exception:  # noqa: BLE001
        pass
    try:
        from pedalboard.io import AudioFile
        with AudioFile(str(path)) as f:
            if f.samplerate > 0 and f.frames > 0:
                return f.frames / float(f.samplerate)
    except Exception:  # noqa: BLE001
        pass
    return None


def check_length(seconds, max_seconds):
    if max_seconds and seconds is not None and seconds > max_seconds:
        raise WorkerError("too-long", "The track is %d minutes long (the limit is %d)" % (seconds // 60, max_seconds // 60))


def write_flac(path, data, sr, subtype):
    """data: numpy [channels, samples]. Written to <path>.part, fsynced, then renamed (never a partial file)."""
    import numpy as np
    import soundfile as sf
    part = str(path) + ".part"
    frames = np.ascontiguousarray(np.clip(data, -1.0, 1.0).T)
    with open(part, "wb") as fh:
        sf.write(fh, frames, sr, subtype=subtype, format="FLAC")
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(part, str(path))


# ---------------------------------------------------------------------------------------------------- DSP helpers

def _biquad_power(b, a, w):
    """|H(e^jw)|^2 of one biquad at the angular frequencies w (radians per sample)."""
    import numpy as np
    z1 = np.exp(-1j * w)
    z2 = z1 * z1
    num = b[0] + b[1] * z1 + b[2] * z2
    den = a[0] + a[1] * z1 + a[2] * z2
    return (np.abs(num) ** 2) / np.maximum(np.abs(den) ** 2, 1e-300)


def k_weighting_power(freqs, sr):
    """|H(f)|^2 of the ITU-R BS.1770 K-weighting pre-filter (a +4 dB high shelf around 1.5 kHz, then the RLB
    high-pass at 38 Hz), designed for any sample rate the way the standard's 48 kHz coefficients are derived."""
    import numpy as np
    w = 2 * math.pi * np.asarray(freqs, dtype="float64") / sr
    # stage 1: high shelf, G = +4 dB, Q = 1/sqrt(2), fc = 1500 Hz
    gain_a = 10 ** (4.0 / 40)
    w0 = 2 * math.pi * 1500.0 / sr
    alpha = math.sin(w0) / (2 * (1 / math.sqrt(2)))
    cw = math.cos(w0)
    sa = 2 * math.sqrt(gain_a) * alpha
    shelf_b = (gain_a * ((gain_a + 1) + (gain_a - 1) * cw + sa),
               -2 * gain_a * ((gain_a - 1) + (gain_a + 1) * cw),
               gain_a * ((gain_a + 1) + (gain_a - 1) * cw - sa))
    shelf_a = ((gain_a + 1) - (gain_a - 1) * cw + sa,
               2 * ((gain_a - 1) - (gain_a + 1) * cw),
               (gain_a + 1) - (gain_a - 1) * cw - sa)
    # stage 2: RLB high-pass, fc = 38 Hz, Q = 0.5
    w0 = 2 * math.pi * 38.0 / sr
    alpha = math.sin(w0) / (2 * 0.5)
    cw = math.cos(w0)
    hp_b = ((1 + cw) / 2, -(1 + cw), (1 + cw) / 2)
    hp_a = (1 + alpha, -2 * cw, 1 - alpha)
    return _biquad_power(shelf_b, shelf_a, w) * _biquad_power(hp_b, hp_a, w)


def loudness_db(data, sr):
    """Integrated loudness (LUFS) as ITU-R BS.1770: K-weighted, 400 ms blocks with 75 % overlap, absolute gate
    -70 LUFS, relative gate -10 LU. The K-weighting matters when matching an acapella or an instrumental to the full
    mix: without it the mix's sub-bass dominates and a vocals-only render comes out much louder than it sounds.
    The weighting is applied per 100 ms segment in the frequency domain (power only, so the phase does not matter);
    a 400 ms block is the mean of four segments."""
    import numpy as np
    x = np.asarray(data, dtype="float32")
    if x.ndim == 1:
        x = x[None]
    channels, n = x.shape
    if n == 0:
        return -120.0
    hop = max(1, int(round(0.1 * sr)))
    segs = n // hop
    if segs < 4:
        # shorter than one block: the whole signal as one weighted measurement
        hop, segs = n, 1
    freqs = np.fft.rfftfreq(hop, 1.0 / sr)
    weight = k_weighting_power(freqs, sr)
    weight[1:] *= 2.0  # one-sided spectrum (Parseval)
    if hop % 2 == 0:
        weight[-1] /= 2.0
    seg_ms = np.zeros(segs, dtype="float64")
    chunk = 256
    for s0 in range(0, segs, chunk):
        s1 = min(segs, s0 + chunk)
        frames = x[:, s0 * hop:s1 * hop].reshape(channels, s1 - s0, hop).astype("float64")
        spec = np.fft.rfft(frames, axis=-1)
        power = (spec.real ** 2 + spec.imag ** 2) @ weight / (hop * hop)  # [channels, segments]
        seg_ms[s0:s1] = power.sum(axis=0)
    ms = np.convolve(seg_ms, np.ones(4) / 4, mode="valid") if segs >= 4 else seg_ms
    to_lufs = lambda v: -0.691 + 10 * math.log10(v)  # noqa: E731
    ms = ms[ms > 10 ** ((-70 + 0.691) / 10)]
    if ms.size == 0:
        return -120.0
    rel = ms.mean() * 10 ** (-10 / 10)
    gated = ms[ms > rel]
    if gated.size == 0:
        gated = ms
    return to_lufs(float(gated.mean()))


def mono_loudness_db(data, sr):
    """loudness_db of the mono downmix (channels averaged): the unit SONARA's analysis (src/analysis/loudness.js)
    stores as `loudness.lufs`, so a vocal remix matched to the source's analysed loudness also analyses at it.
    Normal, mostly correlated stereo reads about 3 LU lower this way than as stereo."""
    import numpy as np
    x = np.asarray(data, dtype="float32")
    return loudness_db(x.mean(axis=0, keepdims=True) if x.ndim == 2 else x, sr)


def limit(data, sr, ceiling_db=-1.0, release_s=0.08, block=256):
    """Block-wise peak limiter: instant attack (one block of look-ahead), exponential release, hard clip at the
    ceiling as the last guard. data: numpy [channels, samples] → limited copy."""
    import numpy as np
    ceiling = 10 ** (ceiling_db / 20)
    x = np.asarray(data, dtype="float32")
    n = x.shape[-1]
    if n == 0:
        return x
    pad = (-n) % block
    peaks = np.abs(np.pad(x, ((0, 0), (0, pad)))).max(axis=0).reshape(-1, block).max(axis=1)
    if peaks.max() <= ceiling:
        return x
    need = np.minimum(1.0, ceiling / np.maximum(peaks, 1e-12))
    need = np.minimum(need, np.concatenate([need[1:], need[-1:]]))  # look one block ahead
    rel = math.exp(-block / (release_s * sr))
    gains = np.empty_like(need)
    g = 1.0
    for i, want in enumerate(need):
        g = want if want < g else want + (g - want) * rel
        gains[i] = g
    centers = np.arange(len(gains)) * block + block / 2
    curve = np.interp(np.arange(n), centers, gains).astype("float32")
    return np.clip(x * curve, -ceiling, ceiling)


def render_plan(plan, stems, sr):
    """Mixes stem clips onto the output timeline. stems: {name: numpy [channels, samples]}. → (out, reference)."""
    import numpy as np
    clips = plan.get("clips") or []
    if not clips:
        raise WorkerError("bad-request", "The render plan has no clips")
    channels = max(s.shape[0] for s in stems.values())
    length = max(s.shape[-1] for s in stems.values())
    end = 0
    spans = []
    for c in clips:
        stem = stems.get(c.get("stem"))
        if stem is None:
            raise WorkerError("bad-request", "The render plan uses a missing stem")
        a = max(0, int(round(float(c.get("from") or 0) * sr)))
        b = stem.shape[-1] if c.get("to") is None else min(stem.shape[-1], int(round(float(c["to"]) * sr)))
        at = max(0, int(round(float(c.get("at") or 0) * sr)))
        if b <= a:
            continue
        spans.append((c, stem, a, b, at))
        end = max(end, at + (b - a))
    out = np.zeros((channels, end), dtype="float32")
    for c, stem, a, b, at in spans:
        seg = stem[:, a:b].astype("float32", copy=True)
        if seg.shape[0] < channels:
            seg = np.repeat(seg[:1], channels, axis=0)
        gain = 10 ** (float(c.get("gainDb") or 0) / 20)
        seg *= gain
        k = seg.shape[-1]
        fi = min(k, int(float(c.get("fadeIn") or 0) * sr))
        fo = min(k, int(float(c.get("fadeOut") or 0) * sr))
        if fi > 0:
            seg[:, :fi] *= np.linspace(0.0, 1.0, fi, dtype="float32")
        if fo > 0:
            seg[:, k - fo:] *= np.linspace(1.0, 0.0, fo, dtype="float32")
        out[:, at:at + k] += seg
    reference = None
    for s in stems.values():
        s2 = s if s.shape[0] == channels else np.repeat(s[:1], channels, axis=0)
        if reference is None:
            reference = np.zeros((channels, length), dtype="float32")
        reference[:, :s2.shape[-1]] += s2
    return out, reference



# ---------------------------------------------------------------------------------------------------- vocal remix
# The render graph of a 'vocal-remix' plan (src/remix/vocalRemix.js). Every decision (arrangement, drum hits, kit
# recipes, mix settings, automation) is in the plan: this code only executes it.

PANS = {"hat": -0.15, "openHat": 0.12, "perc": 0.25, "ride": 0.2, "tom": -0.1}


def rbj(kind, hz, q, sr, gain_db=0.0):
    """RBJ cookbook biquad (b, a) for 'lp', 'hp', 'bp' (0 dB peak), 'peak', 'highShelf'."""
    hz = min(max(float(hz), 10.0), 0.45 * sr)
    q = max(float(q), 0.1)
    w0 = 2 * math.pi * hz / sr
    cw = math.cos(w0)
    alpha = math.sin(w0) / (2 * q)
    if kind == "lp":
        return ((1 - cw) / 2, 1 - cw, (1 - cw) / 2), (1 + alpha, -2 * cw, 1 - alpha)
    if kind == "hp":
        return ((1 + cw) / 2, -(1 + cw), (1 + cw) / 2), (1 + alpha, -2 * cw, 1 - alpha)
    if kind == "bp":
        return (alpha, 0.0, -alpha), (1 + alpha, -2 * cw, 1 - alpha)
    big_a = 10 ** (float(gain_db) / 40)
    if kind == "peak":
        return ((1 + alpha * big_a, -2 * cw, 1 - alpha * big_a), (1 + alpha / big_a, -2 * cw, 1 - alpha / big_a))
    raise WorkerError("bad-request", "Unknown filter")


def fft_filter(x, filt, sr):
    """Zero-phase filtering of a short mono signal (one-shots) by a biquad's magnitude response."""
    import numpy as np
    n = x.shape[-1]
    size = 1
    while size < 2 * n:
        size *= 2
    spec = np.fft.rfft(x, size)
    w = 2 * math.pi * np.fft.rfftfreq(size, 1.0 / sr) / sr
    b, a = rbj(filt.get("type"), filt.get("hz", 1000), filt.get("q", 0.7071), sr)
    spec *= np.sqrt(_biquad_power(b, a, w))
    return np.fft.irfft(spec, size)[:n]


def synth_layer(layer, t, sr, pitch, dur):
    import numpy as np
    n = t.shape[0]
    osc = layer.get("osc")
    if osc == "noise":
        sig = np.random.default_rng(int(layer.get("seed") or 0)).standard_normal(n)
    else:
        f0 = float(layer["freq"]) * pitch
        if layer.get("freqEnd") is not None:
            f1 = float(layer["freqEnd"]) * pitch
            sweep = layer.get("sweep")
            freq = f1 + (f0 - f1) * np.exp(-t / float(sweep)) if sweep else f0 + (f1 - f0) * (t / max(dur, 1e-6))
        else:
            freq = np.full(n, f0)
        phase = 2 * math.pi * np.cumsum(freq) / sr
        if osc == "sine":
            sig = np.sin(phase)
        elif osc == "triangle":
            sig = (2 / math.pi) * np.arcsin(np.sin(phase))
        elif osc == "metal":
            ratios = layer.get("ratios") or [1.0]
            sig = sum(np.sign(np.sin(phase * float(r))) for r in ratios) / len(ratios)
        else:
            raise WorkerError("bad-request", "Unknown oscillator")
    if layer.get("filter"):
        sig = fft_filter(sig, layer["filter"], sr)
    attack = float(layer.get("attack") or 0)
    decay = float(layer.get("decay") or 0)
    rise = layer.get("rise")

    def env_at(tt):
        e = np.ones_like(tt)
        if attack > 0:
            e *= np.clip(tt / attack, 0.0, 1.0)
        if decay > 0:
            e *= np.exp(-np.maximum(tt - attack, 0.0) / decay)
        if rise:
            e *= np.clip(tt / max(dur, 1e-6), 0.0, 1.0) ** float(rise)
        return e

    bursts = layer.get("bursts")
    if bursts:
        env = np.zeros(n)
        for off in bursts:
            env += np.where(t >= float(off), env_at(np.maximum(t - float(off), 0.0)), 0.0)
    else:
        env = env_at(t)
    return sig * env * float(layer.get("level", 1.0))


def synth_voice(recipe, sr, pitch=1.0, length=None):
    """One mono one-shot (float32) from a kit recipe (src/remix/kit.js)."""
    import numpy as np
    dur = float(length) if (recipe.get("sustain") and length) else float(recipe.get("duration") or 0.5)
    dur = min(max(dur, 0.01), 60.0)
    n = max(1, int(dur * sr))
    t = np.arange(n) / float(sr)
    out = np.zeros(n)
    for layer in recipe.get("layers") or []:
        out += synth_layer(layer, t, sr, float(pitch or 1.0), dur)
    drive = float(recipe.get("drive") or 0)
    if drive > 0:
        k = 1 + 4 * drive
        out = np.tanh(out * k) / math.tanh(k)
    peak = float(np.abs(out).max()) if n else 0.0
    if peak > 0:
        out /= peak
    out *= 10 ** (float(recipe.get("gainDb") or 0) / 20)
    fade = min(n, int(0.002 * sr))
    if fade > 0:
        out[n - fade:] *= np.linspace(1.0, 0.0, fade)
    return out.astype("float32")


def render_beat(plan, n, sr, req_id):
    """The generated drums: (beat [2, n], kick key [n]) from the plan's hits and kit."""
    import numpy as np
    beat = np.zeros((2, n), dtype="float32")
    kick = np.zeros(n, dtype="float32")
    kit = plan.get("kit") or {}
    cache = {}
    hits = plan.get("hits") or []
    for i, h in enumerate(hits):
        voice = h.get("voice")
        recipe = kit.get(voice)
        if recipe is None:
            raise WorkerError("bad-request", "The render plan uses a missing drum voice")
        key = (voice, round(float(h.get("pitch") or 1.0), 4), round(float(h.get("length") or 0), 3))
        if key not in cache:
            cache[key] = synth_voice(recipe, sr, pitch=key[1], length=key[2] or None)
        shot = cache[key] * float(h.get("velocity", 1.0))
        at = int(round(float(h.get("t") or 0) * sr))
        if at >= n or at < 0:
            continue
        k = min(shot.shape[0], n - at)
        pan = PANS.get(voice, 0.0)
        beat[0, at:at + k] += shot[:k] * math.sqrt(0.5 * (1 - pan)) * math.sqrt(2)
        beat[1, at:at + k] += shot[:k] * math.sqrt(0.5 * (1 + pan)) * math.sqrt(2)
        if voice == "kick":
            kick[at:at + k] += shot[:k]
        if i % 500 == 0:
            progress(req_id, "render", 0.3 + 0.1 * i / max(1, len(hits)))
    return beat, kick


def active_rms_db(x, sr):
    """RMS (dBFS) over the parts that play: 400 ms blocks within 40 dB of the loudest block."""
    import numpy as np
    m = np.asarray(x, dtype="float32")
    if m.ndim == 2:
        m = m.mean(axis=0)
    hop = max(1, int(0.4 * sr))
    blocks = m.shape[0] // hop
    if blocks < 1:
        p = float(np.mean(m.astype("float64") ** 2)) if m.size else 0.0
        return 10 * math.log10(p) if p > 0 else -120.0
    pw = (m[:blocks * hop].astype("float64").reshape(blocks, hop) ** 2).mean(axis=1)
    top = pw.max()
    if top <= 1e-12:
        return -120.0
    keep = pw[pw > top * 1e-4]
    return 10 * math.log10(float(keep.mean()))


def envelope(x, sr, attack_ms, release_ms, block=64):
    """Peak envelope follower (one-pole attack / release on block peaks), at sample rate. x: mono."""
    import numpy as np
    n = x.shape[0]
    if n == 0:
        return np.zeros(0, dtype="float32")
    pad = (-n) % block
    peaks = np.abs(np.pad(x, (0, pad))).reshape(-1, block).max(axis=1)
    att = math.exp(-block / max(1.0, attack_ms * 1e-3 * sr))
    rel = math.exp(-block / max(1.0, release_ms * 1e-3 * sr))
    env = np.empty_like(peaks)
    e = 0.0
    for i, p in enumerate(peaks):
        c = att if p > e else rel
        e = p + (e - p) * c
        env[i] = e
    centers = np.arange(env.shape[0]) * block + block / 2
    return np.interp(np.arange(n), centers, env).astype("float32")


def key_level(env):
    """0..1 key strength: the envelope against its typical loud level (95th percentile of where it is active)."""
    import numpy as np
    active = env[env > env.max() * 1e-3] if env.size and env.max() > 0 else env[:0]
    if active.size == 0:
        return np.zeros_like(env)
    ref = float(np.percentile(active, 95)) or float(env.max())
    return np.clip(env / max(ref, 1e-9), 0.0, 1.0)


def automation_curve(points, n, sr):
    import numpy as np
    pts = sorted((float(t), float(v)) for t, v in points)
    times = np.array([p[0] for p in pts]) * sr
    vals = np.array([p[1] for p in pts])
    return np.interp(np.arange(n), times, vals).astype("float32")


def pb():
    try:
        import pedalboard  # noqa: F401
        return pedalboard
    except ImportError:
        raise WorkerError("internal", "The audio effects library (pedalboard) is missing: set up the remix engine again")


def apply_block(x, blk, sr):
    """One chain block on a [channels, n] float32 signal. Bypassed blocks (on: false) never get here."""
    import numpy as np
    P = pb()
    x = np.ascontiguousarray(x, dtype="float32")
    kind = blk.get("type")
    if kind == "hpf":
        out = x
        for _ in range(int(blk.get("order") or 1)):
            out = P.HighpassFilter(cutoff_frequency_hz=float(blk["hz"]))(out, sr)
        return out
    if kind == "peak":
        return P.PeakFilter(cutoff_frequency_hz=float(blk["hz"]), gain_db=float(blk["gainDb"]), q=float(blk.get("q") or 0.7071))(x, sr)
    if kind == "highShelf":
        return P.HighShelfFilter(cutoff_frequency_hz=float(blk["hz"]), gain_db=float(blk["gainDb"]), q=float(blk.get("q") or 0.7071))(x, sr)
    if kind == "compressor":
        return P.Compressor(threshold_db=float(blk["thresholdDb"]), ratio=float(blk["ratio"]),
                            attack_ms=float(blk["attackMs"]), release_ms=float(blk["releaseMs"]))(x, sr)
    if kind == "reverb":
        return P.Reverb(room_size=float(blk["roomSize"]), damping=float(blk["damping"]), wet_level=1.0, dry_level=0.0,
                        width=float(blk.get("width", 1.0)))(x, sr)
    if kind == "delay":
        return P.Delay(delay_seconds=float(blk["seconds"]), feedback=float(blk["feedback"]), mix=1.0)(x, sr)
    if kind == "width":
        if x.shape[0] < 2:
            return x
        mid = (x[0] + x[1]) / 2
        side = (x[0] - x[1]) / 2
        hz = float(blk.get("monoBelowHz") or 0)
        if hz > 0:
            side = P.HighpassFilter(cutoff_frequency_hz=hz)(side[None].astype("float32"), sr)[0]
        side = side * float(blk.get("amount", 1.0))
        return np.stack([mid + side, mid - side]).astype("float32")
    raise WorkerError("bad-request", "Unknown mix block")


def run_chain(x, chain, sr):
    for blk in chain or []:
        if blk.get("on"):
            x = apply_block(x, blk, sr)
    return x


def hpf_automation(x, sr, points, block=1024):
    """A swept high-pass (two first-order stages) where the automation is above 20 Hz; untouched elsewhere."""
    import numpy as np
    P = pb()
    n = x.shape[-1]
    curve = automation_curve(points, n, sr)
    active = curve > 20.5
    if not active.any():
        return x
    out = x.copy()
    edges = np.flatnonzero(np.diff(np.concatenate([[0], active.astype("int8"), [0]])))
    for a, b in zip(edges[0::2], edges[1::2]):
        stages = [P.HighpassFilter(cutoff_frequency_hz=20.0), P.HighpassFilter(cutoff_frequency_hz=20.0)]
        for i in range(a, b, block):
            j = min(b, i + block)
            hz = float(curve[(i + j) // 2])
            seg = np.ascontiguousarray(x[:, i:j], dtype="float32")
            for st in stages:
                st.cutoff_frequency_hz = max(20.0, min(hz, 0.45 * sr))
                seg = st.process(seg, sr, reset=(i == a))
            out[:, i:j] = seg
    return out


def true_peak_db(x):
    """True peak (dBTP) by 4x oversampling (windowed-sinc interpolation of the three in-between phases)."""
    import numpy as np
    m = np.asarray(x, dtype="float32")
    if m.ndim == 1:
        m = m[None]
    if m.size == 0:
        return -120.0
    peak = float(np.abs(m).max())
    taps = np.arange(-12, 12)
    win = np.hanning(taps.shape[0] + 2)[1:-1]
    for p in (0.25, 0.5, 0.75):
        h = (np.sinc(taps + p) * win).astype("float32")
        for ch in m:
            peak = max(peak, float(np.abs(np.convolve(ch, h, mode="same")).max()))
    return 20 * math.log10(peak) if peak > 0 else -120.0


def true_peak_limit(x, sr, ceiling_dbtp, release_s=0.08):
    """limit() to a sample ceiling lowered until the true peak is at or under ceiling_dbtp. → (y, true peak dB)."""
    target = float(ceiling_dbtp) - 0.05  # margin for the 16-bit rounding
    c = target
    y, tp = x, None
    for _ in range(5):
        y = limit(x, sr, ceiling_db=c, release_s=release_s)
        tp = true_peak_db(y)
        if tp <= target + 0.01:
            return y, tp
        c -= (tp - target) + 0.05
    y = y * (10 ** ((target - tp) / 20))
    return y, true_peak_db(y)


def load_stems(stems_dir, names, req_id):
    """{name: [channels, samples]} from <stem>.flac (or <stem>.wav, for the manual check) and the sample rate."""
    stems, sr = {}, None
    for i, stem in enumerate(names):
        path = os.path.join(stems_dir, stem + ".flac")
        if not os.path.exists(path) and os.path.exists(os.path.join(stems_dir, stem + ".wav")):
            path = os.path.join(stems_dir, stem + ".wav")
        data, rate = read_audio(path)
        if sr is not None and rate != sr:
            raise WorkerError("io", "The stems have different sample rates")
        sr = rate
        stems[stem] = data
        progress(req_id, "render", 0.02 + 0.13 * (i + 1) / max(1, len(names)))
    return stems, sr


STRETCH_PRE_S = 0.5     # source context stretched before a piece and dropped (Rubber Band's start-up)
STRETCH_POST_S = 0.25   # and after it (covers the crossfade into the next piece)
STRETCH_XFADE_S = 0.02  # linear crossfade at the seams
STRETCH_LAG_S = 0.004  # how far a piece may move to line up with the previous one at the seam
MAX_RENDER_SECONDS = 45 * 60
LOUDNESS_PASSES = 6  # gain → limiter → measure; a loud target pushes the limiter, so one pass falls short  # a vocal-remix plan longer than this is refused before anything is allocated


def best_lag(tail, y, y0, lag_max):
    """The shift (samples, |lag| <= lag_max) of y around y0 that best matches `tail` (normalised correlation)."""
    import numpy as np
    ref = tail.mean(axis=0).astype("float64")
    w = ref.shape[-1]
    mono = y.mean(axis=0).astype("float64")
    lo, hi = max(-lag_max, -y0), min(lag_max, mono.shape[-1] - y0 - w)
    if hi < lo or w < 8 or not np.any(ref):
        return 0
    win = np.lib.stride_tricks.sliding_window_view(mono[y0 + lo:y0 + hi + w], w)
    dots = win @ ref
    norms = np.sqrt((win * win).sum(axis=1)) + 1e-12
    score = dots / norms
    return int(lo + int(np.argmax(score)))


def stretch_locked(x, sr, factor, grid0=0.0, piece_s=2.0, on_piece=None, semitones=0.0):
    """Time-stretches x [channels, samples] by `factor` (pitch kept) so that source sample s lands at s / factor
    within a few ms over the WHOLE stem. One Rubber Band pass over a long stem drifts (about 100 ms after two
    minutes at ±5 %); here every piece of `piece_s` source seconds (cut on the source grid: grid0 + k × piece_s) is
    stretched on its own with some context around it and placed at its exact position, so the error never builds
    up. At a seam the next piece is moved by up to STRETCH_LAG_S to line up in phase with the previous one, then the
    two are crossfaded. → [channels, round(samples / factor)] float32."""
    import numpy as np
    P = pb()
    x = np.asarray(x, dtype="float32")
    channels, n = x.shape
    total = max(1, int(round(n / factor)))
    out = np.zeros((channels, total), dtype="float32")
    piece = max(int(sr), int(round(piece_s * sr)))
    pre, post = int(round(STRETCH_PRE_S * sr)), int(round(STRETCH_POST_S * sr))
    xf = max(1, int(round(STRETCH_XFADE_S * sr)))
    first = int(round((float(grid0) % (piece / float(sr))) * sr))  # the first cut on the grid
    cuts = [0] + list(range(first if first > 0 else piece, n, piece)) + [n]
    cuts = [c for i, c in enumerate(cuts) if i == 0 or c > cuts[i - 1]]
    if len(cuts) > 2 and cuts[-1] - cuts[-2] < piece // 4:  # no tiny last piece
        del cuts[-2]
    if len(cuts) > 2 and cuts[1] < piece // 4:  # nor a tiny first one
        del cuts[1]
    pieces = len(cuts) - 1
    lag_max = max(1, int(round(STRETCH_LAG_S * sr)))
    tail = None  # the previous piece's continuation past its end (unfaded), for the seam alignment
    for i in range(pieces):
        s0, s1 = cuts[i], cuts[i + 1]
        b, e = max(0, s0 - pre), min(n, s1 + post)
        y = np.asarray(P.time_stretch(x[:, b:e], sr, stretch_factor=factor, pitch_shift_in_semitones=float(semitones)), dtype="float32")
        if y.ndim == 1:
            y = y[None]
        scale = y.shape[-1] / float(e - b)  # the piece's own length ratio: rounding spread over the piece
        o0 = int(round(s0 / factor))
        last = s1 >= n
        o1 = total if last else int(round(s1 / factor))
        y0 = int(round((s0 - b) * scale))
        if tail is not None:
            # Two separately stretched pieces are not in phase: shift this one by up to STRETCH_LAG_S so it lines up
            # with where the previous one would have gone on (else sustained tones dip at the seam).
            y0 += best_lag(tail, y, y0, lag_max)
        k = min((o1 - o0) + (0 if last else xf), y.shape[-1] - y0, total - o0)
        if k <= 0:
            tail = None
            continue
        seg = y[:channels, y0:y0 + k].copy()
        tail = seg[:, o1 - o0:].copy() if not last and k > o1 - o0 else None
        if s0 > 0:
            f = min(xf, k)
            seg[:, :f] *= np.linspace(0.0, 1.0, f, dtype="float32")
        if tail is not None:
            f = tail.shape[-1]
            seg[:, k - f:] *= np.linspace(1.0, 0.0, f, dtype="float32")
        elif k < o1 - o0:  # the stretched piece ran out early (a shifted last piece): no step to silence
            f = min(xf, k)
            seg[:, k - f:] *= np.linspace(1.0, 0.0, f, dtype="float32")
        out[:, o0:o0 + k] += seg
        if on_piece:
            on_piece((i + 1) / float(pieces))
    return out


CLIP_CONTEXT_S = 0.5  # source audio stretched around a mashup vocal clip and dropped (Rubber Band's start-up)


def stretch_clip(src, sr, a, b, rate, semitones, grid0, bar):
    """One mashup vocal clip: source samples [a, b) of src [channels, n], time-stretched by `rate` (key kept) and
    pitch-shifted by `semitones`, ON ITS OWN in pieces of whole source bars (about 2 s) cut on the clip's own
    downbeat grid (grid0, seconds), so its downbeat lands on the bed's within a few ms however long the clip is.
    → [channels, round((b - a) / rate)] float32."""
    if not hasattr(pb(), "time_stretch"):
        raise WorkerError("stretch", "Changing the tempo needs a newer remix engine: set up the remix engine again")
    ctx = int(round(CLIP_CONTEXT_S * sr))
    w0, w1 = max(0, a - ctx), min(src.shape[-1], b + ctx)
    piece_s = bar * max(1, round(2.0 / bar)) if bar > 0 else 2.0
    y = stretch_locked(src[:, w0:w1], sr, rate, grid0=max(0.0, grid0 - w0 / float(sr)), piece_s=piece_s, semitones=semitones)
    o0 = int(round((a - w0) / rate))
    k = int(round((b - a) / rate))
    return y[:, o0:o0 + k]


def render_graph(plan, stems_dir, req_id, vocal_dir=None):
    """Executes a 'vocal-remix' or 'mashup' plan. A mashup's vocals come from `vocal_dir` (the other track's stems)
    and every vocal clip is stretched on its own (stretch_clip). → (out [2, n] float32, sample rate, info dict)."""
    import numpy as np
    duration = float(plan.get("duration") or 0)
    if not (0 < duration <= MAX_RENDER_SECONDS):
        raise WorkerError("bad-request", "The render plan is too long")
    names = [s for s in (plan.get("stems") or []) if s in STEMS]
    if plan.get("kind") == "mashup":
        if not vocal_dir:
            raise WorkerError("bad-request", "A mashup needs the vocal track's stems")
        bed = [s for s in names if s != "vocals"]
        stems, sr = load_stems(stems_dir, bed, req_id) if bed else ({}, 44100)
        if "vocals" in names:
            vs, vsr = load_stems(vocal_dir, ["vocals"], req_id)
            if bed and vsr != sr:
                raise WorkerError("io", "The stems have different sample rates")
            stems.update(vs)
            sr = vsr if not bed else sr
    else:
        stems, sr = load_stems(stems_dir, names, req_id) if names else ({}, 44100)
    mix = plan.get("mix") or {}
    stretch = float(plan.get("stretch") or 1.0)
    if not (0.5 <= stretch <= 2.0):
        raise WorkerError("bad-request", "The render plan's tempo change is out of range")
    if abs(stretch - 1.0) > 1e-4 and stems:
        if not hasattr(pb(), "time_stretch"):
            raise WorkerError("stretch", "Changing the tempo needs a newer remix engine: set up the remix engine again")
        src = plan.get("source") or {}
        src_bar = float(src.get("bar") or 0) or float(plan.get("beat") or 0.5) * int(plan.get("beatsPerBar") or 4) * stretch
        piece_s = src_bar * max(1, round(2.0 / src_bar)) if src_bar > 0 else 2.0  # whole source bars, about 2 s
        keys = list(stems)
        for i, k in enumerate(keys):
            stems[k] = stretch_locked(stems[k], sr, stretch, grid0=float(src.get("downbeat0") or 0), piece_s=piece_s,
                                      on_piece=lambda f, i=i: progress(req_id, "render", 0.15 + 0.1 * (i + f) / len(keys)))
    n = max(1, int(round(duration * sr)))
    staging = mix.get("gainStaging") or {}
    trims = staging.get("trimDb") or {}
    stem_gains = {}

    def staged(name, x):
        g = float(trims.get(name, 0.0)) if staging.get("on") else 0.0
        if staging.get("on"):
            rms = active_rms_db(x, sr)
            if rms > -90:
                g += max(-24.0, min(24.0, float(staging.get("targetRmsDb", -18)) - rms))
        stem_gains[name] = round(g, 2)
        return x * np.float32(10 ** (g / 20)) if g else x

    # clips → one timeline per stem
    tracks = {}
    for c in plan.get("clips") or []:
        name = c.get("stem")
        src = stems.get(name)
        if src is None:
            raise WorkerError("bad-request", "The render plan uses a missing stem")
        if src.shape[0] == 1:
            src = np.repeat(src, 2, axis=0)
        c_rate = float(c.get("rate") or 1.0)
        c_semi = float(c.get("semitones") or 0.0)
        if not (0.5 <= c_rate <= 2.0) or abs(c_semi) > 12:
            raise WorkerError("bad-request", "The render plan's clip stretch is out of range")
        if abs(c_rate - 1.0) > 1e-4 or abs(c_semi) > 1e-4:
            # a mashup vocal clip: stretched and shifted on its own (the global stretch is 1 for a mashup)
            a0 = max(0, int(round(float(c.get("from") or 0) * sr)))
            b0 = src.shape[-1] if c.get("to") is None else min(src.shape[-1], int(round(float(c["to"]) * sr)))
            if b0 <= a0:
                continue
            src = stretch_clip(src[:2], sr, a0, b0, c_rate, c_semi, float(c.get("grid0") or 0), float(c.get("bar") or 0))
            a, b = 0, src.shape[-1]
        else:
            a = max(0, int(round(float(c.get("from") or 0) / stretch * sr)))
            b = src.shape[-1] if c.get("to") is None else min(src.shape[-1], int(round(float(c["to"]) / stretch * sr)))
        at = int(round(float(c.get("at") or 0) * sr))
        if at < 0:
            a -= at
            at = 0
        if b <= a or at >= n:
            continue
        seg = src[:2, a:b].astype("float32", copy=True) * np.float32(10 ** (float(c.get("gainDb") or 0) / 20))
        k = min(seg.shape[-1], n - at)
        seg = seg[:, :k]
        fi = min(k, int(float(c.get("fadeIn") or 0) * sr))
        fo = min(k, int(float(c.get("fadeOut") or 0) * sr))
        if fi > 0:
            seg[:, :fi] *= np.linspace(0.0, 1.0, fi, dtype="float32")
        if fo > 0:
            seg[:, k - fo:] *= np.linspace(1.0, 0.0, fo, dtype="float32")
        if name not in tracks:
            tracks[name] = np.zeros((2, n), dtype="float32")
        tracks[name][:, at:at + k] += seg
    for name in list(tracks):
        tracks[name] = staged(name, tracks[name])
    progress(req_id, "render", 0.3)
    beat, kick = render_beat(plan, n, sr, req_id)
    if plan.get("hits"):
        tracks["beat"] = staged("beat", beat)  # the kick key is normalised (key_level): its scale does not matter

    # automation: gains per stem / beat; filters per bus (below)
    bus_auto = []
    for auto in plan.get("automation") or []:
        if auto.get("param") == "gain":
            tgt = auto.get("target")
            if tgt in tracks:
                curve = automation_curve(auto.get("points") or [[0, 1]], n, sr)
                tracks[tgt] *= curve
                if tgt == "beat":
                    kick *= curve
        elif auto.get("param") == "hpf":
            bus_auto.append(auto)
    progress(req_id, "render", 0.45)

    # buses: sources summed, automation, chain, sidechain ducking, dynamic EQ, gain
    keys = {"kick": key_level(envelope(kick, sr, 1, 140))}
    vin = tracks.get("vocals")
    keys["vocals"] = key_level(envelope(vin.mean(axis=0), sr, 10, 250)) if vin is not None else np.zeros(n, dtype="float32")
    buses = {}
    sends = {}
    for bus in mix.get("buses") or []:
        srcs = [tracks[s] for s in bus.get("sources") or [] if s in tracks]
        if not srcs:
            continue
        x = np.sum(srcs, axis=0).astype("float32")
        for auto in bus_auto:
            if auto.get("target") == bus.get("id"):
                x = hpf_automation(x, sr, auto.get("points") or [])
        x = run_chain(x, bus.get("chain"), sr)
        duck = bus.get("duck") or {}
        if duck.get("on") and duck.get("key") in keys:
            dipped = apply_block(x, {"type": "peak", "hz": duck["hz"], "gainDb": duck["depthDb"], "q": duck.get("q", 0.7)}, sr)
            x = x + (dipped - x) * keys[duck["key"]]
        for scd in bus.get("sidechain") or []:
            if scd.get("on") and scd.get("key") in keys:
                env = keys[scd["key"]]
                if scd.get("releaseMs") and scd["key"] == "kick":
                    env = key_level(envelope(kick, sr, float(scd.get("attackMs") or 2), float(scd["releaseMs"])))
                x = x * (10 ** (float(scd["depthDb"]) * env / 20)).astype("float32")
        x = x * np.float32(10 ** (float(bus.get("gainDb") or 0) / 20))
        buses[bus["id"]] = x
        for snd in bus.get("sends") or []:
            sends.setdefault(snd["bus"], []).append(x * np.float32(float(snd["amount"])))
    progress(req_id, "render", 0.65)
    for ret in mix.get("returns") or []:
        feed = sends.get(ret.get("id"))
        chain = ret.get("chain") or []
        if not feed or not any(b.get("on") for b in chain):
            continue
        buses["return-" + ret["id"]] = run_chain(np.sum(feed, axis=0).astype("float32"), chain, sr)
    out = np.sum(list(buses.values()), axis=0).astype("float32") if buses else np.zeros((2, n), dtype="float32")
    progress(req_id, "render", 0.75)

    # master: glue compression, loudness, true-peak limiter
    info = {"stemGainsDb": stem_gains, "gainDb": 0.0, "targetLufs": None}
    master = mix.get("master") or []
    for blk in master:
        if blk.get("on") and blk.get("type") == "compressor":
            out = apply_block(out, blk, sr)
    loud = next((b for b in master if b.get("type") == "loudness"), {})
    lim = next((b for b in master if b.get("type") == "limiter"), {})
    gain_db = 0.0
    if loud.get("on"):
        info["targetLufs"] = float(loud["targetLufs"])
        now = mono_loudness_db(out, sr)
        if now > -100:
            gain_db = max(-30.0, min(30.0, info["targetLufs"] - now))
    pre = out
    tp = None
    for _ in range(LOUDNESS_PASSES):
        y = pre * np.float32(10 ** (gain_db / 20))
        if lim.get("on"):
            y, tp = true_peak_limit(y, sr, float(lim.get("ceilingDbTP", -1.0)), release_s=float(lim.get("releaseMs") or 80) / 1000)
        if not loud.get("on"):
            break
        err = info["targetLufs"] - mono_loudness_db(y, sr)
        if abs(err) < 0.3:
            break
        gain_db = max(-30.0, min(36.0, gain_db + err))
    out = y
    progress(req_id, "render", 0.9)
    fade_in, fade_out = min(n, int(0.002 * sr)), min(n, int(0.01 * sr))
    if fade_in > 0:
        out[:, :fade_in] *= np.linspace(0.0, 1.0, fade_in, dtype="float32")
    if fade_out > 0:
        out[:, n - fade_out:] *= np.linspace(1.0, 0.0, fade_out, dtype="float32")
    info["gainDb"] = round(gain_db, 2)
    info["truePeakDb"] = round(tp if tp is not None else true_peak_db(out), 2)
    return out, sr, info

# ---------------------------------------------------------------------------------------------------- commands

def cmd_ping(req_id, args):
    return {"protocol": PROTOCOL, "python": sys.version.split()[0]}


def cmd_selftest(req_id, args):
    import torch
    info = torch_info()
    name = args.get("model") or "htdemucs"
    progress(req_id, "model", 0.0)
    model, source = load_model(name)
    progress(req_id, "model", 1.0)
    seconds = float(args.get("seconds") or 5.0)
    sr = model.samplerate
    t = torch.arange(int(seconds * sr)) / sr
    beat = (torch.sin(2 * math.pi * 55 * t) * torch.exp(-(t % 0.5) * 12)) * 0.5
    tone = 0.2 * torch.sin(2 * math.pi * 440 * t) * (torch.sin(2 * math.pi * 0.5 * t) > 0)
    noise = 0.05 * torch.randn_like(t) * torch.exp(-((t * 4) % 1) * 30)
    mono = beat + tone + noise
    wav = torch.stack([mono, mono * 0.9])
    device = info["device"]
    if device == "cuda":
        torch.cuda.synchronize()
    start = time.monotonic()
    out = separate_tensor(model, wav, device, req_id, stage="selftest")
    if device == "cuda":
        torch.cuda.synchronize()
    elapsed = max(1e-3, time.monotonic() - start)
    if tuple(out.shape[:2]) != (len(model.sources), 2):
        raise WorkerError("internal", "The separation self-test returned an unexpected shape")
    result = dict(info)
    result.update({"model": name, "modelSource": source, "seconds": seconds, "elapsed": round(elapsed, 3),
                   "speed": round(seconds / elapsed, 2), "sources": list(model.sources)})
    return result


def cmd_separate(req_id, args):
    import torch
    from demucs.audio import convert_audio
    src = args.get("input")
    out_dir = args.get("outDir")
    if not src or not out_dir:
        raise WorkerError("bad-request", "separate needs input and outDir")
    name = args.get("model") or "htdemucs"
    device = pick_device(args.get("device") or "auto")
    if device == "cuda":
        free, _total = torch.cuda.mem_get_info()
        if free < MIN_FREE_VRAM:
            raise WorkerError("low-vram", "Not enough free graphics memory (%.1f GB free)" % (free / 1024 ** 3,))
    max_seconds = float(args.get("maxSeconds") or 0)
    # The library does not know every file's length: check the header first, the decoded length after.
    check_length(probe_seconds(src), max_seconds)
    progress(req_id, "load", 0.0)
    model, source = load_model(name)
    data, sr = read_audio(src)
    check_length(data.shape[-1] / float(sr), max_seconds)
    wav = convert_audio(torch.from_numpy(data), sr, model.samplerate, model.audio_channels)
    progress(req_id, "separate", 0.0)
    start = time.monotonic()
    shifts = 1 if name == "htdemucs_ft" else 0
    if shifts:
        import random
        random.seed(0)
    out = separate_tensor(model, wav, device, req_id, shifts=shifts)
    elapsed = time.monotonic() - start
    os.makedirs(out_dir, exist_ok=True)
    names = list(model.sources)
    for i, stem in enumerate(names):
        if stem not in STEMS:
            continue
        write_flac(os.path.join(out_dir, stem + ".flac"), out[i].cpu().numpy(), model.samplerate, "PCM_24")
        progress(req_id, "write", (i + 1) / len(names))
    if device == "cuda":
        torch.cuda.empty_cache()
    return {"sampleRate": model.samplerate, "channels": int(wav.shape[0]), "duration": round(wav.shape[-1] / model.samplerate, 4),
            "stems": [s for s in names if s in STEMS], "device": device, "model": name, "modelSource": source,
            "elapsed": round(elapsed, 3)}


def cmd_render(req_id, args):
    plan = args.get("plan")
    stems_dir = args.get("stemsDir")
    output = args.get("output")
    if not isinstance(plan, dict) or not stems_dir or not output:
        raise WorkerError("bad-request", "render needs plan, stemsDir and output")
    if plan.get("kind") == "vocal-remix":
        return render_vocal_remix(req_id, plan, stems_dir, output)
    if plan.get("kind") == "mashup":
        return render_vocal_remix(req_id, plan, stems_dir, output, vocal_dir=args.get("vocalStemsDir"))
    if plan.get("kind") != "stem-edit":
        raise WorkerError("bad-request", "Unknown render plan kind")
    master = plan.get("master") or {}
    stems = {}
    sr = None
    for i, stem in enumerate(STEMS):
        data, rate = read_audio(os.path.join(stems_dir, stem + ".flac"))
        if sr is not None and rate != sr:
            raise WorkerError("io", "The stems have different sample rates")
        sr = rate
        stems[stem] = data
        progress(req_id, "render", 0.1 + 0.4 * (i + 1) / len(STEMS))
    out, reference = render_plan(plan, stems, sr)
    progress(req_id, "render", 0.6)
    ref_db = loudness_db(reference, sr)
    out_db = loudness_db(out, sr)
    gain_db = 0.0
    if master.get("match") == "stems-sum" and out_db > -100 and ref_db > -100:
        gain_db = max(-30.0, min(30.0, ref_db - out_db))
        out = out * (10 ** (gain_db / 20))
    ceiling = float(master.get("ceilingDb", -1.0))
    out = limit(out, sr, ceiling_db=ceiling)
    progress(req_id, "render", 0.85)
    import numpy as np
    peak = float(np.abs(out).max()) if out.size else 0.0
    write_flac(output, out, sr, "PCM_16")
    progress(req_id, "render", 1.0)
    return {"duration": round(out.shape[-1] / sr, 4), "sampleRate": sr, "gainDb": round(gain_db, 2),
            "peakDb": round(20 * math.log10(peak), 2) if peak > 0 else -120.0,
            "loudnessDb": round(loudness_db(out, sr), 2), "referenceLoudnessDb": round(ref_db, 2)}


def render_vocal_remix(req_id, plan, stems_dir, output, vocal_dir=None):
    import numpy as np
    out, sr, info = render_graph(plan, stems_dir, req_id, vocal_dir=vocal_dir)
    peak = float(np.abs(out).max()) if out.size else 0.0
    write_flac(output, out, sr, "PCM_16")
    progress(req_id, "render", 1.0)
    result = {"duration": round(out.shape[-1] / sr, 4), "sampleRate": sr,
              "peakDb": round(20 * math.log10(peak), 2) if peak > 0 else -120.0,
              "loudnessDb": round(mono_loudness_db(out, sr), 2), "stereoLoudnessDb": round(loudness_db(out, sr), 2),
              "hits": len(plan.get("hits") or [])}
    result.update(info)
    return result


def cmd_pcm(req_id, args):
    """Decodes an audio file (a source track or a stem) to raw mono float32 little-endian PCM for the Node analysis
    (server/remix/analyse.js): channels averaged, resampled to `sampleRate` (default 22050 Hz). Written to
    <output>.part, fsynced, then renamed."""
    import numpy as np
    import torch
    from demucs.audio import convert_audio
    src = args.get("input")
    output = args.get("output")
    if not src or not output:
        raise WorkerError("bad-request", "pcm needs input and output")
    rate = int(args.get("sampleRate") or 22050)
    if rate < 8000 or rate > 48000:
        raise WorkerError("bad-request", "pcm sampleRate must be 8000-48000 Hz")
    max_seconds = float(args.get("maxSeconds") or 0)
    check_length(probe_seconds(src), max_seconds)
    progress(req_id, "pcm", 0.0)
    data, sr = read_audio(src)
    check_length(data.shape[-1] / float(sr), max_seconds)
    progress(req_id, "pcm", 0.4)
    mono = torch.from_numpy(np.ascontiguousarray(data)).mean(dim=0, keepdim=True)
    out = convert_audio(mono, sr, rate, 1)[0].numpy().astype("<f4")
    progress(req_id, "pcm", 0.8)
    part = str(output) + ".part"
    with open(part, "wb") as fh:
        fh.write(out.tobytes())
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(part, str(output))
    progress(req_id, "pcm", 1.0)
    return {"sampleRate": rate, "samples": int(out.shape[-1]), "duration": round(out.shape[-1] / float(rate), 4)}


COMMANDS = {"ping": cmd_ping, "selftest": cmd_selftest, "separate": cmd_separate, "render": cmd_render, "pcm": cmd_pcm}


def main():
    send({"type": "ready", "protocol": PROTOCOL})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError:
            send({"type": "error", "code": "bad-request", "message": "Not JSON"})
            continue
        req_id = req.get("id")
        cmd = req.get("cmd")
        if cmd == "quit":
            send({"id": req_id, "type": "result", "result": {"bye": True}})
            break
        fn = COMMANDS.get(cmd)
        if fn is None:
            send({"id": req_id, "type": "error", "code": "bad-request", "message": "Unknown command"})
            continue
        try:
            result = fn(req_id, req.get("args") or {})
            send({"id": req_id, "type": "result", "result": result})
        except WorkerError as exc:
            send({"id": req_id, "type": "error", "code": exc.code, "message": str(exc)[:300]})
        except MemoryError:
            send({"id": req_id, "type": "error", "code": "low-memory", "message": "Not enough memory"})
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc(file=sys.stderr)
            text = str(exc)
            code = "cuda" if ("CUDA" in text or "cuda" in text) else "internal"
            if "out of memory" in text.lower():
                code = "low-vram" if code == "cuda" else "low-memory"
            send({"id": req_id, "type": "error", "code": code, "message": text[:300]})


if __name__ == "__main__":
    main()
