/**
 * "This account just hit its limit" — counted as full AT ONCE (Director,
 * 9 Dec 2026: "fix all this once for all").
 *
 * Before: the Tower learned an account was full only from a usage reading,
 * about every 30 minutes, and that reading could still say 99% while Claude
 * already refused the account. The boxes' "auto" kept choosing it and jobs
 * failed for up to half an hour.
 *
 * Now a worker or lane that meets the refusal tells the Tower (the
 * account-limit route, or `rate_limited: true` on complete), and the Tower
 * writes a LIMIT MARK on the account's own reading row in ai_accounts:
 *   - the window that ran out is set to 1 (100%) with its reset time,
 *   - updated_at = now, reported_by = 'limit:<runner>' (or 'limit?:<runner>'
 *     when the reset time is only an estimate).
 * No new table or column: chooseAccount / pickAuto already skip a window at
 * 100% that has not renewed, labelsToProbe does not probe it, and the card
 * already says "full until …". The mark ends by itself at the reset time
 * (used() in accounts.ts counts a window whose reset passed as 0).
 *
 * The mark is never written to the readings history (ai_account_readings):
 * it is not a reading, and the pace on the card must stay honest.
 *
 * How long it holds:
 *   - a reset time the reporter gives (in the future) → until then, clamped to
 *     the window it can belong to (resetCap): KNOWN. Only a reading of a LATER window period (its reset
 *     time is after the mark's) frees it earlier; a reading of the same period
 *     that still says 99% cannot.
 *   - no reset time → the stored reading's own reset (resetFromReading: a
 *     window at 90% or more, else the 5-hour window), so a real reset time is
 *     never overwritten by a guess.
 *   - none stored either → LIMIT_HOLD_MS (30 minutes, the same as the box
 *     workers' own cool-down and the lanes' refusal memory) on the 5-hour
 *     window: ESTIMATED. A reading taken after the mark that clearly shows
 *     room (under LIMIT_CLEAR_BELOW) frees it earlier.
 * A run is marked only on Claude's plan-limit wording (isPlanLimit), never on
 * "overloaded", a bare 429 or "too many requests": a server hiccup must not
 * bench every account.
 *
 * "default" (each box's own sign-in, a different account on every box) is
 * never marked.
 */

/** Hold when no reset time is known: the drain's COOLDOWN_LIMIT_MS and accounts.ts LANE_REFUSAL_MS. */
export const LIMIT_HOLD_MS = 30 * 60_000;
/** Furthest ahead a 5-hour window's reset may be: 5 hours plus 15 minutes of slack. */
export const FIVE_HOUR_CAP_MS = 5 * 60 * 60_000 + 15 * 60_000;
/** Furthest ahead a weekly window's reset may be. */
export const WEEK_CAP_MS = 7 * 24 * 60 * 60_000;
/** A weekly reset may be at most this much after the weekly reset the stored reading already shows. */
export const WEEK_STORED_SLACK_MS = 60 * 60_000;
/**
 * A reading frees a KNOWN mark as "a new window period" only when its reset is
 * at least this much later than the mark's: a reset the box read from Claude's
 * words ("resets 3pm") can sit minutes off the real one.
 */
export const RENEWAL_MARGIN_MS = 60 * 60_000;
/** An ESTIMATED mark is freed early only by a later reading under this share of the allowance. */
export const LIMIT_CLEAR_BELOW = 0.95;

export const LIMIT_MARK_PREFIX = 'limit:';
export const LIMIT_ESTIMATE_PREFIX = 'limit?:';

export type LimitWindow = 'five_hour' | 'seven_day';
const WINDOWS: LimitWindow[] = ['five_hour', 'seven_day'];

/** The reading columns of one ai_accounts row. */
export type ReadingRow = {
  five_hour_util?: number | string | null;
  seven_day_util?: number | string | null;
  five_hour_resets_at?: string | null;
  seven_day_resets_at?: string | null;
  reported_by?: string | null;
};

const ms = (t: string | null | undefined) => (t ? new Date(t).getTime() : NaN);

function markKind(row: ReadingRow | null | undefined): 'known' | 'estimated' | null {
  const by = row?.reported_by ?? '';
  if (by.startsWith(LIMIT_ESTIMATE_PREFIX)) return 'estimated';
  if (by.startsWith(LIMIT_MARK_PREFIX)) return 'known';
  return null;
}

/** The windows a limit mark still holds full right now, with when each ends. Pure. */
export function activeMarks(row: ReadingRow | null | undefined, now: number): Partial<Record<LimitWindow, number>> {
  const out: Partial<Record<LimitWindow, number>> = {};
  if (!markKind(row)) return out;
  for (const w of WINDOWS) {
    const util = row?.[`${w}_util`];
    const until = ms(row?.[`${w}_resets_at`]);
    if (util != null && Number(util) >= 1 && until > now) out[w] = until;
  }
  return out;
}

