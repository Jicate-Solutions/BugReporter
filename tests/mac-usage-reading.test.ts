import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createHash } from 'crypto';
import { labelsToProbe, PROBE_AFTER_MS } from '@/lib/ai-engine/accounts';
import { checkEngineRunnerAuth } from '@/lib/ai-engine/runner-auth';
import { macReadingRow, macReadingSchema, MAC_READING_MAX_AGE_MS, MAC_SIGNIN_TIMEOUT_MS } from '@/lib/ai-engine/mac-usage';

/**
 * /api/internal/ai-engine/usage-reading: the Mac hands in a free usage reading.
 * Only a "macusage-*" token opens it, and that token opens nothing else. It
 * updates an existing account only (404 otherwise, nothing created), writes
 * only the fields given, never touches ai_account_secrets, keeps a newer
 * reading, and a stored reading stops the watch cron probing that account.
 * A stored reading is also added to the history (21 Nov 2026), and a history
 * failure never fails the reading.
 * A reading may carry the signed-in account's subscription details
 * (22 Nov 2026): the plan and the start date fill empty fields only, never
 * a typed one; paid extra use follows the Mac. A badly shaped subscription
 * is dropped and the reading is still stored.
 */

const MAC = 'M'.repeat(64);
const WORKER = 'W'.repeat(64);
const LANE = 'L'.repeat(64);
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

type Row = Record<string, unknown>;
const SUBSCRIPTION_COLUMNS = ['plan_name', 'subscription_started_on', 'extra_usage_on', 'billing_day', 'monthly_fee_inr', 'billing_note'];
const db = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  touched: [] as string[],
  writes: [] as { table: string; op: string; row: Row }[],
  /** How the history table (ai_account_readings) misbehaves: null = it works. */
  history: null as null | 'missing' | 'down' | 'throws',
  /** How a write of a subscription column misbehaves: null = it works. */
  subscription: null as null | 'missing' | 'down' | 'throws',
  /** Only writes of this column misbehave (null = every subscription column does). */
  subscriptionColumn: null as null | string,
  /** How the sign-in table (ai_mac_signin) misbehaves: null = it works. */
  signin: null as null | 'missing' | 'down' | 'throws' | 'hangs',
  /** How long each subscription write takes, in milliseconds. */
  slow: 0,
  /** The abort signal the last sign-in write was given. */
  signal: null as null | AbortSignal
}));

/** What the database does with an upsert: the conflict column decides which row is replaced, or left alone. False = nothing was written. */
function upsertSignIn(row: Row, options: Row = {}) {
  const rows = (db.tables.ai_mac_signin ??= []);
  const column = String(options.onConflict ?? 'runner');
  const hit = rows.find((r) => r[column] === row[column]);
  if (!hit) rows.push({ ...row });
  else if (!options.ignoreDuplicates) Object.assign(hit, row);
  else return false;
  return true;
}

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async () => ({ data: null, error: null }),
    from: (table: string) => {
      db.touched.push(table);
      const filters: ((r: Row) => boolean)[] = [];
      let patch: Row | null = null;
      const rows = () => (db.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
      const historyError = () => {
        if (table !== 'ai_account_readings' || !db.history) return null;
        if (db.history === 'throws') throw new Error('connection lost');
        return db.history === 'missing'
          ? { code: 'PGRST205', message: "Could not find the table 'public.ai_account_readings' in the schema cache" }
          : { code: '57014', message: 'down' };
      };
      const subscriptionError = () => {
        const columns = Object.keys(patch ?? {}).filter((k) => SUBSCRIPTION_COLUMNS.includes(k));
        if (!db.subscription || !columns.length) return null;
        if (db.subscriptionColumn && !columns.includes(db.subscriptionColumn)) return null;
        if (db.subscription === 'throws') throw new Error('connection lost');
        return db.subscription === 'missing'
          ? { code: 'PGRST204', message: "Could not find the 'plan_name' column of 'ai_accounts'" }
          : { code: '57014', message: 'down' };
      };
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), b),
        lt: (c: string, v: string) => (filters.push((r) => String(r[c]) < v), b),
        abortSignal: (signal: AbortSignal) => ((db.signal = signal), b),
        is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), b),
        // Only .not(column, 'is', value) is used: "is not that value", which an empty field also passes.
        not: (c: string, _op: string, v: unknown) => (filters.push((r) => (r[c] ?? null) !== v), b),
        update: (row: Row) => ((patch = row), b),
        upsert: (row: Row, options?: Row) => {
          const write = async () => {
            if (table === 'ai_mac_signin' && db.signin) {
              if (db.signin === 'throws') throw new Error('connection lost');
              if (db.signin === 'hangs') return new Promise(() => {});
              return { error: { code: db.signin === 'missing' ? 'PGRST205' : '57014', message: db.signin } };
            }
            if (table !== 'ai_mac_signin' || upsertSignIn(row, options)) db.writes.push({ table, op: 'upsert', row });
            return { error: null };
          };
          return { abortSignal: (signal: AbortSignal) => ((db.signal = signal), write()) };
        },
        insert: async (row: Row) => {
          const error = historyError();
          if (error) return { error };
          db.writes.push({ table, op: 'insert', row });
          (db.tables[table] ??= []).push({ ...row });
          return { error: null };
        },
        // The history's "newest row of this account" read: newest first.
        order: () => b,
        limit: () => b,
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
          new Promise((ok) => {
            if (patch) {
              // An update awaited as it is (no row asked back): every matching row is changed, none is fine.
              const error = subscriptionError();
              if (error) return ok({ data: null, error });
              const isSubscription = Object.keys(patch).some((k) => SUBSCRIPTION_COLUMNS.includes(k));
              if (db.slow && isSubscription) return setTimeout(() => ok({ data: null, error: null }), db.slow);
              const hits = rows();
              for (const hit of hits) Object.assign(hit, patch);
              if (hits.length) db.writes.push({ table, op: 'update', row: patch });
              return ok({ data: null, error: null });
            }
            const error = historyError();
            const newestFirst = [...rows()].sort((x, y) => (String(x.read_at) < String(y.read_at) ? 1 : -1));
            ok(error ? { data: null, error } : { data: newestFirst, error: null });
          }).then(res, rej),
        maybeSingle: async () => {
          const hit = rows()[0] ?? null;
          if (patch && hit) {
            Object.assign(hit, patch);
            db.writes.push({ table, op: 'update', row: patch });
          }
          return { data: hit, error: null };
        }
      };
      return b;
    }
  })
}));

