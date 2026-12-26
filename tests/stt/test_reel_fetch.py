"""
Tests for windows/jicate-ai-engine/reel_fetch.py with fake engines (no yt-dlp,
no PyAV, no network). Run by tests/ai-reel-link.test.ts:
    python3 -I -B tests/stt/test_reel_fetch.py
"""

import json
import os
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "windows", "jicate-ai-engine"))
import reel_fetch as r  # noqa: E402

CDN = "https://scontent-maa2-1.cdninstagram.com/v/t66/abc.mp4?oh=x"


def fmt(fid, v="avc1", a="mp4a", h=1280, size=None, url=CDN):
    f = {"format_id": fid, "url": url, "vcodec": v, "acodec": a, "height": h, "protocol": "https"}
    if size is not None:
        f["filesize"] = size
    return f


class Fakes:
    def __init__(self, info=None, raise_extract=None):
        self.calls = []
        self.info = info if info is not None else {
            "duration": 42.0, "description": "Ba Da Bom, Anna Nagar. Try the bun butter jam!", "channel": "foodie",
            "formats": [fmt("both")],
        }
        self.raise_extract = raise_extract
        self.length_s = 30.0
        self.deps = {"extract": self.extract, "download": self.download, "frames": self.frames, "audio": self.audio,
                     "length": self.length, "picture": self.picture}

    def extract(self, url, out_dir):
        self.calls.append(("extract", url))
        if self.raise_extract:
            raise r.NotFetched(self.raise_extract)
        return self.info

    def download(self, info, fid, out_dir, name):
        self.calls.append(("download", fid))
        path = os.path.join(out_dir, f"{name}.mp4")
        with open(path, "wb") as f:
            f.write(b"x")
        return path

    def frames(self, video, times, out_dir):
        self.calls.append(("frames", os.path.basename(video), times))
        return [{"index": i, "t": t, "path": os.path.join(out_dir, f"frame-{i}.jpg"), "bytes": 10} for i, t in enumerate(times)]

    def length(self, path):
        self.calls.append(("length", os.path.basename(path)))
        return self.length_s

    def picture(self, url, path):
        self.calls.append(("picture", url))
        return True

    def audio(self, path, out_dir):
        self.calls.append(("audio", os.path.basename(path)))
        return {"path": os.path.join(out_dir, "voice.wav"), "seconds": 42.0, "cut": False}


def run(fakes, inp=None):
    with tempfile.TemporaryDirectory() as d:
        out = r.run(inp or {"kind": "reel", "shortcode": "C1a2B3c4D5e"}, d, fakes.deps)
        left = sorted(os.listdir(d))
    return out, left


class LinkTests(unittest.TestCase):
    def test_link_is_rebuilt_from_the_shortcode_only(self):
        self.assertEqual(r.reel_url({"kind": "reel", "shortcode": "C1a2B3c4D5e"}), "https://www.instagram.com/reel/C1a2B3c4D5e/")
        self.assertEqual(r.reel_url({"kind": "p", "shortcode": "Abc_-12"}), "https://www.instagram.com/p/Abc_-12/")
        for bad in [{"kind": "reels", "shortcode": "Abcdef"}, {"kind": "reel", "shortcode": "../x"},
                    {"kind": "reel", "shortcode": "abc"}, {"kind": "reel", "shortcode": "a/b/c/d/e"},
                    {"kind": "reel", "shortcode": "x@evil.com"}, {"kind": "reel"}, {}]:
            with self.assertRaises(r.BadInput):
                r.reel_url(bad)

    def test_media_hosts(self):
        self.assertTrue(r.host_ok(CDN))
        self.assertTrue(r.host_ok("https://video.fmaa1-1.fna.fbcdn.net/o1/v/x.mp4"))
        for bad in ["http://scontent.cdninstagram.com/a.mp4", "https://evil.com/a.mp4", "https://cdninstagram.com.evil.com/a",
                    "https://127.0.0.1/a", "https://user:pw@x.cdninstagram.com/a", "https://x.cdninstagram.com:8443/a", "file:///etc/passwd",
                    "https://evil.com%2f.cdninstagram.com/a", "https://evil.com\t.cdninstagram.com/a", "https://evil.com\\.cdninstagram.com/a",
                    "https://evil.com\n.cdninstagram.com/a", "https://x.cdninstagram.com\n", " https://x.cdninstagram.com/a", ""]:
            self.assertFalse(r.host_ok(bad), repr(bad))
        self.assertTrue(r.host_ok("https://x.cdninstagram.com:443/a.jpg"))

    def test_options_have_no_cookies_no_login_no_cache_instagram_only(self):
        o = r.ydl_options("/tmp/x")
        self.assertEqual(o["allowed_extractors"], ["instagram"])
        self.assertIsNone(o["cookiefile"])
        self.assertFalse(o["usenetrc"])
        self.assertFalse(o["cachedir"])
        self.assertNotIn("cookiesfrombrowser", o)
        self.assertNotIn("username", o)
        self.assertNotIn("password", o)
        self.assertEqual(o["max_filesize"], r.MAX_BYTES)
        self.assertIsNotNone(o["logger"])  # yt-dlp prints nothing, not even the reel's id


