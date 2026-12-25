# spotted.reel_from_link on Box 2 (install note)

Director, 29 Nov 2026 19:2x: "Build it, with limits". Every step below changes
Box 2 or the live Tower, so each needs his word first. Nothing here is done by
the PR itself.

What it does: the Spotted app sends only an Instagram link. Box 2 fetches the
public reel (yt-dlp, no sign-in, no cookies), cuts 4 frames and the first 90 s
of sound with PyAV, turns the sound into text with transcribe.py, then Claude
reads caption + voice-over + frames and lists the places, in
spotted.reel_places' shape plus `name_conflicts` (e.g. heard "Butterbomb",
written "Ba Da Bom").

Each place also carries `instagram_handle` and `profile_pic_jpeg_base64` (asked
by Maghimma, 25 Dec 2026), both null when unknown. The handle is one the reel
tags, is shared with, or writes in its caption, and only when Claude is sure it
is the place's own account; the drain refuses any other handle. The picture
comes only with a tagged or shared account. Both come from the page that is
fetched anyway; the picture itself is one small file from Instagram's CDN.
Undo: put the previous `reel_fetch.py` and drain back.

## Limits (where each is enforced)

| Limit | Where |
|---|---|
| Only instagram.com `/reel/`, `/reels/`, `/p/` links; rebuilt from the shortcode (no other host, port, user@ or path can be fetched) | door (`lib/ai-engine/reel-link.ts`) and box (`reelTarget` in the drain, `reel_url` in reel_fetch.py) |
| Public reels only: no sign-in, no cookies, no .netrc, no cache, Instagram extractor only | reel_fetch.py `ydl_options` |
| 30 jobs per India day across all apps (429 `daily_limit_reached`), counted and queued in one locked database call | door + `fn_ai_engine_enqueue_daily_capped` |
| 30 real fetches per India day on the box, retries included, under a lock file | drain, `reel-fetches.json` (+ `.lock`) next to the drain |
| Reel at most 180 s (from the metadata, or measured on the downloaded file when Instagram states no length, as it did on Box 2) and 50 MB (declared size, a download hook for streams with no length, and the file); plain https files only, from `*.cdninstagram.com` / `*.fbcdn.net` | reel_fetch.py |
| A box whose Claude CLI does not know `--tools` refuses reel jobs (never runs with built-in tools loaded) | drain |
| Time: fetch 150 s, voice-over 180 s, Claude the rest of 600 s | drain |
| A Claude limit hit is NOT refunded for this task (each try fetches again), so one reel costs at most 3 fetches | drain |
| Cover sent back: the chosen frame's 360 px copy, at most 100 KB, dropped if the answer would pass 190,000 characters | drain |
| Profile pictures: at most 10 a reel, 40 KB each, JPEG only, same CDN hosts, no redirects, 10 s for all of them together (after that, handles without pictures); dropped if the answer would pass 190,000 characters | reel_fetch.py + drain |
| yt-dlp prints nothing (silent logger); the drain logs counts and short codes only, never the link or the caption | reel_fetch.py + drain |
| Temp files: one per-job folder, deleted in a `finally`; the video is deleted as soon as frames and sound are cut | drain + reel_fetch.py |
| Can't fetch (login wall, private, removed, too long, too big, crash) = answer `{fetched:false, reason:"please upload this reel", detail}`, no retry | drain |
| Switched off at first; only an app whose `settings.ai.allowed_tasks` lists it | migration + door |

## Steps (Box 2, then the Tower)

1. **Python version.** `C:\jicate-ai\stt\venv\Scripts\python.exe --version` must be
   3.11 or newer (yt-dlp 2026.10.26 needs it). If it is 3.10, stop and report.
2. **yt-dlp into the existing stt venv:**
   `C:\jicate-ai\stt\venv\Scripts\python.exe -m pip install -r reel-requirements.txt`
   (just `yt-dlp==2026.10.26`; av 16.0.1 is already there). No ffmpeg program is needed.
3. **Copy `reel_fetch.py`** next to transcribe.py: `C:\jicate-ai\stt\reel_fetch.py`.
4. **New drain** on every Box 2 worker: publish `jicate-ai-drain.mjs` the usual way
   (`sign-box-file.mjs`, see BOX-AGENT.md). The drain's log line `kinds=` must then
   show `claude,stt,reel` on Box 2.
5. **Prove it (unknown U3: does Instagram answer Box 2 without a sign-in?)**, from the drain folder:
   `set SELFTEST=reel&& set REEL_URL=https://www.instagram.com/reel/<a public reel>/&& node jicate-ai-drain.mjs`
   Pass = `fetched=true frames=4 sound_s>0`, a voice-over line, and `temp folder deleted`.
   It prints counts only, never the link or the caption, and uses one of the day's 30 fetches.
   If it says `fetched=false detail=login_required`, Instagram is refusing Box 2
   without a sign-in: stop there (the limit says never sign in).
   The frames go to Claude as pictures, so this task also needs unknown U1 from
   #107 proven on Box 2: `SELFTEST=image node jicate-ai-drain.mjs` must answer "red".
6. **Tower database** (needs his word): apply `supabase/migrations/20261129_spotted_reel_from_link.sql`
   (one new row, switched off) and `20261129_spotted_reel_from_link_cap.sql` (one new function,
   the locked daily cap; without it the door refuses every reel job). Then add `spotted.reel_from_link` to the Spotted
   app's `settings.ai.allowed_tasks` only.
7. **Switch-on rule:** every live worker shows a non-NULL `ai_runners.kinds` (no old
   drain can take a `reel` job), then set `enabled = true` on the row and send one
   real link from the app.

Undo: set `enabled = false` on the row (jobs stop at once); remove the task from
Spotted's `allowed_tasks`; delete `reel_fetch.py` from Box 2 (the drain then stops
reporting `reel`).
