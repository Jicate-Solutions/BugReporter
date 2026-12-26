"""
JICATE AI engine - fetch one PUBLIC Instagram reel (spotted.reel_from_link).

Run by jicate-ai-drain.mjs on Box 2 for a job of runner_kind 'reel', with the
same venv python as transcribe.py (C:\\jicate-ai\\stt\\venv):

    <venv python> reel_fetch.py <input.json>

input.json (written by the drain into the job's temp folder):
    {"kind": "reel" | "p", "shortcode": "<letters, digits, _ and ->"}

The link is REBUILT here from the shortcode
(https://www.instagram.com/<kind>/<shortcode>/): nothing the app typed is
ever fetched as a link, so another host, a port or an internal address cannot
be reached through it (SSRF).

LIMITS (Director, 29 Nov 2026, "Build it, with limits"):
  - public reels only: no sign-in, no cookies, no .netrc, no cache, and only
    yt-dlp's Instagram extractor is loaded (allowed_extractors).
  - at most MAX_SECONDS long and MAX_BYTES big, checked from the metadata
    before anything is downloaded, and again on the file.
  - media is downloaded only from Instagram's own CDN hosts (MEDIA_HOST_SUFFIXES).
  - every file is written in the job folder (the drain deletes it afterwards);
    the video itself is deleted here as soon as frames and sound are cut.

No ffmpeg program is needed: one single file that has both picture and sound
is picked when Instagram offers one (no merge); otherwise a picture-only and a
sound-only file are fetched separately. Frames (JPEG) and sound (16 kHz mono
WAV, the first AUDIO_SECONDS) are cut with PyAV, which the venv already has
for faster-whisper.

Prints ONE JSON object on stdout (ASCII-escaped):
    fetched:   {"fetched": true, "caption", "duration_s", "uploader",
                "frames": [{"index", "t", "path", "bytes", "thumb", "thumb_bytes"}],
                "audio": {"path", "seconds", "cut"} | null,
                "accounts": [{"handle", "name", "source": "tag" | "caption",
                              "pic": <path> | null}], "detail": null}
    not:       {"fetched": false, "detail": "<code>"}   (code below)
Exit 0 either way: a reel that cannot be fetched is an answer, not a crash.
Exit 3 = bad input (no valid shortcode). The link and the caption are never
written to stderr.

detail codes: login_required, not_available, unknown_length, too_long, too_big,
no_video, blocked_host, fetch_failed, bad_link.
"""

import json
import os
import re
import sys
import threading
import wave

EXIT_BAD_INPUT = 3

SHORTCODE_RE = re.compile(r"^[A-Za-z0-9_-]{5,64}$")
KINDS = ("reel", "p")
MAX_SECONDS = 180          # Instagram reels run up to 3 minutes
MAX_BYTES = 50 * 1024 * 1024
MAX_HEIGHT = 1280          # a 720x1280 file is plenty for 4 frames
FRAMES = 4
FRAME_WIDTH = 720          # frames are scaled down to this width at most
FRAME_QUALITY = 10         # JPEG quantiser, 2 best .. 31 smallest (ffmpeg -q:v)
THUMB_WIDTH = 360          # the cover sent back to the app
THUMB_QUALITY = 12
AUDIO_SECONDS = 90         # transcribe.py takes at most 95 s
AUDIO_RATE = 16000
CAPTION_MAX = 4000
SOCKET_TIMEOUT_S = 20
# Instagram serves reel files from its own CDN; refuse anything else.
MEDIA_HOST_SUFFIXES = (".cdninstagram.com", ".fbcdn.net")
# Read on the link exactly as given: a parser would drop a tab or keep a %2f or
# a backslash in the host. No user@, no port but 443.
MEDIA_LINK_RE = re.compile(r"https://([A-Za-z0-9.-]+)(?::443)?(?:[/?#]|\Z)")
ACCOUNTS_MAX = 20          # tagged and mentioned accounts handed on
PICS_MAX = 10              # profile pictures fetched per reel
PIC_MAX_BYTES = 40 * 1024  # they are about 150 px, a few KB each
PIC_TIMEOUT_S = 5
PICS_TOTAL_S = 10          # all pictures together; after that, handles without pictures
HANDLE_RE = re.compile(r"[A-Za-z0-9._]{1,30}")  # use with fullmatch
MENTION_RE = re.compile(r"(?<![A-Za-z0-9._@])@([A-Za-z0-9_](?:[A-Za-z0-9._]{0,28}[A-Za-z0-9_])?)")


