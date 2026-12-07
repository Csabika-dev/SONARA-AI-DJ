# SONARA free AI planner through OpenVINO GenAI (docs/FREE-AI.md section 2.8): the laptop's own graphics (Intel Arc /
# Iris, device "igpu"), its NPU ("npu") or the processor ("cpu", only for measuring). Started by server/openvino-llm.js
# inside the remix engine's managed Python (the same venv as worker.py).
#
# Protocol (the same as worker.py): one JSON object per line on stdin ({"id", "cmd", "args"}), one per line on stdout:
#   {"type": "ready", "protocol"}                   once, at start
#   {"id", "type": "progress", "stage", "frac"}    while a command runs (stage "load": compiling for the device)
#   {"id", "type": "result", "result": {...}}       the command finished
#   {"id", "type": "error", "code", "message"}      the command failed (the worker keeps running)
# Commands run one at a time: ping, load, generate, unload, quit.
#
# The pipeline is loaded once (the first load compiles the model for the device, later starts read the compiled blob
# from the cache folder) and kept until the parent stops the process after some idle minutes. The device is exactly
# the one asked for: when it is missing the command fails ("no-device"), it never moves to another one. No network access:
# the model folder was downloaded and verified by the server before this runs. OpenVINO telemetry is switched off
# (OPENVINO_TELEMETRY_OPTOUT=1, also set by the server).
#
# This file is part of SONARA (GPL-3.0-only).

import json
import os
import sys
import time
import traceback

