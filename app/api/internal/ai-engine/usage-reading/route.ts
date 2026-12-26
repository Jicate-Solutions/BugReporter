/**
 * POST /api/internal/ai-engine/usage-reading — the Mac hands in one account's
 * usage reading, read for free from the cache it already keeps.
 *
 * Auth: `Authorization: Bearer <Mac usage token>` only — a runner named
 * "macusage-*" (see lib/ai-engine/runner-auth.ts). Worker and lane tokens are
 * refused (403), and this token is refused on every other engine route.
 *
 * Body: { label, seven_day_util (0-1), seven_day_resets_at (epoch s, at most 8 days ahead),
 *         five_hour_util? + five_hour_resets_at? (both or neither), read_at (epoch s), source: 'mac',
 *         subscription?: { plan?, started_on? (YYYY-MM-DD), extra_use? } }
 *
 * subscription (the account signed in on the Mac only) fills the account's
 * EMPTY plan and start date (a value already there is never changed) and keeps
 * paid extra use as the Mac last saw it. It is applied whenever the account
 * exists, for 'stored' and 'kept_newer' alike, and a failure there never fails
 * the reading. It is checked apart from the reading: a badly shaped
 * subscription is dropped and the reading is still stored.
 *
 * Subscription alone: { label, source: 'mac', subscription } with no reading
 * fields at all, sent when the Mac has no fresh reading for the signed-in
 * account. Only the subscription fields are brought up to date: no reading is
 * stored, nothing goes into the history and updated_at does not move.
 *
 * 200 { status: 'stored' }      the reading is now the account's latest, and is
 *                               added to the history the card works its pace
 *                               out from (a history failure never fails this)
 * 200 { status: 'kept_newer' }  a newer reading was already stored; nothing changed
 * 200 { status: 'subscription_only' }     no reading was given; the subscription fields were brought up to date
 * 200 { status: 'subscription_dropped' }  no reading was given and the subscription was badly shaped; nothing written
 * 400 bad reading · 404 no account with that label (never created here)
 * 422 the reading is older than 20 minutes, or from the future
 *
 * A well shaped subscription part also says which account the Mac is signed in
 * to right now (the Mac sends it for that one only). That is remembered in
 * ai_mac_signin for the "computers now" line of the accounts card: the label
 * and the time, nothing else. On a 404 it is remembered as "an account not
 * here". A failure there never changes the answer.
 *
 * See lib/ai-engine/mac-usage.ts for what is written and why.
 *
 * A limit mark on the account (lib/ai-engine/account-limit.ts) is kept: a
 * reading of the same window period cannot lower a window the mark holds full.
 * The history still gets the reading exactly as the Mac gave it.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { checkEngineRunnerAuth } from '@/lib/ai-engine/runner-auth';
import {
  fillSubscriptionFromMac,
  macReadingRow,
  macReadingSchema,
  macSubscriptionOnlySchema,
  macSubscriptionSchema,
  recordMacSignIn
} from '@/lib/ai-engine/mac-usage';
import { recordReadingHistory } from '@/lib/ai-engine/account-pace';
import { guardReading } from '@/lib/ai-engine/account-limit';

export const dynamic = 'force-dynamic';

function fail(code: string, message: string, status: number) {
  return NextResponse.json({ error: { code, message } }, { status });
}

export async function POST(request: NextRequest) {
  const arrived = Date.now();
  const admin = createAdminClient();
  const auth = await checkEngineRunnerAuth(request, admin, { usage: true });
  if (!auth.ok) return auth.response;

  // The reading and the subscription part are checked apart, so a bad subscription never loses a reading.
  const raw: unknown = await request.json().catch(() => null);
  const isObject = raw !== null && typeof raw === 'object' && !Array.isArray(raw);
  const { subscription: rawSubscription, ...rawReading } = (isObject ? raw : {}) as Record<string, unknown>;
  const parsed = macReadingSchema.safeParse(isObject ? rawReading : raw);
  // A subscription with no reading fields at all (the Mac had no fresh reading for that account).
  const alone =
    !parsed.success && isObject && rawSubscription !== undefined ? macSubscriptionOnlySchema.safeParse(rawReading) : null;
  if (!parsed.success && !alone?.success) return fail('BAD_REQUEST', 'Invalid body.', 400);
  const reading = parsed.success ? parsed.data : null;
  const label = reading ? reading.label : alone!.data!.label;
  const parsedSubscription = rawSubscription === undefined ? null : macSubscriptionSchema.safeParse(rawSubscription);
  const subscription = parsedSubscription?.success ? parsedSubscription.data : undefined;
  if (parsedSubscription && !parsedSubscription.success) {
    console.error('[ai-engine/usage-reading] subscription part dropped (bad shape) for', label);
  }

  const built = reading ? macReadingRow(reading, auth.runner, Date.now()) : null;
  if (built && !built.ok) {
    return fail(
      built.reason === 'stale' ? 'STALE_READING' : 'FUTURE_READING',
      built.reason === 'stale' ? 'The reading is older than 20 minutes.' : 'The reading is from the future.',
      422
    );
  }

  const { data: current, error: readError } = await admin
    .from('ai_accounts')
    .select('label, updated_at, five_hour_util, seven_day_util, five_hour_resets_at, seven_day_resets_at, reported_by')
    .eq('label', label)
    .maybeSingle();
  if (readError) {
    console.error('[ai-engine/usage-reading] read failed:', readError.message);
    return fail('READ_FAILED', 'Could not read the account.', 500);
  }
  if (!current) {
    // Signed in to an account the Tower does not have: the Mac is on none of the accounts here.
    if (subscription) await recordMacSignIn(admin, auth.runner, null, arrived);
    return fail('NOT_FOUND', 'No Control Tower account with that label.', 404);
  }

  // The account exists, so every answer from here also brings its subscription fields up to date.
  // That runs AFTER the reading is settled, so it can never get in the way of the guard below.
  const done = async (status: 'stored' | 'kept_newer' | 'subscription_only' | 'subscription_dropped') => {
    await fillSubscriptionFromMac(admin, label, subscription, Date.now());
    if (subscription) await recordMacSignIn(admin, auth.runner, label, arrived);
    return NextResponse.json({ status }, { status: 200 });
  };

  // No reading was given: nothing is stored as one, the history is not touched and updated_at does not move.
  if (!reading || !built?.ok) return done(subscription ? 'subscription_only' : 'subscription_dropped');
  const { row } = built;

  const stored = (current as { updated_at: string | null }).updated_at;
  if (stored && Date.parse(stored) >= Date.parse(row.updated_at)) {
    return done('kept_newer');
  }

  // Guarded on the value just read, so a probe reading that lands in between is never overwritten.
  const safe = guardReading(current as Parameters<typeof guardReading>[0], row, Date.now());
  const base = admin.from('ai_accounts').update(safe).eq('label', label);
  const guarded = stored ? base.eq('updated_at', stored) : base.is('updated_at', null);
  const { data: updated, error: writeError } = await guarded.select('label').maybeSingle();
  if (writeError) {
    console.error('[ai-engine/usage-reading] write failed:', writeError.message);
    return fail('WRITE_FAILED', 'Could not store the reading.', 500);
  }
  if (!updated) return done('kept_newer');
  // Only a reading that was stored goes into the history, stamped with when the Mac read it.
  // The values are exactly what the Mac gave: no 5-hour number here means it gave none.
  await recordReadingHistory(admin, {
    label: reading.label,
    five_hour_util: row.five_hour_util ?? null,
    seven_day_util: row.seven_day_util,
    five_hour_resets_at: row.five_hour_resets_at ?? null,
    seven_day_resets_at: row.seven_day_resets_at,
    reported_by: row.reported_by,
    read_at: row.updated_at
  });
  return done('stored');
}
