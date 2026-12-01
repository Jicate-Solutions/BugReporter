/**
 * Who is using each Claude account, for the accounts card on AI Routines.
 *
 * Why (Director, 1 Dec 2026): the card could not say how many computers are on
 * an account, or what it is being used for. It said "Box 1 and Box 2 (4
 * workers)" as if the workers were shared, when all four run on Box 2.
 *
 * Three different answers, never mixed:
 *   - now: the boxes and workers (lib/ai-engine/accounts-card.ts) and the Mac,
 *     as it said at its latest push;
 *   - the last 24 hours: the computers that took the account's key;
 *   - used for: the apps and tasks whose runs the ledger has on the account.
 *
 * None of them names a person: nothing the Tower stores says who sat there,
 * and a sign-in on another laptop, phone or browser leaves no trace here.
 *
 * A read that failed is its own state and is always said ("could not read"),
 * never shown as nobody using the account.
 *
 * The text functions are pure. The read* functions never throw.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { ago } from '@/lib/ai-engine/admin';
import { PROBE_JOB_TYPE } from '@/lib/ai-engine/accounts';
import { boxName, type BoxLine } from '@/lib/ai-engine/accounts-card';
import { istDateTime } from '@/lib/ai-engine/india-time';
import { MAC_SIGNIN_TABLE, tableMissing } from '@/lib/ai-engine/mac-usage';
import { isUsageRunner } from '@/lib/ai-engine/runner-auth';

/** The Mac pushes every 30 minutes. An older push says nothing about now. */
export const MAC_FRESH_MS = 45 * 60_000;
const CLOCK_SLACK_MS = 2 * 60_000;
export const DAY_MS = 24 * 60 * 60_000;
/** Most computers looked for per account. More than this is shown as "at least". */
export const MAX_HOSTS = 8;
/** The most ledger rows read per account (the database hands out no more than 1000 at once). */
export const MAX_RUNS = 1000;
/** Kinds of job named per account; the rest are counted. */
const TOP_KINDS = 3;

const at = (iso: string) => istDateTime(Date.parse(iso));
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const UNSEEN_NOTE =
  'People signed in on other laptops, phones or browsers cannot be seen from here.';
export const COVERAGE_NOTE =
  'An automatic key check also counts as taking a key. "Used for" has the jobs of the JICATE workers only: MyJKKN\'s own helpers do not report theirs here.';

// ── the Mac ────────────────────────────────────────────────────────────────

export type MacRead =
  | { kind: 'ok'; row: { label: string | null; seen_at: string } | null }
  /** The table is not there yet (20261201_mac_signin.sql not applied). */
  | { kind: 'missing' }
  | { kind: 'failed' };

export type MacState =
  | { kind: 'on'; label: string | null; at: string }
  | { kind: 'stale'; label: string | null; at: string }
  /** A push after the last sign-in report brought readings but no sign-in. */
  | { kind: 'unsaid' }
  | { kind: 'never' }
  | { kind: 'missing' }
  | { kind: 'failed' };

/** The time of the newest usage reading the Mac handed in, from the account rows the page already has. */
export function latestMacReading(accounts: { reported_by: string | null; updated_at: string | null }[]): string | null {
  return accounts
    .filter((a) => a.updated_at && a.reported_by && isUsageRunner(a.reported_by))
    .map((a) => a.updated_at as string)
    .reduce<string | null>((best, t) => (best === null || Date.parse(t) > Date.parse(best) ? t : best), null);
}

/**
 * What the Mac's latest push says now. `lastReading` = latestMacReading(): a
 * reading is always taken before the push that carries it, so one taken after
 * the last sign-in report came with a later push that named no account.
 */
export function macState(read: MacRead, lastReading: string | null, now: number): MacState {
  if (read.kind !== 'ok') return { kind: read.kind };
  if (!read.row) return { kind: 'never' };
  const { label, seen_at } = read.row;
  const seen = Date.parse(seen_at);
  if (now - seen > MAC_FRESH_MS) return { kind: 'stale', label, at: seen_at };
  if (lastReading && Date.parse(lastReading) > seen + CLOCK_SLACK_MS) return { kind: 'unsaid' };
  return { kind: 'on', label, at: seen_at };
}

/** The Mac in one line for the whole card, or null when an account's own line already says it. */
export function macLine(mac: MacState): string | null {
  switch (mac.kind) {
    case 'on':
      return mac.label === null
        ? `The Mac: signed in to an account that is not on this list (push of ${at(mac.at)}).`
        : null;
    case 'stale':
      return `The Mac: not known now. Its latest push that named its account was ${at(mac.at)}.`;
    case 'unsaid':
      return 'The Mac: not known now. Its latest push did not say which account it is signed in to.';
    case 'never':
      return 'The Mac: not known. It has not said which account it is signed in to yet.';
    case 'missing':
      return 'The Mac is not counted yet: which account it is signed in to is not stored here.';
    case 'failed':
      return 'The Mac: could not read which account it is signed in to.';
  }
}

// ── now ────────────────────────────────────────────────────────────────────

const jicateWorkers = (n: number) => count(n, 'JICATE worker');

