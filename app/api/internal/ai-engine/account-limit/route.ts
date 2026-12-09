/**
 * POST /api/internal/ai-engine/account-limit — a worker or a lane tells the
 * Tower "Claude just refused account <label> for its limit", so the Tower
 * counts it as full AT ONCE and "auto" moves on within seconds (Director,
 * 9 Dec 2026). See lib/ai-engine/account-limit.ts for the mark and how long
 * it holds.
 *
 * Auth: `Authorization: Bearer <runner token>`, a JICATE worker token or a
 * MyJKKN max-lane token ("maxlane-*"); lib/ai-engine/runner-auth.ts. Mac usage
 * and bug fixer tokens get 403. Bounds, so a leaked token cannot bench
 * accounts it was never using:
 *   - a worker may report only while it is RUNNING a job (the account-key rule),
 *     and only an account that job uses (accountsInUse): its account in use,
 *     its own or its box's chosen account, a key the Tower handed it for this
 *     job, or the account a check job is pinned to;
 *   - a lane may report only an account the Tower handed THIS lane in the last
 *     hour (the lane-key REFUSED_NOT_HANDED rule, PR #93);
 *   - 60 reports per token per 10 minutes, as lane-key's roll limit (fails CLOSED).
 *     A 429 is harmless once the account is marked: other drains already reported it.
 *
 * Body: { label, resets_at?, window? }
 *   label      the account, as stored in the Tower (never "default": that is a
 *              different sign-in on every box)
 *   resets_at  when Claude says the allowance comes back, epoch SECONDS, if
 *              known. Believed only in the future, and clamped to what its
 *              window allows (5-hour: 5 h 15 min; weekly: 7 days and at most
 *              1 hour past the stored weekly reset). Without one, the stored
 *              reading's own reset is used (resetFromReading); failing that,
 *              the 5-hour window is held 30 minutes.
 *   window     'five_hour' | 'seven_day', with resets_at (else worked out from it)
 *
 * 200 { status: 'marked', label, window, until (ISO), estimated }
 * 400 bad body, or label "default" · 401 / 403 token · 403 NO_RUNNING_JOB /
 * NOT_IN_USE / NOT_HANDED · 404 no such account · 429 RATE_LIMITED · 503 database
 *
 * Every report is a row in ai_account_key_fetches (granted false, reason
 * 'limit reported'), shown on AI Routines.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'crypto';
import { z } from 'zod';
import { createAdminClient } from '@/lib/supabase/admin';
import { checkEngineRunnerAuth, isLaneRunner } from '@/lib/ai-engine/runner-auth';
import { limitMarkUpdate, resetFromReading } from '@/lib/ai-engine/account-limit';
import { findHost, LANE_CAP_WINDOW_MS, PROBE_JOB_TYPE } from '@/lib/ai-engine/accounts';

export const dynamic = 'force-dynamic';

// Matches lane-key's roll limit: one lane token is shared by ~14 drains that roll at once.
const REPORT_RATE = { limit: 60, windowSeconds: 600 };
const NO_STORE = { 'Cache-Control': 'no-store' };

const bodySchema = z.object({
  label: z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/),
  resets_at: z.number().int().positive().nullable().optional(),
  window: z.enum(['five_hour', 'seven_day']).nullable().optional()
});

function fail(code: string, message: string, status: number, headers: Record<string, string> = {}) {
  return NextResponse.json({ error: { code, message } }, { status, headers: { ...NO_STORE, ...headers } });
}

export async function POST(request: NextRequest) {
  const admin = createAdminClient();
  const auth = await checkEngineRunnerAuth(request, admin, { workerOrLane: true });
  if (!auth.ok) return auth.response;
  const runner = auth.runner;
  const lane = isLaneRunner(runner);

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return fail('BAD_REQUEST', 'Invalid body.', 400);
  const { label, resets_at, window } = parsed.data;
  if (label === 'default') return fail('BAD_REQUEST', "The box's own sign-in is never marked.", 400);

  // Rate limit, per token. Fails CLOSED: a report benches an account for every box.
  try {
    const { data, error } = await admin.rpc('fn_check_api_rate_limit', {
      p_bucket: createHash('sha256').update(`account-limit|${runner}`).digest('hex'),
      p_limit: REPORT_RATE.limit,
      p_window_seconds: REPORT_RATE.windowSeconds
    });
    if (error) throw new Error(error.message);
    const row = (Array.isArray(data) ? data[0] : data) as { allowed?: boolean; retry_after?: number } | null;
    if (!row) throw new Error('counter returned no row');
    if (row.allowed !== true) {
      const wait = Math.max(1, Number(row.retry_after) || REPORT_RATE.windowSeconds);
      return fail('RATE_LIMITED', 'Too many reports.', 429, { 'Retry-After': String(wait) });
    }
  } catch (e) {
    console.error('[ai-engine/account-limit] rate counter unavailable:', e instanceof Error ? e.message : e);
    return fail('RATE_LIMIT_UNAVAILABLE', 'Could not check the rate limit.', 503);
  }

  const now = Date.now();
  let jobId: string | null = null;
  if (lane) {
    const { data, error } = await admin
      .from('ai_account_key_fetches')
      .select('label, fetched_at')
      .eq('runner', runner)
      .eq('granted', true)
      .eq('label', label)
      .gte('fetched_at', new Date(now - LANE_CAP_WINDOW_MS).toISOString())
      .order('fetched_at', { ascending: false })
      .limit(1);
    if (error) return fail('LOG_UNAVAILABLE', 'Could not read the key log.', 503);
    if (!(data ?? []).length) {
      return fail('NOT_HANDED', 'This account was not handed to this lane in the last hour.', 403);
    }
  } else {
    const { data, error } = await admin
      .from('ai_jobs')
      .select('id, job_type, payload')
      .eq('claimed_by', runner)
      .eq('status', 'running')
      .order('claimed_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) return fail('JOBS_UNAVAILABLE', 'Could not read the jobs.', 503);
    const job = data as { id: string; job_type: string | null; payload: { label?: unknown } | null } | null;
    jobId = job?.id ?? null;
    if (!jobId) return fail('NO_RUNNING_JOB', 'A worker reports a limit only while running a job.', 403);
    const inUse = await accountsInUse(admin, runner, jobId, job);
    if (inUse === null) return fail('ACCOUNTS_UNAVAILABLE', 'Could not read the accounts in use.', 503);
    if (!inUse.has(label)) {
      return fail('NOT_IN_USE', "This account is not one this worker's running job uses.", 403);
    }
  }

  const { data: current, error: readError } = await admin
    .from('ai_accounts')
    .select('label, five_hour_util, seven_day_util, five_hour_resets_at, seven_day_resets_at, reported_by, updated_at')
    .eq('label', label)
    .maybeSingle();
  if (readError) return fail('ACCOUNTS_UNAVAILABLE', 'Could not read the account.', 503);
  if (!current) return fail('NOT_FOUND', 'No Control Tower account with that label.', 404);

  const given = resets_at ? { resetsAt: resets_at * 1000, window: window ?? null } : null;
  const mark = limitMarkUpdate(current, given ?? resetFromReading(current, now), runner, now);
  const { error: writeError } = await admin.from('ai_accounts').update(mark.update).eq('label', label);
  if (writeError) {
    console.error('[ai-engine/account-limit] mark not written:', writeError.message);
    return fail('WRITE_FAILED', 'Could not mark the account.', 503);
  }
  const { error: logError } = await admin
    .from('ai_account_key_fetches')
    .insert({ runner, label, job_id: jobId, host: null, granted: false, reason: 'limit reported' });
  if (logError) console.error('[ai-engine/account-limit] log row not written:', logError.message);

  return NextResponse.json(
    { status: 'marked', label, window: mark.window, until: new Date(mark.until).toISOString(), estimated: mark.estimated },
    { headers: NO_STORE }
  );
}

/**
 * The accounts a worker's running job may be using, or null when they cannot
 * be read (the route then fails closed). Bounds a leaked worker token to the
 * accounts its own job uses (review of #117).
 */
