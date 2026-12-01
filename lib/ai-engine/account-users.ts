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
 * Whatever is not known is said to be not known, and a read that failed or was
 * cut short is said too: neither ever shows as nobody using the account.
 *
 * Cost: three reads for the whole card, one per table, whatever the number of
 * accounts, kept for a minute (readAccountUsers), so the page re-reading itself
 * every 10 seconds does not repeat them.
 *
 * The text functions are pure. The read* functions never throw.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { ago } from '@/lib/ai-engine/admin';
import { PROBE_JOB_TYPE } from '@/lib/ai-engine/accounts';
import { boxName, OWN, UNKNOWN_HOST, type BoxLine } from '@/lib/ai-engine/accounts-card';
import { istDateTime } from '@/lib/ai-engine/india-time';
import { MAC_SIGNIN_TABLE, tableMissing } from '@/lib/ai-engine/mac-usage';

/** The Mac pushes every 30 minutes. An older push says nothing about now. */
export const MAC_FRESH_MS = 45 * 60_000;
const CLOCK_SLACK_MS = 2 * 60_000;
export const DAY_MS = 24 * 60 * 60_000;
/** The most rows one read brings (the database hands out no more than 1000 at once). */
export const MAX_ROWS = 1000;
/** Kinds of job named per account; the rest are counted. */
const TOP_KINDS = 3;
/** How long one round of reads is kept. */
export const KEEP_MS = 60_000;
/** The longest one read is waited for; after that it counts as failed. */
export const READ_TIMEOUT_MS = 5_000;
/**
 * A worker quiet for less than this may be in a job: one try takes up to 10
 * minutes, a full account adds another try, and after that it may pause for up
 * to 30 minutes (jicate-ai-drain.mjs). Quiet for longer is still "not known",
 * only without that guess.
 */
const MAY_BE_IN_JOB_MS = 60 * 60_000;

const at = (iso: string) => istDateTime(Date.parse(iso));
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const UNSEEN_NOTE =
  'People signed in on other laptops, phones or browsers cannot be seen from here.';
export const COVERAGE_NOTE =
  '"Now" covers each box\'s own setting, the JICATE workers and the Mac. It does not cover MyJKKN\'s own helpers, which ask for an account at each run: those show only under "took its key", where an automatic key check counts too. "Used for" has the jobs of the JICATE workers only, without key checks. A JICATE worker set to an account that is full can be running on another one for 30 minutes at a time, or for up to 6 hours when the account\'s key failed.';

// ── the Mac ────────────────────────────────────────────────────────────────

export type SignInRow = { runner: string; label: string | null; seen_at: string };

export type MacRead =
  | { kind: 'ok'; rows: SignInRow[] }
  /** The table is not there yet (20261201_mac_signin.sql not applied). */
  | { kind: 'missing' }
  | { kind: 'failed' };

/** One Mac's feed. 'unsaid' = a later push brought readings but named no account. A label of null = an account not in this list. */
export type MacFeed = { name: string; kind: 'on' | 'stale' | 'unsaid'; label: string | null; at: string };
export type MacView = { kind: 'ok'; feeds: MacFeed[] } | { kind: 'missing' } | { kind: 'failed' };

export type ReportedReading = { reported_by: string | null; updated_at: string | null };

/** The time of the newest usage reading this one feed handed in, from the account rows the page already has. */
export function latestReadingOf(runner: string, accounts: ReportedReading[]): string | null {
  return accounts
    .filter((a) => a.updated_at && a.reported_by === runner)
    .map((a) => a.updated_at as string)
    .reduce<string | null>((best, t) => (best === null || Date.parse(t) > Date.parse(best) ? t : best), null);
}

/** "macusage-mac" is the Director's Mac; any other feed is named by the rest of its name. */
function macName(runner: string): string {
  const rest = runner.replace(/^macusage-/, '');
  return rest === 'mac' ? 'the Mac' : `the Mac "${rest}"`;
}

/**
 * What each Mac's latest push says now. `accounts` = the account rows as they
 * were when the sign-ins were read: a reading is always taken before the push
 * that carries it, so one taken after a feed's last sign-in report came with a
 * later push of that feed that named no account. `labels` = the accounts on the card.
 */