const { POST } = await import('@/app/api/internal/ai-engine/usage-reading/route');

const NOW_S = () => Math.floor(Date.now() / 1000);
const req = (body: unknown, token = MAC) =>
  new NextRequest('http://x/api/internal/ai-engine/usage-reading', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
const reading = (over: Row = {}) => ({
  label: 'ainursing',
  seven_day_util: 1,
  seven_day_resets_at: NOW_S() + 3 * 86400,
  read_at: NOW_S() - 60,
  source: 'mac',
  ...over
});
/** The writes to the accounts and their history, without the Mac's sign-in row (tested on its own at the end). */
const accountWrites = () => db.writes.filter((w) => w.table !== 'ai_mac_signin');
const account = (label: string) => db.tables.ai_accounts.find((r) => r.label === label)!;

let FH_RESET = '';
beforeEach(() => {
  FH_RESET = new Date(Date.now() + 60 * 60_000).toISOString();
  db.touched = [];
  db.writes = [];
  db.history = null;
  db.subscription = null;
  db.subscriptionColumn = null;
  db.signin = null;
  db.slow = 0;
  db.tables = {
    ai_runner_tokens: [
      { runner: 'macusage-mac', token_sha256: sha(MAC), revoked_at: null },
      { runner: 'box1-w1', token_sha256: sha(WORKER), revoked_at: null },
      { runner: 'maxlane-box1', token_sha256: sha(LANE), revoked_at: null }
    ],
    ai_accounts: [
      {
        label: 'ainursing',
        priority: 2,
        five_hour_util: 0.3,
        seven_day_util: 1,
        five_hour_resets_at: FH_RESET,
        seven_day_resets_at: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
        overage_enabled: false,
        reported_by: 'box1-w1',
        updated_at: new Date(Date.now() - 2 * 60 * 60_000).toISOString()
      },
      { label: 'aimech', priority: 1, updated_at: null }
    ]
  };
});

describe('who may use it', () => {
  it('refuses a worker token and a lane token', async () => {
    for (const t of [WORKER, LANE]) {
      const res = await POST(req(reading(), t));
      expect(res.status).toBe(403);
      expect((await res.json()).error.code).toBe('NOT_A_USAGE_TOKEN');
    }
    expect(db.writes).toEqual([]);
  });

  it('refuses no token and an unknown token', async () => {
    expect((await POST(req(reading(), ''))).status).toBe(401);
    expect((await POST(req(reading(), 'X'.repeat(64)))).status).toBe(401);
  });

  it('the Mac token is refused on the job routes and the lane route', async () => {
    const { createAdminClient } = await import('@/lib/supabase/admin');
    const admin = createAdminClient() as never;
    const r = () => new Request('http://x', { headers: { authorization: `Bearer ${MAC}` } });
    const job = await checkEngineRunnerAuth(r(), admin);
    expect(job.ok).toBe(false);
    if (!job.ok) {
      expect(job.response.status).toBe(403);
      expect((await job.response.json()).error.code).toBe('USAGE_TOKEN_NOT_ACCEPTED');
    }
    const lane = await checkEngineRunnerAuth(r(), admin, { lane: true });
    expect(lane.ok).toBe(false);
    if (!lane.ok) expect((await lane.response.json()).error.code).toBe('NOT_A_LANE_TOKEN');
  });

  it('worker and lane tokens still pass where they did', async () => {
    const { createAdminClient } = await import('@/lib/supabase/admin');
    const admin = createAdminClient() as never;
    const r = (t: string) => new Request('http://x', { headers: { authorization: `Bearer ${t}` } });
    expect(await checkEngineRunnerAuth(r(WORKER), admin)).toEqual({ ok: true, runner: 'box1-w1' });
    expect(await checkEngineRunnerAuth(r(LANE), admin, { lane: true })).toEqual({ ok: true, runner: 'maxlane-box1' });
  });
});

describe('what it writes', () => {
  it('stores the weekly reading of an existing account, stamped with when the Mac read it', async () => {
    const body = reading();
    const res = await POST(req(body));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'stored' });
    const a = account('ainursing');
    expect(a.seven_day_util).toBe(1);
    expect(a.seven_day_resets_at).toBe(new Date(body.seven_day_resets_at * 1000).toISOString());
    expect(a.updated_at).toBe(new Date(body.read_at * 1000).toISOString());
    expect(a.reported_by).toBe('macusage-mac');
  });

  it('leaves the 5-hour reading, overage and priority alone when the Mac has no 5-hour number', async () => {
    await POST(req(reading()));
    const a = account('ainursing');
    expect(a.five_hour_util).toBe(0.3);
    expect(a.five_hour_resets_at).toBe(FH_RESET);
    expect(a.overage_enabled).toBe(false);
    expect(a.priority).toBe(2);
  });

  it('stores the 5-hour reading when given', async () => {
    const at = NOW_S() + 3600;
    await POST(req(reading({ five_hour_util: 0.11, five_hour_resets_at: at })));
    expect(account('ainursing').five_hour_util).toBe(0.11);
    expect(account('ainursing').five_hour_resets_at).toBe(new Date(at * 1000).toISOString());
  });

  it('fills an account that never had a reading', async () => {
    expect((await (await POST(req(reading({ label: 'aimech' })))).json()).status).toBe('stored');
    expect(account('aimech').seven_day_util).toBe(1);
  });

  it('never creates an account and never touches the keys table', async () => {
    const res = await POST(req(reading({ label: 'director' })));
    expect(res.status).toBe(404);
    expect(db.tables.ai_accounts.map((r) => r.label)).toEqual(['ainursing', 'aimech']);
    expect(db.writes).toEqual([]);
    await POST(req(reading()));
    expect(db.touched).not.toContain('ai_account_secrets');
    // The reading itself is an update of the account; the only other write is its history row.
    expect(db.writes.map((w) => `${w.op} ${w.table}`)).toEqual(['update ai_accounts', 'insert ai_account_readings']);
  });

  it('keeps a newer stored reading', async () => {
    account('ainursing').updated_at = new Date().toISOString();
    const res = await POST(req(reading()));
    expect(await res.json()).toEqual({ status: 'kept_newer' });
    expect(db.writes).toEqual([]);
    expect(account('ainursing').seven_day_util).toBe(1);
  });

  it('re-sending the same reading changes nothing', async () => {
    const body = reading();
    await POST(req(body));
    db.writes = [];
    expect(await (await POST(req(body))).json()).toEqual({ status: 'kept_newer' });
    expect(db.writes).toEqual([]);
  });

  it('refuses a stale or future reading, and a bad body', async () => {
    const stale = await POST(req(reading({ read_at: NOW_S() - 21 * 60 })));
    expect(stale.status).toBe(422);
    expect((await stale.json()).error.code).toBe('STALE_READING');
    const future = await POST(req(reading({ read_at: NOW_S() + 10 * 60 })));
    expect((await future.json()).error.code).toBe('FUTURE_READING');
    for (const bad of [
      reading({ label: 'default' }),
      reading({ label: 'auto' }),
      reading({ label: 'Bad Label' }),
      reading({ source: 'box' }),
      reading({ seven_day_util: -0.1 }),
      reading({ seven_day_resets_at: undefined })
    ]) {
      expect((await POST(req(bad))).status).toBe(400);
    }
    expect(db.writes).toEqual([]);
  });
});

