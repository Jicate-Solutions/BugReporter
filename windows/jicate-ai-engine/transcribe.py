"""
JICATE AI engine - speech to text (script kind 'stt'), spotted plan PR-B, 29 Nov 2026.

Run by jicate-ai-drain.mjs on Box 2 for a task whose runner_kind is 'stt'
(spotted.voiceover_text):

    <venv python> transcribe.py <input.json>

input.json (written by the drain into the job's temp folder):
    {"job_type": "...", "input": {"lang_hint": "en"|"ta"|"auto"},
     "media": [{"index": 0, "kind": "audio"|"video", "path": "...", "bytes": 123}]}

Prints ONE JSON object on stdout (ASCII-escaped, so Tamil cannot trip the
Windows console encoding):
    {"text", "language", "language_prob", "segments": [{"start","end","text"}], "engine"}
engine = "faster-whisper-<model>", or "sarvam" when the Sarvam fallback answered.

Exit 0 = answer printed. Exit 3 = input it can never handle (the drain does not
retry). Anything else = a failure the drain retries.

Sarvam (Director approved 29 Nov 2026 as the Tamil fallback): used only when
whisper hears Tamil with low confidence AND SARVAM_API_KEY is in this box's
environment. The audio then leaves JICATE for Sarvam's API and costs money.
The key is read from the environment only; it is never printed or logged.
Sarvam's quick endpoint is for clips under 30 s, so the audio is sent in
pieces of at most CHUNK_SECONDS, cut at whisper's own segment boundaries. If
Sarvam fails, the whisper answer is returned.

Setup on Box 2 (a box change, needs the Director's word): place this file at
C:\\jicate-ai\\stt\\transcribe.py with one signed run-script; the whisper model
downloads once on first use (or set STT_MODEL_DIR to a folder that has it).

Env (all optional): STT_MODEL (default small), STT_COMPUTE (int8),
STT_MODEL_DIR, STT_OFFLINE=1, SARVAM_API_KEY, SARVAM_MODEL (saaras:v4).
"""

import io
import json
import os
import sys
import urllib.error
import urllib.request
import uuid
import wave

EXIT_BAD_INPUT = 3
SAMPLE_RATE = 16000
# Reels are at most about 90 s (plan); a little slack, then refuse.
MAX_SECONDS = 95
# GUESS, to be tuned on the 8-clip test (3 English, 3 Tanglish, 2 Tamil):
# below this whisper's Tamil is treated as unsure and Sarvam is asked.
SARVAM_MIN_PROB = 0.6
CHUNK_SECONDS = 25.0
SARVAM_URL = "https://api.sarvam.ai/speech-to-text"
SARVAM_TIMEOUT_S = 30


class BadInput(Exception):
    """Input this script can never handle: exit 3, no retry."""


def pick_media(inp):
    """The first audio (or video) item of the job."""
    for m in inp.get("media") or []:
        if isinstance(m, dict) and m.get("kind") in ("audio", "video") and isinstance(m.get("path"), str):
            return m
    raise BadInput("the job has no audio or video item")


def lang_hint(inp):
    h = (inp.get("input") or {}).get("lang_hint")
    return h if h in ("en", "ta") else None


def should_use_sarvam(language, prob, key):
    return bool(key) and language == "ta" and (prob is None or prob < SARVAM_MIN_PROB)


def chunk_spans(segments, total_seconds, max_seconds=CHUNK_SECONDS):
    """
    [(start, end)] pieces of at most max_seconds, cut at segment boundaries
    where possible (a segment longer than max_seconds is cut inside).
    `segments` = [(start, end)] in order.
    """
    spans = []
    cur_start = None
    cur_end = None
    for s, e in segments:
        s = max(0.0, float(s))
        e = min(float(total_seconds), float(e))
        if e <= s:
            continue
        if cur_start is not None and e - cur_start > max_seconds:
            spans.append((cur_start, cur_end))
            cur_start = None
        if cur_start is None:
            cur_start = s
        while e - cur_start > max_seconds:
            spans.append((cur_start, cur_start + max_seconds))
            cur_start += max_seconds
        cur_end = e
    if cur_start is not None and cur_end is not None and cur_end > cur_start:
        spans.append((cur_start, cur_end))
    return spans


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


