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
 *   - the last 24 hours: the computers that took the account's key, by the name
 *     each one gave (nothing checks that name, so they are never counted);
 *   - used for: the apps and tasks whose runs the ledger has on the account.
 *
 * None of them names a person: nothing the Tower stores says who sat there,
 * and a sign-in on another laptop, phone or browser leaves no trace here.
 *
 * Whatever is not known is said to be not known, and a read that failed or was
 * cut short is said too: neither ever shows as nobody using the account.
 *
 * Cost: four reads for the whole card, one per table, whatever the number of
 * accounts, kept for a minute (readAccountUsers), so the page re-reading itself
 * every 10 seconds does not repeat them.
 *
 * The text functions are pure. The read* functions never throw.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { ago } from '@/lib/ai-engine/admin';
import { PROBE_APP_SLUG, PROBE_JOB_TYPE, type CheckKind } from '@/lib/ai-engine/accounts';
import { boxName, OWN, UNKNOWN_HOST, type BoxLine } from '@/lib/ai-engine/accounts-card';
import { istDateTime } from '@/lib/ai-engine/india-time';
import { MAC_SIGNIN_TABLE, tableMissing } from '@/lib/ai-engine/mac-usage';

/**
 * The Mac pushes every 10 minutes, and every push names the account it is
 * signed in to when it can. So after two missed pushes the last one says
 * nothing about now: the Mac may have moved to an account it cannot name.
 */
export const MAC_FRESH_MS = 25 * 60_000;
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
export const COVERAGE_TITLE = 'What these lines can and cannot see';
export const COVERAGE_NOTES = [
  '"Now" and "set to it" cover each box\'s own setting, the JICATE workers and the Mac\'s latest push.',
  'MyJKKN\'s own helpers pick an account at each run. A run that takes a key shows under "took its key"; a run on the box\'s own sign-in shows nowhere. So an account nobody is set to can still be in use.',
  'After the Mac moves to an account it cannot name to the Control Tower, the old one can stay shown for up to 25 minutes.',
  '"Took its key" shows the name each one gave itself; the Control Tower does not check that name.',
  '"Took its key" leaves automatic key checks out. A JICATE worker remembers a key for 10 minutes, so not every job takes it again.',
  '"Used for" has the jobs of the JICATE workers only, without test runs and automatic key checks.',
  'A JICATE worker set to an account that is full can be on another one for 30 minutes at a time. When the account\'s key is missing or refused, it can be on another one for as long as that lasts (the key is tried again every 6 hours).'
];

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

/** The Macs, once for the whole card. */
export function macLines(mac: MacView): string[] {
  if (mac.kind === 'missing') return ['The Mac is not counted yet: which account it is signed in to is not stored here.'];
  if (mac.kind === 'failed') return ['The Mac: could not read which account it is signed in to.'];
  if (!mac.feeds.length) return ['The Mac: not known. It has not said which account it is signed in to yet.'];
  return mac.feeds.map((f) => {
    const name = upper(f.name);
    const where = f.label === null ? 'an account that is not on this list' : f.label;
    if (f.kind === 'stale') return `${name}: not known now. It was on ${where} at its push of ${at(f.at)}.`;
    if (f.kind === 'unsaid') return `${name}: not known now. It was on ${where} at its push of ${at(f.at)}, and a later push did not say.`;
    return `${name}: on ${where} at its push of ${at(f.at)}; tabs already open may still be on another.`;
  });
}

// ── now ────────────────────────────────────────────────────────────────────

const jicateWorkers = (n: number) => count(n, 'JICATE worker');
const accountWords = (label: string) => (label === OWN ? 'the own Windows sign-in' : label);

const span = (iso: string, now: number) => ago(iso, now).replace(/ ago$/, '');

/** How long these quiet workers have not been heard from: "4 min", or "4 min to 7 min". */
function quietSpan(workers: { seenAt: string }[], now: number): string {
  const times = workers.map((w) => w.seenAt).sort((x, y) => Date.parse(y) - Date.parse(x));
  const [first, last] = [span(times[0], now), span(times[times.length - 1], now)];
  return first === last ? first : `${first} to ${last}`;
}