describe('the history of readings (21 Nov 2026)', () => {
  const history = () => db.writes.filter((w) => w.table === 'ai_account_readings');

  it('adds a stored reading to the history, stamped with when the Mac read it', async () => {
    const body = reading();
    expect(await (await POST(req(body))).json()).toEqual({ status: 'stored' });
    expect(history()).toHaveLength(1);
    expect(history()[0].row).toEqual({
      label: 'ainursing',
      five_hour_util: null,
      seven_day_util: 1,
      five_hour_resets_at: null,
      seven_day_resets_at: new Date(body.seven_day_resets_at * 1000).toISOString(),
      reported_by: 'macusage-mac',
      read_at: new Date(body.read_at * 1000).toISOString()
    });
  });

  it('keeps the 5-hour number in the history when the Mac gave one', async () => {
    const at = NOW_S() + 3600;
    await POST(req(reading({ five_hour_util: 0.11, five_hour_resets_at: at })));
    expect(history()[0].row).toMatchObject({ five_hour_util: 0.11, five_hour_resets_at: new Date(at * 1000).toISOString() });
  });

  it('adds nothing for a reading that was not stored', async () => {
    account('ainursing').updated_at = new Date().toISOString();
    expect(await (await POST(req(reading()))).json()).toEqual({ status: 'kept_newer' });
    await POST(req(reading({ label: 'director' })));
    await POST(req(reading({ read_at: NOW_S() - 21 * 60 })));
    expect(history()).toEqual([]);
  });

  it('does not add the same values twice within 10 minutes, and does add a changed value', async () => {
    await POST(req(reading({ seven_day_util: 0.5, read_at: NOW_S() - 300 })));
    await POST(req(reading({ seven_day_util: 0.5, read_at: NOW_S() - 120 })));
    expect(history()).toHaveLength(1);
    await POST(req(reading({ seven_day_util: 0.51, read_at: NOW_S() - 60 })));
    expect(history().map((w) => w.row.seven_day_util)).toEqual([0.5, 0.51]);
    // Both later readings were still stored as the account's latest.
    expect(account('ainursing').seven_day_util).toBe(0.51);
  });

  it('still stores the reading when the history table does not exist yet, cannot be reached, or throws', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const state of ['missing', 'down', 'throws'] as const) {
        db.history = state;
        account('ainursing').updated_at = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
        const res = await POST(req(reading({ seven_day_util: 0.7 })));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ status: 'stored' });
        expect(account('ainursing').seven_day_util).toBe(0.7);
      }
      expect(history()).toEqual([]);
      // A table that is simply not there yet is not worth a log line; the other two are.
      expect(logged).toHaveBeenCalledTimes(2);
    } finally {
      logged.mockRestore();
    }
  });
});