class FormatTests(unittest.TestCase):
    def test_prefers_one_file_with_picture_and_sound(self):
        info = {"formats": [fmt("v", a="none"), fmt("a", v="none", h=None), fmt("both-low", h=640), fmt("both-hi", h=1280)]}
        self.assertEqual(r.pick_formats(info), {"main": "both-hi", "sound": None, "spare": None})

    def test_codecs_not_stated_counts_as_picture_and_maybe_sound(self):
        # Instagram's plain mp4 files often come with vcodec/acodec None.
        info = {"formats": [fmt("plain", v=None, a=None, h=1280), fmt("a", v="none", h=None)]}
        self.assertEqual(r.pick_formats(info), {"main": "plain", "sound": None, "spare": "a"})
        info = {"formats": [fmt("plain", v=None, a=None, h=1280), fmt("known", h=640)]}
        self.assertEqual(r.pick_formats(info)["main"], "known")

    def test_separate_picture_and_sound_when_no_single_file(self):
        info = {"formats": [fmt("v720", a="none", h=1280), fmt("v1080", a="none", h=1920), fmt("a", v="none", h=None)]}
        # 1920 is taller than MAX_HEIGHT
        self.assertEqual(r.pick_formats(info), {"main": "v720", "sound": "a", "spare": None})

    def test_too_big_and_wrong_host_and_none(self):
        with self.assertRaises(r.NotFetched) as e:
            r.pick_formats({"formats": [fmt("big", size=r.MAX_BYTES + 1)]})
        self.assertEqual(e.exception.detail, "too_big")
        with self.assertRaises(r.NotFetched) as e:
            r.pick_formats({"formats": [fmt("x", url="https://evil.com/a.mp4")]})
        self.assertEqual(e.exception.detail, "blocked_host")
        with self.assertRaises(r.NotFetched) as e:
            r.pick_formats({"formats": []})
        self.assertEqual(e.exception.detail, "no_video")

    def test_only_plain_https_files(self):
        # HLS / DASH pieces or plain http are never picked, even on a CDN host.
        for proto in ("m3u8_native", "http_dash_segments", "http", None):
            f = fmt("x")
            f["protocol"] = proto
            with self.assertRaises(r.NotFetched):
                r.pick_formats({"formats": [f]})

    def test_frame_times(self):
        self.assertEqual(r.frame_times(40), [5.0, 15.0, 25.0, 35.0])
        self.assertEqual(r.frame_times(None), [0.0])

    def test_error_codes_never_carry_the_message(self):
        self.assertEqual(r.detail_for("ERROR: [Instagram] C1a: Requested content is not available, rate-limit reached or login required"), "login_required")
        self.assertEqual(r.detail_for("HTTP Error 404: Not Found"), "not_available")
        self.assertEqual(r.detail_for("something odd"), "fetch_failed")