def sarvam_piece(key, wav):
    body, ctype = multipart(
        {"model": os.environ.get("SARVAM_MODEL", "saaras:v4"), "mode": "transcribe", "language_code": "ta-IN"},
        "file", "piece.wav", wav, "audio/wav",
    )
    req = urllib.request.Request(
        SARVAM_URL, data=body, method="POST",
        headers={"api-subscription-key": key, "Content-Type": ctype, "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=SARVAM_TIMEOUT_S) as r:
        data = json.loads(r.read().decode("utf-8"))
    t = data.get("transcript")
    if not isinstance(t, str):
        raise ValueError("Sarvam answered without a transcript")
    return t.strip()


def sarvam(key, audio, whisper_segments, total_seconds):
    pieces = []
    for s, e in chunk_spans([(x["start"], x["end"]) for x in whisper_segments], total_seconds):
        text = sarvam_piece(key, wav_bytes(audio[int(s * SAMPLE_RATE): int(e * SAMPLE_RATE)]))
        pieces.append({"start": round(s, 2), "end": round(e, 2), "text": text})
    return pieces


def whisper(audio, language):
    from faster_whisper import WhisperModel

    name = os.environ.get("STT_MODEL", "small")
    model = WhisperModel(
        name, device="cpu", compute_type=os.environ.get("STT_COMPUTE", "int8"),
        download_root=os.environ.get("STT_MODEL_DIR") or None,
        local_files_only=os.environ.get("STT_OFFLINE") == "1",
    )
    segs, info = model.transcribe(audio, language=language, beam_size=5, vad_filter=True)
    segments = [{"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip()} for s in segs]
    probs = dict(getattr(info, "all_language_probs", None) or [])
    return segments, info.language, float(info.language_probability), probs, f"faster-whisper-{name}"


def run(inp):
    item = pick_media(inp)
    from faster_whisper.audio import decode_audio

    try:
        audio = decode_audio(item["path"], sampling_rate=SAMPLE_RATE)
    except Exception as e:  # noqa: BLE001 - any decode failure is bad input
        raise BadInput(f"could not read the audio ({type(e).__name__})")
    total = len(audio) / SAMPLE_RATE
    if total <= 0.2:
        raise BadInput("the audio is empty")
    if total > MAX_SECONDS:
        raise BadInput(f"the audio is {total:.0f} s; the limit is {MAX_SECONDS} s")

    # Detect first: a forced language reports a confidence of 1.0, which would
    # hide unsure Tamil from the Sarvam check.
    segments, language, prob, probs, engine = whisper(audio, None)
    hint = lang_hint(inp)
    if hint and hint != language and prob < SARVAM_MIN_PROB:
        segments, _, _, _, engine = whisper(audio, hint)
        language = hint
        prob = float(probs.get(hint, prob))

    out = {
        "text": " ".join(s["text"] for s in segments if s["text"]).strip(),
        "language": language,
        "language_prob": round(prob, 4),
        "segments": segments,
        "engine": engine,
    }
    key = os.environ.get("SARVAM_API_KEY", "").strip()
    if should_use_sarvam(language, prob, key) and segments:
        try:
            pieces = sarvam(key, audio, segments, total)
            if any(p["text"] for p in pieces):
                out.update({
                    "text": " ".join(p["text"] for p in pieces if p["text"]).strip(),
                    "segments": pieces,
                    "engine": "sarvam",
                    "fallback_from": engine,
                })
        except (urllib.error.URLError, ValueError, OSError) as e:
            # Keep the whisper answer. Never the key, never the response body.
            code = getattr(e, "code", None)
            out["sarvam_error"] = f"{type(e).__name__}{f' {code}' if code else ''}"
    return out


def main(argv):
    if len(argv) != 2:
        print("usage: transcribe.py <input.json>", file=sys.stderr)
        return EXIT_BAD_INPUT
    try:
        with open(argv[1], encoding="utf-8") as f:
            inp = json.load(f)
        out = run(inp)
    except BadInput as e:
        print(f"bad input: {e}", file=sys.stderr)
        return EXIT_BAD_INPUT
    sys.stdout.write(json.dumps(out, ensure_ascii=True) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