class BadInput(Exception):
    """Input this script can never handle: exit 3."""


class _TooBig(Exception):
    """Raised from the progress hook once a download passes MAX_BYTES."""


class NotFetched(Exception):
    """The reel cannot be fetched; .detail is the code for the app."""

    def __init__(self, detail):
        super().__init__(detail)
        self.detail = detail


# ── small pure helpers ───────────────────────────────────────────────────────

def reel_url(inp):
    """The only link this script ever fetches, rebuilt from the shortcode."""
    kind = inp.get("kind")
    code = inp.get("shortcode")
    if kind not in KINDS or not isinstance(code, str) or not SHORTCODE_RE.match(code):
        raise BadInput("kind must be reel or p, with a valid shortcode")
    return f"https://www.instagram.com/{kind}/{code}/"


def host_ok(url):
    """True when a media link is https on Instagram's own CDN."""
    m = MEDIA_LINK_RE.match(url)
    return bool(m) and m.group(1).lower().endswith(MEDIA_HOST_SUFFIXES)


def detail_for(message):
    """Map a yt-dlp error message to a short code. The message itself is never passed on."""
    m = str(message or "").lower()
    if any(w in m for w in ("login", "log in", "cookies", "rate-limit", "rate limit", "private", "checkpoint")):
        return "login_required"
    if any(w in m for w in ("not available", "404", "not found", "unavailable", "removed", "deleted")):
        return "not_available"
    return "fetch_failed"


def _size(f):
    v = f.get("filesize") or f.get("filesize_approx")
    return v if isinstance(v, (int, float)) and v > 0 else None


def _fits(f):
    """A format small enough, a plain https file (no HLS/DASH pieces) from a CDN host, not taller than MAX_HEIGHT."""
    s = _size(f)
    h = f.get("height")
    return (
        isinstance(f.get("url"), str)
        and f.get("protocol") == "https"
        and host_ok(f["url"])
        and (s is None or s <= MAX_BYTES)
        and (not isinstance(h, (int, float)) or h <= MAX_HEIGHT)
    )


def _video(f):
    """
    Has picture, or may have. Instagram's plain mp4 files come with vcodec,
    acodec AND height all unstated (seen on Box 2, 29 Nov 2026), so only an
    explicit "none" rules a format out.
    """
    return f.get("vcodec") != "none"


def _sound(f):
    """Has sound, or may have (acodec None = not said)."""
    return f.get("acodec") != "none"


def _sound_only(f):
    return f.get("vcodec") == "none" and isinstance(f.get("acodec"), str) and f["acodec"] != "none"


def pick_formats(info):
    """
    What to fetch: {"main": a file with picture (and sound when it has it),
    "sound": a sound-only file to fetch too, or None, "spare": a sound-only file
    to fetch only if main turns out to have no sound}. Picture and sound in one
    file is preferred (no merge, so no ffmpeg); a file whose codecs are known
    beats one whose codecs Instagram did not state; then the tallest that fits.
    Raises NotFetched.
    """
    formats = [f for f in (info.get("formats") or []) if isinstance(f, dict) and f.get("format_id")]
    if not formats:
        raise NotFetched("no_video")
    if not any(isinstance(f.get("url"), str) and host_ok(f["url"]) for f in formats):
        raise NotFetched("blocked_host")
    fitting = [f for f in formats if _fits(f)]
    rank = lambda f: (isinstance(f.get("acodec"), str), f.get("height") or 0, -(_size(f) or 0))  # noqa: E731
    audio = sorted([f for f in fitting if _sound_only(f)], key=lambda f: -(f.get("abr") or 0))
    spare = audio[0]["format_id"] if audio else None
    both = sorted([f for f in fitting if _video(f) and _sound(f)], key=rank, reverse=True)
    if both:
        known = isinstance(both[0].get("acodec"), str)
        return {"main": both[0]["format_id"], "sound": None, "spare": None if known else spare}
    video = sorted([f for f in fitting if _video(f)], key=rank, reverse=True)
    if video:
        return {"main": video[0]["format_id"], "sound": spare, "spare": None}
    if any(_size(f) and _size(f) > MAX_BYTES for f in formats):
        raise NotFetched("too_big")
    raise NotFetched("no_video")


