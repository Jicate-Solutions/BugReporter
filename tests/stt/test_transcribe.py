"""
Routing tests for windows/jicate-ai-engine/transcribe.py, with fake engines
(no faster-whisper, no numpy, no network). Run by tests/ai-engine-kinds.test.ts:
    python3 -I -B tests/stt/test_transcribe.py
"""

import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "windows", "jicate-ai-engine"))
import transcribe as t  # noqa: E402

AUDIO = [0.0] * (t.SAMPLE_RATE * 10)  # 10 s of silence; fakes never read it
WHISPER_SURE = ([{"start": 0, "end": 10, "text": "Best dosa in Erode", "avg_logprob": -0.2}], "en", 0.99)
WHISPER_UNSURE = ([{"start": 0, "end": 10, "text": "best dosa erode la", "avg_logprob": -0.95}], "en", 0.918)
SARVAM_OK = ([{"start": 0, "end": 10, "text": "இந்த dosa super"}], "ta-IN", None)


def job(language=None):
    data = {} if language is None else {"language": language}
    return {"job_type": "spotted.voiceover_text", "input": data, "media": [{"index": 0, "kind": "audio", "path": "a.m4a"}]}


class Engines:
    def __init__(self, whisper=WHISPER_SURE, sarvam=SARVAM_OK, key="sk_test", decode_ok=True, sarvam_up=True):
        self.calls = []
        self._whisper, self._sarvam, self._decode_ok, self._sarvam_up = whisper, sarvam, decode_ok, sarvam_up
        self.deps = {"decode": self.decode, "whisper": self.whisper, "sarvam_pieces": self.pieces,
                     "sarvam_file": self.file, "key": key}

    def decode(self, path):
        self.calls.append(("decode", path))
        if not self._decode_ok:
            raise t.DecodeFailed("could not decode the audio on this box (TypeError: metadata_errors)")
        return AUDIO

    def whisper(self, audio, language):
        self.calls.append(("whisper", language))
        return self._whisper

    def pieces(self, key, audio, total, code):
        self.calls.append(("sarvam", code))
        if not self._sarvam_up:
            raise t.SarvamUnavailable("HTTP 503")
        return self._sarvam

    def file(self, key, path, ctype, code):
        self.calls.append(("sarvam_file", code))
        if not self._sarvam_up:
            raise t.SarvamUnavailable("HTTP 503")
        return self._sarvam

    def names(self):
        return [c[0] for c in self.calls if c[0] != "decode"]


class EnglishRoute(unittest.TestCase):
    def test_sure_english_stays_on_free_whisper(self):
        e = Engines()
        out = t.run(job("en"), e.deps)
        self.assertEqual(e.names(), ["whisper"])
        self.assertEqual(out["engine"], "faster-whisper-small")
        self.assertEqual(out["language"], "en")
        self.assertIn("whisper sure", out["route_reason"])
        self.assertEqual(out["text"], "Best dosa in Erode")
        self.assertNotIn("avg_logprob", out["segments"][0])

    def test_low_logprob_goes_on_to_sarvam_auto_detect(self):
        # The Box 2 case: Tanglish heard as English with 0.918 confidence.
        e = Engines(whisper=WHISPER_UNSURE)
        out = t.run(job("en"), e.deps)
        self.assertEqual(e.calls[-1], ("sarvam", "unknown"))
        self.assertEqual(out["engine"], "sarvam")
        self.assertIn("avg_logprob", out["route_reason"])
        self.assertEqual(out["language"], "ta")

    def test_not_english_by_detection_goes_on_to_sarvam(self):
        e = Engines(whisper=([{"start": 0, "end": 5, "text": "x", "avg_logprob": -0.1}], "ta", 0.7))
        out = t.run(job("en"), e.deps)
        self.assertEqual(e.names(), ["whisper", "sarvam"])
        self.assertEqual(out["engine"], "sarvam")
        self.assertIn("heard 'ta'", out["route_reason"])

    def test_unsure_english_without_sarvam_keeps_whisper(self):
        e = Engines(whisper=WHISPER_UNSURE, key="")
        out = t.run(job("en"), e.deps)
        self.assertEqual(e.names(), ["whisper"])
        self.assertEqual(out["engine"], "faster-whisper-small")
        self.assertIn("Sarvam unavailable (no key)", out["route_reason"])