/** The quiet workers of a box in at most two groups: those that may be in a job, and those quiet too long for that. */
function quietGroups(b: BoxLine, now: number): { n: number; words: string }[] {
  const quietFor = (w: { seenAt: string }) => now - Date.parse(w.seenAt);
  const may = b.quietWorkers.filter((w) => quietFor(w) < MAY_BE_IN_JOB_MS);
  const long = b.quietWorkers.filter((w) => quietFor(w) >= MAY_BE_IN_JOB_MS);
  return [may, long]
    .filter((g) => g.length)
    .map((g) => ({ n: g.length, words: `not heard from for ${quietSpan(g, now)}${g === may ? ', may be in a job' : ''}` }));
}

/** The workers of a box that is on this account. `names` = the live ones set to it. */
function workersOfBox(b: BoxLine, names: string[], now: number): string {
  if (!b.workers.length) return 'no JICATE workers';
  if (names.length === b.workers.length) return jicateWorkers(names.length);
  if (names.length) return `${names.length} of its ${b.workers.length} JICATE workers`;
  // A worker changes account between jobs, so a job still running may be on this account.
  const elsewhere = Object.keys(b.aliveWorkersOn).map(accountWords);
  if (elsewhere.length) return `JICATE workers set to ${elsewhere.join(' and ')} from their next job`;
  if (b.aliveWorkersUnknown.length) return 'account of its JICATE workers not known';
  return `${jicateWorkers(b.workers.length)}, not heard from for ${quietSpan(b.quietWorkers, now)}`;
}

/** The Tower has told the box to change account, and the box has not reported the change: it may be on either one. */
function switching(b: BoxLine): boolean {
  return b.helper !== 'none' && b.on !== undefined && b.target !== undefined && b.target !== b.on;
}

function switchingText(b: BoxLine, now: number): string {
  const was =
    b.helper === 'silent' && b.seenAt
      ? `silent for ${span(b.seenAt, now)}, last on ${accountWords(b.on as string)}`
      : `on ${accountWords(b.on as string)} at its last report`;
  const workers = b.workers.length ? '; its JICATE workers change at their next job' : '';
  return `${b.name} (${was}, switching to ${accountWords(b.target as string)}${workers})`;
}

/** Why a box may be on any account at all, or null when it is known to be on one. */
function notKnown(b: BoxLine, now: number): string | null {
  if (b.helper === 'none') return `${b.name} (its box helper has never reported)`;
  if (b.on !== undefined && switching(b)) {
    return b.helper === 'silent' || b.on === OWN || b.target === OWN ? switchingText(b, now) : null;
  }
  if (b.helper === 'silent') {
    // Silent: it may have switched since, also away from the account it was last on.
    const quiet = b.seenAt ? ` for ${span(b.seenAt, now)}` : '';
    const last = b.on === undefined ? '' : `, last on ${accountWords(b.on)}`;
    return `${b.name} (silent${quiet}${last})`;
  }
  if (b.on === undefined) return `${b.name} (has not said which account it is on)`;
  if (b.on === OWN) return `${b.name} (on its own Windows sign-in, which can be any account)`;
  return null;
}

export type ReadFailed = { boxes?: boolean; workers?: boolean; keys?: boolean; pick?: boolean };

const whereOf = (b: BoxLine) => (b.host === UNKNOWN_HOST ? 'on a computer that gave no name' : `on ${b.name}`);

const quietText = (b: BoxLine, quiet: { seenAt: string }[], now: number) =>
  `${jicateWorkers(quiet.length)} ${whereOf(b)} set to it, not heard from for ${quietSpan(quiet, now)}`;

/** What is not known now, once for the whole card: the boxes and workers that may be on any account. */
export function unknownNow(lines: BoxLine[], now: number, failed: ReadFailed = {}): string[] {
  const parts: string[] = [];
  for (const b of failed.boxes ? [] : lines) {
    const why = b.host === UNKNOWN_HOST ? null : notKnown(b, now);
    if (why) parts.push(why);
    for (const g of quietGroups(b, now)) parts.push(`${jicateWorkers(g.n)} ${whereOf(b)} (${g.words})`);
    if (b.aliveWorkersUnknown.length) {
      const reason = failed.pick ? 'could not read what "auto" gives' : 'the account is picked at each job';
      parts.push(`${jicateWorkers(b.aliveWorkersUnknown.length)} ${whereOf(b)} (${reason})`);
    }
    // Said already when the whole box is on its own sign-in, or on its way to or from it.
    const own = b.aliveWorkersOn[OWN] ?? [];
    if (own.length && b.on !== OWN && b.target !== OWN) {
      parts.push(`${jicateWorkers(own.length)} ${whereOf(b)} (on the own Windows sign-in, which can be any account)`);
    }
  }
  const unread = [
    ...(failed.boxes ? ['the boxes'] : []),
    ...(failed.workers ? ['the JICATE workers'] : []),
    ...(failed.keys ? ['the saved keys'] : [])
  ];
  return [
    ...(parts.length ? [`Not known now: ${parts.join(', ')}.`] : []),
    ...(unread.length ? [`Could not read ${unread.join(' and ')} just now.`] : [])
  ];
}