def tagged_accounts(product):
    """
    The accounts a reel tags or is shared with, from the media object yt-dlp
    already read (it drops them itself): [{"handle", "name", "pic_url"}].
    Anything of an unexpected shape is skipped, never an error.
    """
    if isinstance(product, list):
        product = product[0] if product else None
    if not isinstance(product, dict):
        return []
    tags = product.get("usertags")
    tags = tags.get("in") if isinstance(tags, dict) else None
    users = [t.get("user") for t in tags if isinstance(t, dict)] if isinstance(tags, list) else []
    shared = product.get("coauthor_producers")
    users += shared if isinstance(shared, list) else []
    out = []
    for u in users:
        handle = u.get("username") if isinstance(u, dict) else None
        if not isinstance(handle, str) or not HANDLE_RE.fullmatch(handle):
            continue
        name, pic = u.get("full_name"), u.get("profile_pic_url")
        out.append({"handle": handle, "name": name[:100] if isinstance(name, str) and name else None,
                    "pic_url": pic if isinstance(pic, str) and host_ok(pic) else None})
    return out


def list_accounts(tagged, caption):
    """Tagged accounts first, then handles only written in the caption; each handle once, at most ACCOUNTS_MAX."""
    out = {}
    for a in tagged or []:
        out.setdefault(a["handle"].lower(), {**a, "source": "tag"})
    for handle in MENTION_RE.findall(caption or ""):
        out.setdefault(handle.lower(), {"handle": handle, "name": None, "pic_url": None, "source": "caption"})
    return list(out.values())[:ACCOUNTS_MAX]


def frame_times(duration, n=FRAMES):
    """n moments spread over the reel, away from the very start and end."""
    d = float(duration) if isinstance(duration, (int, float)) and duration > 0 else 0.0
    if d <= 0:
        return [0.0]
    return [round(d * (2 * i + 1) / (2 * n), 2) for i in range(n)]


class _Silent:
    """yt-dlp's messages go nowhere: an error names the reel's id, and the drain logs a crashed script's stderr."""

    def debug(self, msg):
        pass

    info = warning = error = debug


def ydl_options(out_dir):
    """yt-dlp options: Instagram only, no cookies, no login, no cache, no config files, silent."""
    return {
        "logger": _Silent(),
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "allowed_extractors": ["instagram"],
        "cookiefile": None,
        "usenetrc": False,
        "cachedir": False,
        "socket_timeout": SOCKET_TIMEOUT_S,
        "retries": 1,
        "extractor_retries": 1,
        "fragment_retries": 1,
        "max_filesize": MAX_BYTES,
        "overwrites": True,
        "restrictfilenames": True,
        "paths": {"home": out_dir, "temp": out_dir},
        "writethumbnail": False,
        "writesubtitles": False,
        "writeinfojson": False,
    }


# ── the real engines (replaced by fakes in tests) ────────────────────────────

def ydl_extract(url, out_dir):
    """Metadata only (no download). Raises NotFetched on a yt-dlp error."""
    import yt_dlp

    try:
        with yt_dlp.YoutubeDL(ydl_options(out_dir)) as ydl:
            tagged = _watch_tags(ydl)
            info = ydl.sanitize_info(ydl.extract_info(url, download=False))
            if isinstance(info, dict):
                info["tagged_accounts"] = tagged
            return info
    except yt_dlp.utils.DownloadError as e:
        raise NotFetched(detail_for(e))


