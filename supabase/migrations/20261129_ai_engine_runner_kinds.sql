-- 20261129_ai_engine_runner_kinds.sql
-- Which worker may take which job (spotted plan PR-B, Director approved 29 Nov 2026).
--
-- Until now every queued job could go to every worker. A speech-to-text job
-- (spotted.voiceover_text) must only go to a worker that has the whisper
-- install (Box 2), so:
--
--   ai_tasks.runner_kind   what a worker needs to run the task. 'claude' (the
--                          default, every task today) = the Max-seat Claude CLI;
--                          any other value is a script kind the drain knows by
--                          name in its own fixed table (e.g. 'stt' runs
--                          transcribe.py). The database never names a script
--                          path: it only says which kind.
--   ai_runners.kinds       the kinds a worker reported on its last claim.
--                          NULL = a worker that has not reported (an old drain).
--   fn_ai_engine_claim_v2  the claim with a kind filter. A NEW function: the
--                          old fn_ai_engine_claim(p_runner) is not touched, so
--                          workers on the old drain carry on exactly as before.
--                          Same advisory lock as the old one, so old and new
--                          workers never race past a task's max_inflight.
--
-- SWITCH-ON RULE: do not switch on a task whose runner_kind is not 'claude'
-- until every live worker shows a non-NULL ai_runners.kinds (all on the new
-- drain); an old drain claims through the old function and could take it.
--
-- Additive only: two new columns (with a default / nullable), one new
-- constraint on the new column, one new function. Safe to run twice.

ALTER TABLE public.ai_tasks
  ADD COLUMN IF NOT EXISTS runner_kind text NOT NULL DEFAULT 'claude';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ai_tasks_runner_kind_check'
  ) THEN
    ALTER TABLE public.ai_tasks
      ADD CONSTRAINT ai_tasks_runner_kind_check
      CHECK (runner_kind ~ '^[a-z][a-z0-9_-]{1,30}$');
  END IF;
END $$;

ALTER TABLE public.ai_runners
  ADD COLUMN IF NOT EXISTS kinds text[];

-- Hands ONE job whose task's runner_kind is in p_kinds to a runner, as the same
-- envelope as fn_ai_engine_claim, plus spec.runner_kind. The kind filter sits
-- in the WHERE, so a queued job of a kind this runner lacks never blocks the
-- jobs behind it. NULL or empty p_kinds takes nothing.
CREATE OR REPLACE FUNCTION public.fn_ai_engine_claim_v2(p_runner text, p_kinds text[])
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  j public.ai_jobs%ROWTYPE;
  t public.ai_tasks%ROWTYPE;
  k text[];
BEGIN
  SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), '{}')
    INTO k
    FROM unnest(COALESCE(p_kinds, '{}')) AS x
   WHERE x ~ '^[a-z][a-z0-9_-]{1,30}$';
  IF cardinality(k) > 10 THEN
    k := k[1:10];
  END IF;

  -- One claimer at a time, old and new function alike: makes max_inflight exact.
  PERFORM pg_advisory_xact_lock(hashtext('fn_ai_engine_claim'));

  INSERT INTO public.ai_runners (name, last_seen_at, kinds) VALUES (p_runner, now(), k)
  ON CONFLICT (name) DO UPDATE SET last_seen_at = now(), kinds = EXCLUDED.kinds;

  -- Stale claims: give up after 3 attempts, otherwise put back in the queue.
  UPDATE public.ai_jobs s
     SET status = CASE WHEN s.attempts >= 3 THEN 'error' ELSE 'queued' END,
         error  = CASE WHEN s.attempts >= 3 THEN 'timed out 3 times' ELSE s.error END,
         completed_at = CASE WHEN s.attempts >= 3 THEN now() ELSE NULL END,
         claimed_by = NULL, claimed_at = NULL
    FROM public.ai_tasks st
   WHERE st.job_type = s.job_type
     AND s.status = 'running'
     AND s.claimed_at < now() - make_interval(secs => st.timeout_seconds * 2 + 60);

  IF cardinality(k) = 0 THEN
    RETURN jsonb_build_object('job', NULL, 'spec', NULL);
  END IF;

  SELECT q.* INTO j
    FROM public.ai_jobs q
    JOIN public.ai_tasks qt ON qt.job_type = q.job_type
   WHERE q.status = 'queued'
     AND qt.runner_kind = ANY (k)
     AND (SELECT count(*) FROM public.ai_jobs r
           WHERE r.job_type = q.job_type AND r.status = 'running') < qt.max_inflight
   ORDER BY q.interactive DESC, q.priority, q.requested_at
   LIMIT 1
   FOR UPDATE OF q SKIP LOCKED;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('job', NULL, 'spec', NULL);
  END IF;

  UPDATE public.ai_jobs
     SET status = 'running', claimed_by = p_runner, claimed_at = now(),
         attempts = attempts + 1
   WHERE id = j.id
  RETURNING * INTO j;

  UPDATE public.ai_runners SET last_job_at = now() WHERE name = p_runner;

  SELECT * INTO t FROM public.ai_tasks WHERE job_type = j.job_type;

  RETURN jsonb_build_object(
    'job', jsonb_build_object(
      'id', j.id, 'job_type', j.job_type, 'app_slug', j.app_slug,
      'attempts', j.attempts, 'payload', j.payload, 'interactive', j.interactive),
    'spec', jsonb_build_object(
      'instructions', t.instructions, 'model', t.model,
      'output_format', t.output_format, 'timeout_seconds', t.timeout_seconds,
      'max_answer_words', t.max_answer_words, 'runner_kind', t.runner_kind)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_ai_engine_claim_v2(text, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_ai_engine_claim_v2(text, text[]) TO service_role;
