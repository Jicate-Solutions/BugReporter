import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { boxLines, type BoxRow } from '@/lib/ai-engine/accounts-card';
import {
  keyTakersText,
  latestMacReading,
  MAC_FRESH_MS,
  macLine,
  macState,
  MAX_HOSTS,
  readKeyTakers,
  readMacSignIn,
  readUsedFor,
  usedForText,
  usersNow,
  type MacState
} from '@/lib/ai-engine/account-users';

/**
 * "How many computers are using this account, and who?" (Director, 1 Dec 2026).
 * Now, the last 24 hours and "used for" are three separate answers; a failed
 * read is always said and never shown as nobody; no line names a person.
 */

const NOW = Date.parse('2026-12-01T10:10:00Z'); // Tue 1 Dec, 3:40 pm in India
const MIN = 60_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const NO_MAC: MacState = { kind: 'never' };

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

describe('usersNow (computers on an account now)', () => {
  it('counts the computers and says which box the workers are on', () => {
    const lines = boxLines([box('Biometric'), box(B2)], FOUR, NOW);
    expect(usersNow('aiece', lines, NO_MAC, NOW)).toEqual({
      count: 2,
      text: '2 computers now: Box 1 (no JICATE workers), Box 2 (4 JICATE workers).'
    });
    // the workers' stale "account of the last job" counts for nothing
    expect(usersNow('aimech', lines, NO_MAC, NOW)).toEqual({ count: 0, text: 'No computer seen on it now.' });
  });

  it('a silent box is not counted and not called free: it is not known', () => {
    const row = box('Biometric', { agent_seen_at: ago(40 * MIN) });
    const lines = boxLines([row], [], NOW);
    expect(usersNow('aiece', lines, NO_MAC, NOW, {}, new Map([[row.host, row.agent_seen_at]]))).toEqual({
      count: 0,
      text: 'Not known now: Box 1 (last on this account, silent for 40 min).'
    });
  });

  it('a silent box with a live worker still counts, by its worker', () => {
    const lines = boxLines([box(B2, { agent_seen_at: ago(40 * MIN) })], FOUR.slice(0, 1), NOW);
    expect(usersNow('aiece', lines, NO_MAC, NOW).text).toBe('1 computer now: Box 2 (1 JICATE worker: jicate-1).');
  });

  it('one worker on a different account from its box is on its own line, and not on the box\'s', () => {
    const row = box(B2, { account: null, chosen_label: null });
    const lines = boxLines([row], [worker('jicate-1', B2, 'aiece'), worker('jicate-2', B2, 'aimech')], NOW);
    expect(usersNow('aiece', lines, NO_MAC, NOW).text).toBe('1 computer now: Box 2 (1 JICATE worker).');
    expect(usersNow('aimech', lines, NO_MAC, NOW).text).toBe('1 computer now: Box 2 (only 1 JICATE worker: jicate-2).');
  });

  it('a box on the account whose only worker is elsewhere says so', () => {
    const lines = boxLines([box(B2, { account: null, chosen_label: null })], [worker('jicate-1', B2, 'aimech')], NOW);
    expect(usersNow('aiece', lines, NO_MAC, NOW).text).toBe('1 computer now: Box 2 (no JICATE worker on this account).');
  });

  it('a worker that picks at each job, and a box that has not reported, are not known', () => {
    const lines = boxLines([box('Biometric', { applied_label: null, applied_at: null })], [worker('jicate-9', 'LAB-PC-7')], NOW);
    expect(usersNow('aiece', lines, NO_MAC, NOW)).toEqual({
      count: 0,
      text:
        'Not known now: Box 1 (has not said which account it is on), 1 JICATE worker on LAB-PC-7 (the account is picked at each job).'
    });
  });

  it('an account nothing is known about: no computer SEEN, never "not in use"', () => {
    const { text } = usersNow('brand-new', boxLines([box(B2)], FOUR, NOW), NO_MAC, NOW);
    expect(text).toBe('No computer seen on it now.');
    expect(text).not.toMatch(/not in use/i);
  });

  it('a failed read is said, and never becomes "no computer"', () => {
    const lines = boxLines([], FOUR, NOW);
    const boxes = usersNow('aiece', lines, NO_MAC, NOW, { boxes: true });
    expect(boxes).toEqual({ count: 0, text: 'Could not read the boxes just now.' });
    const workers = usersNow('aiece', boxLines([box(B2)], [], NOW), NO_MAC, NOW, { workers: true });
    expect(workers.text).toBe('1 computer now: Box 2. Could not read the JICATE workers just now.');
    const none = usersNow('aimech', boxLines([box(B2)], [], NOW), { kind: 'failed' }, NOW, { workers: true });
    expect(none.text).toBe('Could not read the JICATE workers and the Mac just now.');
  });
});