def _watch_tags(ydl):
    """
    A list that fills with the reel's tagged accounts while yt-dlp reads it, so
    no second request to Instagram is needed. It hooks a private yt-dlp method
    (the version is pinned); if that ever changes, the list stays empty and the
    reel is read as before.
    """
    found = []
    try:
        ie = ydl.get_info_extractor("Instagram")
        original = ie._extract_product
    except Exception:  # noqa: BLE001 - tags are extra; the reel matters more
        return found

    def with_tags(product, *args, **kwargs):
        try:
            found[:] = tagged_accounts(product)
        except Exception:  # noqa: BLE001
            pass
        return original(product, *args, **kwargs)

    ie._extract_product = with_tags
    return found


def fetch_picture(url, path):
    """One small JPEG from Instagram's CDN to `path`; True when saved. No redirects, no cookies, PIC_MAX_BYTES at most."""
    from urllib.request import HTTPRedirectHandler, Request, build_opener

    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None

    if not host_ok(url):
        return False
    try:
        with build_opener(NoRedirect).open(Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=PIC_TIMEOUT_S) as res:
            data = res.read(PIC_MAX_BYTES + 1)
    except Exception:  # noqa: BLE001 - no picture is fine, the handle still counts
        return False
    if len(data) > PIC_MAX_BYTES or not data.startswith(b"\xff\xd8\xff"):
        return False
    with open(path, "wb") as fh:
        fh.write(data)
    return True


def fetch_pictures(urls, out_dir, picture=fetch_picture, total_s=PICS_TOTAL_S):
    """
    {url number: path} for the pictures saved within total_s, all together. They
    run in a side thread that is left behind when the time is up, so nothing
    slow (name lookup, connecting, a file that trickles in) can hold the reel.
    """
    saved, stop = {}, threading.Event()

    def work():
        for i, url in enumerate(urls):
            if stop.is_set():
                return
            path = os.path.join(out_dir, f"account-{i}.jpg")
            try:
                if picture(url, path):
                    saved[i] = path
            except Exception:  # noqa: BLE001 - no picture is fine, the handle still counts
                pass

    t = threading.Thread(target=work, daemon=True)
    t.start()
    t.join(total_s)
    stop.set()
    return dict(saved)


def ydl_download(info, format_id, out_dir, name):
    """Fetch one format of an already-read reel to <out_dir>/<name>.<ext>. Returns the path."""
    import yt_dlp

    def stop_when_too_big(d):
        # max_filesize trusts the declared size; a stream with no Content-Length
        # is stopped here instead, as soon as it passes MAX_BYTES.
        if (d.get("downloaded_bytes") or 0) > MAX_BYTES:
            raise _TooBig()

    opts = dict(ydl_options(out_dir), format=format_id, outtmpl={"default": f"{name}.%(ext)s"},
                progress_hooks=[stop_when_too_big])
    # A fresh entry with only the formats: an already-processed entry carries a
    # top-level url for its own format pick, which yt-dlp would fetch instead.
    fresh = {k: info[k] for k in ("id", "title", "extractor", "extractor_key", "webpage_url", "duration") if k in info}
    fresh["formats"] = [dict(f) for f in info.get("formats") or []]
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            done = ydl.process_ie_result(fresh, download=True)
            path = (done.get("requested_downloads") or [{}])[0].get("filepath") or ydl.prepare_filename(done)
    except _TooBig:
        raise NotFetched("too_big")
    except yt_dlp.utils.DownloadError as e:
        if isinstance((getattr(e, "exc_info", None) or (None, None))[1], _TooBig):
            raise NotFetched("too_big")
        raise NotFetched(detail_for(e))
    if not path or not os.path.isfile(path):
        raise NotFetched("too_big")  # yt-dlp skips a file over max_filesize without an error
    if os.path.getsize(path) > MAX_BYTES:
        raise NotFetched("too_big")
    return path


