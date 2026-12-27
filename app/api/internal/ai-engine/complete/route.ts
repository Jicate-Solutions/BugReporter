/**
 * POST /api/internal/ai-engine/complete — a runner hands back one job.
 *
 * Auth: `Authorization: Bearer <runner token>` only; the runner name comes from the token.
 * Body:
 *   { job_id, answer, usage? }                 success
 *   { job_id, error, retry?, usage? }          failure (retry → back in the queue, max 3 tries)
 *   { ..., rate_limited: true }                the Max plan's limit was hit: re-queued without
 *                                              using up one of the job's 3 tries, AND the
 *                                              account in usage.account is marked full at
 *                                              once (lib/ai-engine/account-limit.ts), so
 *                                              "auto" moves to the next account
 *   { ..., auth_failed: true }                 a standby worker's own sign-in was refused: re-queued
 *                                              without using up a try. Ignored from any other worker
 *   usage = { model_id?, account?, limits?, input_tokens?, output_tokens?, duration_ms?,
 *             api_cost_usd?, cache_read_tokens?, cache_write_tokens? }
 *
 * Every call writes one ledger row (ai_usage), success or failure, at ₹0, with
 * the run's API price (api_cost_usd: what the Claude API would have charged).
 * An answer the recipe cannot use (empty, or not JSON for a JSON task) is
 * recorded as a failure and retried.
 *
 * 200 { status: 'done' | 'queued' | 'error' }
 * 409 the job is not claimed by this runner (already finished, or re-queued)
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { createAdminClient } from '@/lib/supabase/admin';
import { checkEngineRunnerAuth, isStandbyRunner } from '@/lib/ai-engine/runner-auth';
import { readSpecForJob, shapeResult } from '@/lib/ai-engine/engine';
import { PROBE_JOB_TYPE } from '@/lib/ai-engine/accounts';
import { legacyUsageParams, usageParams, usageSchema } from '@/lib/ai-engine/usage';
import { recordReadingHistory } from '@/lib/ai-engine/account-pace';
import { guardReading, isPlanLimit, limitFromRun, limitMarkUpdate, resetFromReading } from '@/lib/ai-engine/account-limit';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({
  job_id: z.uuid(),
  runner: z.string().max(200).optional(),
  answer: z.string().max(200_000).optional(),
  error: z.string().max(5_000).optional(),
  retry: z.boolean().optional(),
  rate_limited: z.boolean().optional(),
  auth_failed: z.boolean().optional(),
  usage: usageSchema.optional()
});

export async function POST(request: NextRequest) {
  const admin = createAdminClient();
  const auth = await checkEngineRunnerAuth(request, admin);
  if (!auth.ok) return auth.response;

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: { code: 'BAD_REQUEST', message: 'Invalid body.' } },
      { status: 400 }
    );
  }
  const body = parsed.data;
  const runner = auth.runner;

  let ok = false;
  let result: Record<string, unknown> | null = null;
  let error = body.error ?? null;
  let retry = body.retry ?? false;

  if (typeof body.answer === 'string' && !body.error) {
    const spec = await readSpecForJob(admin, body.job_id);
    if (!spec) {
      return NextResponse.json(
        { error: { code: 'NOT_FOUND', message: 'No such job.' } },
        { status: 404 }
      );
    }
    try {
      result = shapeResult(spec.output_format, spec.max_answer_words, body.answer);
      ok = true;
    } catch (e) {
      error = `unusable answer: ${e instanceof Error ? e.message : String(e)}`;
      retry = true;
    }
  } else if (!error) {
    error = 'runner sent neither answer nor error';
  }

  // An account check is never retried: its reading (kept below) is the point,
  // and a re-queued check of a full account would loop. The cron queues the next.
  const { data: jt } = await admin.from('ai_jobs').select('job_type').eq('id', body.job_id).maybeSingle();
  const isProbe = (jt as { job_type: string } | null)?.job_type === PROBE_JOB_TYPE;
  if (isProbe) retry = false;

  // Before completing, so a limit-reached try can never be the one that fails the job.
  // The same for a standby whose own sign-in is refused: it only takes jobs that
  // have already waited, so without this it would use up all 3 tries of each one.
  const notTheJobsFault = body.rate_limited || (body.auth_failed && isStandbyRunner(runner));
  if (!ok && retry && notTheJobsFault) await refundAttempt(admin, body.job_id, runner);

  const base = { p_job_id: body.job_id, p_runner: runner, p_ok: ok, p_result: result, p_error: error, p_retry: retry };
  let { data, error: rpcError } = await admin.rpc('fn_ai_engine_complete', { ...base, ...usageParams(body.usage) });
  if (rpcError?.code === 'PGRST202') {
    // The database does not have the API-price params yet (20261024_usage_api_cost.sql
    // not applied): record the run the old way rather than lose it.
    ({ data, error: rpcError } = await admin.rpc('fn_ai_engine_complete', { ...base, ...legacyUsageParams(body.usage) }));
  }

  if (rpcError) {
    console.error('[ai-engine/complete] failed:', rpcError.message);
    return NextResponse.json(
      { error: { code: 'COMPLETE_FAILED', message: 'Could not record the result.' } },
      { status: 500 }
    );
  }
  const outcome = data as { ok: boolean; status?: string; error?: string };
  if (!outcome.ok) {
    return NextResponse.json(
      { error: { code: 'NOT_CLAIMED', message: 'This job is not claimed by this runner.' } },
      { status: 409 }
    );
  }
  if (body.usage?.account && !isProbe) {
    await admin.from('ai_runners').update({ account_in_use: body.usage.account }).eq('name', runner);
  }
  // "default" is one shared row that stands for every box's own sign-in, and
  // "auto" may choose it. A standby's reading is of ITS box, so it is not stored:
  // it could move the main workers onto their own box's sign-in.
  const othersReading = isStandbyRunner(runner) && body.usage?.account === 'default';
  if (body.usage?.account && body.usage.limits && !othersReading) {
    await recordAccountUsage(admin, body.usage.account, body.usage.limits, runner);
  }
  // After the reading, so the run's own (still 99%) reading never undoes the mark.
  // Only on Claude's plan-limit wording: "overloaded", a bare 429 or "too many
  // requests" is a server hiccup and must not bench the account (review of #117).
  if (!ok && body.rate_limited && isPlanLimit(error) && body.usage?.account && body.usage.account !== 'default') {
    await markLimitHit(admin, body.usage.account, limitFromRun(error, body.usage.limits, Date.now()), runner);
  }
  if (outcome.status === 'done' && result?.safeguard === true) {
    await raiseSafetyAlert(admin, body.job_id);
  }
  return NextResponse.json({ status: outcome.status }, { status: 200 });
}

/**
 * A "limit reached" try (or a standby's refused sign-in) is not the job's fault, so it should not count as one
 * of its 3 strikes. The claim added one to attempts; take it back. Guarded on
 * the value read, so a concurrent claim is never undone.
 */