os.environ.setdefault("OPENVINO_TELEMETRY_OPTOUT", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

PROTOCOL = 1
DEVICES = ("igpu", "npu", "cpu")
LABELS = {"igpu": "Intel graphics", "npu": "NPU", "cpu": "processor"}

# Library output goes to stderr: stdout carries the protocol only.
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


# ------------------------------------------------------------------------------------------------------- pipeline

_state = {"pipe": None, "key": None, "device": None, "load_ms": None, "structured": None}


def _genai():
    try:
        import openvino_genai
    except ImportError as exc:
        raise WorkerError("no-openvino", "OpenVINO GenAI is not installed in the remix engine") from exc
    return openvino_genai


def _int(args, key, default, lo, hi):
    try:
        value = int(args.get(key, default))
    except (TypeError, ValueError):
        value = default
    return max(lo, min(hi, value))


def _prop(core, device, name):
    try:
        return str(core.get_property(device, name))
    except Exception:  # noqa: BLE001
        return None


def find_devices():
    """{'igpu': {device, name}|None, 'npu': {device, name, driver}|None}. The integrated GPU is the OpenVINO "GPU.n"
    whose type is integrated: OpenVINO also lists a discrete card (even an NVIDIA one) as a GPU, never used here."""
    import openvino as ov
    core = ov.Core()
    found = {"igpu": None, "npu": None, "cpu": {"device": "CPU", "name": (_prop(core, "CPU", "FULL_DEVICE_NAME") or "CPU")[:80]}}
    for dev in core.available_devices:
        if dev.startswith("GPU") and found["igpu"] is None:
            name = (_prop(core, dev, "FULL_DEVICE_NAME") or "GPU")[:80]
            if "integrated" in (_prop(core, dev, "DEVICE_TYPE") or "").lower() and "nvidia" not in name.lower():
                found["igpu"] = {"device": dev, "name": name}
        elif dev == "NPU":
            found["npu"] = {"device": dev, "name": (_prop(core, dev, "FULL_DEVICE_NAME") or "NPU")[:80],
                            "driver": _prop(core, dev, "NPU_DRIVER_VERSION")}
    return found


def cmd_ping(req_id, args):
    import openvino as ov
    genai = _genai()
    found = find_devices()
    return {
        "protocol": PROTOCOL,
        "openvino": ov.__version__.split("-")[0],
        "genai": genai.__version__,
        "igpu": found["igpu"],
        "npu": found["npu"],
        "loaded": _state["pipe"] is not None,
    }


def _load(req_id, args):
    model = args.get("model")
    if not isinstance(model, str) or not os.path.isfile(os.path.join(model, "openvino_model.xml")):
        raise WorkerError("no-model", "The AI model is not downloaded")
    kind = args.get("device")
    if kind not in DEVICES:
        raise WorkerError("bad-request", "Unknown device")
    max_prompt = _int(args, "maxPromptLen", 2048, 256, 8192)
    min_response = _int(args, "minResponseLen", 768, 64, 4096)
    key = (model, kind, max_prompt, min_response)
    if _state["pipe"] is not None and _state["key"] == key:
        return False
    unload()
    genai = _genai()
    found = find_devices().get(kind)
    if not found:
        raise WorkerError("no-device", "The %s is not available right now" % LABELS[kind])
    device = found["device"]
    config = {}
    cache_dir = args.get("cacheDir")
    if isinstance(cache_dir, str) and cache_dir:
        os.makedirs(cache_dir, exist_ok=True)
        config["CACHE_DIR"] = cache_dir
    if kind == "npu":
        # The NPU runs static shapes: the longest prompt and the shortest answer it must leave room for.
        config["MAX_PROMPT_LEN"] = max_prompt
        config["MIN_RESPONSE_LEN"] = min_response
    progress(req_id, "load", 0.0)
    started = time.perf_counter()
    try:
        pipe = genai.LLMPipeline(model, device, **config)
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc(file=sys.stderr)
        raise WorkerError("load", "Could not load the model on the %s: %s" % (LABELS[kind], str(exc).splitlines()[0][:200] if str(exc) else "unknown error")) from exc
    _state.update(pipe=pipe, key=key, device=kind, load_ms=round((time.perf_counter() - started) * 1000), structured=None)
    progress(req_id, "load", 1.0)
    return True


def unload():
    _state.update(pipe=None, key=None, device=None, load_ms=None, structured=None)


def cmd_load(req_id, args):
    fresh = _load(req_id, args)
    return {"device": _state["device"], "loadMs": _state["load_ms"], "fresh": fresh}


def cmd_unload(req_id, args):
    unload()
    return {"unloaded": True}


def _prompt(pipe, system, user):
    tok = pipe.get_tokenizer()
    history = [{"role": "system", "content": system}, {"role": "user", "content": user}]
    try:
        return tok.apply_chat_template(history, add_generation_prompt=True), tok
    except Exception:  # noqa: BLE001
        return None, tok


def _count(tok, text):
    try:
        ids = tok.encode(text, add_special_tokens=False).input_ids
        return int(ids.get_shape()[-1])
    except Exception:  # noqa: BLE001
        return None


def cmd_generate(req_id, args):
    system = args.get("system")
    user = args.get("user")
    if not isinstance(system, str) or not isinstance(user, str) or not user:
        raise WorkerError("bad-request", "system and user must be text")
    fresh = _load(req_id, args)
    genai = _genai()
    pipe = _state["pipe"]
    prompt, tok = _prompt(pipe, system, user)
    templated = prompt is not None
    if not templated:
        prompt = system + "\n\n" + user
    prompt_tokens = _count(tok, prompt)
    max_prompt = _state["key"][2]
    if _state["device"] == "npu" and prompt_tokens is not None and prompt_tokens > max_prompt:
        raise WorkerError("prompt-too-long", "The request is too long for the model on the NPU (%d of %d tokens)" % (prompt_tokens, max_prompt))

    config = genai.GenerationConfig()
    config.max_new_tokens = _int(args, "maxNewTokens", 700, 16, 4096)
    temperature = args.get("temperature")
    if isinstance(temperature, (int, float)) and temperature > 0:
        config.do_sample = True
        config.temperature = float(temperature)
        config.top_p = 0.9
    else:
        config.do_sample = False
    if templated:
        try:
            config.apply_chat_template = False
        except Exception:  # noqa: BLE001
            pass
    schema = args.get("schema")
    use_schema = isinstance(schema, dict) and _state["structured"] is not False
    if use_schema:
        try:
            config.structured_output_config = genai.StructuredOutputConfig(json_schema=json.dumps(schema))
        except Exception:  # noqa: BLE001
            use_schema = False
            _state["structured"] = False

    progress(req_id, "generate", 0.0)
    started = time.perf_counter()
    try:
        result = pipe.generate([prompt], config)
    except Exception as exc:  # noqa: BLE001
        if not use_schema:
            raise
        # Grammar-constrained decoding is not available on every device / version: plain decoding then.
        traceback.print_exc(file=sys.stderr)
        _state["structured"] = False
        config.structured_output_config = None
        use_schema = False
        started = time.perf_counter()
        result = pipe.generate([prompt], config)
    ms = round((time.perf_counter() - started) * 1000)
    if use_schema:
        _state["structured"] = True
    text = result.texts[0] if result.texts else ""
    out = {
        "text": text,
        "ms": ms,
        "device": _state["device"],
        "promptTokens": prompt_tokens,
        "structured": bool(use_schema),
        "loadMs": _state["load_ms"] if fresh else None,
    }
    try:
        pm = result.perf_metrics
        out["ttftMs"] = round(float(pm.get_ttft().mean), 1)
        out["tokens"] = int(pm.get_num_generated_tokens())
        out["tokPerS"] = round(float(pm.get_throughput().mean), 2)
    except Exception:  # noqa: BLE001
        pass
    progress(req_id, "generate", 1.0)
    return out


COMMANDS = {"ping": cmd_ping, "load": cmd_load, "generate": cmd_generate, "unload": cmd_unload}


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
            send({"id": req_id, "type": "result", "result": fn(req_id, req.get("args") or {})})
        except WorkerError as exc:
            send({"id": req_id, "type": "error", "code": exc.code, "message": str(exc)[:300]})
        except MemoryError:
            send({"id": req_id, "type": "error", "code": "low-memory", "message": "Not enough memory"})
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc(file=sys.stderr)
            send({"id": req_id, "type": "error", "code": "internal", "message": str(exc)[:300]})


if __name__ == "__main__":
    main()
