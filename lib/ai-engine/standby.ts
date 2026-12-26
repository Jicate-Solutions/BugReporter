/**
 * Standby workers (Director 2026-12-26: "Box 1 covers JICATE too").
 *
 * A runner named "standby-*" helps only when the normal workers cannot: it gets
 * a queued job it could run once that job has waited STANDBY_WAIT_MS or more,
 * else "nothing to do". Fresher jobs are not looked at, so one can never hide an
 * older job behind it. It always runs on its own box's sign-in.
 *
 * It does not claim through fn_ai_engine_claim_v2: that function hands out
 * whatever is next at that instant, so if a normal worker took the old job
 * between the look and the claim, the standby would get a fresh one. Instead it
 * claims the EXACT job it looked at, only while that job is still queued and
 * untouched (status and attempts guarded in one UPDATE). If someone else was
 * first, no row matches and the answer is "nothing to do".
 *
 * The price: the look and this UPDATE are outside the claim function's lock, so
 * when any other worker, normal or standby, starts a job of the same task at the
 * same moment, that task can go over its max_inflight until jobs finish. Each
 * standby runs one job at a time, so it adds at most one: with one standby the
 * task is at most one over, with two standbys at most two, and so on.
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
type QueuedJob = { id: string; job_type: string; app_slug: string; attempts: number; payload: unknown };

/**
 * The next queued job this standby could run that has waited STANDBY_WAIT_MS,
 * with its recipe, in the claim function's own order (person waiting, priority,
 * oldest; tasks at max_inflight skipped; switched-off tasks still drain).
 * Account checks are left out: each must run on the account it names, and a
 * standby only has its box's sign-in. Throws when any read fails.
 */
async function nextJobFor(admin: SupabaseClient, kinds: string[]): Promise<{ job: QueuedJob; task: TaskRow } | null> {
  const [tasks, running] = await Promise.all([
    admin.from('ai_tasks').select('*').in('runner_kind', kinds).neq('job_type', PROBE_JOB_TYPE),
    admin.from('ai_jobs').select('job_type').eq('status', 'running')
  ]);
  if (tasks.error || running.error) throw new Error(`standby look failed: ${(tasks.error ?? running.error)?.message}`);
  const inflight = new Map<string, number>();
  for (const r of (running.data ?? []) as { job_type: string }[]) {
    inflight.set(r.job_type, (inflight.get(r.job_type) ?? 0) + 1);
  }
  const open = ((tasks.data ?? []) as TaskRow[]).filter((t) => (inflight.get(t.job_type) ?? 0) < t.max_inflight);
  if (!open.length) return null;

  const { data, error } = await admin
    .from('ai_jobs')
    .select('id, job_type, app_slug, attempts, payload')
    .eq('status', 'queued')
    .in('job_type', open.map((t) => t.job_type))
    .lte('requested_at', new Date(Date.now() - STANDBY_WAIT_MS).toISOString())
    .order('interactive', { ascending: false })
    .order('priority')
    .order('requested_at')
    .limit(1);
  if (error) throw new Error(`standby look failed: ${error.message}`);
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

  // A failed look throws (the route answers 500 and the worker waits longer each
  // time): "no jobs" would look healthy while nothing is being covered.
  const next = await nextJobFor(admin, kinds);
  if (!next) return null;
  const { job, task } = next;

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
