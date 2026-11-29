-- 20261129_ai_engine_task_tools.sql
-- Per-task tools for JICATE engine tasks (spotted plan PR-C, Director approved 29 Nov 2026).
--
-- Every task so far runs with NO tools (`claude -p --allowedTools ''`). A task
-- may now list the tools it needs in ai_tasks.tools. The server
-- (ENGINE_TOOL_ALLOWLIST in lib/ai-engine/engine.ts) and the drain
-- (TOOL_ALLOWLIST in jicate-ai-drain.mjs) each keep their own fixed allowlist,
-- which today is only 'WebSearch'; anything else in this column is ignored by
-- the server and refused by the drain. WebFetch, Read and Bash stay off.
--
-- UNPROVEN (unknown U2): whether WebSearch works in `claude -p` on the Max
-- seat. Prove it with one run before switching on spotted.place_address.
-- SWITCH-ON RULE: a task with tools needs every live worker on the new drain
-- (non-NULL ai_runners.kinds); an old drain would run it with no tools.
--
-- Additive only: one new column with a default. Safe to run twice.

ALTER TABLE public.ai_tasks
  ADD COLUMN IF NOT EXISTS tools text[] NOT NULL DEFAULT '{}';