async function refundAttempt(
  admin: ReturnType<typeof createAdminClient>,
  jobId: string,
  runner: string
) {
  const { data } = await admin
    .from('ai_jobs')
    .select('attempts')
    .eq('id', jobId)
    .eq('status', 'running')
    .eq('claimed_by', runner)
    .maybeSingle();
  const attempts = (data as { attempts: number } | null)?.attempts ?? 0;
  if (attempts <= 0) return;
  await admin
    .from('ai_jobs')
    .update({ attempts: attempts - 1 })
    .eq('id', jobId)
    .eq('status', 'running')
    .eq('claimed_by', runner)
    .eq('attempts', attempts);
}

/**
 * Store the latest 5-hour / 7-day usage reading for one account label, and add
 * it to the history the accounts card works its pace out from. The history is
 * an extra: recordReadingHistory never throws, so it cannot fail this job.
 */
async function recordAccountUsage(
  admin: ReturnType<typeof createAdminClient>,
  label: string,
  l: {
    five_hour?: number | null;
    seven_day?: number | null;
    five_hour_resets_at?: number | null;
    seven_day_resets_at?: number | null;
    overage_enabled?: boolean | null;
  },
  runner: string
) {
  const at = (s?: number | null) => (s ? new Date(s * 1000).toISOString() : null);
  const reading = {
    label,
    five_hour_util: l.five_hour ?? null,
    seven_day_util: l.seven_day ?? null,
    five_hour_resets_at: at(l.five_hour_resets_at),
    seven_day_resets_at: at(l.seven_day_resets_at),
    reported_by: runner
  };
  const readAt = new Date().toISOString();
  // A limit mark on the account is not undone by a reading of the same window
  // period (e.g. still 99% while Claude refuses): guardReading keeps it. The
  // write is guarded on the updated_at just read (as usage-reading does), so a
  // mark written in between is never overwritten: on 0 rows the row is read
  // again once and the reading guarded against the new state.
  let stored = false;
  for (let attempt = 0; attempt < 2 && !stored; attempt++) {
    const { data: current, error: readError } = await admin
      .from('ai_accounts')
      .select('five_hour_util, seven_day_util, five_hour_resets_at, seven_day_resets_at, reported_by, updated_at')
      .eq('label', label)
      .maybeSingle();
    if (readError) {
      console.error('[ai-engine/complete] account not read:', readError.message);
      return;
    }
    const cur = current as (Parameters<typeof guardReading>[0] & { updated_at: string | null }) | null;
    const row = {
      ...guardReading(cur, { ...reading, updated_at: readAt } as typeof reading & { updated_at: string; reported_by: string | null }, Date.now()),
      overage_enabled: l.overage_enabled ?? null
    };
    if (!cur) {
      const { error } = await admin.from('ai_accounts').insert(row);
      if (!error) stored = true;
      else if (error.code !== '23505') {
        console.error('[ai-engine/complete] account usage not stored:', error.message);
        return;
      }
      continue; // created by someone else meanwhile: read it and try once more
    }
    const base = admin.from('ai_accounts').update(row).eq('label', label);
    const guarded = cur.updated_at ? base.eq('updated_at', cur.updated_at) : base.is('updated_at', null);
    const { data: updated, error } = await guarded.select('label').maybeSingle();
    if (error) {
      console.error('[ai-engine/complete] account usage not stored:', error.message);
      return;
    }
    stored = Boolean(updated);
  }
  if (!stored) {
    console.error('[ai-engine/complete] account usage not stored: the account changed twice while writing', label);
    return;
  }
  await recordReadingHistory(admin, { ...reading, read_at: readAt });
}

