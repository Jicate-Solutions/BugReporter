"""
JICATE AI engine - speech to text (script kind 'stt'), spotted plan PR-B.

Run by jicate-ai-drain.mjs on Box 2 for a task whose runner_kind is 'stt'
(spotted.voiceover_text):

    <venv python> transcribe.py <input.json>

input.json (written by the drain into the job's temp folder):
    {"job_type": "...", "input": {"language": "en" | "ta" | "tanglish"},
     "media": [{"index": 0, "kind": "audio"|"video", "path": "...", "bytes": 123}]}

ROUTING (Director, 29 Nov 2026 17:4x "Sarvam for all voiceovers", refined 17:52
"for English we can use the free tool"):
  - language "en" (the app says English): faster-whisper `small` on this box,
    free. If whisper hears another language, or its confidence (mean
    avg_logprob) is low, the clip goes on to Sarvam.
  - anything else, or no language: Sarvam first. faster-whisper `small` only
    when Sarvam has no key, cannot be reached or answers with an error
    (engine "faster-whisper-fallback").
  Why not trust auto-detection: on Box 2 whisper heard a Tanglish clip as
  English with 0.918 confidence, so only the app's own "en" sends a clip to
  whisper first.

Prints ONE JSON object on stdout (ASCII-escaped, so Tamil cannot trip the
Windows console encoding):
    {"text", "language", "language_prob", "segments": [{"start","end","text"}],
     "engine", "route_reason"}
engine: "sarvam", "faster-whisper-small" (English route) or
"faster-whisper-fallback". language_prob is null when it was not measured
(Sarvam reports it only when it detects the language itself).

Exit 0 = answer printed. Exit 3 = input it can never handle (no audio item,
too long, empty): the drain does not retry. Exit 4 = the audio could not be
decoded on this box (a broken install, e.g. PyAV too new for faster-whisper):
the drain RETRIES, so a fixed venv picks the job up again. Anything else =
retried too.

SARVAM KEY: SARVAM_API_KEY from the process environment, else from the env
file next to this script (C:\\jicate-ai\\stt\\stt.env, written by the box agent
from the Tower's Box keys page; STT_ENV_FILE overrides the path). The key is
never printed, logged or put in an error. Using Sarvam sends the audio to
Sarvam's API and costs money (Director approved, 29 Nov 2026).

The venv must hold the pinned pair in stt-requirements.txt (faster-whisper
1.2.1 needs PyAV older than 19: av 19 dropped open(metadata_errors=...)).

Env (all optional): STT_MODEL (default small), STT_COMPUTE (int8),
STT_MODEL_DIR, STT_OFFLINE=1, STT_ENV_FILE, SARVAM_MODEL (saaras:v4),
SARVAM_MODE (codemix).
"""

import io
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid
import wave

EXIT_BAD_INPUT = 3
EXIT_DECODE_RETRY = 4
SAMPLE_RATE = 16000
# Reels are at most about 90 s (plan); a little slack, then refuse.
MAX_SECONDS = 95
# Sarvam's quick endpoint is for clips under 30 s: send pieces of at most this
# long, cut at the quietest moment of the last CUT_SEARCH_SECONDS.
CHUNK_SECONDS = 25.0
CUT_SEARCH_SECONDS = 5.0
# English route: whisper marks a decode as failed below avg_logprob -1.0
# (its own log_prob_threshold). We hand a clip on to Sarvam a little earlier,
# at a duration-weighted mean below -0.7: English whisper is sure of scores
# well above -0.5; Tanglish heard "as English" scores lower. A starting value,
# to tune on the 8-clip test.
EN_MIN_AVG_LOGPROB = -0.7
SARVAM_URL = "https://api.sarvam.ai/speech-to-text"
SARVAM_TIMEOUT_S = 30
WHISPER_MODEL = "small"

# Sarvam settings per language. Mode "codemix" writes English words in English
# and Tamil words in Tamil script, which suits English, Tamil and Tanglish
# speech alike (Sarvam docs, saaras:v4). ta-IN for Tamil and Tanglish; an
# unknown language, or a clip whisper would not take as English, is
# auto-detected ("unknown"), which also returns a language probability.
SARVAM_LANGUAGE_CODE = {"ta": "ta-IN", "tanglish": "ta-IN", "en": "en-IN"}


