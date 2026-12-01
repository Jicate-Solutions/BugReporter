import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { boxLines, type BoxRow, type CardRunner } from '@/lib/ai-engine/accounts-card';
import { pickAutoFrom, type CheckResult } from '@/lib/ai-engine/accounts';
import {
  COVERAGE_NOTE,
  forgetAccountUsers,
  KEEP_MS,
  keyTakersText,
  MAC_FRESH_MS,
  macLines,
  macView,
  readAccountUsers,
  readKeyTakers,
  readMacSignIn,
  readUsedFor,
  READ_TIMEOUT_MS,
  usedForText,
  usersNow,
  type MacRead,
  type MacView
} from '@/lib/ai-engine/account-users';

/**
 * "How many computers are using this account, and who?" (Director, 1 Dec 2026).
 * Now, the last 24 hours and "used for" are three separate answers; what is
 * not known, not read or cut short is said and never shown as nobody; no line
 * names a person.
 */

const NOW = Date.parse('2026-12-01T10:10:00Z'); // Tue 1 Dec, 3:40 pm in India
const MIN = 60_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();
/** A Mac known to be on an account nobody asks about here. */
const MAC: MacView = { kind: 'ok', feeds: [{ name: 'the Mac', kind: 'on', label: 'elsewhere', at: ago(MIN) }] };
const NONE = 'No box, JICATE worker or Mac seen on it now.';

const box = (host: string, over: Partial<BoxRow> = {}): BoxRow => ({
  host,
  account: 'aiece',
  chosen_label: 'aiece',
  applied_label: 'aiece',
  applied_at: ago(6 * 60 * MIN),
  agent_seen_at: ago(30_000),
  ...over
});
const worker = (name: string, host: string | null, account: string | null = 'auto', seenAgo = 5_000) => ({
  name,
  host,
  account,
  last_seen_at: ago(seenAgo),
  account_in_use: 'aimech' // stale on purpose: the last job's account
});
const B2 = 'DESKTOP-1LB1FCS';
const FOUR = ['jicate-1', 'jicate-2', 'jicate-3', 'jicate-4'].map((n) => worker(n, B2));
const nowOn = (label: string, boxes: BoxRow[], workers: CardRunner[], failed = {}, mac: MacView = MAC) =>
  usersNow(label, boxLines(boxes, workers, NOW), mac, NOW, failed);