/**
 * The computers on one account right now: how many, and which. A box counts by
 * its helper's own report; a box not on the account counts when a live worker
 * of it is. Whatever is not known is named, never counted as "no".
 */
export function usersNow(
  label: string,
  lines: BoxLine[],
  mac: MacState,
  now: number,
  failed: { boxes?: boolean; workers?: boolean } = {},
  seenAt: Map<string, string | null> = new Map()
): { count: number; text: string } {
  const on: string[] = [];
  const unknown: string[] = [];
  const unread: string[] = [];

  if (failed.boxes) unread.push('the boxes');
  else if (failed.workers) unread.push('the JICATE workers');
  // Without the boxes table a worker's account cannot be told either (the box's choice comes first).
  for (const b of failed.boxes ? [] : lines) {
    const names = b.aliveWorkersOn[label] ?? [];
    if (b.helper === 'alive' && b.on === label) {
      const workers = names.length
        ? jicateWorkers(names.length)
        : b.workers.length
          ? 'no JICATE worker on this account'
          : 'no JICATE workers';
      on.push(failed.workers ? b.name : `${b.name} (${workers})`);
    } else if (names.length) {
      // "only": the box itself is known to be on another account.
      const only = b.helper === 'alive' && b.on !== undefined ? 'only ' : '';
      on.push(`${b.name} (${only}${jicateWorkers(names.length)}: ${names.join(', ')})`);
    } else if (b.helper === 'silent' && b.on === label) {
      const seen = seenAt.get(b.host) ?? null;
      const quiet = seen ? ` for ${ago(seen, now).replace(/ ago$/, '')}` : '';
      unknown.push(`${b.name} (last on this account, silent${quiet})`);
    } else if (b.helper === 'alive' && b.on === undefined) {
      unknown.push(`${b.name} (has not said which account it is on)`);
    }
    if (b.aliveWorkersUnknown.length) {
      unknown.push(`${jicateWorkers(b.aliveWorkersUnknown.length)} on ${b.name} (the account is picked at each job)`);
    }
  }

  if (mac.kind === 'on' && mac.label === label) on.push(`the Mac (push of ${at(mac.at)})`);
  if (mac.kind === 'stale' && mac.label === label) unknown.push(`the Mac (last push ${at(mac.at)} was on this account)`);
  if (mac.kind === 'failed') unread.push('the Mac');

  const parts: string[] = [];
  if (on.length) parts.push(`${count(on.length, 'computer')} now: ${on.join(', ')}.`);
  else if (!unknown.length && !unread.length) parts.push('No computer seen on it now.');
  if (unknown.length) parts.push(`Not known now: ${unknown.join(', ')}.`);
  if (unread.length) parts.push(`Could not read ${unread.join(' and ')} just now.`);
  return { count: on.length, text: parts.join(' ') };
}

// ── the last 24 hours: who took the key ────────────────────────────────────

export type KeyTakers =
  | {
      kind: 'ok';
      /** Each computer once, with the last time it took the key. */
      hosts: { host: string; at: string }[];
      /** The last time a computer that gave no name took it. */
      nameless: string | null;
      /** True when there may be more computers than were looked for. */
      more: boolean;
    }
  | { kind: 'failed' };

export function keyTakersText(t: KeyTakers | undefined): string {
  if (!t || t.kind === 'failed') return 'Last 24 hours: could not read which computers took its key.';
  if (!t.hosts.length && !t.nameless) return 'Last 24 hours: no computer took its key.';
  const named = t.hosts.map((h) => `${boxName(h.host)} (last ${at(h.at)})`);
  // A nameless one may be one of the named computers, so it is never added to the count.
  const nameless = t.nameless ? `a computer that gave no name took it (last ${at(t.nameless)})` : null;
  if (!named.length) return `Last 24 hours: ${nameless}.`;
  return (
    `Last 24 hours: ${t.more ? 'at least ' : ''}${count(t.hosts.length, 'computer')} took its key: ${named.join(', ')}` +
    `${nameless ? `; also ${nameless}` : ''}.`
  );
}

/**
 * The computers that took each account's key in the last 24 hours (given only,
 * a refused request is no use of the account).
 *
 * Box 1's helpers ask for a key at every run, so a day can hold far more rows
 * than one read returns, and a plain read would drop a whole computer without
 * a word. So this asks for the newest row, then the newest row of any OTHER
 * computer, and so on: one row per question, and nothing can be hidden.
 */
