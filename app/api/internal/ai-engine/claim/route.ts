/**
 * POST /api/internal/ai-engine/claim — a JICATE AI engine runner takes ONE job.
 *
 * Auth: `Authorization: Bearer <runner token>` only (lib/ai-engine/runner-auth.ts).
 * The runner name (claimed_by, heartbeat) comes from the token's row, not the body.
 *
 * 200 { job: null }                                     nothing to do
 * 200 { job: { job_id, job_type, attempts, model,
 *              output_format, timeout_ms, prompt } }    run this prompt
 * Both carry account: { use, fallback } — which Claude account label this
 * worker should run on (null = the box's own sign-in) and whether to fall back.
 *
 * Body (optional): { accounts: ["acct2", ...], host, kinds } — the account labels the
 * worker holds (names only; keys never leave the box), its computer name, and
 * (new drain) the kinds of job it can run, e.g. ["claude","stt"]. Stored for
 * the AI Routines page. With kinds the claim only hands out jobs of those kinds
 * (fn_ai_engine_claim_v2); without, the old claim as before.
 *
 * account 'auto': the Tower picks, among the worker's labels plus "default",
 * the highest-priority account that still has allowance (both windows under
 * 100%, or already renewed); equal priority goes to the lowest weekly usage. So
 * workers drain accounts in priority order and switch back when one renews.
 * If none has allowance, the one that renews first.
 *
 * A Control Tower check job (system.account_probe) runs on the account it
 * names, whatever the box or worker setting, so its reading is that account's.
 *
 * A runner named "standby-*" (lib/ai-engine/standby.ts) gets a job only when one
 * it could run has waited 45 seconds, and is always told to use its box's own
 * sign-in with no fallback, whatever the box or worker setting. Its reply alone
 * carries account.standby = true: the worker then hands a job back, and pauses,
 * when that sign-in is refused.
 *
 * The runner gets a finished prompt; the recipe lives in the database.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { createAdminClient } from '@/lib/supabase/admin';
import { checkEngineRunnerAuth, isStandbyRunner } from '@/lib/ai-engine/runner-auth';
import { claimEngineJob } from '@/lib/ai-engine/engine';
import { claimStandbyJob } from '@/lib/ai-engine/standby';
import { pickAuto, resolveBoxAccount } from '@/lib/ai-engine/accounts';

export const dynamic = 'force-dynamic';

const bodySchema = z
  .object({
    accounts: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/)).max(20).optional(),
    host: z.string().max(100).optional(),
    // What this worker can run (drain since 29 Nov 2026): 'claude' and/or script
    // kinds such as 'stt'. Present = claim through fn_ai_engine_claim_v2.
    // Same shape as ai_tasks_runner_kind_check (RUNNER_KIND_RE in lib/ai-engine/engine.ts).
    kinds: z.array(z.string().regex(/^[a-z][a-z0-9_-]{1,30}$/)).min(1).max(10).optional()
  })
  .catch({});

export async function POST(request: NextRequest) {
  const admin = createAdminClient();
  const auth = await checkEngineRunnerAuth(request, admin);
  if (!auth.ok) return auth.response;

  const body = bodySchema.parse(await request.json().catch(() => ({})));

  try {
    if (isStandbyRunner(auth.runner)) {
      const held = await claimStandbyJob(admin, auth.runner, body.kinds, body.host);
      const job = held && { ...held, account_pin: undefined }; // never sent to a worker
      const account = { use: null, fallback: false, central: [], standby: true };
      return NextResponse.json({ job, account }, { status: 200, headers: { 'Cache-Control': 'no-store' } });
    }
    const claimed = await claimEngineJob(admin, auth.runner, body.kinds);
    const { account_pin: pin = null, ...job } = claimed ?? { account_pin: null };
    // After the claim, which has upserted this runner's heartbeat row.
    const [{ data: r }, { data: sec }] = await Promise.all([
      admin
        .from('ai_runners')
        .select('account, account_fallback, accounts_available, host')
        .eq('name', auth.runner)
        .maybeSingle(),
      // Accounts whose key is kept in the Control Tower are available to every
      // worker; the worker fetches the key itself (/api/internal/ai-engine/account-key).
      admin.from('ai_account_secrets').select('label')
    ]);
    const row = r as {
      account: string | null;
      account_fallback: boolean;
      accounts_available: string[] | null;
      host: string | null;
    } | null;
    const central = ((sec ?? []) as { label: string }[]).map((x) => x.label);
    const local = body.accounts ?? (row?.accounts_available ?? []).filter((l) => !central.includes(l));
    const held = [...new Set([...local, ...central])].sort();
    const before = [...(row?.accounts_available ?? [])].sort();
    // Write only when something changed: this runs on every poll.
    if (held.join() !== before.join() || (body.host && body.host !== row?.host)) {
      await admin
        .from('ai_runners')
        .update({ accounts_available: held, ...(body.host ? { host: body.host } : {}) })
        .eq('name', auth.runner);
    }
    let use = row?.account ?? null;

    // Make sure every label this worker holds (and "default") has a row, so it
    // can be given a priority on the AI Routines page before its first reading.
    if (body.accounts && held.join() !== before.join()) {
      await admin
        .from('ai_accounts')
        .upsert(
          ['default', ...body.accounts].map((label) => ({ label })),
          { onConflict: 'label', ignoreDuplicates: true }
        );
    }
    // A box-wide choice in the Control Tower wins over the worker's own setting,
    // so every worker on a box and the box agent use one account.
    const boxChoice = await resolveBoxAccount(admin, body.host ?? row?.host);
    if (boxChoice !== undefined) {
      use = boxChoice;
    } else if (use === 'auto') {
      const labels = ['default', ...held.filter((l) => l !== 'default')];
      const best = await pickAuto(admin, labels);
      use = best === 'default' ? null : best;
    }
    let fallback = row?.account_fallback ?? true;
    if (pin && central.includes(pin)) {
      use = pin;
      fallback = false; // a check of one account must never run on another
    }
    const account = { use, fallback, central };
    return NextResponse.json({ job: claimed ? job : null, account }, { status: 200, headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    console.error('[ai-engine/claim] failed:', e instanceof Error ? e.message : e);
    return NextResponse.json(
      { error: { code: 'CLAIM_FAILED', message: 'Could not claim a job.' } },
      { status: 500 }
    );
  }
}