describe('usersNow (computers on an account now)', () => {
  it('counts the computers and says which box the workers are on', () => {
    expect(nowOn('aiece', [box('Biometric'), box(B2)], FOUR)).toEqual({
      count: 2,
      text: '2 computers now: Box 1 (no JICATE workers), Box 2 (4 JICATE workers).'
    });
    // the workers' stale "account of the last job" counts for nothing
    expect(nowOn('aimech', [box('Biometric'), box(B2)], FOUR)).toEqual({ count: 0, text: NONE });
  });

  it('an account nothing is known about: none SEEN, and the note says what "now" does not cover', () => {
    expect(nowOn('brand-new', [box(B2)], FOUR).text).toBe(NONE);
    expect(COVERAGE_NOTE).toContain("does not cover MyJKKN's own helpers");
  });

  it('a silent box is not known, for the account it was last on and for every other one', () => {
    const row = box('Biometric', { agent_seen_at: ago(40 * MIN) });
    for (const label of ['aiece', 'aimech', 'aicivil']) {
      expect(nowOn(label, [row], []), label).toEqual({ count: 0, text: 'Not known now: Box 1 (silent for 40 min, last on aiece).' });
    }
  });

  it('a silent box that never said its account is not known', () => {
    const row = box('Biometric', { applied_label: null, agent_seen_at: ago(40 * MIN) });
    expect(nowOn('aiece', [row], []).text).toBe('Not known now: Box 1 (silent for 40 min).');
  });

  it('a box no helper ever reported from is not known', () => {
    const row = box('Biometric', { applied_label: null, agent_seen_at: null });
    expect(nowOn('aiece', [row], []).text).toBe('Not known now: Box 1 (its box helper has never reported).');
  });

  it('a box that has not said its account, or is on its own Windows sign-in, is not known', () => {
    expect(nowOn('aiece', [box('Biometric', { applied_label: null })], []).text).toBe(
      'Not known now: Box 1 (has not said which account it is on).'
    );
    const own = box('Biometric', { account: 'default', chosen_label: null, applied_label: 'default' });
    expect(nowOn('aiece', [own], []).text).toBe(
      'Not known now: Box 1 (on its own Windows sign-in, which can be any account).'
    );
  });

  it('a silent box with a live worker on the account counts, by its worker', () => {
    expect(nowOn('aiece', [box(B2, { agent_seen_at: ago(40 * MIN) })], FOUR.slice(0, 1)).text).toBe(
      '1 computer now: Box 2 (1 JICATE worker set to it: jicate-1).'
    );
  });

  it('one worker on a different account from its box is on its own line, and not on the box\'s', () => {
    const rows = [box(B2, { account: null, chosen_label: null })];
    const workers = [worker('jicate-1', B2, 'aiece'), worker('jicate-2', B2, 'aimech')];
    expect(nowOn('aiece', rows, workers).text).toBe('1 computer now: Box 2 (1 JICATE worker).');
    expect(nowOn('aimech', rows, workers).text).toBe(
      '1 computer now: Box 2 (1 JICATE worker set to it: jicate-2; the box itself is on aiece).'
    );
  });

  it('a box told to change account is not known for either one, and on no other', () => {
    const rows = [box(B2, { account: 'aimech' })];
    const text = 'Not known now: Box 2 (on aiece at its last report, switching to aimech; its JICATE workers change at their next job).';
    expect(nowOn('aiece', rows, FOUR)).toEqual({ count: 0, text });
    expect(nowOn('aimech', rows, FOUR)).toEqual({ count: 0, text });
    expect(nowOn('aicivil', rows, FOUR).text).toBe(NONE);
    expect(nowOn('aiece', [box('Biometric', { account: 'auto', chosen_label: 'aimech' })], []).text).toBe(
      'Not known now: Box 1 (on aiece at its last report, switching to aimech).'
    );
  });

  it('a silent box told to change account is not known either, also when its workers are already asking', () => {
    const rows = [box(B2, { account: 'aimech', agent_seen_at: ago(40 * MIN) })];
    for (const label of ['aiece', 'aimech']) {
      expect(nowOn(label, rows, FOUR), label).toEqual({
        count: 0,
        text: 'Not known now: Box 2 (silent for 40 min, last on aiece, switching to aimech; its JICATE workers change at their next job).'
      });
    }
    expect(nowOn('aicivil', rows, []).text).toBe('Not known now: Box 2 (silent for 40 min, last on aiece).');
  });

  it('a switch from or to the own Windows sign-in leaves every account not known', () => {
    const to = [box('Biometric', { account: 'default', chosen_label: null })];
    const from = [box('Biometric', { applied_label: 'default' })];
    for (const label of ['aiece', 'aicivil']) {
      expect(nowOn(label, to, []).text).toBe('Not known now: Box 1 (on aiece at its last report, switching to the own Windows sign-in).');
      expect(nowOn(label, from, []).text).toBe('Not known now: Box 1 (on the own Windows sign-in at its last report, switching to aiece).');
    }
    expect(nowOn('aicivil', [box(B2, { account: 'default', chosen_label: null })], FOUR).text).toBe(
      'Not known now: Box 2 (on aiece at its last report, switching to the own Windows sign-in; its JICATE workers change at their next job).'
    );
  });

  it('a worker quiet for over 2 minutes may be in a job: not known, for every account, never "not running"', () => {
    const quiet = [4, 7].map((m, i) => worker(`jicate-${i + 1}`, B2, 'auto', m * MIN));
    expect(nowOn('aiece', [box(B2)], quiet)).toEqual({
      count: 1,
      text: '1 computer now: Box 2 (2 JICATE workers not heard from for 4 min to 7 min, may be in a job).'
    });
    expect(nowOn('aimech', [box(B2)], quiet)).toEqual({
      count: 0,
      text: 'Not known now: 2 JICATE workers on Box 2 (not heard from for 4 min to 7 min, may be in a job).'
    });
    expect(nowOn('aimech', [box(B2)], [worker('jicate-1', B2, 'auto', 119_000)]).text).toBe(NONE);
    expect(nowOn('aimech', [box(B2)], [worker('jicate-1', B2, 'auto', 120_000)]).text).toContain('not heard from for 2 min');
    expect(nowOn('aimech', [], [worker('jicate-1', null, 'aimech', 5 * MIN)])).toEqual({
      count: 0,
      text: 'Not known now: 1 JICATE worker on a computer that gave no name (not heard from for 5 min, may be in a job).'
    });
  });

  it('counts only the fresh workers, and says the rest are more', () => {
    const some = [...FOUR.slice(0, 2), worker('jicate-3', B2, 'auto', 3 * MIN), worker('jicate-4', B2, 'auto', 3 * MIN)];
    expect(nowOn('aiece', [box(B2)], some).text).toBe(
      '1 computer now: Box 2 (2 JICATE workers; 2 more not heard from for 3 min, may be in a job).'
    );
    // a quiet worker's own setting counts for nothing
    const rows = [box(B2, { account: null, chosen_label: null })];
    const mixed = [worker('jicate-1', B2, 'aimech'), worker('jicate-2', B2, 'aicivil', 3 * MIN)];
    expect(nowOn('aicivil', rows, mixed)).toEqual({
      count: 0,
      text: 'Not known now: 1 JICATE worker on Box 2 (not heard from for 3 min, may be in a job).'
    });
    expect(nowOn('aiece', rows, mixed).text).toBe(
      '1 computer now: Box 2 (JICATE workers set to aimech from their next job; 1 more not heard from for 3 min, may be in a job).'
    );
  });

  it('a worker quiet for an hour or more is still not known, without the guess that it is in a job', () => {
    const two = [worker('jicate-1', B2, 'auto', 59 * MIN), worker('jicate-2', B2, 'auto', 60 * MIN)];
    expect(nowOn('aimech', [box(B2)], two).text).toBe(
      'Not known now: 1 JICATE worker on Box 2 (not heard from for 59 min, may be in a job), 1 JICATE worker on Box 2 (not heard from for 1 h).'
    );
  });

  it('a box on the account whose workers are unknown, quiet, elsewhere or on the own sign-in says exactly that', () => {
    const rows = [box(B2, { account: null, chosen_label: null })];
    expect(nowOn('aiece', rows, [worker('jicate-1', B2, 'auto')]).text).toBe(
      '1 computer now: Box 2 (account of its JICATE workers not known). Not known now: 1 JICATE worker on Box 2 (the account is picked at each job).'
    );
    expect(nowOn('aiece', rows, [worker('jicate-1', B2, 'aiece', 10 * MIN)]).text).toBe(
      '1 computer now: Box 2 (1 JICATE worker not heard from for 10 min, may be in a job).'
    );
    expect(nowOn('aiece', rows, [worker('jicate-1', B2, 'aimech')]).text).toBe(
      '1 computer now: Box 2 (JICATE workers set to aimech from their next job).'
    );
    expect(nowOn('aimech', rows, [worker('jicate-1', B2, null)]).text).toBe(
      'Not known now: 1 JICATE worker on Box 2 (on the own Windows sign-in, which can be any account).'
    );
  });

  it('a worker whose computer is not known is named, never counted as a computer', () => {
    expect(nowOn('aiece', [], [worker('jicate-9', null, 'aiece')])).toEqual({
      count: 0,
      text: 'Not known now: 1 JICATE worker on a computer that gave no name (jicate-9).'
    });
    expect(nowOn('aiece', [box(B2)], [worker('jicate-9', null, 'aiece')]).count).toBe(1);
    expect(nowOn('aiece', [], [worker('jicate-9', null, 'auto')]).text).toContain('1 JICATE worker on a computer that gave no name');
    expect(nowOn('aiece', [], [worker('jicate-9', null, null)]).text).toContain('own Windows sign-in');
  });

  it('a worker whose pick could not be read says so', () => {
    const rows = [box(B2, { account: null, chosen_label: null })];
    expect(nowOn('aimech', rows, [worker('jicate-1', B2, 'auto')], { pick: true }).text).toBe(
      'Not known now: 1 JICATE worker on Box 2 (could not read what "auto" gives).'
    );
  });

  it('a failed read is said, and never becomes "none"', () => {
    expect(nowOn('aiece', [], FOUR, { boxes: true })).toEqual({ count: 0, text: 'Could not read the boxes just now.' });
    expect(nowOn('aiece', [box(B2)], [], { workers: true }).text).toBe(
      '1 computer now: Box 2. Could not read the JICATE workers just now.'
    );
    expect(nowOn('aimech', [box(B2)], [], { workers: true }, { kind: 'failed' } as MacView).text).toBe(
      'Could not read the JICATE workers and the Mac just now.'
    );
  });
});

