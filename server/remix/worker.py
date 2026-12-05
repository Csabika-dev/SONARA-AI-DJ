# SONARA Remix Studio sidecar (docs/REMIX.md). Started by server/remix/runtime.js inside the managed Python runtime.
#
# Protocol: one JSON object per line on stdin ({"id", "cmd", "args"}), one JSON object per line on stdout:
#   {"id", "type": "progress", "stage", "frac"}   any number, while a command runs
#   {"id", "type": "result", "result": {...}}      the command finished
#   {"id", "type": "error", "code", "message"}     the command failed (the worker keeps running)
# Commands run one at a time: ping, selftest, separate, render, pcm, quit. No network port is opened. The only network
# access is the first-use download of the Demucs weights (selftest/separate), from the original Meta URL with the
# SHA-256 check torch.hub does (falling back to the author's own Hugging Face repository).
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
