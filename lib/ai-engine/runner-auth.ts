/**
 * Authentication for the JICATE AI engine runner routes — and ONLY those routes.
 *
 * Each worker on the JICATE Windows box holds one random token it generated
 * itself. This platform stores only the token's SHA-256 hash, in
 * ai_runner_tokens, bound to one runner name (migration
 * 20261019_jicate_ai_engine_runner_tokens.sql). The token never travels: not
 * in chat, not in a message, not in Vercel.
 *
 *   Authorization: Bearer <runner token>
 *
 * A worker token opens /api/internal/ai-engine/claim, /complete and
 * /account-key. It is not a database key. If it leaks, the holder can take
 * queued AI jobs as that one runner and answer them, AND — while holding a
 * running job — fetch the keys of Claude accounts stored in the Control Tower
 * (every fetch is logged in ai_account_key_fetches and shown on AI Routines).
 * Revoke by setting revoked_at.
 *
 * LANE tokens (2026-11-11): a runner whose name starts with "maxlane-" (made
 * the same way: new-runner-token.ps1 -Runner maxlane-<box>) is a MyJKKN max
 * lane on a box, not a JICATE worker. It opens ONLY /lane-key, which hands it
 * the key of the account the Tower picks — no running job needed. The job
 * routes refuse it (403), and /lane-key refuses worker tokens (403). If a lane
 * token leaks, the holder can get EVERY stored Claude account key within
 * minutes (no per-token cap since 2026-12-16). refused= is accepted only for a label this
 * lane was handed in the last 30 minutes (so it cannot jump or bench accounts
 * it never got), and the rate limit applies; every request is logged. The token is not bound
 * to a machine (ai_runner_tokens has no host column; ?host= is log-only).
 * Revoke by setting revoked_at; keys already fetched stay valid until each
 * account is signed out at claude.ai.
 *
 * MAC USAGE tokens (2026-11-18): a runner whose name starts with "macusage-"
 * is the Director's Mac pushing the free usage readings it already caches
 * (scripts/mac-push-usage.mjs). It opens ONLY /usage-reading, which updates
 * the reading of an account that already exists — it can never claim a job,
 * answer one, or fetch any key. The job routes and /lane-key refuse it (403),
 * and /usage-reading refuses every other token (403). If it leaks, the holder
 * can at worst write wrong usage numbers for existing accounts (the next probe
 * or Mac reading overwrites them) and, since 22 Nov 2026, plant subscription
 * values on them: a plan name and a start date where those are still empty
 * (they stay until an admin corrects them in the editor), and a wrong paid
 * extra use on/off (the next Mac reading for that account puts it right).
 * Since 1 Dec 2026 it can also say which account the Mac is signed in to (shown
 * on the accounts card only; the next push puts it right).
 * It cannot touch the fee, the billing day or the note. Revoke by setting
 * revoked_at.
 *
 * BUG FIXER tokens (2026-11-29): a runner whose name starts with "bugfix-" is
 * the Box 2 bug fixer desk (windows/bug-fixer-desk). It opens ONLY
 * /api/internal/bug-fixer/next and /report: it can take bugs of the apps on
 * the bug_fixer_apps allowlist while that app is switched on, and record
 * progress on them (an internal note, a draft PR link that must point at that
 * app's own repo). It can never claim an AI job, answer one or fetch any key;
 * the job routes refuse it (403). If it leaks, the holder can at worst read the
 * text of the allowed app's new bugs and write wrong progress notes. Revoke by
 * setting revoked_at.
 *
 * STANDBY workers (2026-12-26): a runner whose name starts with "standby-" is a
 * normal worker token for every route here. Only /claim treats it differently:
 * it gets a job only after that job has waited (lib/ai-engine/standby.ts).
 *
 * - an X-API-Key header → 401. Application keys never drive the engine.
 * - missing or short token → 401. Unknown or revoked hash → 401.
 * - the runner name comes from the token's row, never from the request body.
 */

import { NextResponse } from 'next/server';
import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

export const MIN_TOKEN_LENGTH = 32;

function fail(code: string, message: string, status: number) {
  return NextResponse.json({ error: { code, message } }, { status });
}

export type RunnerAuth = { ok: true; runner: string } | { ok: false; response: NextResponse };

/** Runner names with this prefix are MyJKKN max-lane tokens (see above). */
export const LANE_PREFIX = 'maxlane-';

export function isLaneRunner(runner: string): boolean {
  return runner.startsWith(LANE_PREFIX);
}

/** Runner names with this prefix are Mac usage-reading tokens (see above). */
export const USAGE_PREFIX = 'macusage-';