describe('what "auto" gives, from what the page has already read', () => {
  const r = (label: string, priority: number) => ({
    label,
    priority,
    five_hour_util: 0.1,
    seven_day_util: 0.1,
    five_hour_resets_at: new Date(NOW + 60 * MIN).toISOString(),
    seven_day_resets_at: new Date(NOW + 60 * MIN).toISOString(),
    updated_at: ago(MIN)
  });
  const readings = [r('a', 1), r('b', 2)];
  const checks = (a: CheckResult['kind'], b: CheckResult['kind']) =>
    new Map<string, CheckResult>([['a', { kind: a, at: null }], ['b', { kind: b, at: null }]]);

  it('takes the first, or the next one when its check says it cannot be used', () => {
    expect(pickAutoFrom(readings, ['default', 'a', 'b'], checks('working', 'working'), NOW)).toBe('a');
    expect(pickAutoFrom(readings, ['default', 'a', 'b'], checks('blocked', 'working'), NOW)).toBe('b');
    expect(pickAutoFrom(readings, ['a'], checks('blocked', 'working'), NOW)).toBe('a'); // the last one standing
  });

  it('is not known when the check that decides could not be read', () => {
    expect(pickAutoFrom(readings, ['default', 'a', 'b'], checks('unknown', 'working'), NOW)).toBeUndefined();
    expect(pickAutoFrom(readings, ['default', 'a', 'b'], new Map(), NOW)).toBeUndefined();
  });
});