def _jpeg(frame, width, quality):
    """One decoded frame as JPEG bytes, scaled to `width` at most (even sizes). quality: 2 best .. 31 smallest."""
    from fractions import Fraction

    import av

    w = min(width, frame.width)
    h = max(2, int(round(frame.height * w / frame.width / 2)) * 2)
    w = max(2, w - (w % 2))
    small = frame.reformat(width=w, height=h, format="yuvj420p")
    enc = av.CodecContext.create("mjpeg", "w")
    enc.width, enc.height, enc.pix_fmt = w, h, "yuvj420p"
    enc.time_base = Fraction(1, 25)
    enc.qmin = enc.qmax = quality
    return b"".join(bytes(p) for p in enc.encode(small)) + b"".join(bytes(p) for p in enc.encode(None))


def cut_frames(video_path, times, out_dir):
    """
    JPEG frames at the given times: frame-<i>.jpg (FRAME_WIDTH, for Claude to
    read shop boards) and thumb-<i>.jpg (THUMB_WIDTH, small enough to send back
    to the app as the cover). [] when none decode.
    """
    import av

    frames = []
    with av.open(video_path) as box:
        streams = box.streams.video
        if not streams:
            return []
        stream = streams[0]
        for t in times:
            try:
                box.seek(int(t / stream.time_base) if stream.time_base else 0, stream=stream, any_frame=False, backward=True)
                frame = None
                for f in box.decode(stream):
                    frame = f
                    if f.time is None or f.time >= t:
                        break
                if frame is None:
                    continue
                data = _jpeg(frame, FRAME_WIDTH, FRAME_QUALITY)
                thumb = _jpeg(frame, THUMB_WIDTH, THUMB_QUALITY)
                if not data:
                    continue
                n = len(frames)
                path = os.path.join(out_dir, f"frame-{n}.jpg")
                thumb_path = os.path.join(out_dir, f"thumb-{n}.jpg")
                with open(path, "wb") as fh:
                    fh.write(data)
                with open(thumb_path, "wb") as fh:
                    fh.write(thumb)
                frames.append({"index": n, "t": round(float(t), 2), "path": path, "bytes": len(data),
                               "thumb": thumb_path, "thumb_bytes": len(thumb)})
            except Exception:  # noqa: BLE001 - one bad moment must not lose the others
                continue
    return frames


def cut_audio(media_path, out_dir, max_s=AUDIO_SECONDS):
    """The first max_s seconds of sound as 16 kHz mono 16-bit WAV, or None when there is no sound."""
    import av

    with av.open(media_path) as box:
        if not box.streams.audio:
            return None
        stream = box.streams.audio[0]
        resampler = av.AudioResampler(format="s16", layout="mono", rate=AUDIO_RATE)
        limit = int(max_s * AUDIO_RATE)
        chunks, n, cut = [], 0, False
        for frame in box.decode(stream):
            for out in resampler.resample(frame):
                b = bytes(out.planes[0])[: out.samples * 2]
                chunks.append(b)
                n += out.samples
            if n >= limit:
                cut = True
                break
        if not cut:
            for out in resampler.resample(None):
                chunks.append(bytes(out.planes[0])[: out.samples * 2])
                n += out.samples
    pcm = b"".join(chunks)[: limit * 2]
    if len(pcm) < AUDIO_RATE // 5 * 2:  # under 0.2 s: no usable sound
        return None
    path = os.path.join(out_dir, "voice.wav")
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(AUDIO_RATE)
        w.writeframes(pcm)
    return {"path": path, "seconds": round(len(pcm) / 2 / AUDIO_RATE, 2), "cut": cut}


def media_seconds(path):
    """The file's length in seconds from its container (PyAV), or None when it does not say."""
    import av

    try:
        with av.open(path) as box:
            if box.duration:
                return float(box.duration) / 1_000_000  # av.time_base
            for s in list(box.streams.video) + list(box.streams.audio):
                if s.duration and s.time_base:
                    return float(s.duration * s.time_base)
    except Exception:  # noqa: BLE001 - an unreadable file has no known length
        return None
    return None


def _remove(paths):
    for p in set(paths):
        try:
            os.remove(p)
        except OSError:
            pass


