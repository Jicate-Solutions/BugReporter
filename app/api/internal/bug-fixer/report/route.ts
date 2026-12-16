/**
 * POST /api/internal/bug-fixer/report — the Box 2 bug fixer desk records one step.
 *
 * Auth: `Authorization: Bearer <runner token>` of a runner named "bugfix-*" only.
 * Body (one of):
 *   { step: 'start', attempt_id }
 *   { step: 'checked', attempt_id, still_real, verdict?: 'stale'|'already_fixed'|'not_a_bug', note }
 *   { step: 'finished', attempt_id, outcome: 'pr_opened'|'cant_fix'|'tests_failed',
 *     pr_url?, branch?, tests?: 'passed'|'failed'|'not_run', tests_note?, files_changed?, note }
 *   { step: 'error', attempt_id, message }        this bug stopped on an error
 *   { step: 'error', app_slug, message }          the desk itself hit an error
 *
 * 200 { ok: true, status, deadline_at? }
 * 404 / 409 / 422 / 403 with { error: { code, message } }
 * 409 SWITCHED_OFF / OUTSIDE_HOURS: the app was switched off (or the night
 *     window ended) mid-round; every open bug of the round was closed. Stop.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { createAdminClient } from '@/lib/supabase/admin';
import { checkEngineRunnerAuth } from '@/lib/ai-engine/runner-auth';
import { reportStep, type ReportBody } from '@/lib/bug-fixer/fixer';

export const dynamic = 'force-dynamic';

const text = (max: number) => z.string().max(max);
const bodySchema = z.discriminatedUnion('step', [
  z.object({ step: z.literal('start'), attempt_id: z.uuid() }),
  z.object({
    step: z.literal('checked'),
    attempt_id: z.uuid(),
    still_real: z.boolean(),
    verdict: z.enum(['stale', 'already_fixed', 'not_a_bug']).optional(),
    note: text(4000)
  }),
  z.object({
    step: z.literal('finished'),
    attempt_id: z.uuid(),
    outcome: z.enum(['pr_opened', 'cant_fix', 'tests_failed']),
    pr_url: text(300).optional(),
    branch: text(120).optional(),
    tests: z.enum(['passed', 'failed', 'not_run']).optional(),
    tests_note: text(4000).optional(),
    files_changed: z.number().int().min(0).max(10_000).optional(),
    note: text(4000)
  }),
  z.object({
    step: z.literal('error'),
    attempt_id: z.uuid().optional(),
    app_slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).optional(),
    message: text(4000)
  })
]);

const STATUS: Record<string, number> = {
  NOT_FOUND: 404,
  ALREADY_FINISHED: 409,
  BAD_STEP: 409,
  BAD_PR: 422,
  NOT_ALLOWED: 403,
  SWITCHED_OFF: 409,
  OUTSIDE_HOURS: 409
};

export async function POST(request: NextRequest) {
  const admin = createAdminClient();
  const auth = await checkEngineRunnerAuth(request, admin, { bugfix: true });
  if (!auth.ok) return auth.response;

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success || (parsed.data.step === 'error' && !parsed.data.attempt_id && !parsed.data.app_slug)) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'Invalid body.' } }, { status: 400 });
  }
  try {
    const out = await reportStep(admin, auth.runner, parsed.data as ReportBody);
    if (!out.ok) {
      return NextResponse.json({ error: { code: out.code, message: out.message } }, { status: STATUS[out.code] ?? 400 });
    }
    return NextResponse.json(out, { status: 200 });
  } catch (e) {
    console.error('[bug-fixer/report] failed:', e instanceof Error ? e.message : e);
    return NextResponse.json({ error: { code: 'REPORT_FAILED', message: 'Could not record the step.' } }, { status: 500 });
  }
}