describe('the Mac', () => {
  const LABELS = ['aiece', 'aimech'];
  const row = (label: string | null, msAgo: number, runner = 'macusage-mac') => ({ runner, label, seen_at: ago(msAgo) });
  const view = (rows: ReturnType<typeof row>[], readings: [string | null, number][] = []) =>
    macView(
      { kind: 'ok', rows },
      readings.map(([reported_by, ms]) => ({ reported_by, updated_at: ago(ms) })),
      LABELS,
      NOW
    );
  const on = (label: string, mac: MacView) => nowOn(label, [], [], {}, mac);

  it('counts as a computer on the account of its latest push, with the time of that push', () => {
    const mac = view([row('aiece', 10 * MIN)], [['macusage-mac', 12 * MIN]]);
    expect(nowOn('aiece', [box(B2)], FOUR, {}, mac)).toEqual({
      count: 2,
      text: '2 computers now: Box 2 (4 JICATE workers), the Mac (push of Tue 1 Dec, 3:30 pm).'
    });
    expect(on('aimech', mac)).toEqual({ count: 0, text: NONE });
    expect(macLines(mac)).toEqual([]);
  });

  it('a push older than 45 minutes is not known now', () => {
    expect(view([row('aiece', MAC_FRESH_MS)])).toMatchObject({ feeds: [{ kind: 'on' }] });
    const mac = view([row('aimech', MAC_FRESH_MS + 1000)]);
    expect(on('aimech', mac)).toEqual({
      count: 0,
      text: 'Not known now: the Mac (last push Tue 1 Dec, 2:54 pm was on this account).'
    });
    expect(on('aiece', mac).text).toBe('No box or JICATE worker seen on it now. The Mac: not known.');
    expect(macLines(mac)).toEqual(['The Mac: not known now. Its latest push that named its account was Tue 1 Dec, 2:54 pm.']);
  });

  it('a later push that named no account leaves the old account not known', () => {
    const mac = view([row('aiece', 30 * MIN)], [['macusage-mac', 5 * MIN]]);
    expect(on('aiece', mac)).toEqual({
      count: 0,
      text: 'Not known now: the Mac (on this account Tue 1 Dec, 3:10 pm, a later push did not say).'
    });
    expect(macLines(mac)[0]).toContain('did not say which account');
  });

  it('two feeds are two computers, and the readings of one say nothing about the other', () => {
    const mac = view([row('aimech', 2 * MIN, 'macusage-two'), row('aiece', 20 * MIN)], [['macusage-two', 3 * MIN], ['jicate-1', MIN], [null, MIN]]);
    expect(on('aiece', mac).text).toBe('1 computer now: the Mac (push of Tue 1 Dec, 3:20 pm).');
    expect(on('aimech', mac).text).toBe('1 computer now: the Mac "two" (push of Tue 1 Dec, 3:38 pm).');
    expect(macLines(mac)).toEqual([]);
  });

  it('takes the newest of a feed\'s own readings', () => {
    const mac = view([row('aiece', 30 * MIN)], [['macusage-mac', 40 * MIN], ['macusage-mac', 5 * MIN], ['macusage-mac', 35 * MIN]]);
    expect(mac).toMatchObject({ feeds: [{ kind: 'unsaid' }] });
  });

  it('an account the Tower does not have, or no longer has, is shown as one not on this list', () => {
    for (const label of [null, 'renamed-away']) {
      const mac = view([row(label, 5 * MIN)]);
      expect(on('aiece', mac).count).toBe(0);
      expect(macLines(mac)).toEqual(['The Mac: signed in to an account that is not on this list (push of Tue 1 Dec, 3:35 pm).']);
    }
  });

  it('no row, no table and a failed read are three different sentences, and none of them says the Mac is not on it', () => {
    const reads: MacRead[] = [{ kind: 'ok', rows: [] }, { kind: 'missing' }, { kind: 'failed' }];
    const views = reads.map((r) => macView(r, [], LABELS, NOW));
    expect(new Set(views.map((v) => macLines(v)[0])).size).toBe(3);
    for (const v of views) expect(on('aiece', v).text).not.toBe(NONE);
    expect(nowOn('aiece', [box(B2)], FOUR, {}, views[1]).text).toBe('1 computer now: Box 2 (4 JICATE workers).');
  });
});