class RunTests(unittest.TestCase):
    def test_fetched_reel(self):
        f = Fakes()
        out, left = run(f)
        self.assertTrue(out["fetched"])
        self.assertEqual(out["caption"], "Ba Da Bom, Anna Nagar. Try the bun butter jam!")
        self.assertEqual(out["duration_s"], 42.0)
        self.assertEqual(len(out["frames"]), 4)
        self.assertEqual(out["audio"]["seconds"], 42.0)
        self.assertEqual(f.calls[0], ("extract", "https://www.instagram.com/reel/C1a2B3c4D5e/"))
        self.assertNotIn("part0.mp4", left)  # the video is deleted once cut

    def test_separate_files_cut_sound_from_the_sound_file(self):
        f = Fakes(info={"duration": 10, "formats": [fmt("v", a="none"), fmt("a", v="none", h=None)]})
        out, left = run(f)
        self.assertTrue(out["fetched"])
        self.assertIn(("audio", "part1.mp4"), f.calls)
        self.assertEqual(left, [])

    def test_login_wall_is_a_clean_answer(self):
        out, _ = run(Fakes(raise_extract="login_required"))
        self.assertEqual(out, {"fetched": False, "detail": "login_required"})

    def test_too_long_is_refused_before_download(self):
        f = Fakes(info={"duration": r.MAX_SECONDS + 1, "formats": [fmt("both")]})
        out, _ = run(f)
        self.assertEqual(out, {"fetched": False, "detail": "too_long"})
        self.assertFalse(any(c[0] == "download" for c in f.calls))

    def test_no_stated_length_is_measured_on_the_file(self):
        # What Instagram gave Box 2 on 29 Nov 2026: no duration, plain mp4 files
        # with nothing stated, plus DASH picture-only and sound-only files.
        info = {"duration": None, "description": "cap", "formats": [
            fmt("dash-a", v="none", a="mp4a.40.5", h=None), fmt("1", v=None, a=None, h=None),
            fmt("2", v=None, a=None, h=None), fmt("dash-v", v="vp09", a="none", h=1280)]}
        f = Fakes(info=info)
        out, left = run(f)
        self.assertTrue(out["fetched"])
        self.assertEqual(out["duration_s"], 30.0)
        self.assertEqual([c[1] for c in f.calls if c[0] == "download"], ["1"])
        self.assertIn(("length", "part0.mp4"), f.calls)
        self.assertEqual(left, [])

    def test_measured_too_long_or_unreadable_is_refused_and_deleted(self):
        for length, detail in ((r.MAX_SECONDS + 1, "too_long"), (None, "unknown_length"), (0, "unknown_length")):
            f = Fakes(info={"duration": None, "formats": [fmt("both")]})
            f.length_s = length
            out, left = run(f)
            self.assertEqual(out, {"fetched": False, "detail": detail})
            self.assertEqual(left, [])
            self.assertFalse(any(c[0] == "frames" for c in f.calls))

    def test_stated_length_is_not_measured_again(self):
        f = Fakes()
        run(f)
        self.assertFalse(any(c[0] == "length" for c in f.calls))

    def test_download_has_a_size_hook_for_streams_without_a_length(self):
        src = open(r.__file__, encoding="utf-8").read()
        self.assertIn("progress_hooks=[stop_when_too_big]", src)
        self.assertIn('raise NotFetched("too_big")', src)

    def test_post_with_several_items_takes_the_first_video(self):
        f = Fakes(info={"_type": "playlist", "entries": [{"formats": [fmt("first")], "duration": 5}, {"formats": [fmt("second")]}]})
        out, _ = run(f, {"kind": "p", "shortcode": "Abcdef1"})
        self.assertTrue(out["fetched"])
        self.assertIn(("download", "first"), f.calls)

    def test_plain_file_without_sound_fetches_the_spare_sound_file(self):
        f = Fakes(info={"duration": 10, "formats": [fmt("plain", v=None, a=None), fmt("a", v="none", h=None)]})
        f.deps["audio"] = lambda p, d: None if p.endswith("part0.mp4") else {"path": p, "seconds": 10, "cut": False}
        out, left = run(f)
        self.assertEqual([c[1] for c in f.calls if c[0] == "download"], ["plain", "a"])
        self.assertEqual(out["audio"]["seconds"], 10)

    def test_no_sound_still_fetched(self):
        f = Fakes()
        f.deps["audio"] = lambda p, d: None
        out, _ = run(f)
        self.assertTrue(out["fetched"])
        self.assertIsNone(out["audio"])

    def test_main_prints_one_json_line_and_bad_input_exits_3(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "input.json")
            with open(p, "w") as fh:
                json.dump({"kind": "reel", "shortcode": "C1a2B3c4D5e"}, fh)
            self.assertEqual(r.main(["x", p], Fakes(raise_extract="not_available").deps), 0)
            with open(p, "w") as fh:
                json.dump({"kind": "reel", "shortcode": "../../etc"}, fh)
            self.assertEqual(r.main(["x", p], Fakes().deps), r.EXIT_BAD_INPUT)


PIC = "https://scontent-maa2-1.cdninstagram.com/v/t51/p.jpg?x=1"


def user(handle, name="N", pic=PIC):
    return {"username": handle, "full_name": name, "profile_pic_url": pic}


