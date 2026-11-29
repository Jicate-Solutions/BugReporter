/**
 * Reads for the client value pages. Call ONLY after getClientValueAccess()
 * said yes.
 *
 * - app_commercials is read with the SESSION client, so the table's own RLS
 *   (director only) is a second lock behind the server check.
 * - The support load (AI jobs, bugs, uptime) is read with the service client
 *   from tables the Tower already has. Counts only, never rows we don't need,
 *   so no row cap can shrink them.
 *
 * A read that fails comes back null and the page says "not available";
 * it never shows 0 for a number it could not read.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { clientValueFromRow, type ClientValue } from './maths';

export const LOAD_WINDOW_DAYS = 30;
/** app_uptime_checks keeps a 7-day rolling history (20260716_uptime_checks.sql). */
export const UPTIME_WINDOW_DAYS = 7;

const COMMERCIAL_COLUMNS =
  'application_id, client_name, hours_per_week, cost_per_hour_inr, lost_orders_per_year_inr, problem_source, setup_fee_inr, monthly_fee_inr, price_option, start_date, support_hours_per_month, hours_saved_per_week, min_fee_per_support_hour_inr, updated_at';

export interface CommercialsRead {
  /** false when the table could not be read (for example, not created yet). */
  ok: boolean;
  byApp: Map<string, ClientValue & { updated_at: string | null }>;
}

export async function readCommercials(session: SupabaseClient, applicationIds: string[]): Promise<CommercialsRead> {
  const byApp: CommercialsRead['byApp'] = new Map();
  if (applicationIds.length === 0) return { ok: true, byApp };
  const { data, error } = await session.from('app_commercials').select(COMMERCIAL_COLUMNS).in('application_id', applicationIds);
  if (error) return { ok: false, byApp };
  for (const row of (data ?? []) as Record<string, unknown>[]) {
    const v = clientValueFromRow(row);
    if (v) byApp.set(String(row.application_id), { ...v, updated_at: (row.updated_at as string | null) ?? null });
  }
  return { ok: true, byApp };
}

export interface SupportLoad {
  aiJobs: number | null;
  bugsReported: number | null;
  bugsResolved: number | null;
}

const since = (days: number, now: number) => new Date(now - days * 86_400_000).toISOString();

async function countRows(
  query: PromiseLike<{ count: number | null; error: unknown }>
): Promise<number | null> {
  try {
    const { count, error } = await query;
    return error || count == null ? null : count;
  } catch {
    return null;
  }
}

/** AI jobs (the Tower engine's own ai_jobs) and bugs for one app over the last LOAD_WINDOW_DAYS days. bugsResolved counts resolved_at, which is stamped for resolved, closed and wont_fix. */
export async function readSupportLoad(admin: SupabaseClient, applicationId: string, now = Date.now()): Promise<SupportLoad> {
  const from = since(LOAD_WINDOW_DAYS, now);
  const [aiJobs, bugsReported, bugsResolved] = await Promise.all([
    countRows(
      admin.from('ai_jobs').select('id', { count: 'exact', head: true }).eq('application_id', applicationId).gte('requested_at', from)
    ),
    countRows(
      admin.from('bug_reports').select('id', { count: 'exact', head: true }).eq('application_id', applicationId).gte('created_at', from)
    ),
    countRows(
      admin.from('bug_reports').select('id', { count: 'exact', head: true }).eq('application_id', applicationId).gte('resolved_at', from)
    )
  ]);
  return { aiJobs, bugsReported, bugsResolved };
}

export interface UptimeLoad {
  checks: number;
  downChecks: number;
  /** Times it went down: a run of failed checks counts once. */
  incidents: number;
}

/** Counts incidents in checks given oldest → newest. */
export function countIncidents(checks: { ok: boolean }[]): UptimeLoad {
  let incidents = 0;
  let downChecks = 0;
  let wasDown = false;
  for (const c of checks) {
    if (!c.ok) {
      downChecks++;
      if (!wasDown) incidents++;
    }
    wasDown = !c.ok;
  }
  return { checks: checks.length, downChecks, incidents };
}

const UPTIME_PAGE = 1000; // PostgREST returns at most 1,000 rows per call
const UPTIME_MAX_PAGES = 10; // a probe every 5 min is ~2,016 checks a week

/**
 * Uptime incidents for one app over the uptime history we keep, read in pages
 * so the 1,000-row cap can't cut the week short. null when unreadable.
 */
export async function readUptimeLoad(admin: SupabaseClient, applicationId: string, now = Date.now()): Promise<UptimeLoad | null> {
  try {
    const rows: { ok: boolean }[] = [];
    for (let page = 0; page < UPTIME_MAX_PAGES; page++) {
      const { data, error } = await admin
        .from('app_uptime_checks')
        .select('ok, checked_at')
        .eq('application_id', applicationId)
        .gte('checked_at', since(UPTIME_WINDOW_DAYS, now))
        .order('checked_at', { ascending: true })
        .range(page * UPTIME_PAGE, (page + 1) * UPTIME_PAGE - 1);
      if (error) return null;
      const got = (data ?? []) as { ok: boolean }[];
      rows.push(...got);
      if (got.length < UPTIME_PAGE) return countIncidents(rows);
    }
    return null; // more than we are willing to page through: say "not available"
  } catch {
    return null;
  }
}