describe('review fixes (W12, PR #97)', () => {
  const status = async (body: unknown) => (await POST(req(body))).status;

  it('1. a reading without read_at is refused with 400, not treated as fresh', async () => {
    const body: Row = reading();
    delete body.read_at;
    const res = await POST(req(body));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('BAD_REQUEST');
    expect(await status(reading({ read_at: null }))).toBe(400);
    expect(db.writes).toEqual([]);
  });

  it('2. a reset time more than 8 days ahead is a 400, never a 500', async () => {
    expect(await status(reading({ seven_day_resets_at: 1e15 }))).toBe(400);
    expect(await status(reading({ seven_day_resets_at: Number.MAX_SAFE_INTEGER }))).toBe(400);
    expect(await status(reading({ seven_day_resets_at: NOW_S() + 9 * 86400 }))).toBe(400);
    expect(await status(reading({ five_hour_util: 0.1, five_hour_resets_at: 1e15 }))).toBe(400);
    expect(db.writes).toEqual([]);
    expect(await status(reading({ seven_day_resets_at: NOW_S() + 7 * 86400 + 3600 }))).toBe(200);
  });

  it('3. the 5-hour number and its reset time come together or not at all', async () => {
    expect(await status(reading({ five_hour_util: 0.2 }))).toBe(400);
    expect(await status(reading({ five_hour_resets_at: NOW_S() + 3600 }))).toBe(400);
    expect(await status(reading({ five_hour_util: 0.2, five_hour_resets_at: null }))).toBe(400);
    expect(db.writes).toEqual([]);
    expect(await status(reading({ five_hour_util: null, five_hour_resets_at: null }))).toBe(200);
    expect(account('ainursing').five_hour_util).toBe(0.3);
  });

  it('4. utilisation is capped at 1 (the scale is 0-1)', async () => {
    expect(await status(reading({ seven_day_util: 1.01 }))).toBe(400);
    expect(await status(reading({ seven_day_util: 10 }))).toBe(400);
    expect(await status(reading({ five_hour_util: 1.5, five_hour_resets_at: NOW_S() + 3600 }))).toBe(400);
    expect(db.writes).toEqual([]);
    expect(await status(reading({ seven_day_util: 1 }))).toBe(200);
  });
});

describe('a Mac reading stops the paid probe', () => {
  it('a full account with a fresh Mac reading is not probed; without one it is not probed either, but stays stale', async () => {
    const now = Date.now();
    const labels = ['default', 'ainursing', 'aimech'];
    // Before: ainursing read 2 h ago at 100% → skipped as full, so its number never refreshes.
    expect(labelsToProbe(db.tables.ai_accounts as never, labels, now)).toEqual(['aimech']);
    await POST(req(reading()));
    await POST(req(reading({ label: 'aimech', seven_day_util: 0.85 })));
    // After: both have a reading under 15 minutes old → no probe job for either.
    expect(labelsToProbe(db.tables.ai_accounts as never, labels, now)).toEqual([]);
    // 15 minutes on, aimech (not full) is due again unless the Mac pushed since.
    expect(labelsToProbe(db.tables.ai_accounts as never, labels, now + PROBE_AFTER_MS + 60_000)).toEqual(['aimech']);
  });
});

describe('macReadingRow', () => {
  const now = Date.parse('2026-11-18T07:30:00Z');
  const base = {
    label: 'aimech',
    seven_day_util: 0.85,
    seven_day_resets_at: 1_800_000_000,
    read_at: Math.floor(now / 1000) - 60,
    source: 'mac' as const
  };

  it('stamps updated_at with read_at', () => {
    const out = macReadingRow(base, 'macusage-mac', now);
    expect(out.ok && out.row.updated_at).toBe('2026-11-18T07:29:00.000Z');
  });

  it('accepts a reading exactly 20 minutes old, refuses one a second older', () => {
    const at = (ms: number) => ({ ...base, read_at: Math.floor((now - ms) / 1000) });
    expect(macReadingRow(at(MAC_READING_MAX_AGE_MS), 'm', now).ok).toBe(true);
    expect(macReadingRow(at(MAC_READING_MAX_AGE_MS + 1000), 'm', now)).toEqual({ ok: false, reason: 'stale' });
  });

  it('omits 5-hour fields that were not given', () => {
    const out = macReadingRow({ ...base, five_hour_util: null }, 'm', now);
    expect(out.ok && Object.keys(out.row).sort()).toEqual(
      ['reported_by', 'seven_day_resets_at', 'seven_day_util', 'updated_at'].sort()
    );
  });
});