/**
 * The run met Claude's limit on this account: mark it full at once
 * (lib/ai-engine/account-limit.ts), so "auto" moves on within seconds instead
 * of at the next usage reading. Only an account that exists is marked. Never
 * fails the job: a lost mark is logged.
 */
async function markLimitHit(
  admin: ReturnType<typeof createAdminClient>,
  label: string,
  report: ReturnType<typeof limitFromRun>,
  runner: string
) {
  try {
    const { data: current, error } = await admin
      .from('ai_accounts')
      .select('label, five_hour_util, seven_day_util, five_hour_resets_at, seven_day_resets_at, reported_by, updated_at')
      .eq('label', label)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!current) return;
    const now = Date.now();
    const row = current as Parameters<typeof limitMarkUpdate>[0];
    // No reset in the run: use the one the stored reading holds, so a real
    // reset is never overwritten by a 30-minute guess (review of #117).
    const use = report.resetsAt ? report : resetFromReading(row, now);
    const mark = limitMarkUpdate(row, use, runner, now);
    const { error: writeError } = await admin.from('ai_accounts').update(mark.update).eq('label', label);
    if (writeError) throw new Error(writeError.message);
  } catch (e) {
    console.error('[ai-engine/complete] limit mark not written for', label, '-', e instanceof Error ? e.message : e);
  }
}

/**
 * One row in ai_safety_alerts for a job whose answer carried the safety marker.
 * Never fails the job: a lost alert is logged loudly, the learner still gets
 * the kind reply.
 */
async function raiseSafetyAlert(admin: ReturnType<typeof createAdminClient>, jobId: string) {
  try {
    const { data: job } = await admin
      .from('ai_jobs')
      .select('job_type, app_slug, organization_id')
      .eq('id', jobId)
      .maybeSingle();
    if (!job) throw new Error('job not found');
    const { error } = await admin
      .from('ai_safety_alerts')
      .upsert({ job_id: jobId, ...job }, { onConflict: 'job_id', ignoreDuplicates: true });
    if (error) throw new Error(error.message);
  } catch (e) {
    console.error(
      `[ai-engine/complete] SAFETY ALERT NOT RECORDED for job ${jobId}:`,
      e instanceof Error ? e.message : e
    );
  }
}