// ── the reads, against a small stand-in for the database ─────────────────────

type Row = Record<string, unknown>;
type Call = { table: string; limit: number };
function fakeDb(tables: Record<string, Row[]>, opts: { fail?: (table: string) => unknown; noCount?: boolean; maxRows?: number; hangs?: (table: string) => boolean } = {}) {
  const asked: Call[] = [];
  const from = (table: string) => {
    const filters: ((r: Row) => boolean)[] = [];
    let order: ((x: Row, y: Row) => number) | null = null;
    let counted = false;
    const b = {
      select: (_c: string, o?: { count?: string }) => ((counted = o?.count === 'exact'), b),
      eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), b),
      neq: (c: string, v: unknown) => (filters.push((r) => r[c] != null && r[c] !== v), b),
      in: (c: string, v: unknown[]) => (filters.push((r) => v.includes(r[c])), b),
      gte: (c: string, v: string) => (filters.push((r) => String(r[c]) >= v), b),
      order: (c: string, o?: { ascending?: boolean }) => {
        const up = o?.ascending === false ? -1 : 1;
        order = (x, y) => up * (String(x[c]) < String(y[c]) ? -1 : String(x[c]) > String(y[c]) ? 1 : 0);
        return b;
      },
      limit: async (n: number) => {
        asked.push({ table, limit: n });
        if (opts.hangs?.(table)) return new Promise<never>(() => {});
        const error = opts.fail?.(table);
        if (error) return { data: null, error, count: null };
        const hits = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
        if (order) hits.sort(order);
        return { data: hits.slice(0, Math.min(n, opts.maxRows ?? 1000)), error: null, count: counted && !opts.noCount ? hits.length : null };
      }
    };
    return b;
  };
  return { admin: { from } as unknown as SupabaseClient, asked };
}
const DOWN = { fail: () => ({ code: '57014', message: 'down' }) };
const THROWS = {
  fail: () => {
    throw new Error('connection lost');
  }
};