/**
 * Why work set to this account may be running on another one, or null. Only
 * what the page knows: its reading, the latest check of its key, and whether a
 * key is saved (a worker may still hold one in a file of its own).
 */
export function troubleOf(full: boolean, check: CheckKind | undefined, hasKey: boolean | undefined): string | null {
  if (check === 'key-rejected') return 'its key is refused';
  if (check === 'blocked') return 'it is blocked';
  if (hasKey === false) return 'it has no key saved in the Control Tower';
  if (full) return 'it reads full';
  if (check === 'no-allowance') return 'it had no allowance left at its last check';
  return null;
}

/**
 * The computers on one account right now: how many, and which. A box counts by
 * its helper's own report, unless the Tower has told it to change account since
 * (then it is not known); a box not on the account counts when a live worker
 * of it is set to the account. A quiet worker counts nowhere: it may be in a
 * job. When the account cannot be used (`trouble`), a box whose helper reports
 * being on it still counts and only its workers are doubted; a box that is
 * there by its workers alone is named but not counted. Only what is about this account is said here;
 * the rest is said once, by unknownNow and macLines.
 * `nothing` = nothing is set to it, as far as is known.
 */
export function usersNow(
  label: string,
  lines: BoxLine[],
  mac: MacView,
  now: number,
  failed: ReadFailed = {},
  trouble: string | null = null
): { count: number; text: string; nothing: boolean } {
  const on: string[] = []; // the box helper says so now
  const byWorkers: string[] = []; // only set to it: a worker can move on when the account cannot be used
  const doubted: string[] = []; // boxes in `on` with live workers set to it
  const unknown: string[] = [];
  let loose = false; // something whose setting is not known

  // Without the boxes table a worker's account cannot be told either (the box's choice comes first).
  for (const b of failed.boxes ? [] : lines) {
    const names = b.aliveWorkersOn[label] ?? [];
    const quiet = b.quietWorkers.filter((w) => w.set === label);
    const why = notKnown(b, now);
    if (b.aliveWorkersUnknown.length || b.quietWorkers.some((w) => w.set === undefined)) loose = true;
    if (b.host === UNKNOWN_HOST) {
      if (names.length) unknown.push(`${jicateWorkers(names.length)} ${whereOf(b)} (${names.join(', ')})`);
      if (quiet.length) unknown.push(quietText(b, quiet, now));
    } else if (switching(b) && (b.on === label || b.target === label)) {
      unknown.push(switchingText(b, now));
    } else if (b.helper === 'alive' && b.on === label) {
      on.push(failed.workers ? b.name : `${b.name} (${workersOfBox(b, names, now)})`);
      if (names.length) doubted.push(b.name);
    } else if (names.length) {
      const elsewhere = why === null ? `; the box itself is on ${b.on}` : '';
      byWorkers.push(`${b.name} (${jicateWorkers(names.length)} set to it: ${names.join(', ')}${elsewhere})`);
    } else if (why && (b.on === label || b.target === label)) {
      unknown.push(why);
    } else {
      if (why && b.target === undefined && b.on !== OWN) loose = true;
      if (quiet.length) unknown.push(quietText(b, quiet, now));
    }
  }

  const feeds = mac.kind === 'ok' ? mac.feeds.filter((f) => f.label === label) : [];
  const macOn = feeds.filter((f) => f.kind === 'on').map((f) => `${f.name} (push of ${at(f.at)})`);
  for (const f of feeds.filter((x) => x.kind !== 'on')) unknown.push(`${f.name} (on this account at its push of ${at(f.at)})`);

  const counted = [...on, ...(trouble ? [] : byWorkers), ...macOn];
  const parts: string[] = [];
  if (counted.length) parts.push(`${count(counted.length, 'computer')} now: ${counted.join(', ')}.`);
  if (trouble && doubted.length) parts.push(`But ${trouble}, so the JICATE workers of ${doubted.join(' and ')} may be on another account.`);
  if (trouble && byWorkers.length) parts.push(`Set to it: ${byWorkers.join(', ')}; but ${trouble}, so they may be on another account.`);
  if (unknown.length) parts.push(`Not known now: ${unknown.join(', ')}.`);
  if (parts.length) return { count: counted.length, text: parts.join(' '), nothing: false };
  const text =
    failed.boxes || failed.workers
      ? 'Boxes and JICATE workers: not known just now.'
      : `No box or JICATE worker is ${loose ? 'known to be ' : ''}set to it.`;
  return { count: 0, text, nothing: true };
}