class SarvamFirstRoute(unittest.TestCase):
    def test_tamil_tanglish_and_missing_go_to_sarvam_first(self):
        for lang, code in (("ta", "ta-IN"), ("tanglish", "ta-IN"), (None, "unknown"), ("hindi", "unknown")):
            e = Engines()
            out = t.run(job(lang), e.deps)
            self.assertEqual(e.names(), ["sarvam"], lang)
            self.assertEqual(e.calls[-1], ("sarvam", code), lang)
            self.assertEqual(out["engine"], "sarvam")
            self.assertEqual(out["language"], "ta")
            self.assertIn("Sarvam first", out["route_reason"])

    def test_sarvam_down_falls_back_to_whisper(self):
        e = Engines(sarvam_up=False)
        out = t.run(job("tanglish"), e.deps)
        self.assertEqual(e.names(), ["sarvam", "whisper"])
        self.assertEqual(e.calls[-1], ("whisper", None))
        self.assertEqual(out["engine"], "faster-whisper-fallback")
        self.assertIn("HTTP 503", out["route_reason"])

    def test_no_key_falls_back_to_whisper_with_tamil_forced_for_tamil(self):
        e = Engines(key="")
        out = t.run(job("ta"), e.deps)
        self.assertEqual(e.names(), ["whisper"])
        self.assertEqual(e.calls[-1], ("whisper", "ta"))
        self.assertEqual(out["engine"], "faster-whisper-fallback")
        self.assertIn("no key", out["route_reason"])

    def test_lang_hint_is_still_read(self):
        e = Engines()
        t.run({"input": {"lang_hint": "en"}, "media": [{"kind": "audio", "path": "a"}]}, e.deps)
        self.assertEqual(e.names(), ["whisper"])


class DecodeAndBadInput(unittest.TestCase):
    def test_decode_failure_sends_the_file_to_sarvam_when_it_can(self):
        e = Engines(decode_ok=False)
        out = t.run(job("ta"), e.deps)
        self.assertEqual(e.names(), ["sarvam_file"])
        self.assertEqual(out["engine"], "sarvam")
        self.assertIn("could not decode", out["route_reason"])

    def test_decode_failure_without_sarvam_is_retryable_exit_4(self):
        for kw in ({"key": ""}, {"sarvam_up": False}):
            e = Engines(decode_ok=False, **kw)
            with self.assertRaises(t.DecodeFailed):
                t.run(job("ta"), e.deps)
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "input.json")
            with open(p, "w") as f:
                json.dump(job("en"), f)
            self.assertEqual(t.main(["x", p], Engines(decode_ok=False, key="").deps), t.EXIT_DECODE_RETRY)

    def test_no_audio_item_is_exit_3(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "input.json")
            with open(p, "w") as f:
                json.dump({"media": [{"kind": "image", "path": "a"}]}, f)
            self.assertEqual(t.main(["x", p], Engines().deps), t.EXIT_BAD_INPUT)

    def test_too_long_is_exit_3(self):
        e = Engines()
        e.decode = lambda path: [0.0] * (t.SAMPLE_RATE * (t.MAX_SECONDS + 5))
        e.deps["decode"] = e.decode
        with self.assertRaises(t.BadInput):
            t.run(job("ta"), e.deps)


class Helpers(unittest.TestCase):
    def test_cut_points_at_quietest_frame_and_at_most_25s(self):
        energy = [1.0] * 900  # 90 s at 0.1 s frames
        energy[220] = 0.0      # quiet at 22.0 s
        spans = t.cut_points(energy, 0.1, 90.0)
        self.assertEqual(spans[0], (0.0, 22.0))
        for s, e in spans:
            self.assertLessEqual(e - s, t.CHUNK_SECONDS + 1e-9)
        self.assertEqual(spans[-1][1], 90.0)
        self.assertEqual(t.cut_points([1.0] * 100, 0.1, 10.0), [(0.0, 10.0)])

    def test_mean_avg_logprob_is_duration_weighted(self):
        segs = [{"start": 0, "end": 9, "avg_logprob": -0.1}, {"start": 9, "end": 10, "avg_logprob": -1.0}]
        self.assertAlmostEqual(t.mean_avg_logprob(segs), -0.19)
        self.assertIsNone(t.mean_avg_logprob([]))

    def test_key_from_env_first_then_stt_env_file(self):
        with tempfile.TemporaryDirectory() as d:
            f = os.path.join(d, "stt.env")
            with open(f, "w", encoding="utf-8") as fh:
                fh.write("﻿OTHER=1\r\nSARVAM_API_KEY=sk_from_file\r\n")
            self.assertEqual(t.load_key({}, f), "sk_from_file")
            self.assertEqual(t.load_key({"SARVAM_API_KEY": "sk_env"}, f), "sk_env")
            self.assertEqual(t.load_key({}, os.path.join(d, "missing.env")), "")

    def test_the_key_never_reaches_output_or_errors(self):
        secret = "sk_SECRET_do_not_print"
        e = Engines(key=secret, sarvam_up=False)
        out = t.run(job("ta"), e.deps)
        self.assertNotIn(secret, json.dumps(out))


if __name__ == "__main__":
    unittest.main(verbosity=1)