const took = (label: string, host: string | null, msAgo: number, granted = true): Row => ({ label, host, granted, fetched_at: ago(msAgo) });

describe('readKeyTakers (the last 24 hours)', () => {
  const read = async (rows: Row[], label = 'aiece', opts = {}) =>
    keyTakersText((await readKeyTakers(fakeDb({ ai_account_key_fetches: rows }, opts).admin, ['aiece', 'aimech'], NOW)).get(label));

  it('names each computer once, newest first, with the LAST time it took the key', async () => {
    expect(
      await read([took('aiece', B2, 70 * MIN), took('aiece', 'Biometric', 10 * MIN), took('aiece', 'Biometric', 9 * MIN), took('aiece', B2, 90 * MIN)])
    ).toBe('Last 24 hours: 2 computers took its key: Box 1 (last Tue 1 Dec, 3:31 pm), Box 2 (last Tue 1 Dec, 2:30 pm).');
  });

  it('counts given keys only, of this account only, in the last 24 hours only', async () => {
    const rows = [
      took('aiece', 'Biometric', MIN, false),
      took('aimech', 'Biometric', MIN),
      took('some-box-key', 'Biometric', MIN),
      took('aiece', B2, 24 * 60 * MIN + 1000)
    ];
    expect(await read(rows)).toBe('Last 24 hours: no computer took its key.');
    expect(await read(rows, 'aimech')).toContain('1 computer took its key: Box 1');
  });

  it('counts one computer in two spellings once, and never adds a nameless one to the count', async () => {
    expect(await read([took('aiece', 'Biometric', 5 * MIN), took('aiece', 'BIOMETRIC', MIN), took('aiece', null, 10 * MIN)])).toBe(
      'Last 24 hours: 1 computer took its key: Box 1 (last Tue 1 Dec, 3:39 pm); also a computer that gave no name took it (last Tue 1 Dec, 3:30 pm).'
    );
    expect(await read([took('aiece', null, 10 * MIN)])).toBe(
      'Last 24 hours: a computer that gave no name took it (last Tue 1 Dec, 3:30 pm).'
    );
  });

  it('a day with more rows than one read brings says how far back it goes, for every account', async () => {
    const rows = [...Array.from({ length: 1500 }, (_, i) => took('aiece', 'Biometric', i * 3600)), took('aimech', B2, 20 * 60 * MIN)];
    expect(await read(rows)).toBe(
      'Since Tue 1 Dec, 2:40 pm (could not count all 24 hours): 1 computer took its key: Box 1 (last Tue 1 Dec, 3:40 pm).'
    );
    // Box 2's old one could not be read: it may not be said that nobody took it in 24 hours
    expect(await read(rows, 'aimech')).toBe('Since Tue 1 Dec, 2:40 pm (could not count all 24 hours): no computer took its key.');
  });

  it('notices the cut also when the database hands out fewer rows, or gives no total', async () => {
    const rows = Array.from({ length: 300 }, () => took('aiece', 'Biometric', MIN));
    expect(await read(rows, 'aiece', { maxRows: 200 })).toContain('could not count all');
    expect(await read(rows, 'aiece', { noCount: true })).toContain('Last 24 hours');
    const full = Array.from({ length: 1000 }, () => took('aiece', 'Biometric', MIN));
    expect(await read(full)).toContain('Last 24 hours');
    expect(await read(full, 'aiece', { noCount: true })).toContain('could not count all');
    expect(await read(rows, 'aiece', { maxRows: 0 })).toContain('could not read');
  });

  it('a failed read is said for every account, whether it answers with an error or throws', async () => {
    for (const opts of [DOWN, THROWS]) {
      for (const label of ['aiece', 'aimech']) {
        expect(await read([], label, opts)).toBe('Last 24 hours: could not read which computers took its key.');
      }
    }
    expect(keyTakersText(undefined)).toContain('could not read');
  });
});

