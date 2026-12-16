-- 20261129_box_bug_fixer.sql
-- The Box 2 bug fixer desk (Director, 29 Nov 2026 18:30 and 18:37 IST).
--
-- A long-running Claude Code desk on Box 2 (the box's own Max seat, signed in
-- to GitHub with `gh auth login` by the Director) runs a self-paced loop. Each
-- round it asks the Control Tower for a few bugs of ONE allowed app, checks
-- whether each is still real, fixes it, runs the tests, pushes a branch and
-- opens a DRAFT pull request. It never merges and never deploys.
--
-- The desk talks to the Tower through two routes only
-- (/api/internal/bug-fixer/next and /report) with a runner token whose name
-- starts with "bugfix-" (lib/ai-engine/runner-auth.ts). It holds no database
-- key. Every limit below is enforced by the Tower, not by the desk's goodwill:
--
--   bug_fixer_apps     the allowlist, ONE row per app, with the on/off switch,
--                      the limits and the desk's last check-in. The repo is
--                      pinned here AND in code (lib/bug-fixer/fixer.ts); the
--                      Tower serves an app only when both agree and enabled.
--   bug_fix_attempts   one row per bug the desk picked up: still real or
--                      stale, the draft PR link, the tests result. The Tower
--                      page AI > Bug fixer reads it. Each step also leaves an
--                      INTERNAL note on the bug (bug_report_messages,
--                      is_internal = true, author_kind = 'system'): the
--                      reporter portal and the public API never show internal
--                      notes, and a direct insert fires no webhook or email.
--
-- Bug status is never changed by the desk. A stale or already-fixed bug is
-- recorded here and in its note; a person closes it.
--
-- SHIPPED SWITCHED OFF: the one allowlist row (jkkn-pms) has enabled = false.
-- Switch on = set enabled = true on that row (the Director's word). Switch
-- off = set it false again: the next round gets nothing.
--
-- Add-only: two new tables, their indexes and read policies, one new row.
-- Nothing existing is altered. Safe to run twice.

-- ── 1. allowlist + switch + limits + desk check-in ──────────────────────────
CREATE TABLE IF NOT EXISTS public.bug_fixer_apps (
  app_slug        text PRIMARY KEY,
  application_id  uuid NOT NULL REFERENCES public.applications(id) ON DELETE CASCADE,
  repo            text NOT NULL CHECK (repo ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'),
  base_branch     text NOT NULL DEFAULT 'master' CHECK (base_branch ~ '^[A-Za-z0-9_./-]{1,100}$'),
  enabled         boolean NOT NULL DEFAULT false,
  max_per_round   int NOT NULL DEFAULT 3  CHECK (max_per_round BETWEEN 1 AND 10),
  max_per_night   int NOT NULL DEFAULT 10 CHECK (max_per_night BETWEEN 1 AND 50),
  fix_minutes     int NOT NULL DEFAULT 25 CHECK (fix_minutes BETWEEN 5 AND 90),
  -- India time, whole hours. Rounds are handed out only from start to end
  -- (wrapping past midnight when start > end). 22 -> 6 = 10 pm to 6 am.
  night_start_ist int NOT NULL DEFAULT 22 CHECK (night_start_ist BETWEEN 0 AND 23),
  night_end_ist   int NOT NULL DEFAULT 6  CHECK (night_end_ist BETWEEN 0 AND 23),
  last_seen_at    timestamptz,      -- the desk's last call of either route
  last_round_at   timestamptz,      -- the last round that handed out bugs
  last_error      text,
  last_error_at   timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- ── 2. one row per bug picked up ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.bug_fix_attempts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bug_id       uuid NOT NULL REFERENCES public.bug_reports(id) ON DELETE CASCADE,
  app_slug     text NOT NULL REFERENCES public.bug_fixer_apps(app_slug) ON DELETE CASCADE,
  round_id     uuid NOT NULL,
  runner       text NOT NULL,
  status       text NOT NULL DEFAULT 'picked' CHECK (status IN (
                 'picked',          -- handed to the desk, not started
                 'checking',        -- the desk is checking whether it is still real
                 'fixing',          -- still real; the desk is fixing it
                 'pr_opened',       -- a draft PR is open
                 'stale',           -- the page or feature is gone, or the report cannot be acted on
                 'already_fixed',   -- the code already does the right thing
                 'not_a_bug',       -- works as built; a feature request
                 'cant_fix',        -- real, but no safe fix found
                 'tests_failed',    -- a fix was tried; the tests failed, nothing pushed
                 'timed_out',       -- past its time cap
                 'error')),         -- the desk hit an error
  still_real   boolean,
  check_note   text,
  branch       text,
  pr_url       text,
  tests        text CHECK (tests IS NULL OR tests IN ('passed', 'failed', 'not_run')),
  tests_note   text,
  files_changed int,
  note         text,
  picked_at    timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  deadline_at  timestamptz NOT NULL,
  finished_at  timestamptz
);

CREATE INDEX IF NOT EXISTS bug_fix_attempts_app_idx ON public.bug_fix_attempts (app_slug, picked_at DESC);
CREATE INDEX IF NOT EXISTS bug_fix_attempts_bug_idx ON public.bug_fix_attempts (bug_id);
-- A bug is worked by one attempt at a time.
CREATE UNIQUE INDEX IF NOT EXISTS bug_fix_attempts_one_open
  ON public.bug_fix_attempts (bug_id) WHERE finished_at IS NULL;

-- ── 3. RLS: platform admins read; every write goes through the service role ─
ALTER TABLE public.bug_fixer_apps   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bug_fix_attempts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS bug_fixer_apps_read ON public.bug_fixer_apps;
CREATE POLICY bug_fixer_apps_read ON public.bug_fixer_apps
  FOR SELECT TO authenticated USING (
    EXISTS (SELECT 1 FROM public.super_admins s WHERE s.user_id = auth.uid())
  );

DROP POLICY IF EXISTS bug_fix_attempts_read ON public.bug_fix_attempts;
CREATE POLICY bug_fix_attempts_read ON public.bug_fix_attempts
  FOR SELECT TO authenticated USING (
    EXISTS (SELECT 1 FROM public.super_admins s WHERE s.user_id = auth.uid())
  );

-- ── 4. the one allowed app, SWITCHED OFF ─────────────────────────────────────
-- JKKN PMS (practice site). Its applications.settings.github_repo is empty, so
-- the repo is pinned here (and in code) instead of editing that existing row.
-- Inserts nothing where the app does not exist (a fresh test database).
INSERT INTO public.bug_fixer_apps
  (app_slug, application_id, repo, base_branch, enabled,
   max_per_round, max_per_night, fix_minutes, night_start_ist, night_end_ist)
SELECT 'jkkn-pms', a.id, 'Jicate-Solutions/jkkn-pms-frontend', 'master', false,
       3, 10, 25, 22, 6
  FROM public.applications a
 WHERE a.slug = 'jkkn-pms'
ON CONFLICT (app_slug) DO NOTHING;