describe('labelsToProbe and updated_at', () => {
  it('skips any account whose reading is under 15 minutes old, full or not', () => {
    const now = Date.parse('2026-11-18T07:30:00Z');
    const r = (label: string, week: number, agoMs: number) => ({
      label,
      priority: 1,
      five_hour_util: null,
      seven_day_util: week,
      five_hour_resets_at: null,
      seven_day_resets_at: '2026-11-20T00:00:00Z',
      updated_at: new Date(now - agoMs).toISOString()
    });
    const readings = [r('full', 1, 5 * 60_000), r('half', 0.5, 5 * 60_000), r('old', 0.5, PROBE_AFTER_MS + 1)];
    expect(labelsToProbe(readings, ['full', 'half', 'old'], now)).toEqual(['old']);
  });
});

describe('subscription details from the Mac (22 Nov 2026)', () => {
  const SUB = { plan: 'Max 20x', started_on: '2024-03-05', extra_use: false };
  const subWrites = () => db.writes.filter((w) => Object.keys(w.row).some((k) => SUBSCRIPTION_COLUMNS.includes(k)));

  it('fills the empty plan, start date and paid extra use, and nothing else', async () => {
    const res = await POST(req(reading({ subscription: SUB })));
    expect(await res.json()).toEqual({ status: 'stored' });
    const a = account('ainursing');
    expect(a.plan_name).toBe('Max 20x');
    expect(a.subscription_started_on).toBe('2024-03-05');
    expect(a.extra_usage_on).toBe(false);
    // One column per write, and never the fee, the billing day or the note.
    expect(subWrites().map((w) => w.row)).toEqual([
      { plan_name: 'Max 20x' },
      { subscription_started_on: '2024-03-05' },
      { extra_usage_on: false }
    ]);
    for (const c of ['billing_day', 'monthly_fee_inr', 'billing_note']) expect(a[c]).toBeUndefined();
    // The reading is settled first; the subscription fields come after it.
    expect(accountWrites().map((w) => Object.keys(w.row)[0])).toEqual([
      'seven_day_util',
      'label',
      'plan_name',
      'subscription_started_on',
      'extra_usage_on'
    ]);
    expect(a.priority).toBe(2);
    expect(db.touched).not.toContain('ai_account_secrets');
  });

  it('never changes a plan, a start date, a billing day or a fee that is already there', async () => {
    Object.assign(account('ainursing'), {
      plan_name: 'Team plan (typed)',
      subscription_started_on: '2025-01-10',
      extra_usage_on: false,
      billing_day: 12,
      monthly_fee_inr: 24000
    });
    expect((await POST(req(reading({ subscription: SUB })))).status).toBe(200);
    const a = account('ainursing');
    expect(a.plan_name).toBe('Team plan (typed)');
    expect(a.subscription_started_on).toBe('2025-01-10');
    expect(a.extra_usage_on).toBe(false);
    expect(a.billing_day).toBe(12);
    expect(a.monthly_fee_inr).toBe(24000);
    expect(subWrites()).toEqual([]);
  });

  describe('paid extra use follows the Mac (review of #103)', () => {
    const push = (extra_use: boolean) => POST(req(reading({ subscription: { extra_use } })));

    it('fills it when it is empty', async () => {
      await push(true);
      expect(account('ainursing').extra_usage_on).toBe(true);
      expect(subWrites().map((w) => w.row)).toEqual([{ extra_usage_on: true }]);
    });

    it('off in the Tower, on at the Mac: it becomes on', async () => {
      account('ainursing').extra_usage_on = false;
      await push(true);
      expect(account('ainursing').extra_usage_on).toBe(true);
      expect(subWrites().map((w) => w.row)).toEqual([{ extra_usage_on: true }]);
    });

    it('on in the Tower, off at the Mac: it becomes off', async () => {
      account('ainursing').extra_usage_on = true;
      await push(false);
      expect(account('ainursing').extra_usage_on).toBe(false);
      expect(subWrites().map((w) => w.row)).toEqual([{ extra_usage_on: false }]);
    });

    it('the same value again writes nothing', async () => {
      for (const same of [true, false]) {
        account('ainursing').extra_usage_on = same;
        account('ainursing').updated_at = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
        db.writes = [];
        expect((await push(same)).status).toBe(200);
        expect(account('ainursing').extra_usage_on).toBe(same);
        expect(subWrites()).toEqual([]);
      }
    });

    it('the plan and the start date beside it still fill empty fields only', async () => {
      Object.assign(account('ainursing'), { plan_name: 'Typed plan', subscription_started_on: '2025-01-10', extra_usage_on: true });
      await POST(req(reading({ subscription: SUB })));
      expect(account('ainursing')).toMatchObject({ plan_name: 'Typed plan', subscription_started_on: '2025-01-10', extra_usage_on: false });
      expect(subWrites().map((w) => w.row)).toEqual([{ extra_usage_on: false }]);
    });

    it('never touches another account', async () => {
      account('aimech').extra_usage_on = true;
      await push(false);
      expect(account('aimech').extra_usage_on).toBe(true);
    });
  });

  it('one field that cannot be written does not stop the others', async () => {
    for (const how of ['down', 'throws', 'missing'] as const) {
      for (const column of ['plan_name', 'subscription_started_on', 'extra_usage_on']) {
        const a = account('ainursing');
        for (const c of SUBSCRIPTION_COLUMNS) delete a[c];
        a.updated_at = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
        db.subscription = how;
        db.subscriptionColumn = column;
        expect((await POST(req(reading({ subscription: SUB })))).status, `${how} ${column}`).toBe(200);
        const want: Row = { plan_name: 'Max 20x', subscription_started_on: '2024-03-05', extra_usage_on: false };
        delete want[column];
        expect(a[column], `${how} ${column}`).toBeUndefined();
        expect(a, `${how} ${column}`).toMatchObject(want);
      }
    }
  });

  it('fills only the fields that are empty when some were typed', async () => {
    account('ainursing').plan_name = 'Typed plan';
    await POST(req(reading({ subscription: SUB })));
    expect(account('ainursing').plan_name).toBe('Typed plan');
    expect(account('ainursing').subscription_started_on).toBe('2024-03-05');
    expect(account('ainursing').extra_usage_on).toBe(false);
  });

  it('writes only the parts it was given', async () => {
    await POST(req(reading({ subscription: { plan: 'Max 5x' } })));
    expect(subWrites().map((w) => w.row)).toEqual([{ plan_name: 'Max 5x' }]);
    db.writes = [];
    await POST(req(reading({ label: 'aimech', subscription: {} })));
    expect(subWrites()).toEqual([]);
  });

  it('still fills them when the reading itself is answered kept_newer', async () => {
    account('ainursing').updated_at = new Date().toISOString();
    const res = await POST(req(reading({ subscription: SUB })));
    expect(await res.json()).toEqual({ status: 'kept_newer' });
    expect(account('ainursing').plan_name).toBe('Max 20x');
    // The usage reading and its time are untouched.
    expect(account('ainursing').seven_day_util).toBe(1);
    expect(db.writes.every((w) => !('updated_at' in w.row))).toBe(true);
  });

  it('leaves out a start date that is still in the future', async () => {
    const nextYear = `${new Date().getUTCFullYear() + 1}-06-01`;
    expect((await POST(req(reading({ subscription: { plan: 'Max 20x', started_on: nextYear } })))).status).toBe(200);
    expect(account('ainursing').plan_name).toBe('Max 20x');
    expect(account('ainursing').subscription_started_on).toBeUndefined();
  });

  it('a failed subscription write never fails the reading', async () => {
    for (const how of ['missing', 'down', 'throws'] as const) {
      db.subscription = how;
      account('ainursing').updated_at = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
      const res = await POST(req(reading({ seven_day_util: 0.7, subscription: SUB })));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'stored' });
      expect(account('ainursing').seven_day_util).toBe(0.7);
      expect(account('ainursing').plan_name).toBeUndefined();
    }
  });

  it('drops a badly shaped subscription and still stores the reading', async () => {
    let util = 0.5;
    for (const bad of [
      'Max 20x',
      null,
      [],
      { plan: '' },
      { plan: '   ' },
      { plan: ' Max 20x' },
      { plan: 'x'.repeat(41) },
      { plan: 20 },
      { started_on: '2024-3-5' },
      { started_on: '2024-02-30' },
      { started_on: '1999-12-31' },
      { started_on: '2024-03-05T10:00:00Z' },
      { extra_use: 'yes' },
      { extra_use: null },
      { plan: 'Max 20x', monthly_fee_inr: 1 },
      { plan: 'Max 20x', billing_day: 5 },
      { plan: 'Max 20x', email: 'x' }
    ]) {
      util = Math.round((util + 0.01) * 100) / 100;
      account('ainursing').updated_at = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
      const res = await POST(req(reading({ seven_day_util: util, subscription: bad })));
      expect(res.status, JSON.stringify(bad)).toBe(200);
      expect(await res.json()).toEqual({ status: 'stored' });
      expect(account('ainursing').seven_day_util, JSON.stringify(bad)).toBe(util);
    }
    // Not even the good half of a bad subscription is written.
    expect(subWrites()).toEqual([]);
    for (const c of SUBSCRIPTION_COLUMNS) expect(account('ainursing')[c]).toBeUndefined();
  });

  it('a bad reading is still a 400, with a good subscription or a bad one, and writes nothing', async () => {
    for (const subscription of [SUB, { plan: '' }, undefined]) {
      for (const over of [{ seven_day_util: 2 }, { read_at: undefined }, { label: 'Bad Label' }, { source: 'box' }]) {
        expect((await POST(req(reading({ ...over, subscription })))).status, JSON.stringify(over)).toBe(400);
      }
    }
    for (const notAnObject of ['x', 5, null, [reading({ subscription: SUB })]]) {
      expect((await POST(req(notAnObject))).status).toBe(400);
    }
    expect(db.writes).toEqual([]);
  });

  it('a reading with no subscription is accepted as before', () => {
    expect(macReadingSchema.safeParse(reading()).success).toBe(true);
    expect(macReadingSchema.safeParse(reading({ subscription: SUB })).success).toBe(true);
  });

  it('worker and lane tokens are still refused, subscription or not', async () => {
    for (const t of [WORKER, LANE]) {
      const res = await POST(req(reading({ subscription: SUB }), t));
      expect(res.status).toBe(403);
      expect((await res.json()).error.code).toBe('NOT_A_USAGE_TOKEN');
    }
    expect((await POST(req(reading({ subscription: SUB }), ''))).status).toBe(401);
    expect(db.writes).toEqual([]);
    expect(account('ainursing').plan_name).toBeUndefined();
  });

  it('a label the Tower does not have gets nothing', async () => {
    expect((await POST(req(reading({ label: 'director', subscription: SUB })))).status).toBe(404);
    expect(accountWrites()).toEqual([]);
  });
});