describe('the Mac', () => {
  const read = (label: string | null, msAgo: number) => ({ kind: 'ok' as const, row: { label, seen_at: ago(msAgo) } });
  const lines = boxLines([box(B2)], FOUR, NOW);

  it('counts as a computer on the account of its latest push, with the time of that push', () => {
    const mac = macState(read('aiece', 10 * MIN), ago(12 * MIN), NOW);
    expect(usersNow('aiece', lines, mac, NOW)).toEqual({
      count: 2,
      text: '2 computers now: Box 2 (4 JICATE workers), the Mac (push of Tue 1 Dec, 3:30 pm).'
    });
    expect(usersNow('aimech', lines, mac, NOW).count).toBe(0);
    expect(macLine(mac)).toBeNull();
  });

  it('a push older than 45 minutes is not known now', () => {
    expect(macState(read('aiece', MAC_FRESH_MS), null, NOW).kind).toBe('on');
    const mac = macState(read('aimech', MAC_FRESH_MS + 1000), null, NOW);
    expect(usersNow('aimech', lines, mac, NOW)).toEqual({
      count: 0,
      text: 'Not known now: the Mac (last push Tue 1 Dec, 2:54 pm was on this account).'
    });
    expect(macLine(mac)).toBe('The Mac: not known now. Its latest push that named its account was Tue 1 Dec, 2:54 pm.');
  });

  it('a later push that named no account takes the claim away', () => {
    const mac = macState(read('aiece', 30 * MIN), ago(5 * MIN), NOW);
    expect(mac).toEqual({ kind: 'unsaid' });
    expect(usersNow('aiece', [], mac, NOW).count).toBe(0);
    expect(macLine(mac)).toContain('did not say which account');
  });

  it('an account the Tower does not have is on nobody\'s line', () => {
    const mac = macState(read(null, 5 * MIN), null, NOW);
    expect(usersNow('aiece', [], mac, NOW).count).toBe(0);
    expect(macLine(mac)).toContain('an account that is not on this list');
  });

  it('no row, no table and a failed read are three different sentences', () => {
    const said = [macState({ kind: 'ok', row: null }, null, NOW), macState({ kind: 'missing' }, null, NOW), macState({ kind: 'failed' }, null, NOW)];
    expect(said.map((m) => m.kind)).toEqual(['never', 'missing', 'failed']);
    expect(new Set(said.map(macLine)).size).toBe(3);
    // Before the table exists the computers line reads as if the Mac was never mentioned.
    expect(usersNow('aiece', lines, said[1], NOW).text).toBe('1 computer now: Box 2 (4 JICATE workers).');
  });

  it('takes the newest reading the Mac itself handed in', () => {
    expect(
      latestMacReading([
        { reported_by: 'macusage-mac', updated_at: ago(40 * MIN) },
        { reported_by: 'macusage-mac', updated_at: ago(20 * MIN) },
        { reported_by: 'jicate-1', updated_at: ago(1 * MIN) },
        { reported_by: null, updated_at: ago(1 * MIN) }
      ])
    ).toBe(ago(20 * MIN));
    expect(latestMacReading([])).toBeNull();
  });
});

// ── the reads, against a small stand-in for the database ─────────────────────