// ── the last 24 hours: who took the key ────────────────────────────────────

export type KeyTakers =
  | {
      kind: 'ok';
      /** Each computer name once, newest first, with the last time it took the key. The name is the caller's own word (lane-key ?host=, a worker's claim). */
      hosts: { host: string; at: string }[];
      /** The last time a computer that gave no name took it. */
      nameless: string | null;
      /** Set when the read was cut: it goes back to this time only. */
      cutAt: string | null;
      /** Were the automatic key checks left out? 'in' = they could not be told apart; 'unread' = that read failed. */
      checks: 'out' | 'in' | 'unread';
    }
  | { kind: 'failed' };

const windowOf = (cutAt: string | null) => (cutAt ? `Since ${at(cutAt)}` : 'Last 24 hours');
const nobodyTook = (t: KeyTakers | undefined) => t?.kind === 'ok' && !t.hosts.length && !t.nameless;

/** The names are only what each caller said, so they are never counted as computers. */
export function keyTakersText(t: KeyTakers | undefined): string {
  if (!t || t.kind === 'failed') return 'Keys taken: not known just now.';
  const window = windowOf(t.cutAt);
  if (nobodyTook(t)) return `${window}: no computer took its key${t.checks === 'out' ? ' (key checks not counted)' : ''}.`;
  const named = t.hosts.map((h) => `${boxName(h.host)} (last ${at(h.at)})`);
  const nameless = t.nameless ? `a computer that gave no name took it (last ${at(t.nameless)})` : null;
  if (!named.length) return `${window}: ${nameless}.`;
  return (
    `${window}: ${named.length === 1 ? 'a computer that says it is' : 'computers that say they are'} ${named.join(', ')} took its key` +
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
 * The ids of the automatic key checks of the last 24 hours. The key log has no
 * mark of its own for a check, but a worker's fetch is logged with the job it
 * was running, and a check is a job of its own kind. 'in' = there
 * are more than one read brings, 'unread' = the read failed: a check cannot be told from a job.
 */
async function readCheckIds(admin: SupabaseClient, now: number): Promise<Set<string> | 'in' | 'unread'> {
  try {
    const { data, error, count: total } = await admin
      .from('ai_jobs')
      .select('id', { count: 'exact' })
      .eq('app_slug', PROBE_APP_SLUG)
      .eq('job_type', PROBE_JOB_TYPE)
      // An hour more: a check claimed just before the 24 hours can take its key inside them.
      .gte('claimed_at', new Date(now - DAY_MS - 60 * 60_000).toISOString())
      .order('claimed_at', { ascending: false })
      .limit(MAX_ROWS);
    if (error) throw error;
    const rows = (data ?? []) as { id: string }[];
    return (total ?? MAX_ROWS) > rows.length ? 'in' : new Set(rows.map((r) => r.id));
  } catch (e) {
    console.error('[ai-engine/account-users] key checks not read:', (e as Error)?.message);
    return 'unread';
  }
}

/**
 * The computers that took each account's key in the last 24 hours (given only,
 * a refused request is no use of the account), automatic key checks left out
 * when they can be told apart. One read of the log for all accounts, newest first. Box 1's helpers ask at every run, so a day can hold more rows
 * than one read brings: the answer then says how far back it goes.
 */
export async function readKeyTakers(admin: SupabaseClient, labels: string[], now: number): Promise<Map<string, KeyTakers>> {
  try {
    const checkIds = readCheckIds(admin, now); // never throws
    const { data, error, count: total } = await admin
      .from('ai_account_key_fetches')
      .select('label, host, job_id, fetched_at', { count: 'exact' })
      .in('label', labels)
      .eq('granted', true)
      .gte('fetched_at', new Date(now - DAY_MS).toISOString())
      .order('fetched_at', { ascending: false })
      .limit(MAX_ROWS);
    if (error) throw error;
    const rows = (data ?? []) as { label: string; host: string | null; job_id: string | null; fetched_at: string }[];
    const ids = await checkIds;
    const checks = ids instanceof Set ? 'out' : ids;
    const isCheck = (r: { job_id: string | null }) => ids instanceof Set && r.job_id != null && ids.has(r.job_id);
    const cutAt = cutOff(rows.map((r) => r.fetched_at), total);
    if (cutAt === '') throw new Error('nothing came back though there are rows');
    return new Map(
      labels.map((label) => {
        const mine = rows.filter((r) => r.label === label && !isCheck(r));
        const hosts = new Map<string, { host: string; at: string }>();
        for (const r of mine) {
          // Newest first, so the first one seen of a computer is its last time. Capital letters do not matter.
          const key = r.host?.toLowerCase();
          if (key !== undefined && !hosts.has(key)) hosts.set(key, { host: r.host as string, at: r.fetched_at });
        }
        const nameless = mine.find((r) => r.host == null)?.fetched_at ?? null;
        return [label, { kind: 'ok', hosts: [...hosts.values()], nameless, cutAt, checks }];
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
  if (!u || u.kind === 'failed') return 'Used for: not known just now.';
  const window = u.cutAt ? `since ${at(u.cutAt)}` : 'last 24 hours';
  const kinds = new Map<string, number>();
  for (const r of u.rows) {
    const name = `${r.app_slug ?? 'app not stated'} · ${r.job_type}`;
    kinds.set(name, (kinds.get(name) ?? 0) + 1);
  }
  const ranked = [...kinds].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (!ranked.length) return `Used for, ${window}: no JICATE job (test runs not counted).`;
  const top = ranked.slice(0, TOP_KINDS).map(([name, n]) => `${name} (${count(n, 'run')})`);
  const rest = ranked.slice(TOP_KINDS);
  if (rest.length) {
    const restRuns = rest.reduce((sum, [, n]) => sum + n, 0);
    top.push(`${count(rest.length, 'other kind')} of job (${count(restRuns, 'run')})`);
  }
  return `Used for, ${window}: ${top.join(', ')}.`;
}

/**
 * The lines under one account. An account nothing is set to, whose key nobody
 * took and that ran no job, gets one short line for the three answers.
 */
export function accountLines(
  use: { text: string; nothing: boolean },
  t: KeyTakers | undefined,
  u: UsedFor | undefined
): string[] {
  const keysIdle = nobodyTook(t) || t?.kind !== 'ok';
  const jobsIdle = u?.kind !== 'ok' || !u.rows.length;
  if (!use.nothing || !keysIdle || !jobsIdle) return [use.text, keyTakersText(t), usedForText(u)];
  const since = (cutAt: string | null) => (cutAt ? ` since ${at(cutAt)}` : '');
  const keys = t?.kind === 'ok' ? `no key taken${since(t.cutAt)}` : 'keys taken not known';
  const jobs = u?.kind === 'ok' ? `no JICATE job${since(u.cutAt)}` : 'jobs not known';
  const aside = t?.kind === 'ok' && t.checks !== 'out' ? 'test runs aside' : 'key checks and test runs aside';
  return [`${use.text} In 24 hours: ${keys}, ${jobs} (${aside}).`];
}

/** What is wrong with the 24-hour answers, once for the whole card. */
export function dayLines(takers: KeyTakers | undefined, used: UsedFor | undefined): string[] {
  const out: string[] = [];
  if (!takers || takers.kind === 'failed') out.push('Could not read which computers took a key.');
  else {
    if (takers.cutAt) out.push(`Keys taken: could not count all 24 hours, only since ${at(takers.cutAt)}. An older use is not shown.`);
    if (takers.checks !== 'out') out.push('Automatic key checks could not be told apart just now, so they count as taking a key.');
  }
  if (!used || used.kind === 'failed') out.push('Could not read what the accounts were used for.');
  else if (used.cutAt) out.push(`Used for: could not count all 24 hours, only since ${at(used.cutAt)}.`);
  return out;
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
 * The four reads together. A round is kept for a minute in this server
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
  const failed =
    [got.mac, ...got.keyTakers.values(), ...got.usedFor.values()].some((r) => r.kind === 'failed') ||
    [...got.keyTakers.values()].some((r) => r.kind === 'ok' && r.checks === 'unread');
  if (failed && kept === mine) kept = null;
  return got;
}