export async function readKeyTakers(
  admin: SupabaseClient,
  labels: string[],
  now: number
): Promise<Map<string, KeyTakers>> {
  const since = new Date(now - DAY_MS).toISOString();
  const newest = (label: string) =>
    admin
      .from('ai_account_key_fetches')
      .select('host, fetched_at')
      .eq('label', label)
      .eq('granted', true)
      .gte('fetched_at', since);

  const one = async (label: string): Promise<KeyTakers> => {
    const nameless = async () => {
      const { data, error } = await newest(label).is('host', null).order('fetched_at', { ascending: false }).limit(1);
      if (error) throw error;
      return (data as { fetched_at: string }[] | null)?.[0]?.fetched_at ?? null;
    };
    const named = async () => {
      const found: { host: string; at: string }[] = [];
      for (;;) {
        let q = newest(label).not('host', 'is', null);
        for (const f of found) q = q.neq('host', f.host);
        const { data, error } = await q.order('fetched_at', { ascending: false }).limit(1);
        if (error) throw error;
        const row = (data as { host: string; fetched_at: string }[] | null)?.[0];
        if (!row) return { found, more: false };
        if (found.length === MAX_HOSTS) return { found, more: true };
        found.push({ host: row.host, at: row.fetched_at });
      }
    };
    const [noName, { found, more }] = await Promise.all([nameless(), named()]);
    // One computer can appear in two spellings; the newest comes first and is kept.
    const hosts = found.filter((f, i) => found.findIndex((g) => g.host.toLowerCase() === f.host.toLowerCase()) === i);
    return { kind: 'ok', hosts, nameless: noName, more };
  };

  return eachLabel(labels, one, 'key log');
}

// ── used for ───────────────────────────────────────────────────────────────

export type UsedFor =
  | {
      kind: 'ok';
      rows: { app_slug: string | null; job_type: string }[];
      /** How many runs there are in all; more than `rows` when the read was cut. */
      total: number;
    }
  | { kind: 'failed' };

export function usedForText(u: UsedFor | undefined): string {
  if (!u || u.kind === 'failed') return 'Used for: could not read.';
  const checks = u.rows.filter((r) => r.job_type === PROBE_JOB_TYPE).length;
  const kinds = new Map<string, number>();
  for (const r of u.rows) {
    if (r.job_type === PROBE_JOB_TYPE) continue;
    const name = `${r.app_slug ?? 'app not stated'} · ${r.job_type}`;
    kinds.set(name, (kinds.get(name) ?? 0) + 1);
  }
  const ranked = [...kinds].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const checked = checks ? ` Also ${count(checks, 'automatic key check')}.` : '';
  const cut = u.total > u.rows.length ? ` (counted in the newest ${u.rows.length} of ${u.total} runs)` : '';
  if (!ranked.length) {
    // Cut and nothing but checks in what was read: the rest is not known, so "none" may not be said.
    return cut
      ? `Used for, last 24 hours: only automatic key checks${cut}.`
      : `Used for, last 24 hours: no JICATE job.${checked}`;
  }
  const top = ranked.slice(0, TOP_KINDS).map(([name, n]) => `${name} (${count(n, 'run')})`);
  const rest = ranked.slice(TOP_KINDS);
  if (rest.length) {
    const restRuns = rest.reduce((sum, [, n]) => sum + n, 0);
    top.push(`${count(rest.length, 'other kind')} of job (${count(restRuns, 'run')})`);
  }
  return `Used for, last 24 hours: ${top.join(', ')}${cut}.${checked}`;
}

/** The runs the ledger has on each account in the last 24 hours, good and failed, without test runs. */
export async function readUsedFor(
  admin: SupabaseClient,
  labels: string[],
  now: number
): Promise<Map<string, UsedFor>> {
  const since = new Date(now - DAY_MS).toISOString();
  const one = async (label: string): Promise<UsedFor> => {
    const { data, error, count: total } = await admin
      .from('ai_usage')
      .select('app_slug, job_type', { count: 'exact' })
      .eq('account', label)
      .eq('is_test', false)
      .gte('invoked_at', since)
      .order('invoked_at', { ascending: false })
      .limit(MAX_RUNS);
    if (error) throw error;
    const rows = (data ?? []) as { app_slug: string | null; job_type: string }[];
    return { kind: 'ok', rows, total: total ?? rows.length };
  };
  return eachLabel(labels, one, 'ledger');
}

/** The Mac's latest sign-in report. */
export async function readMacSignIn(admin: SupabaseClient): Promise<MacRead> {
  try {
    const { data, error } = await admin
      .from(MAC_SIGNIN_TABLE)
      .select('label, seen_at')
      .order('seen_at', { ascending: false })
      .limit(1);
    if (error) {
      if (tableMissing(error.code)) return { kind: 'missing' };
      throw error;
    }
    return { kind: 'ok', row: (data as { label: string | null; seen_at: string }[] | null)?.[0] ?? null };
  } catch (e) {
    console.error('[ai-engine/account-users] Mac sign-in not read:', (e as Error)?.message);
    return { kind: 'failed' };
  }
}

/** One read per account, side by side. One that fails says so for that account only. */
async function eachLabel<T>(
  labels: string[],
  read: (label: string) => Promise<T | { kind: 'failed' }>,
  what: string
): Promise<Map<string, T | { kind: 'failed' }>> {
  const out = new Map<string, T | { kind: 'failed' }>();
  await Promise.all(
    labels.map(async (label) => {
      try {
        out.set(label, await read(label));
      } catch (e) {
        console.error(`[ai-engine/account-users] ${what} not read for`, label, '-', (e as Error)?.message);
        out.set(label, { kind: 'failed' });
      }
    })
  );
  return out;
}