class AccountTests(unittest.TestCase):
    def test_tags_and_shared_accounts_with_only_cdn_pictures(self):
        got = r.tagged_accounts([{"usertags": {"in": [{"user": user("cafe.one")}, {"user": user("two", pic="https://evil.com/p.jpg")},
                                                     {"user": None}, "x", {"user": user("bad handle!")}, {"user": user("cafe\n")}]},
                                  "coauthor_producers": [user("three", name=None)]}])
        self.assertEqual(got, [{"handle": "cafe.one", "name": "N", "pic_url": PIC}, {"handle": "two", "name": "N", "pic_url": None},
                               {"handle": "three", "name": None, "pic_url": PIC}])

    def test_odd_shapes_are_no_accounts(self):
        for odd in [None, [], {}, "x", {"usertags": None, "coauthor_producers": None}, {"usertags": {"in": None}},
                    {"usertags": [1], "coauthor_producers": {"a": 1}}]:
            self.assertEqual(r.tagged_accounts(odd), [])

    def test_caption_handles_come_after_tags_once_each(self):
        got = r.list_accounts([{"handle": "Cafe.One", "name": "N", "pic_url": PIC}],
                              "At @cafe.one. and @bunboy.official, mail a@b.com (@wink_cbe)!")
        self.assertEqual([(a["handle"], a["source"], a["pic_url"]) for a in got],
                         [("Cafe.One", "tag", PIC), ("bunboy.official", "caption", None), ("wink_cbe", "caption", None)])
        self.assertEqual(len(r.list_accounts([], " ".join(f"@h{i}" for i in range(50)))), r.ACCOUNTS_MAX)

    def test_run_fetches_a_picture_for_tagged_accounts_only(self):
        f = Fakes()
        f.info = {**f.info, "description": "try @other", "tagged_accounts": [{"handle": "cafe", "name": "Cafe", "pic_url": PIC}]}
        out, _ = run(f)
        self.assertEqual([c for c in f.calls if c[0] == "picture"], [("picture", PIC)])
        self.assertTrue(out["accounts"][0].pop("pic").endswith("account-0.jpg"))
        self.assertEqual(out["accounts"], [{"handle": "cafe", "name": "Cafe", "source": "tag"},
                                           {"handle": "other", "name": None, "source": "caption", "pic": None}])
        f.deps["picture"] = lambda u, p: False
        self.assertIsNone(run(f)[0]["accounts"][0]["pic"])

    def test_a_slow_picture_never_holds_the_reel(self):
        f = Fakes()
        f.info = {**f.info, "tagged_accounts": [{"handle": h, "name": None, "pic_url": f"{PIC}&n={h}"} for h in ("fast", "slow", "never")]}
        asked, release = [], threading.Event()

        def picture(url, path):
            asked.append(url[-4:])
            if url.endswith("slow"):
                release.wait(30)
            return True

        f.deps["picture"] = picture
        whole, total = r.fetch_pictures, 0.3
        r.fetch_pictures = lambda urls, out_dir, pic: whole(urls, out_dir, pic, total)
        try:
            began = time.monotonic()
            out, _ = run(f)
            took = time.monotonic() - began
        finally:
            r.fetch_pictures = whole
            release.set()
        self.assertLess(took, 5)
        self.assertTrue(out["fetched"])
        self.assertEqual([(a["handle"], bool(a["pic"])) for a in out["accounts"]], [("fast", True), ("slow", False), ("never", False)])
        time.sleep(0.1)
        self.assertEqual(asked, ["fast", "slow"])  # none is started after the time is up
        self.assertLessEqual(r.PICS_TOTAL_S, 10)

    def test_post_with_several_items_keeps_the_posts_tags(self):
        f = Fakes({"_type": "playlist", "tagged_accounts": [{"handle": "cafe", "name": None, "pic_url": None}],
                   "entries": [{"duration": 9, "formats": [fmt("both")]}]})
        self.assertEqual([a["handle"] for a in run(f)[0]["accounts"]], ["cafe"])

    def test_picture_from_another_host_is_never_asked_for(self):
        with tempfile.TemporaryDirectory() as d:
            for bad in ["https://evil.com/p.jpg", "http://x.cdninstagram.com/p.jpg", "file:///etc/passwd", "https://127.0.0.1/p.jpg"]:
                self.assertFalse(r.fetch_picture(bad, os.path.join(d, "p.jpg")))
            self.assertEqual(os.listdir(d), [])

    def test_hook_reads_tags_and_never_breaks_the_reel(self):
        class IE:
            def _extract_product(self, product, video_id=None):
                return {"id": video_id}

        class Ydl:
            ie = IE()

            def get_info_extractor(self, key):
                return self.ie

        y = Ydl()
        found = r._watch_tags(y)
        self.assertEqual(y.ie._extract_product({"usertags": {"in": [{"user": user("cafe")}]}}, video_id="v"), {"id": "v"})
        self.assertEqual([a["handle"] for a in found], ["cafe"])
        self.assertEqual(r._watch_tags(object()), [])


if __name__ == "__main__":
    unittest.main(verbosity=1)