describe('a subscription with no reading (23 Nov 2026)', () => {
  const SUB = { plan: 'Max 20x', started_on: '2024-03-05', extra_use: false };
  const alone = (over: Row = {}) => ({ label: 'ainursing', source: 'mac', subscription: SUB, ...over });
  const READING_COLUMNS = ['seven_day_util', 'seven_day_resets_at', 'five_hour_util', 'five_hour_resets_at', 'reported_by', 'updated_at'];

  it('fills the subscription fields and stores no reading: no usage column, no history row, updated_at unmoved', async () => {
    const before = { ...account('ainursing') };
    const res = await POST(req(alone()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'subscription_only' });
    const a = account('ainursing');
    expect(a.plan_name).toBe('Max 20x');
    expect(a.subscription_started_on).toBe('2024-03-05');
    expect(a.extra_usage_on).toBe(false);
    for (const c of [...READING_COLUMNS, 'priority', 'overage_enabled']) expect(a[c], c).toEqual(before[c]);
    expect(accountWrites().map((w) => w.row)).toEqual([{ plan_name: 'Max 20x' }, { subscription_started_on: '2024-03-05' }, { extra_usage_on: false }]);
    expect(db.touched).not.toContain('ai_account_readings');
    expect(db.touched).not.toContain('ai_account_secrets');
    expect(db.tables.ai_account_readings ?? []).toEqual([]);
  });

  it('an account that never had a reading still has none afterwards', async () => {
    expect(await (await POST(req(alone({ label: 'aimech' })))).json()).toEqual({ status: 'subscription_only' });
    expect(account('aimech').plan_name).toBe('Max 20x');
    expect(account('aimech').updated_at).toBeNull();
    expect(account('aimech').seven_day_util).toBeUndefined();
  });

  it('keeps the same rules: a typed plan and start date stay, paid extra use follows the Mac', async () => {
    Object.assign(account('ainursing'), { plan_name: 'Team', subscription_started_on: '2023-01-01', extra_usage_on: false });
    await POST(req(alone({ subscription: { ...SUB, extra_use: true } })));
    const a = account('ainursing');
    expect(a.plan_name).toBe('Team');
    expect(a.subscription_started_on).toBe('2023-01-01');
    expect(a.extra_usage_on).toBe(true);
  });

  it('a badly shaped subscription is dropped: 200, nothing written, and the next item is not affected', async () => {
    for (const bad of ['Max 20x', null, [], { plan: '' }, { started_on: '2024-02-30' }, { plan: 'Max 20x', monthly_fee_inr: 1 }]) {
      const res = await POST(req(alone({ subscription: bad })));
      expect(res.status, JSON.stringify(bad)).toBe(200);
      expect(await res.json()).toEqual({ status: 'subscription_dropped' });
    }
    expect(db.writes).toEqual([]);
    expect(await (await POST(req(reading({ label: 'aimech' })))).json()).toEqual({ status: 'stored' });
    expect(await (await POST(req(alone()))).json()).toEqual({ status: 'subscription_only' });
  });

  it('a failed subscription write still answers 200', async () => {
    db.subscription = 'down';
    expect((await POST(req(alone()))).status).toBe(200);
    db.subscription = 'throws';
    expect((await POST(req(alone()))).status).toBe(200);
  });

  it('a half-given or stale reading is never taken as subscription-only', async () => {
    for (const over of [
      { read_at: NOW_S() - 60 },
      { seven_day_util: 0.5 },
      { seven_day_util: 0.5, seven_day_resets_at: NOW_S() + 86400 },
      { five_hour_util: 0.1 },
      { extra: 1 },
      { source: 'box' },
      { label: 'Bad Label' },
      { label: 'default' }
    ]) {
      expect((await POST(req(alone(over)))).status, JSON.stringify(over)).toBe(400);
    }
    // No subscription key at all is not this kind of item either.
    expect((await POST(req({ label: 'ainursing', source: 'mac' }))).status).toBe(400);
    // A whole reading that is too old is still refused as stale; its subscription is not applied on the side.
    const stale = await POST(req(reading({ read_at: NOW_S() - 21 * 60, subscription: SUB })));
    expect(stale.status).toBe(422);
    expect(db.writes).toEqual([]);
    expect(account('ainursing').plan_name).toBeUndefined();
  });

  it('auth and the unknown label are as before', async () => {
    for (const t of [WORKER, LANE]) expect((await POST(req(alone(), t))).status).toBe(403);
    expect((await POST(req(alone(), ''))).status).toBe(401);
    expect(db.writes).toEqual([]);
    expect((await POST(req(alone({ label: 'director' })))).status).toBe(404);
    expect(accountWrites()).toEqual([]);
    expect(db.tables.ai_accounts.map((r) => r.label)).toEqual(['ainursing', 'aimech']);
  });
});