type Row = Record<string, unknown>;
function fakeDb(tables: Record<string, Row[]>, fail: (table: string, row: Row) => unknown = () => null) {
  const asked: { table: string; limit: number }[] = [];
  const from = (table: string) => {
    const filters: ((r: Row) => boolean)[] = [];
    const eqs: Row = {};
    let order = '';
    const b = {
      select: () => b,
      eq: (c: string, v: unknown) => ((eqs[c] = v), filters.push((r) => r[c] === v), b),
      neq: (c: string, v: unknown) => (filters.push((r) => r[c] != null && r[c] !== v), b),
      is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), b),
      not: (c: string, _op: string, v: unknown) => (filters.push((r) => (r[c] ?? null) !== v), b),
      gte: (c: string, v: string) => (filters.push((r) => String(r[c]) >= v), b),
      order: (c: string) => ((order = c), b),
      limit: async (n: number) => {
        asked.push({ table, limit: n });
        const error = fail(table, eqs);
        if (error) return { data: null, error, count: null };
        const hits = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
        hits.sort((x, y) => (String(x[order]) < String(y[order]) ? 1 : -1));
        return { data: hits.slice(0, Math.min(n, 1000)), error: null, count: hits.length };
      }
    };
    return b;
  };
  return { admin: { from } as unknown as SupabaseClient, asked };
}

const took = (label: string, host: string | null, msAgo: number, granted = true): Row => ({
  label,
  host,
  granted,
  fetched_at: ago(msAgo)
});