export function macView(read: MacRead, accounts: ReportedReading[], labels: string[], now: number): MacView {
  if (read.kind !== 'ok') return read;
  const feeds = read.rows.map((r): MacFeed => {
    const seen = Date.parse(r.seen_at);
    const reading = latestReadingOf(r.runner, accounts);
    const kind =
      now - seen > MAC_FRESH_MS
        ? 'stale'
        : reading && Date.parse(reading) > seen + CLOCK_SLACK_MS
          ? 'unsaid'
          : 'on';
    return {
      name: macName(r.runner),
      kind,
      label: r.label !== null && labels.includes(r.label) ? r.label : null,
      at: r.seen_at
    };
  });
  return { kind: 'ok', feeds };
}

const upper = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The Macs for the whole card: what no account's own line already says. */
export function macLines(mac: MacView): string[] {
  if (mac.kind === 'missing') return ['The Mac is not counted yet: which account it is signed in to is not stored here.'];
  if (mac.kind === 'failed') return ['The Mac: could not read which account it is signed in to.'];
  if (!mac.feeds.length) return ['The Mac: not known. It has not said which account it is signed in to yet.'];
  return mac.feeds.flatMap((f) => {
    const name = upper(f.name);
    if (f.kind === 'stale') return [`${name}: not known now. Its latest push that named its account was ${at(f.at)}.`];
    if (f.kind === 'unsaid') return [`${name}: not known now. Its latest push did not say which account it is signed in to.`];
    return f.label === null ? [`${name}: signed in to an account that is not on this list (push of ${at(f.at)}).`] : [];
  });
}

// ── now ────────────────────────────────────────────────────────────────────

const jicateWorkers = (n: number) => count(n, 'JICATE worker');
const accountWords = (label: string) => (label === OWN ? 'the own Windows sign-in' : label);

const span = (iso: string, now: number) => ago(iso, now).replace(/ ago$/, '');

/** The quiet workers of a box in at most two groups: those that may be in a job, and those quiet too long for that. */
function quietGroups(b: BoxLine, now: number): { n: number; words: string }[] {
  const quietFor = (w: { seenAt: string }) => now - Date.parse(w.seenAt);
  const sorted = [...b.quietWorkers].sort((x, y) => quietFor(x) - quietFor(y));
  const may = sorted.filter((w) => quietFor(w) < MAY_BE_IN_JOB_MS);
  const long = sorted.filter((w) => quietFor(w) >= MAY_BE_IN_JOB_MS);
  return [may, long]
    .filter((g) => g.length)
    .map((g) => {
      const [first, last] = [span(g[0].seenAt, now), span(g[g.length - 1].seenAt, now)];
      const time = first === last ? first : `${first} to ${last}`;
      return { n: g.length, words: `not heard from for ${time}${g === may ? ', may be in a job' : ''}` };
    });
}

/** The workers of a box that is on this account. `names` = the live ones set to it. */
function workersOfBox(b: BoxLine, names: string[], now: number): string {
  if (!b.workers.length) return 'no JICATE workers';
  const parts: string[] = [];
  const elsewhere = Object.keys(b.aliveWorkersOn).map(accountWords);
  if (names.length) parts.push(jicateWorkers(names.length));
  // A worker changes account between jobs, so a job still running may be on this account.
  else if (elsewhere.length) parts.push(`JICATE workers set to ${elsewhere.join(' and ')} from their next job`);
  else if (b.aliveWorkersUnknown.length) parts.push('account of its JICATE workers not known');
  for (const g of quietGroups(b, now)) parts.push(`${parts.length ? `${g.n} more` : jicateWorkers(g.n)} ${g.words}`);
  return parts.join('; ');
}

/**
 * A box the Tower has told to change account, and that has not reported the
 * change: it may be on either one. With an own Windows sign-in on either side
 * it may be on any account at all.
 */
function movingFor(b: BoxLine, label: string): boolean {
  if (b.helper === 'none' || b.on === undefined || b.target === undefined || b.target === b.on) return false;
  return [b.on, b.target].some((l) => l === label || l === OWN);
}

function movingText(b: BoxLine, now: number): string {
  const was =
    b.helper === 'silent' && b.seenAt
      ? `silent for ${span(b.seenAt, now)}, last on ${accountWords(b.on as string)}`
      : `on ${accountWords(b.on as string)} at its last report`;
  const workers = b.workers.length ? '; its JICATE workers change at their next job' : '';
  return `${b.name} (${was}, switching to ${accountWords(b.target as string)}${workers})`;
}