/** When the account's limit mark ends, or null when no mark holds now. Pure. */
export function markedUntil(row: ReadingRow | null | undefined, now: number): number | null {
  const ends = Object.values(activeMarks(row, now));
  return ends.length ? Math.max(...ends) : null;
}

export type LimitReport = {
  /** When Claude says the allowance comes back, epoch MILLISECONDS; null = not known. */
  resetsAt?: number | null;
  /** Which window ran out, when the reporter knows. */
  window?: LimitWindow | null;
  /**
   * The reset is real but the limit is not proven to be that window's: the
   * mark keeps the reset time yet stays ESTIMATED, so a later reading under
   * LIMIT_CLEAR_BELOW frees it (resetFromReading step 2).
   */
  estimated?: boolean;
};

/**
 * The latest a reset of `window` can honestly be (review of #117: a leaked
 * token must not bench a healthy account for days). Pure.
 * - 5-hour window: now + 5 h 15 min.
 * - weekly window: now + 7 days, and no later than the stored weekly reset
 *   + 1 hour when the stored reading has one still ahead.
 */
export function resetCap(row: ReadingRow | null | undefined, window: LimitWindow, now: number): number {
  if (window === 'five_hour') return now + FIVE_HOUR_CAP_MS;
  const stored = ms(row?.seven_day_resets_at);
  const cap = now + WEEK_CAP_MS;
  return stored > now ? Math.min(cap, stored + WEEK_STORED_SLACK_MS) : cap;
}

/**
 * The update that writes a limit mark onto the account's row. Pure.
 * - A reset in the past is not believed: estimated hold on the 5-hour window.
 * - Window: the reporter's, else from the reset (more than 5 h 15 min ahead
 *   can only be the weekly window), else the 5-hour window.
 * - A reset beyond what its window allows is clamped to resetCap, not trusted.
 * - A window that already reads full until LATER keeps the later time, so a
 *   short estimate never cuts a known weekly mark short.
 */
export function limitMarkUpdate(row: ReadingRow | null | undefined, report: LimitReport, runner: string, now: number) {
  const given = report.resetsAt;
  const known = given != null && Number.isFinite(given) && given > now;
  const window: LimitWindow = known
    ? report.window ?? ((given as number) - now > FIVE_HOUR_CAP_MS ? 'seven_day' : 'five_hour')
    : 'five_hour';
  let until = known ? Math.min(given as number, resetCap(row, window, now)) : now + LIMIT_HOLD_MS;
  const util = row?.[`${window}_util`];
  const stored = ms(row?.[`${window}_resets_at`]);
  const storedFull = util != null && Number(util) >= 1 && stored > until;
  if (storedFull) until = stored;
  const estimated = (!known || report.estimated === true) && !storedFull;
  return {
    window,
    until,
    estimated,
    update: {
      [`${window}_util`]: 1,
      [`${window}_resets_at`]: new Date(until).toISOString(),
      updated_at: new Date(now).toISOString(),
      reported_by: `${estimated ? LIMIT_ESTIMATE_PREFIX : LIMIT_MARK_PREFIX}${runner}`
    } as Record<string, unknown>
  };
}

/**
 * A new usage reading, made safe to store over a limit mark. Pure.
 * For each window the mark still holds:
 *   - KNOWN mark: the reading's value is kept only when its reset time is
 *     after the mark's (the window renewed: a new period). A reading of the
 *     same period, e.g. still 99% while Claude refuses, cannot lower it.
 *   - ESTIMATED mark: the reading frees it when it was taken after the mark
 *     and clearly shows room (under LIMIT_CLEAR_BELOW).
 * When a window stays held, reported_by stays the mark's, so the mark lives on.
 * `incoming` holds only the fields the reading gives; others are untouched.
 */