describe('readKeyTakers (the last 24 hours)', () => {
  const read = async (rows: Row[], label = 'aiece') =>
    (await readKeyTakers(fakeDb({ ai_account_key_fetches: rows }).admin, [label], NOW)).get(label);

  it('names each computer once, with the last time it took the key', async () => {
    const t = await read([took('aiece', 'Biometric', 9 * MIN), took('aiece', 'Biometric', 10 * MIN), took('aiece', B2, 70 * MIN)]);
    expect(keyTakersText(t)).toBe(
      'Last 24 hours: 2 computers took its key: Box 1 (last Tue 1 Dec, 3:31 pm), Box 2 (last Tue 1 Dec, 2:30 pm).'
    );
  });

  it('a computer is not hidden behind thousands of newer rows of another one', async () => {
    const busy = Array.from({ length: 3000 }, (_, i) => took('aiece', 'Biometric', (i + 1) * 1000));
    const t = await read([...busy, took('aiece', B2, 20 * 60 * MIN)]);
    expect(t).toMatchObject({ kind: 'ok', hosts: [{ host: 'Biometric' }, { host: B2 }], more: false });
  });

  it('counts given keys only, of this account only, in the last 24 hours only', async () => {
    const t = await read([
      took('aiece', 'Biometric', MIN, false),
      took('aimech', 'Biometric', MIN),
      took('aiece', B2, 24 * 60 * MIN + 1000)
    ]);
    expect(keyTakersText(t)).toBe('Last 24 hours: no computer took its key.');
  });

  it('counts one computer in two spellings once, and never adds a nameless one to the count', async () => {
    const t = await read([took('aiece', 'BIOMETRIC', MIN), took('aiece', 'Biometric', 5 * MIN), took('aiece', null, 10 * MIN)]);
    expect(keyTakersText(t)).toBe(
      'Last 24 hours: 1 computer took its key: Box 1 (last Tue 1 Dec, 3:39 pm); also a computer that gave no name took it (last Tue 1 Dec, 3:30 pm).'
    );
    expect(keyTakersText(await read([took('aiece', null, 10 * MIN)]))).toBe(
      'Last 24 hours: a computer that gave no name took it (last Tue 1 Dec, 3:30 pm).'
    );
  });

  it('stops at a fixed number of computers and says "at least"', async () => {
    const rows = Array.from({ length: MAX_HOSTS + 3 }, (_, i) => took('aiece', `PC-${i}`, (i + 1) * MIN));
    const db = fakeDb({ ai_account_key_fetches: rows });
    const t = (await readKeyTakers(db.admin, ['aiece'], NOW)).get('aiece');
    expect(keyTakersText(t)).toContain(`at least ${MAX_HOSTS} computers`);
    expect(db.asked.length).toBeLessThanOrEqual(MAX_HOSTS + 2);
    expect(db.asked.every((a) => a.limit === 1)).toBe(true);
  });

  it('a failed read says so for that account only, whether it answers with an error or throws', async () => {
    for (const how of ['answers', 'throws'] as const) {
      const db = fakeDb({ ai_account_key_fetches: [took('aimech', B2, MIN)] }, (_t, eq) => {
        if (eq.label !== 'aiece') return null;
        if (how === 'throws') throw new Error('connection lost');
        return { code: '57014', message: 'down' };
      });
      const all = await readKeyTakers(db.admin, ['aiece', 'aimech'], NOW);
      expect(keyTakersText(all.get('aiece'))).toBe('Last 24 hours: could not read which computers took its key.');
      expect(keyTakersText(all.get('aimech'))).toContain('1 computer took its key: Box 2');
    }
    // no entry at all is not "none" either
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
  const read = async (rows: Row[]) => usedForText((await readUsedFor(fakeDb({ ai_usage: rows }).admin, ['aiece'], NOW)).get('aiece'));

  it('names the busiest apps and tasks, counts the rest, and leaves out test runs, old runs and other accounts', async () => {
    const times = (n: number, r: Row) => Array.from({ length: n }, () => r);
    const text = await read([
      ...times(5, run('spotted', 'reel.read')),
      ...times(3, run('venbro', 'quote.draft')),
      ...times(2, run('rigs', 'mail.sort')),
      run('elevar', 'note.short'),
      run(null, 'other.task'),
      run('control-tower', 'system.account_probe'),
      run('spotted', 'reel.read', { is_test: true }),
      run('spotted', 'reel.read', { invoked_at: ago(25 * 60 * MIN) }),
      run('spotted', 'reel.read', { account: 'aimech' })
    ]);
    expect(text).toBe(
      'Used for, last 24 hours: spotted · reel.read (5 runs), venbro · quote.draft (3 runs), rigs · mail.sort (2 runs), 2 other kinds of job (2 runs). Also 1 automatic key check.'
    );
  });

  it('no usage: no JICATE job, and a key check is not passed off as use', async () => {
    expect(await read([])).toBe('Used for, last 24 hours: no JICATE job.');
    expect(await read([run('control-tower', 'system.account_probe')])).toBe(
      'Used for, last 24 hours: no JICATE job. Also 1 automatic key check.'
    );
  });

  it('a day with more runs than one read returns says what was counted', async () => {
    const text = await read(Array.from({ length: 1500 }, () => run('spotted', 'reel.read')));
    expect(text).toBe('Used for, last 24 hours: spotted · reel.read (1000 runs) (counted in the newest 1000 of 1500 runs).');
    const checksFirst = [
      ...Array.from({ length: 1000 }, () => run('control-tower', 'system.account_probe')),
      run('spotted', 'reel.read', { invoked_at: ago(60 * MIN) })
    ];
    expect(await read(checksFirst)).not.toContain('no JICATE job');
  });

  it('a failed read is said', async () => {
    const db = fakeDb({}, () => ({ code: '57014', message: 'down' }));
    expect(usedForText((await readUsedFor(db.admin, ['aiece'], NOW)).get('aiece'))).toBe('Used for: could not read.');
    expect(usedForText(undefined)).toBe('Used for: could not read.');
  });
});

describe('readMacSignIn', () => {
  it('gives the newest row, nothing yet, no table, or a failure', async () => {
    const rows = [
      { runner: 'macusage-old', label: 'aimech', seen_at: ago(90 * MIN) },
      { runner: 'macusage-mac', label: 'aiece', seen_at: ago(5 * MIN) }
    ];
    expect(await readMacSignIn(fakeDb({ ai_mac_signin: rows }).admin)).toMatchObject({ kind: 'ok', row: { label: 'aiece' } });
    expect(await readMacSignIn(fakeDb({}).admin)).toEqual({ kind: 'ok', row: null });
    for (const code of ['PGRST205', '42P01']) {
      expect(await readMacSignIn(fakeDb({}, () => ({ code, message: 'no such table' })).admin)).toEqual({ kind: 'missing' });
    }
    expect(await readMacSignIn(fakeDb({}, () => ({ code: '57014', message: 'down' })).admin)).toEqual({ kind: 'failed' });
  });
});