/** Why a box not counted on an account may still be on it, or null when it is known to be on another one. */
function notKnown(b: BoxLine, now: number): string | null {
  if (b.helper === 'none') return `${b.name} (its box helper has never reported)`;
  if (b.helper === 'silent') {
    // Silent: it may have switched since, so this holds for every account, also the one it was last on.
    const quiet = b.seenAt ? ` for ${span(b.seenAt, now)}` : '';
    const last = b.on === undefined ? '' : `, last on ${accountWords(b.on)}`;
    return `${b.name} (silent${quiet}${last})`;
  }
  if (b.on === undefined) return `${b.name} (has not said which account it is on)`;
  if (b.on === OWN) return `${b.name} (on its own Windows sign-in, which can be any account)`;
  return null;
}

/**
 * The computers on one account right now: how many, and which. A box counts by
 * its helper's own report, unless the Tower has told it to change account since
 * (then it is not known); a box not on the account counts when a live worker
 * of it is set to the account. A quiet worker counts nowhere: it may be in a job. A worker whose computer is not known is named,
 * never counted as a computer.
 */
export function usersNow(
  label: string,
  lines: BoxLine[],
  mac: MacView,
  now: number,
  failed: { boxes?: boolean; workers?: boolean; pick?: boolean } = {}
): { count: number; text: string } {
  const on: string[] = [];
  const unknown: string[] = [];
  const unread: string[] = [];

  if (failed.boxes) unread.push('the boxes');
  if (failed.workers) unread.push('the JICATE workers');
  // Without the boxes table a worker's account cannot be told either (the box's choice comes first).
  for (const b of failed.boxes ? [] : lines) {
    const names = b.aliveWorkersOn[label] ?? [];
    const where = b.host === UNKNOWN_HOST ? 'on a computer that gave no name' : `on ${b.name}`;
    const moving = movingFor(b, label);
    const whole = b.helper === 'alive' && b.on === label && !moving;
    if (b.host === UNKNOWN_HOST) {
      if (names.length) unknown.push(`${jicateWorkers(names.length)} ${where} (${names.join(', ')})`);
    } else if (moving) {
      unknown.push(movingText(b, now));
    } else if (whole) {
      on.push(failed.workers ? b.name : `${b.name} (${workersOfBox(b, names, now)})`);
    } else if (names.length) {
      const elsewhere = notKnown(b, now) === null ? `; the box itself is on ${b.on}` : '';
      on.push(`${b.name} (${jicateWorkers(names.length)} set to it: ${names.join(', ')}${elsewhere})`);
    } else {
      const why = notKnown(b, now);
      if (why) unknown.push(why);
    }
    if (b.aliveWorkersUnknown.length) {
      const why = failed.pick ? 'could not read what "auto" gives' : 'the account is picked at each job';
      unknown.push(`${jicateWorkers(b.aliveWorkersUnknown.length)} ${where} (${why})`);
    }
    // Workers on the own Windows sign-in of a box that is itself on a named account (or of no known box).
    const own = b.aliveWorkersOn[OWN] ?? [];
    if (own.length && !moving && (b.host === UNKNOWN_HOST || notKnown(b, now) === null)) {
      unknown.push(`${jicateWorkers(own.length)} ${where} (on the own Windows sign-in, which can be any account)`);
    }
    // Said with the box itself when the box is on this account.
    for (const g of whole ? [] : quietGroups(b, now)) unknown.push(`${jicateWorkers(g.n)} ${where} (${g.words})`);
  }

  const feeds = mac.kind === 'ok' ? mac.feeds : [];
  for (const f of feeds.filter((x) => x.label === label)) {
    if (f.kind === 'on') on.push(`${f.name} (push of ${at(f.at)})`);
    if (f.kind === 'stale') unknown.push(`${f.name} (last push ${at(f.at)} was on this account)`);
    if (f.kind === 'unsaid') unknown.push(`${f.name} (on this account ${at(f.at)}, a later push did not say)`);
  }
  if (mac.kind === 'failed') unread.push('the Mac');

  const parts: string[] = [];
  if (on.length) parts.push(`${count(on.length, 'computer')} now: ${on.join(', ')}.`);
  else if (!unknown.length && !unread.length) {
    const macKnown = feeds.length > 0 && feeds.every((f) => f.kind === 'on');
    parts.push(macKnown ? 'No box, JICATE worker or Mac seen on it now.' : 'No box or JICATE worker seen on it now. The Mac: not known.');
  }
  if (unknown.length) parts.push(`Not known now: ${unknown.join(', ')}.`);
  if (unread.length) parts.push(`Could not read ${unread.join(' and ')} just now.`);
  return { count: on.length, text: parts.join(' ') };
}