describe('which account the Mac is signed in to (1 Dec 2026)', () => {
  const SUB = { plan: 'Max 20x' };
  const signIns = () => db.writes.filter((w) => w.table === 'ai_mac_signin').map((w) => w.row);

  it('is remembered from the reading that carries the subscription: label, time, nothing else', async () => {
    const before = Date.now();
    await POST(req(reading({ subscription: SUB })));
    expect(signIns()).toEqual([{ runner: 'macusage-mac', label: 'ainursing', seen_at: expect.any(String) }]);
    // The moment the push came in, not the older moment the usage was read.
    expect(Date.parse(String(signIns()[0].seen_at))).toBeGreaterThanOrEqual(before);
  });

  it('is remembered from a subscription with no reading, and when a newer reading was kept', async () => {
    await POST(req({ label: 'ainursing', source: 'mac', subscription: SUB }));
    // The first push was a while ago: two pushes in the same millisecond would keep the first.
    db.tables.ai_mac_signin[0].seen_at = '2026-12-01T00:00:00.000Z';
    account('ainursing').updated_at = new Date().toISOString();
    expect(await (await POST(req(reading({ subscription: SUB })))).json()).toEqual({ status: 'kept_newer' });
    expect(signIns().map((r) => r.label)).toEqual(['ainursing', 'ainursing']);
  });

  it('a reading of any other account, a bad subscription, or a refused reading says nothing', async () => {
    await POST(req(reading()));
    await POST(req(reading({ subscription: { plan: '' } })));
    await POST(req(reading({ seven_day_util: 7, subscription: SUB })));
    await POST(req(reading({ read_at: NOW_S() - 21 * 60, subscription: SUB })));
    expect(signIns()).toEqual([]);
  });

  it('signed in to an account the Tower does not have: on none of these, and still a 404', async () => {
    expect((await POST(req(reading({ label: 'director', subscription: SUB })))).status).toBe(404);
    expect(signIns()).toEqual([{ runner: 'macusage-mac', label: null, seen_at: expect.any(String) }]);
  });

  it('no table yet, a failing one and a lost connection never change the answer', async () => {
    for (const how of ['missing', 'down', 'throws'] as const) {
      db.signin = how;
      const res = await POST(req(reading({ subscription: SUB, read_at: NOW_S() - 30 })));
      expect(res.status, how).toBe(200);
      expect((await POST(req(reading({ label: 'director', subscription: SUB })))).status, how).toBe(404);
    }
    expect(account('ainursing').plan_name).toBe('Max 20x');
  });

  it('keeps one row per feed: a later push replaces it, and another feed on the same account keeps its own', async () => {
    db.tables.ai_mac_signin = [
      { runner: 'macusage-two', label: 'aimech', seen_at: '2026-12-01T00:00:00.000Z' },
      { runner: 'macusage-mac', label: 'ainursing', seen_at: '2026-12-01T00:00:00.000Z' }
    ];
    await POST(req({ label: 'aimech', source: 'mac', subscription: SUB }));
    expect(db.tables.ai_mac_signin).toEqual([
      { runner: 'macusage-two', label: 'aimech', seen_at: '2026-12-01T00:00:00.000Z' },
      { runner: 'macusage-mac', label: 'aimech', seen_at: expect.not.stringContaining('T00:00:00.000Z') }
    ]);
  });

  it('an older sign-in that is written late never replaces a newer one', async () => {
    const { recordMacSignIn } = await import('@/lib/ai-engine/mac-usage');
    const { createAdminClient } = await import('@/lib/supabase/admin');
    const [older, newer] = [Date.parse('2026-12-01T10:00:00Z'), Date.parse('2026-12-01T10:10:00Z')];
    await recordMacSignIn(createAdminClient() as never, 'macusage-mac', 'aimech', newer);
    await recordMacSignIn(createAdminClient() as never, 'macusage-mac', 'ainursing', older);
    expect(db.tables.ai_mac_signin).toEqual([{ runner: 'macusage-mac', label: 'aimech', seen_at: new Date(newer).toISOString() }]);
    await recordMacSignIn(createAdminClient() as never, 'macusage-mac', null, newer + 1);
    expect(db.tables.ai_mac_signin).toMatchObject([{ label: null }]);
  });

  it('is stamped with when the push arrived, not with when its other writes were done', async () => {
    vi.useFakeTimers();
    try {
      const arrived = new Date().toISOString();
      db.slow = 1_500; // the subscription writes take this long, and this push is overtaken meanwhile
      const push = POST(req(reading({ subscription: SUB })));
      await vi.runAllTimersAsync();
      expect((await push).status).toBe(200);
      expect(db.tables.ai_mac_signin).toMatchObject([{ label: 'ainursing', seen_at: arrived }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a table that never answers holds the push up for 2 seconds at most, and the request is dropped', async () => {
    vi.useFakeTimers();
    try {
      db.signin = 'hangs';
      let status = 0;
      const push = POST(req(reading({ subscription: SUB }))).then((r) => (status = r.status));
      await vi.advanceTimersByTimeAsync(MAC_SIGNIN_TIMEOUT_MS - 1);
      expect(status).toBe(0);
      expect(db.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await push;
      expect(status).toBe(200);
      expect(db.signal?.aborted).toBe(true);
      expect(MAC_SIGNIN_TIMEOUT_MS).toBeLessThanOrEqual(2_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a write that answers in time leaves no timer behind', async () => {
    vi.useFakeTimers();
    try {
      await POST(req(reading({ subscription: SUB })));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('only the Mac token can say it', async () => {
    for (const t of [WORKER, LANE, '']) await POST(req(reading({ subscription: SUB }), t));
    expect(signIns()).toEqual([]);
  });
});