class BadInput(Exception):
    """Input this script can never handle: exit 3, no retry."""


class DecodeFailed(Exception):
    """The audio could not be decoded on this box: exit 4, retried."""


class SarvamUnavailable(Exception):
    """No key, not reachable, or an error answer. Never carries the key."""


# ── small pure helpers ───────────────────────────────────────────────────────

def pick_media(inp):
    """The first audio (or video) item of the job."""
    for m in inp.get("media") or []:
        if isinstance(m, dict) and m.get("kind") in ("audio", "video") and isinstance(m.get("path"), str):
            return m
    raise BadInput("the job has no audio or video item")


def requested_language(inp):
    """'en', 'ta', 'tanglish' or None. `lang_hint` is the plan's older name."""
    data = inp.get("input") or {}
    lang = data.get("language", data.get("lang_hint"))
    lang = lang.strip().lower() if isinstance(lang, str) else None
    return lang if lang in ("en", "ta", "tanglish") else None


def short_lang(code):
    """'ta-IN' -> 'ta'; None stays None."""
    return code.split("-")[0].lower() if isinstance(code, str) and code else None


def mean_avg_logprob(segments):
    """Duration-weighted mean of whisper's per-segment avg_logprob, or None."""
    total = 0.0
    acc = 0.0
    for s in segments:
        d = max(0.0, float(s["end"]) - float(s["start"]))
        if d > 0 and s.get("avg_logprob") is not None:
            total += d
            acc += d * float(s["avg_logprob"])
    return acc / total if total else None


def cut_points(frame_energy, frame_s, total_s, max_s=CHUNK_SECONDS, search_s=CUT_SEARCH_SECONDS):
    """
    [(start, end)] pieces of at most max_s covering 0..total_s. Each cut is at
    the quietest frame in the last search_s of a piece. frame_energy[i] is the
    loudness of the frame starting at i * frame_s.
    """
    spans = []
    start = 0.0
    while total_s - start > max_s:
        lo = int((start + max_s - search_s) / frame_s)
        hi = max(lo + 1, int((start + max_s) / frame_s))
        window = [(frame_energy[i], i) for i in range(lo, min(hi, len(frame_energy)))]
        cut = (min(window)[1] * frame_s) if window else start + max_s
        if cut <= start:
            cut = start + max_s
        spans.append((round(start, 2), round(cut, 2)))
        start = cut
    spans.append((round(start, 2), round(total_s, 2)))
    return spans


def multipart(fields, file_field, file_name, file_bytes, file_type):
    boundary = "----jicate" + uuid.uuid4().hex
    out = io.BytesIO()
    for k, v in fields.items():
        out.write(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n".encode())
    out.write(
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"{file_field}\"; filename=\"{file_name}\"\r\n"
        f"Content-Type: {file_type}\r\n\r\n".encode()
    )
    out.write(file_bytes)
    out.write(f"\r\n--{boundary}--\r\n".encode())
    return out.getvalue(), f"multipart/form-data; boundary={boundary}"


def load_key(environ=None, env_file=None):
    """SARVAM_API_KEY from the environment, else from stt.env next to this script."""
    environ = os.environ if environ is None else environ
    key = (environ.get("SARVAM_API_KEY") or "").strip()
    if key:
        return key
    path = env_file or environ.get("STT_ENV_FILE") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "stt.env")
    try:
        with open(path, encoding="utf-8-sig") as f:
            for line in f:
                name, sep, value = line.strip().partition("=")
                if sep and name.strip() == "SARVAM_API_KEY":
                    return value.strip().strip("\"'")
    except OSError:
        pass
    return ""


# ── the real engines (replaced by fakes in tests) ────────────────────────────

def decode(path):
    """16 kHz mono float samples. Raises DecodeFailed on any decode problem."""
    try:
        from faster_whisper.audio import decode_audio

        return decode_audio(path, sampling_rate=SAMPLE_RATE)
    except Exception as e:  # noqa: BLE001 - a broken install or codec: retry later
        raise DecodeFailed(f"could not decode the audio on this box ({type(e).__name__}: {str(e)[:120]})")


def whisper_model():
    """The whisper model in use: small (Director, 29 Nov 2026); STT_MODEL overrides for tests."""
    return os.environ.get("STT_MODEL", WHISPER_MODEL)