# ── the job ──────────────────────────────────────────────────────────────────

def run(inp, out_dir, deps=None):
    """Fetch one reel. `deps` replaces the engines in tests: extract, download, frames, audio."""
    d = {"extract": ydl_extract, "download": ydl_download, "frames": cut_frames, "audio": cut_audio, "length": media_seconds,
         "picture": fetch_picture}
    d.update(deps or {})
    url = reel_url(inp)
    try:
        info = d["extract"](url, out_dir)
        if not isinstance(info, dict):
            raise NotFetched("not_available")
        if info.get("_type") in ("playlist", "multi_video"):
            # A /p/ post with several items: take its first video.
            entries = [e for e in (info.get("entries") or []) if isinstance(e, dict) and e.get("formats")]
            if not entries:
                raise NotFetched("no_video")
            info = {**entries[0], "tagged_accounts": info.get("tagged_accounts")}
        duration = info.get("duration")
        stated = isinstance(duration, (int, float)) and duration > 0
        # Instagram often states no length (Box 2, 29 Nov 2026). Then the time
        # limit is checked on the downloaded file below; the download itself is
        # held to MAX_BYTES by the size hook either way.
        if stated and duration > MAX_SECONDS:
            raise NotFetched("too_long")
        pick = pick_formats(info)
        paths = [d["download"](info, pick["main"], out_dir, "part0")]
        if not stated:
            duration = d["length"](paths[0])
            if not isinstance(duration, (int, float)) or duration <= 0:
                _remove(paths)
                raise NotFetched("unknown_length")
            if duration > MAX_SECONDS:
                _remove(paths)
                raise NotFetched("too_long")
        if pick["sound"]:
            paths.append(d["download"](info, pick["sound"], out_dir, "part1"))
    except NotFetched as e:
        return {"fetched": False, "detail": e.detail}

    frames = d["frames"](paths[0], frame_times(duration), out_dir)

    def sound_of(path):
        try:
            return d["audio"](path, out_dir)
        except Exception:  # noqa: BLE001 - no voice-over is fine; caption and frames still count
            return None

    audio = sound_of(paths[-1])
    if audio is None and pick["spare"]:
        # The picture file had no sound after all: fetch the sound-only file.
        try:
            paths.append(d["download"](info, pick["spare"], out_dir, "part1"))
            audio = sound_of(paths[-1])
        except NotFetched:
            audio = None
    for p in set(paths):
        try:
            os.remove(p)
        except OSError:
            pass
    caption = info.get("description")
    caption = caption[:CAPTION_MAX] if isinstance(caption, str) and caption.strip() else None
    listed = list_accounts(info.get("tagged_accounts"), caption)
    with_pic = [a for a in listed if a["pic_url"]][:PICS_MAX]
    saved = fetch_pictures([a["pic_url"] for a in with_pic], out_dir, d["picture"])
    pics = {a["handle"]: saved.get(i) for i, a in enumerate(with_pic)}
    accounts = [{"handle": a["handle"], "name": a["name"], "source": a["source"], "pic": pics.get(a["handle"])} for a in listed]
    uploader = info.get("channel") or info.get("uploader_id") or info.get("uploader")
    return {
        "fetched": True,
        "caption": caption,
        "duration_s": round(float(duration), 2) if isinstance(duration, (int, float)) else None,
        "uploader": uploader[:100] if isinstance(uploader, str) else None,
        "frames": frames,
        "audio": audio,
        "accounts": accounts,
        "detail": None,
    }


def main(argv, deps=None):
    if len(argv) != 2:
        print("usage: reel_fetch.py <input.json>", file=sys.stderr)
        return EXIT_BAD_INPUT
    try:
        with open(argv[1], encoding="utf-8") as f:
            inp = json.load(f)
        out = run(inp, os.path.dirname(os.path.abspath(argv[1])), deps)
    except BadInput as e:
        print(f"bad input: {e}", file=sys.stderr)
        return EXIT_BAD_INPUT
    sys.stdout.write(json.dumps(out, ensure_ascii=True) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