describe('readUsedFor (what it is used for)', () => {
  const run = (app: string | null, job: string, over: Row = {}): Row => ({
    account: 'aiece',
    app_slug: app,
    job_type: job,
    is_test: false,
    invoked_at: ago(MIN),
    ...over
  });
  const read = async (rows: Row[], label = 'aiece', opts = {}) =>
    usedForText((await readUsedFor(fakeDb({ ai_usage: rows }, opts).admin, ['aiece', 'aimech'], NOW)).get(label));

  it('names the busiest apps and tasks, counts the rest, and leaves out key checks, test runs, old runs and other accounts', async () => {
    const times = (n: number, r: Row) => Array.from({ length: n }, () => r);
    const rows = [
      ...times(5, run('spotted', 'reel.read')),
      ...times(3, run('venbro', 'quote.draft')),
      ...times(2, run('rigs', 'mail.sort')),
      run('elevar', 'note.short'),
      run(null, 'other.task'),
      ...times(50, run('control-tower', 'system.account_probe')),
      run('spotted', 'reel.read', { is_test: true }),
      run('spotted', 'reel.read', { invoked_at: ago(25 * 60 * MIN) }),
      run('spotted', 'reel.read', { account: 'aimech' })
    ];
    expect(await read(rows)).toBe(
      'Used for, last 24 hours: spotted · reel.read (5 runs), venbro · quote.draft (3 runs), rigs · mail.sort (2 runs), 2 other kinds of job (2 runs).'
    );
    expect(await read(rows, 'aimech')).toBe('Used for, last 24 hours: spotted · reel.read (1 run).');
  });

  it('no usage, and nothing but key checks: no JICATE job', async () => {
    expect(await read([])).toBe('Used for, last 24 hours: no JICATE job.');
    expect(await read([run('control-tower', 'system.account_probe')])).toBe('Used for, last 24 hours: no JICATE job.');
  });

  it('a day with more runs than one read brings says how far back it goes, for every account', async () => {
    const rows = [
      run('rigs', 'mail.sort', { account: 'aimech', invoked_at: ago(20 * 60 * MIN) }),
      ...Array.from({ length: 1500 }, (_, i) => run('spotted', 'reel.read', { invoked_at: ago(i * 3600) }))
    ];
    expect(await read(rows)).toBe('Used for, since Tue 1 Dec, 2:40 pm (could not count all 24 hours): spotted · reel.read (1000 runs).');
    expect(await read(rows, 'aimech')).toBe('Used for, since Tue 1 Dec, 2:40 pm (could not count all 24 hours): no JICATE job.');
  });

  it('a failed read is said', async () => {
    for (const opts of [DOWN, THROWS]) expect(await read([], 'aiece', opts)).toBe('Used for: could not read.');
    expect(await read([run('a', 'b')], 'aiece', { maxRows: 0 })).toBe('Used for: could not read.');
    expect(usedForText(undefined)).toBe('Used for: could not read.');
  });
});

describe('readMacSignIn', () => {
  it('gives every feed newest first, nothing yet, no table, or a failure', async () => {
    const rows = [
      { runner: 'macusage-old', label: 'aimech', seen_at: ago(90 * MIN) },
      { runner: 'macusage-mac', label: 'aiece', seen_at: ago(5 * MIN) }
    ];
    expect(await readMacSignIn(fakeDb({ ai_mac_signin: rows }).admin)).toEqual({ kind: 'ok', rows: [rows[1], rows[0]] });
    expect(await readMacSignIn(fakeDb({}).admin)).toEqual({ kind: 'ok', rows: [] });
    for (const code of ['PGRST205', '42P01']) {
      expect(await readMacSignIn(fakeDb({}, { fail: () => ({ code, message: 'no such table' }) }).admin)).toEqual({ kind: 'missing' });
    }
    for (const opts of [DOWN, THROWS]) expect(await readMacSignIn(fakeDb({}, opts).admin)).toEqual({ kind: 'failed' });
  });

  it('with more feeds than are read, it keeps the newest', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ runner: `macusage-${i}`, label: 'aiece', seen_at: ago((30 - i) * MIN) }));
    const read = await readMacSignIn(fakeDb({ ai_mac_signin: rows }).admin);
    expect(read.kind === 'ok' && read.rows[0].runner).toBe('macusage-29');
  });
});