export function guardReading<T extends ReadingRow & { updated_at?: string | null }>(
  current: (ReadingRow & { updated_at?: string | null }) | null | undefined,
  incoming: T,
  now: number
): T {
  const held = activeMarks(current, now);
  const kind = markKind(current);
  if (!kind || !Object.keys(held).length) return incoming;
  const out: Record<string, unknown> = { ...incoming };
  const readAt = incoming.updated_at ? ms(incoming.updated_at) : now;
  const markedAt = ms(current?.updated_at);
  let stillHeld = false;
  for (const w of WINDOWS) {
    const until = held[w];
    if (until == null) continue;
    const newUtil = incoming[`${w}_util`];
    const newReset = ms(incoming[`${w}_resets_at`]);
    // An estimated mark's end is a guess, not the window's real end, so a
    // later reset time on a reading proves nothing against it.
    const renewed = kind === 'known' && newUtil != null && newReset > until + RENEWAL_MARGIN_MS;
    const roomAfterMark =
      kind === 'estimated' &&
      newUtil != null &&
      Number(newUtil) < LIMIT_CLEAR_BELOW &&
      !(readAt <= markedAt);
    if (renewed || roomAfterMark) continue;
    out[`${w}_util`] = 1;
    out[`${w}_resets_at`] = new Date(until).toISOString();
    stillHeld = true;
  }
  if (stillHeld) out.reported_by = current?.reported_by ?? null;
  return out as T;
}

/**
 * For a limit with no reset time given: the reset the stored reading already
 * holds, so a real reset time is never overwritten by a 30-minute guess. Pure.
 * 1. a window the reading shows at 90% or more with a reset still ahead (the
 *    one that ends FIRST when both do): Claude refused the account, so that
 *    window is the one that ran out;
 * 2. else the 5-hour window's reset, when still ahead (the window a guess
 *    would be written to; the weekly one is never taken on a guess: it could
 *    bench a lightly used account for days). The reading says that window
 *    has room, so this mark is ESTIMATED: it keeps the real reset time, but a
 *    later reading under LIMIT_CLEAR_BELOW frees it, so an account with room
 *    is not benched for up to 5 hours (buildwise, review of #117, point 4);
 * 3. else nothing: the caller holds 30 minutes.
 */
export function resetFromReading(row: ReadingRow | null | undefined, now: number): LimitReport {
  const pick = WINDOWS.map((w) => ({ w, util: row?.[`${w}_util`], reset: ms(row?.[`${w}_resets_at`]) }))
    .filter((c) => c.util != null && Number(c.util) >= 0.9 && c.reset > now)
    .sort((a, b) => a.reset - b.reset)[0];
  if (pick) return { resetsAt: pick.reset, window: pick.w };
  const five = ms(row?.five_hour_resets_at);
  return five > now ? { resetsAt: five, window: 'five_hour', estimated: true } : { resetsAt: null };
}

/**
 * Claude's own words for a PLAN limit (not "overloaded" or a bare 429). The
 * same wording the lanes match (windows/jicate-ai-engine/claude-acct.mjs,
 * PLAN_LIMIT_RE). "Context limit reached" or "maximum turns limit reached" is
 * about one long run, never the account, so a bare "limit reached" is not here.
 */
const PLAN_LIMIT_RE =
  /usage limit|(?:hit|reached) your (?![a-z0-9 -]{0,20}\b(?:context|turns?|tokens?)\b)[a-z0-9 -]{0,20}limit|(?:weekly|session|5-hour) limit(?: reached|\W{0,3}resets)|limit reached\|\d{10}\b/i;

/** True only for Claude's plan-limit wording; false for "overloaded", a bare 429 or "too many requests". */
export function isPlanLimit(error: string | null | undefined): boolean {
  return PLAN_LIMIT_RE.test(error ?? '');
}

type RunLimits = {
  five_hour?: number | null;
  seven_day?: number | null;
  five_hour_resets_at?: number | null;
  seven_day_resets_at?: number | null;
} | null | undefined;

/**
 * What a job that came back `rate_limited: true` says about the limit. Pure.
 * A long hold needs evidence: Claude's plan-limit wording in the error AND a
 * reading on the run that puts the window at 90% or more. When the wording
 * names the weekly or the 5-hour window, that window; otherwise the window of
 * those that ends FIRST (when unsure, the shorter hold). Anything else: no
 * reset (an estimated 30-minute hold).
 */
export function limitFromRun(error: string | null | undefined, limits: RunLimits, now: number): LimitReport {
  const text = error ?? '';
  if (!PLAN_LIMIT_RE.test(text) || !limits) return { resetsAt: null };
  const named: LimitWindow | null = /weekly/i.test(text) ? 'seven_day' : /5-hour|session/i.test(text) ? 'five_hour' : null;
  const candidates = WINDOWS.filter((w) => (named ? w === named : true))
    .map((w) => ({ w, util: limits[w], reset: limits[`${w}_resets_at`] }))
    .filter((c) => c.util != null && Number(c.util) >= 0.9 && c.reset != null && c.reset * 1000 > now)
    .sort((a, b) => (a.reset as number) - (b.reset as number));
  const pick = candidates[0];
  return pick ? { resetsAt: (pick.reset as number) * 1000, window: pick.w } : { resetsAt: null };
}
