/**
 * POST /api/internal/bug-fixer/next — the Box 2 bug fixer desk asks for a round.
 *
 * Auth: `Authorization: Bearer <runner token>` of a runner named "bugfix-*"
 * only (lib/ai-engine/runner-auth.ts). Body: { app_slug }.
 *
 * 200 { status: 'round', round_id, app, bugs, warning }   work these, in order
 * 200 { status: 'switched_off' | 'outside_hours' | 'round_open' | 'night_full' | 'nothing_to_do' }
 * 403 the app is not on the bug fixer allowlist (or its repo does not match the code's)
 *
 * Every limit lives in lib/bug-fixer/fixer.ts and bug_fixer_apps; the desk
 * only asks.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { createAdminClient } from '@/lib/supabase/admin';
import { checkEngineRunnerAuth } from '@/lib/ai-engine/runner-auth';
import { nextRound } from '@/lib/bug-fixer/fixer';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ app_slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/) });

export async function POST(request: NextRequest) {
  const admin = createAdminClient();
  const auth = await checkEngineRunnerAuth(request, admin, { bugfix: true });
  if (!auth.ok) return auth.response;

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'Send { app_slug }.' } }, { status: 400 });
  }
  try {
    const out = await nextRound(admin, auth.runner, parsed.data.app_slug);
    if (out.status === 'not_allowed') {
      return NextResponse.json(
        { error: { code: 'NOT_ALLOWED', message: 'This app is not on the bug fixer list.' } },
        { status: 403 }
      );
    }
    return NextResponse.json(out, { status: 200, headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    console.error('[bug-fixer/next] failed:', e instanceof Error ? e.message : e);
    return NextResponse.json({ error: { code: 'NEXT_FAILED', message: 'Could not hand out a round.' } }, { status: 500 });
  }
}
