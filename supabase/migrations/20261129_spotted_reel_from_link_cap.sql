-- 20261129_spotted_reel_from_link_cap.sql
-- The daily cap for spotted.reel_from_link (Director, 29 Nov 2026: "at most
-- about 30 fetches a day"), counted and enqueued in ONE call.
--
-- Why a function: the door used to count today's jobs, then enqueue. Two
-- requests at the same moment could both see 29 and both get in. Here the
-- count and the insert happen in one transaction under an advisory lock per
-- job type, so the second caller waits, then counts the first one's job.
--
-- fn_ai_engine_enqueue_daily_capped(job_type, cap, ...) counts the task's jobs
-- since 00:00 India time (Asia/Kolkata); at or over p_cap it returns
-- {ok:false, error:'daily_limit_reached', cap, count} and inserts nothing;
-- otherwise it calls the existing fn_ai_engine_enqueue unchanged (dedupe,
-- switched-off and required-input checks stay there).
--
-- Add-only: one new function. fn_ai_engine_enqueue is not touched. Safe to run twice.

CREATE OR REPLACE FUNCTION public.fn_ai_engine_enqueue_daily_capped(
  p_job_type        text,
  p_cap             int,
  p_application_id  uuid,
  p_app_slug        text,
  p_organization_id uuid,
  p_payload         jsonb,
  p_dedupe_key      text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  n int;
BEGIN
  IF p_cap IS NULL OR p_cap < 1 OR p_cap > 1000 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'bad_cap');
  END IF;

  -- One caller per task at a time, until this transaction ends (so the next
  -- caller's count sees the job inserted here).
  PERFORM pg_advisory_xact_lock(hashtext('fn_ai_engine_enqueue_daily_capped:' || p_job_type));

  SELECT count(*) INTO n
    FROM public.ai_jobs
   WHERE job_type = p_job_type
     AND requested_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata');

  IF n >= p_cap THEN
    RETURN jsonb_build_object('ok', false, 'error', 'daily_limit_reached', 'cap', p_cap, 'count', n);
  END IF;

  RETURN public.fn_ai_engine_enqueue(
    p_job_type        => p_job_type,
    p_application_id  => p_application_id,
    p_app_slug        => p_app_slug,
    p_organization_id => p_organization_id,
    p_payload         => p_payload,
    p_dedupe_key      => p_dedupe_key
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_ai_engine_enqueue_daily_capped(text, int, uuid, text, uuid, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_ai_engine_enqueue_daily_capped(text, int, uuid, text, uuid, jsonb, text) TO service_role;