// ── the last 24 hours: who took the key ────────────────────────────────────

export type KeyTakers =
  | {
      kind: 'ok';
      /** Each computer once, newest first, with the last time it took the key. */
      hosts: { host: string; at: string }[];
      /** The last time a computer that gave no name took it. */
      nameless: string | null;
      /** Set when the read was cut: it goes back to this time only. */
      cutAt: string | null;
    }
  | { kind: 'failed' };

export function keyTakersText(t: KeyTakers | undefined): string {
  if (!t || t.kind === 'failed') return 'Last 24 hours: could not read which computers took its key.';
  const window = t.cutAt ? `Since ${at(t.cutAt)} (could not count all 24 hours)` : 'Last 24 hours';
  if (!t.hosts.length && !t.nameless) return `${window}: no computer took its key.`;
  const named = t.hosts.map((h) => `${boxName(h.host)} (last ${at(h.at)})`);
  // A nameless one may be one of the named computers, so it is never added to the count.
  const nameless = t.nameless ? `a computer that gave no name took it (last ${at(t.nameless)})` : null;
  if (!named.length) return `${window}: ${nameless}.`;
  return (
    `${window}: ${count(t.hosts.length, 'computer')} took its key: ${named.join(', ')}` +
    `${nameless ? `; also ${nameless}` : ''}.`
  );
}

/** Where a read of the newest rows stopped, when there were more than it brought. null = it has them all. */
function cutOff(times: string[], total: number | null): string | null {
  // No total given: a full read cannot be told from a cut one, so it counts as cut.
  const cut = total === null ? times.length >= MAX_ROWS : total > times.length;
  return cut ? (times[times.length - 1] ?? '') : null;
}

/**
 * The computers that took each account's key in the last 24 hours (given only,
 * a refused request is no use of the account). One read for all accounts,
 * newest first. Box 1's helpers ask at every run, so a day can hold more rows
 * than one read brings: the answer then says how far back it goes.
 */
export async function readKeyTakers(admin: SupabaseClient, labels: string[], now: number): Promise<Map<string, KeyTakers>> {
  try {
    const { data, error, count: total } = await admin
      .from('ai_account_key_fetches')
      .select('label, host, fetched_at', { count: 'exact' })
      .in('label', labels)
      .eq('granted', true)
      .gte('fetched_at', new Date(now - DAY_MS).toISOString())
      .order('fetched_at', { ascending: false })
      .limit(MAX_ROWS);
    if (error) throw error;
    const rows = (data ?? []) as { label: string; host: string | null; fetched_at: string }[];
    const cutAt = cutOff(rows.map((r) => r.fetched_at), total);
    if (cutAt === '') throw new Error('nothing came back though there are rows');
    return new Map(
      labels.map((label) => {
        const mine = rows.filter((r) => r.label === label);
        const hosts = new Map<string, { host: string; at: string }>();
        for (const r of mine) {
          // Newest first, so the first one seen of a computer is its last time. Capital letters do not matter.
          const key = r.host?.toLowerCase();
          if (key !== undefined && !hosts.has(key)) hosts.set(key, { host: r.host as string, at: r.fetched_at });
        }
        const nameless = mine.find((r) => r.host == null)?.fetched_at ?? null;
        return [label, { kind: 'ok', hosts: [...hosts.values()], nameless, cutAt }];
      })
    );
  } catch (e) {
    console.error('[ai-engine/account-users] key log not read:', (e as Error)?.message);
    return new Map(labels.map((label) => [label, { kind: 'failed' }]));
  }
}

// ── used for ───────────────────────────────────────────────────────────────

export type UsedFor =
  | { kind: 'ok'; rows: { app_slug: string | null; job_type: string }[]; cutAt: string | null }
  | { kind: 'failed' };

export function usedForText(u: UsedFor | undefined): string {
  if (!u || u.kind === 'failed') return 'Used for: could not read.';
  const window = u.cutAt ? `since ${at(u.cutAt)} (could not count all 24 hours)` : 'last 24 hours';
  const kinds = new Map<string, number>();
  for (const r of u.rows) {
    const name = `${r.app_slug ?? 'app not stated'} · ${r.job_type}`;
    kinds.set(name, (kinds.get(name) ?? 0) + 1);
  }
  const ranked = [...kinds].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (!ranked.length) return `Used for, ${window}: no JICATE job.`;
  const top = ranked.slice(0, TOP_KINDS).map(([name, n]) => `${name} (${count(n, 'run')})`);
  const rest = ranked.slice(TOP_KINDS);
  if (rest.length) {
    const restRuns = rest.reduce((sum, [, n]) => sum + n, 0);
    top.push(`${count(rest.length, 'other kind')} of job (${count(restRuns, 'run')})`);
  }
  return `Used for, ${window}: ${top.join(', ')}.`;
}