export function isUsageRunner(runner: string): boolean {
  return runner.startsWith(USAGE_PREFIX);
}

/** Runner names with this prefix are Box 2 bug fixer desk tokens (see above). */
export const BUGFIX_PREFIX = 'bugfix-';

export function isBugFixRunner(runner: string): boolean {
  return runner.startsWith(BUGFIX_PREFIX);
}

/** Runner names with this prefix are standby workers (see above). */
export const STANDBY_PREFIX = 'standby-';

export function isStandbyRunner(runner: string): boolean {
  return runner.startsWith(STANDBY_PREFIX);
}

type RunnerKind = 'worker' | 'lane' | 'usage' | 'bugfix';

function kindOf(runner: string): RunnerKind {
  if (isLaneRunner(runner)) return 'lane';
  if (isUsageRunner(runner)) return 'usage';
  if (isBugFixRunner(runner)) return 'bugfix';
  return 'worker';
}

const WRONG_KIND: Record<RunnerKind, { code: string; message: string }> = {
  worker: { code: 'LANE_TOKEN_NOT_ACCEPTED', message: 'A max-lane token cannot use the job routes.' },
  lane: { code: 'NOT_A_LANE_TOKEN', message: 'Only a max-lane token may use this route.' },
  usage: { code: 'NOT_A_USAGE_TOKEN', message: 'Only a Mac usage token may use this route.' },
  bugfix: { code: 'NOT_A_BUGFIX_TOKEN', message: 'Only a bug fixer desk token may use this route.' }
};

/**
 * opts.workerOrLane: true only on /account-limit (2026-12-09), where a JICATE
 * worker OR a MyJKKN max lane reports that Claude refused an account for its
 * limit. Mac usage and bug fixer tokens stay refused there.
 * opts.lane: true only on /lane-key. opts.usage: true only on /usage-reading.
 * opts.bugfix: true only on the bug fixer routes. Without any, only a worker
 * token passes, so a lane, Mac usage or bug fixer token can never claim,
 * answer or fetch a key through the job routes.
 */
export async function checkEngineRunnerAuth(
  request: Request,
  admin: SupabaseClient,
  opts: { lane?: boolean; usage?: boolean; bugfix?: boolean; workerOrLane?: boolean } = {}
): Promise<RunnerAuth> {
  if (request.headers.get('x-api-key')) {
    return {
      ok: false,
      response: fail(
        'APP_KEY_NOT_ACCEPTED',
        'Application API keys are not accepted on the engine runner routes.',
        401
      )
    };
  }

  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (token.length < MIN_TOKEN_LENGTH) {
    return { ok: false, response: fail('UNAUTHORIZED', 'Unauthorized.', 401) };
  }

  // Lookup by hash: the comparison happens on a digest, so timing reveals
  // nothing about the token itself.
  const digest = createHash('sha256').update(token, 'utf8').digest('hex');
  const { data, error } = await admin
    .from('ai_runner_tokens')
    .select('runner')
    .eq('token_sha256', digest)
    .is('revoked_at', null)
    .maybeSingle();

  if (error) {
    console.error('[ai-engine/auth] token lookup failed:', error.message);
    return {
      ok: false,
      response: fail('AUTH_UNAVAILABLE', 'Could not check the runner token.', 503)
    };
  }
  if (!data) return { ok: false, response: fail('UNAUTHORIZED', 'Unauthorized.', 401) };
  const runner = (data as { runner: string }).runner;
  const want: RunnerKind = opts.lane ? 'lane' : opts.usage ? 'usage' : opts.bugfix ? 'bugfix' : 'worker';
  const kind = kindOf(runner);
  if (opts.workerOrLane && (kind === 'worker' || kind === 'lane')) return { ok: true, runner };
  if (opts.workerOrLane) {
    return { ok: false, response: fail('NOT_A_WORKER_OR_LANE_TOKEN', 'Only a worker or max-lane token may use this route.', 403) };
  }
  if (kind !== want) {
    const why =
      want === 'worker' && kind === 'usage'
        ? { code: 'USAGE_TOKEN_NOT_ACCEPTED', message: 'A Mac usage token cannot use the job routes.' }
        : want === 'worker' && kind === 'bugfix'
          ? { code: 'BUGFIX_TOKEN_NOT_ACCEPTED', message: 'A bug fixer desk token cannot use the job routes.' }
          : WRONG_KIND[want];
    return { ok: false, response: fail(why.code, why.message, 403) };
  }
  return { ok: true, runner };
}
