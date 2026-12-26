/**
 * Standby workers (Director 2026-12-26: "Box 1 covers JICATE too").
 *
 * A runner named "standby-*" helps only when the normal workers cannot: it gets
 * a job when the next queued job it could run has waited STANDBY_WAIT_MS or
 * more, else "nothing to do". It always runs on its own box's sign-in.
 *
 * It does not claim through fn_ai_engine_claim_v2: that function hands out
 * whatever is next at that instant, so if a normal worker took the old job
 * between the look and the claim, the standby would get a fresh one. Instead it
 * claims the EXACT job it looked at, only while that job is still queued and
 * untouched (status and attempts guarded in one UPDATE). If someone else was
 * first, no row matches and the answer is "nothing to do".
 *
 * The price: this UPDATE is outside the claim function's lock, so if a normal
 * worker starts another job of the same task between the look and the claim, that
 * task can run one job over its max_inflight until one of them finishes.
 *
 * Waiting is counted from requested_at, which a re-queue does not change (the
 * database keeps no re-queue time). It is what the person has waited in all, so
 * a job put back after its worker died is taken at once when it is old enough.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { PROBE_JOB_TYPE } from '@/lib/ai-engine/accounts';
import { CLAUDE_KIND, toClaimedJob, type ClaimedEngineJob, type EngineSpec } from '@/lib/ai-engine/engine';

/** Above the slowest normal waits (about 27 s), inside the 180 s the apps wait. */
export const STANDBY_WAIT_MS = 45_000;

type TaskRow = EngineSpec & {
  job_type: string;
  runner_kind: string;
  max_inflight: number;
  effort?: string | null;
  tools?: unknown;
};
type QueuedJob = { id: string; job_type: string; app_slug: string; attempts: number; payload: unknown; requested_at: string };

/**
 * The next queued job this standby could run, with its recipe, in the claim
 * function's own order (person waiting, priority, oldest; tasks at max_inflight
 * skipped; switched-off tasks still drain). Account checks are left out: each
 * must run on the account it names, and a standby only has its box's sign-in.
 * Throws when any read fails.
 */
async function nextJobFor(admin: SupabaseClient, kinds: string[]): Promise<{ job: QueuedJob; task: TaskRow } | null> {
  const [tasks, running] = await Promise.all([
    admin.from('ai_tasks').select('*').in('runner_kind', kinds).neq('job_type', PROBE_JOB_TYPE),
    admin.from('ai_jobs').select('job_type').eq('status', 'running')
  ]);
  if (tasks.error || running.error) throw new Error((tasks.error ?? running.error)?.message);
  const inflight = new Map<string, number>();
  for (const r of (running.data ?? []) as { job_type: string }[]) {
    inflight.set(r.job_type, (inflight.get(r.job_type) ?? 0) + 1);
  }
  const open = ((tasks.data ?? []) as TaskRow[]).filter((t) => (inflight.get(t.job_type) ?? 0) < t.max_inflight);
  if (!open.length) return null;

  const { data, error } = await admin
    .from('ai_jobs')
    .select('id, job_type, app_slug, attempts, payload, requested_at')
    .eq('status', 'queued')
    .in('job_type', open.map((t) => t.job_type))
    .order('interactive', { ascending: false })
    .order('priority')
    .order('requested_at')
    .limit(1);
  if (error) throw new Error(error.message);
  const job = ((data ?? []) as QueuedJob[])[0];
  const task = job && open.find((t) => t.job_type === job.job_type);
  return task ? { job, task } : null;
}

export async function claimStandbyJob(
  admin: SupabaseClient,
  runner: string,
  kinds: string[] = [CLAUDE_KIND],
  host?: string
): Promise<ClaimedEngineJob | null> {
  // With no kinds the claim function hands out nothing, but still records the
  // check-in and puts jobs of dead workers back in the queue. With Box 2 dark,
  // the standby is the only one left to do that.
  const { error: checkInError } = await admin.rpc('fn_ai_engine_claim_v2', { p_runner: runner, p_kinds: [] });
  if (checkInError) throw new Error(`standby check-in failed: ${checkInError.message}`);
  // That call stored an empty kinds list: put the real one back.
  await admin.from('ai_runners').update({ kinds, ...(host ? { host } : {}) }).eq('name', runner);

  let next: Awaited<ReturnType<typeof nextJobFor>>;
  try {
    next = await nextJobFor(admin, kinds);
  } catch (e) {
    console.error('[ai-engine/standby] look failed, nothing claimed:', e instanceof Error ? e.message : e);
    return null;
  }
  if (!next) return null;
  const { job, task } = next;
  // Written so that an unreadable time (NaN) also means "not yet".
  if (!(Date.now() - Date.parse(job.requested_at) >= STANDBY_WAIT_MS)) return null;

  const now = new Date().toISOString();
  const attempts = job.attempts + 1;
  const { data: won, error } = await admin
    .from('ai_jobs')
    .update({ status: 'running', claimed_by: runner, claimed_at: now, attempts })
    .eq('id', job.id)
    .eq('status', 'queued')
    .eq('attempts', job.attempts)
    .select('id')
    .maybeSingle();
  if (error) throw new Error(`standby claim failed: ${error.message}`);
  if (!won) return null; // a normal worker was first
  await admin.from('ai_runners').update({ last_job_at: now }).eq('name', runner);
  return toClaimedJob({ ...job, attempts }, task, task);
}
