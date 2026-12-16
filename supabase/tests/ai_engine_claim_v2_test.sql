-- ai_engine_claim_v2_test.sql: checks fn_ai_engine_claim_v2's kind filter.
--
-- THROWAWAY DATABASE ONLY. Never run this against the live Tower: it inserts
-- tasks and jobs (inside one transaction that it rolls back, but still).
-- Run on a scratch Postgres that has 20261019_jicate_ai_engine.sql,
-- 20261019_jicate_ai_engine_claim_drains_off_tasks.sql and
-- 20261129_ai_engine_runner_kinds.sql applied, e.g.
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/ai_engine_claim_v2_test.sql
-- Every check is an ASSERT; any failure stops the script with an error.

BEGIN;

INSERT INTO public.ai_tasks (job_type, title, instructions, enabled, max_inflight, runner_kind)
VALUES ('t.claude_a', 'claude a', 'x', true, 5, 'claude'),
       ('t.stt_a', 'stt a', 'x', true, 1, 'stt');

-- The stt job is OLDER, so it sits at the head of the queue.
INSERT INTO public.ai_jobs (job_type, app_slug, interactive, requested_at)
VALUES ('t.stt_a', 'test', false, now() - interval '10 minutes'),
       ('t.claude_a', 'test', false, now() - interval '5 minutes');

DO $$
DECLARE r jsonb;
BEGIN
  -- 1. A Claude-only worker skips the stt job at the head of the queue (no head-of-line block).
  r := public.fn_ai_engine_claim_v2('w-claude', ARRAY['claude']);
  ASSERT r->'job'->>'job_type' = 't.claude_a', format('claude worker got %s', r);
  ASSERT r->'spec'->>'runner_kind' = 'claude', 'spec carries runner_kind';
  ASSERT (SELECT kinds FROM public.ai_runners WHERE name = 'w-claude') = ARRAY['claude'], 'kinds stored';

  -- 2. Nothing else a Claude worker may take.
  r := public.fn_ai_engine_claim_v2('w-claude', ARRAY['claude']);
  ASSERT r->'job' = 'null'::jsonb, format('claude worker should get nothing, got %s', r);

  -- 3. An stt worker gets the stt job.
  r := public.fn_ai_engine_claim_v2('w-stt', ARRAY['stt', 'claude']);
  ASSERT r->'job'->>'job_type' = 't.stt_a', format('stt worker got %s', r);
  ASSERT r->'spec'->>'runner_kind' = 'stt', 'spec says stt';
  ASSERT (SELECT kinds FROM public.ai_runners WHERE name = 'w-stt') = ARRAY['claude', 'stt'], 'kinds sorted, distinct';

  -- 4. NULL, empty or junk kinds take nothing (and still heartbeat).
  INSERT INTO public.ai_jobs (job_type, app_slug, interactive) VALUES ('t.claude_a', 'test', false);
  r := public.fn_ai_engine_claim_v2('w-none', NULL);
  ASSERT r->'job' = 'null'::jsonb, 'NULL kinds take nothing';
  r := public.fn_ai_engine_claim_v2('w-none', ARRAY['Bad Kind;drop']);
  ASSERT r->'job' = 'null'::jsonb, 'junk kinds take nothing';
  ASSERT (SELECT kinds FROM public.ai_runners WHERE name = 'w-none') = '{}'::text[], 'junk dropped';

  -- 5. max_inflight still holds for the stt task (1 running already).
  INSERT INTO public.ai_jobs (job_type, app_slug, interactive) VALUES ('t.stt_a', 'test', false);
  r := public.fn_ai_engine_claim_v2('w-stt-2', ARRAY['stt']);
  ASSERT r->'job' = 'null'::jsonb, format('max_inflight 1 must hold, got %s', r);

  -- 6. The old claim still works, unchanged (kinds untouched for its runner).
  r := public.fn_ai_engine_claim('w-old');
  ASSERT r->'job'->>'job_type' IN ('t.claude_a', 't.stt_a'), format('old claim got %s', r);
  ASSERT NOT (r->'spec' ? 'runner_kind'), 'old claim spec is unchanged';
  ASSERT (SELECT kinds FROM public.ai_runners WHERE name = 'w-old') IS NULL, 'old claim leaves kinds NULL';

  -- 7. New column defaults: an existing-style insert is a claude task.
  INSERT INTO public.ai_tasks (job_type, title, instructions) VALUES ('t.plain', 'plain', 'x');
  ASSERT (SELECT runner_kind FROM public.ai_tasks WHERE job_type = 't.plain') = 'claude', 'default claude';

  RAISE NOTICE 'ai_engine_claim_v2_test: all checks passed';
END $$;

ROLLBACK;