/**
 * The runs the ledger has on each account in the last 24 hours, good and
 * failed, without test runs and automatic key checks. One read for all accounts.
 */
export async function readUsedFor(admin: SupabaseClient, labels: string[], now: number): Promise<Map<string, UsedFor>> {
  try {
    const { data, error, count: total } = await admin
      .from('ai_usage')
      .select('account, app_slug, job_type, invoked_at', { count: 'exact' })
      .in('account', labels)
      .eq('is_test', false)
      .neq('job_type', PROBE_JOB_TYPE)
      .gte('invoked_at', new Date(now - DAY_MS).toISOString())
      .order('invoked_at', { ascending: false })
      .limit(MAX_ROWS);
    if (error) throw error;
    const rows = (data ?? []) as { account: string; app_slug: string | null; job_type: string; invoked_at: string }[];
    const cutAt = cutOff(rows.map((r) => r.invoked_at), total);
    if (cutAt === '') throw new Error('nothing came back though there are rows');
    return new Map(labels.map((label) => [label, { kind: 'ok', rows: rows.filter((r) => r.account === label), cutAt }]));
  } catch (e) {
    console.error('[ai-engine/account-users] ledger not read:', (e as Error)?.message);
    return new Map(labels.map((label) => [label, { kind: 'failed' }]));
  }
}

/** Every Mac feed's latest sign-in report (one row per feed), newest first. */
export async function readMacSignIn(admin: SupabaseClient): Promise<MacRead> {
  try {
    const { data, error } = await admin
      .from(MAC_SIGNIN_TABLE)
      .select('runner, label, seen_at')
      .order('seen_at', { ascending: false })
      .limit(20);
    if (error) {
      if (tableMissing(error.code)) return { kind: 'missing' };
      throw error;
    }
    return { kind: 'ok', rows: (data ?? []) as SignInRow[] };
  } catch (e) {
    console.error('[ai-engine/account-users] Mac sign-in not read:', (e as Error)?.message);
    return { kind: 'failed' };
  }
}

// ── one round of reads, kept for a minute ──────────────────────────────────

export type AccountUsersRead = {
  mac: MacRead;
  /** The account rows as they were in the same round: macView compares the two. */
  accounts: ReportedReading[];
  keyTakers: Map<string, KeyTakers>;
  usedFor: Map<string, UsedFor>;
};

let kept: { key: string; at: number; read: Promise<AccountUsersRead> } | null = null;

/** A read, or what stands for a failed one when it takes too long: a read that hangs must not be kept and shared. */
async function inTime<T>(read: Promise<T>, failed: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((done) => {
    timer = setTimeout(() => done(failed()), READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** For tests. */
export function forgetAccountUsers(): void {
  kept = null;
}

/**
 * The three reads together. A round is kept for a minute in this server
 * process, and asked again at once when the list of accounts changed or any of
 * its reads failed. Only for platform admins: the page calls this behind its
 * own check, and what is kept is the same for every one of them.
 */
export async function readAccountUsers(
  admin: SupabaseClient,
  labels: string[],
  accounts: ReportedReading[],
  now: number
): Promise<AccountUsersRead> {
  const key = [...labels].sort().join(',');
  if (kept && kept.key === key && now - kept.at < KEEP_MS) return kept.read;
  const none = <T>() => Promise.resolve(new Map<string, T>());
  const allFailed = () => new Map(labels.map((label) => [label, { kind: 'failed' as const }]));
  const read = Promise.all([
    inTime<MacRead>(readMacSignIn(admin), () => ({ kind: 'failed' })),
    inTime<Map<string, KeyTakers>>(labels.length ? readKeyTakers(admin, labels, now) : none(), allFailed),
    inTime<Map<string, UsedFor>>(labels.length ? readUsedFor(admin, labels, now) : none(), allFailed)
  ]).then(([mac, keyTakers, usedFor]) => ({ mac, accounts, keyTakers, usedFor }));
  const mine = { key, at: now, read };
  kept = mine;
  const got = await read;
  const failed = [got.mac, ...got.keyTakers.values(), ...got.usedFor.values()].some((r) => r.kind === 'failed');
  if (failed && kept === mine) kept = null;
  return got;
}