async function accountsInUse(
  admin: ReturnType<typeof createAdminClient>,
  runner: string,
  jobId: string,
  job: { job_type: string | null; payload: { label?: unknown } | null } | null
): Promise<Set<string> | null> {
  const [runnerRow, boxes, fetched] = await Promise.all([
    admin.from('ai_runners').select('account, account_in_use, host').eq('name', runner).maybeSingle(),
    admin.from('ai_boxes').select('host, account, chosen_label').order('host').limit(50),
    admin.from('ai_account_key_fetches').select('label').eq('runner', runner).eq('job_id', jobId).eq('granted', true).limit(20)
  ]);
  if (runnerRow.error || boxes.error || fetched.error) return null;
  const r = runnerRow.data as { account: string | null; account_in_use: string | null; host: string | null } | null;
  const box = r?.host
    ? findHost((boxes.data ?? []) as { host: string; account: string | null; chosen_label: string | null }[], r.host)
    : undefined;
  const labels = [
    r?.account,
    r?.account_in_use,
    box?.account,
    box?.chosen_label,
    ...((fetched.data ?? []) as { label: string }[]).map((f) => f.label),
    job?.job_type === PROBE_JOB_TYPE && typeof job.payload?.label === 'string' ? job.payload.label : null
  ];
  return new Set(labels.filter((l): l is string => Boolean(l) && l !== 'auto' && l !== 'default'));
}