def whisper(audio, language):
    """faster-whisper `small`: (segments with avg_logprob, detected language, probability)."""
    from faster_whisper import WhisperModel

    model = WhisperModel(
        whisper_model(), device="cpu", compute_type=os.environ.get("STT_COMPUTE", "int8"),
        download_root=os.environ.get("STT_MODEL_DIR") or None,
        local_files_only=os.environ.get("STT_OFFLINE") == "1",
    )
    segs, info = model.transcribe(audio, language=language, beam_size=5, vad_filter=True)
    segments = [
        {"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip(), "avg_logprob": s.avg_logprob}
        for s in segs
    ]
    return segments, info.language, float(info.language_probability)


def wav_bytes(samples):
    """16 kHz mono 16-bit WAV from float samples in [-1, 1] (a numpy array)."""
    import numpy as np

    pcm = (np.clip(samples, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(pcm)
    return buf.getvalue()


def sarvam_request(key, file_name, data, file_type, language_code):
    """One Sarvam speech-to-text call. Retries once on 429/5xx. Raises SarvamUnavailable."""
    fields = {
        "model": os.environ.get("SARVAM_MODEL", "saaras:v4"),
        "mode": os.environ.get("SARVAM_MODE", "codemix"),
        "language_code": language_code,
        "timestamp_granularity": "segment",
    }
    body, ctype = multipart(fields, "file", file_name, data, file_type)
    for attempt in (1, 2):
        req = urllib.request.Request(
            SARVAM_URL, data=body, method="POST",
            headers={"api-subscription-key": key, "Content-Type": ctype, "Accept": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=SARVAM_TIMEOUT_S) as r:
                out = json.loads(r.read().decode("utf-8"))
            if not isinstance(out.get("transcript"), str):
                raise SarvamUnavailable("answer had no transcript")
            return out
        except urllib.error.HTTPError as e:
            if attempt == 1 and (e.code == 429 or e.code >= 500):
                time.sleep(2)
                continue
            raise SarvamUnavailable(f"HTTP {e.code}")
        except (urllib.error.URLError, OSError, ValueError) as e:
            if attempt == 1:
                time.sleep(2)
                continue
            raise SarvamUnavailable(type(e).__name__)
    raise SarvamUnavailable("no answer")


def sarvam_pieces(key, audio, total_s, language_code, request=sarvam_request):
    """Sarvam on <= 25 s pieces of decoded audio. Returns (segments, language_code, probability)."""
    import numpy as np

    frame = int(0.1 * SAMPLE_RATE)
    n = len(audio) // frame
    energy = np.sqrt(np.mean(np.square(audio[: n * frame].reshape(n, frame)), axis=1)).tolist() if n else []
    segments, lang, probs = [], None, []
    for s, e in cut_points(energy, 0.1, total_s):
        out = request(key, "piece.wav", wav_bytes(audio[int(s * SAMPLE_RATE): int(e * SAMPLE_RATE)]), "audio/wav", language_code)
        lang = lang or out.get("language_code")
        if isinstance(out.get("language_probability"), (int, float)):
            probs.append(float(out["language_probability"]))
        segs = out.get("segments") or []
        if segs:
            for x in segs:
                segments.append({"start": round(s + float(x.get("start", 0)), 2), "end": round(s + float(x.get("end", e - s)), 2),
                                 "text": str(x.get("text", "")).strip()})
        else:
            segments.append({"start": s, "end": e, "text": out["transcript"].strip()})
    return segments, lang, (min(probs) if probs else None)


def sarvam_file(key, path, content_type, language_code, request=sarvam_request):
    """Sarvam on the original file, used only when this box cannot decode it."""
    with open(path, "rb") as f:
        data = f.read()
    out = request(key, os.path.basename(path), data, content_type or "application/octet-stream", language_code)
    segs = [{"start": round(float(x.get("start", 0)), 2), "end": round(float(x.get("end", 0)), 2), "text": str(x.get("text", "")).strip()}
            for x in (out.get("segments") or [])]
    if not segs:
        segs = [{"start": 0.0, "end": 0.0, "text": out["transcript"].strip()}]
    prob = out.get("language_probability")
    return segs, out.get("language_code"), (float(prob) if isinstance(prob, (int, float)) else None)


# ── routing ──────────────────────────────────────────────────────────────────

def result(segments, language, prob, engine, route_reason):
    return {
        "text": " ".join(s["text"] for s in segments if s["text"]).strip(),
        "language": language,
        "language_prob": None if prob is None else round(float(prob), 4),
        "segments": [{"start": s["start"], "end": s["end"], "text": s["text"]} for s in segments],
        "engine": engine,
        "route_reason": route_reason,
    }


def run(inp, deps=None):
    """
    Route one job. `deps` replaces the engines in tests:
    decode(path), whisper(audio, language), sarvam_pieces(key, audio, total_s, code),
    sarvam_file(key, path, content_type, code), key (str).
    """
    d = {"decode": decode, "whisper": whisper, "sarvam_pieces": sarvam_pieces, "sarvam_file": sarvam_file, "key": None}
    d.update(deps or {})
    key = d["key"] if d["key"] is not None else load_key()
    item = pick_media(inp)
    lang = requested_language(inp)

    try:
        audio = d["decode"](item["path"])
    except DecodeFailed:
        # This box cannot read the file. Sarvam can, if it is allowed to take it.
        if not key:
            raise
        try:
            segs, code, prob = d["sarvam_file"](key, item["path"], item.get("content_type"),
                                                SARVAM_LANGUAGE_CODE.get(lang, "unknown") if lang != "en" else "unknown")
        except SarvamUnavailable:
            raise DecodeFailed("could not decode the audio on this box, and Sarvam did not answer")
        return result(segs, short_lang(code) or (None if lang in (None, "tanglish") else lang), prob, "sarvam",
                      "box could not decode the audio; sent the original file to Sarvam")
    total = len(audio) / SAMPLE_RATE
    if total <= 0.2:
        raise BadInput("the audio is empty")
    if total > MAX_SECONDS:
        raise BadInput(f"the audio is {total:.0f} s; the limit is {MAX_SECONDS} s")

    def via_sarvam(code):
        if not key:
            raise SarvamUnavailable("no key")
        return d["sarvam_pieces"](key, audio, total, code)

    if lang == "en":
        segs, detected, prob = d["whisper"](audio, None)
        mean_lp = mean_avg_logprob(segs)
        if detected != "en":
            why = f"app said English, whisper heard '{detected}' ({prob:.2f})"
        elif mean_lp is not None and mean_lp < EN_MIN_AVG_LOGPROB:
            why = f"app said English, whisper unsure (mean avg_logprob {mean_lp:.2f} < {EN_MIN_AVG_LOGPROB})"
        else:
            return result(segs, "en", prob, f"faster-whisper-{whisper_model()}", "app said English; whisper sure")
        try:
            s2, code, p2 = via_sarvam("unknown")
            return result(s2, short_lang(code) or detected, p2, "sarvam", f"{why}; sent on to Sarvam")
        except SarvamUnavailable as e:
            return result(segs, detected, prob, f"faster-whisper-{whisper_model()}", f"{why}; Sarvam unavailable ({e}), kept whisper")

    try:
        segs, code, prob = via_sarvam(SARVAM_LANGUAGE_CODE.get(lang, "unknown"))
        return result(segs, short_lang(code) or ("ta" if lang in ("ta", "tanglish") else None), prob, "sarvam",
                      f"language {lang or 'not given'}: Sarvam first")
    except SarvamUnavailable as e:
        # Tamil is forced for a Tamil clip; Tanglish and unknown are left to
        # whisper's own detection (which of the two reads Tanglish better is untested).
        segs, detected, prob = d["whisper"](audio, "ta" if lang == "ta" else None)
        return result(segs, detected, prob, "faster-whisper-fallback", f"language {lang or 'not given'}: Sarvam unavailable ({e})")


def main(argv, deps=None):
    if len(argv) != 2:
        print("usage: transcribe.py <input.json>", file=sys.stderr)
        return EXIT_BAD_INPUT
    try:
        with open(argv[1], encoding="utf-8") as f:
            inp = json.load(f)
        out = run(inp, deps)
    except BadInput as e:
        print(f"bad input: {e}", file=sys.stderr)
        return EXIT_BAD_INPUT
    except DecodeFailed as e:
        print(f"retry: {e}", file=sys.stderr)
        return EXIT_DECODE_RETRY
    sys.stdout.write(json.dumps(out, ensure_ascii=True) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