describe('readAccountUsers (one round of reads, kept for a minute)', () => {
  beforeEach(() => forgetAccountUsers());
  const LABELS = Array.from({ length: 9 }, (_, i) => `acc${i}`);

  it('asks three times for nine accounts, once per table, and not again within a minute', async () => {
    const db = fakeDb({});
    await readAccountUsers(db.admin, LABELS, [], NOW);
    expect(db.asked.map((a) => a.table).sort()).toEqual(['ai_account_key_fetches', 'ai_mac_signin', 'ai_usage']);
    expect(Math.max(...db.asked.map((a) => a.limit))).toBeLessThanOrEqual(1000);
    for (let t = 10_000; t < KEEP_MS; t += 10_000) await readAccountUsers(db.admin, [...LABELS].reverse(), [], NOW + t);
    expect(db.asked).toHaveLength(3);
    await readAccountUsers(db.admin, LABELS, [], NOW + KEEP_MS);
    expect(db.asked).toHaveLength(6);
  });

  it('two pages opened at once share one round', async () => {
    const db = fakeDb({});
    await Promise.all([readAccountUsers(db.admin, LABELS, [], NOW), readAccountUsers(db.admin, LABELS, [], NOW)]);
    expect(db.asked).toHaveLength(3);
  });

  it('asks again when an account was added, and never keeps a failed round', async () => {
    const db = fakeDb({});
    await readAccountUsers(db.admin, LABELS, [], NOW);
    expect((await readAccountUsers(db.admin, [...LABELS, 'new'], [], NOW + 1)).keyTakers.has('new')).toBe(true);
    expect(db.asked).toHaveLength(6);
    for (const table of ['ai_mac_signin', 'ai_account_key_fetches', 'ai_usage']) {
      forgetAccountUsers();
      let down = true;
      const flaky = fakeDb({}, { fail: (t) => (down && t === table ? { code: '57014', message: 'down' } : null) });
      await readAccountUsers(flaky.admin, LABELS, [], NOW);
      down = false;
      await readAccountUsers(flaky.admin, LABELS, [], NOW + 1);
      expect(flaky.asked, table).toHaveLength(6);
    }
  });

  it('keeps the account rows of the same round, so a newer reading does not make the Mac look unsaid', async () => {
    const db = fakeDb({ ai_mac_signin: [{ runner: 'macusage-mac', label: 'acc0', seen_at: ago(30 * MIN) }] });
    const before = [{ reported_by: 'macusage-mac', updated_at: ago(32 * MIN) }];
    await readAccountUsers(db.admin, LABELS, before, NOW);
    const again = await readAccountUsers(db.admin, LABELS, [{ reported_by: 'macusage-mac', updated_at: ago(MIN) }], NOW + 1000);
    expect(macView(again.mac, again.accounts, LABELS, NOW + 1000)).toMatchObject({ feeds: [{ kind: 'on' }] });
  });

  it('a read that hangs is given up after 5 seconds, said as failed, and not kept for the next page', async () => {
    for (const table of ['ai_mac_signin', 'ai_account_key_fetches', 'ai_usage']) {
      forgetAccountUsers();
      vi.useFakeTimers();
      try {
        let hangs = true;
        const db = fakeDb({}, { hangs: (t) => hangs && t === table });
        let got: Awaited<ReturnType<typeof readAccountUsers>> | null = null;
        const page = readAccountUsers(db.admin, ['acc0'], [], NOW).then((r) => (got = r));
        await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1);
        expect(got, table).toBeNull();
        await vi.advanceTimersByTimeAsync(1);
        const read = await page;
        const failed = [read.mac.kind, read.keyTakers.get('acc0')?.kind, read.usedFor.get('acc0')?.kind];
        expect(failed.filter((k) => k === 'failed'), table).toHaveLength(1);
        expect(failed[['ai_mac_signin', 'ai_account_key_fetches', 'ai_usage'].indexOf(table)], table).toBe('failed');
        hangs = false;
        await readAccountUsers(db.admin, ['acc0'], [], NOW + READ_TIMEOUT_MS);
        expect(db.asked, table).toHaveLength(6);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it('asks about no account when there is none', async () => {
    const db = fakeDb({});
    await readAccountUsers(db.admin, [], [], NOW);
    expect(db.asked.map((a) => a.table)).toEqual(['ai_mac_signin']);
  });
});

vi.spyOn(console, 'error').mockImplementation(() => {});
