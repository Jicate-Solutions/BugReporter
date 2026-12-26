import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createHash } from 'crypto';

/**
 * A limit Claude reports counts at once (9 Dec 2026): a worker or lane reports
 * "account X hit its limit" (POST /account-limit, or rate_limited on
 * /complete); the Tower marks X full on its reading row, so pickAuto skips it
 * and lane-key hands out the next account. The mark ends at its reset time, a
 * later reading of a NEW window period frees it, a still-99% reading of the
 * same period does not, and only a worker running a job or a lane that was
 * handed the account may report.
 */

const WORKER = 'W'.repeat(64);
const IDLE_WORKER = 'I'.repeat(64);
const LANE = 'L'.repeat(64);
const USAGE = 'U'.repeat(64);
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
const JOB = '3f2b8c1e-5a47-4d09-9c3e-6b1f0a2d7e84';

type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  rateAllowed: true,
  completeStatus: 'queued',
  /** Runs once, right after the next read of an ai_accounts row (to race a write in between). */
  afterAccountRead: null as null | (() => Promise<void>)
}));

vi.mock('@/lib/ai-engine/account-keys', () => ({
  openAccountKey: vi.fn((s: string) => `key-of-${s.slice(7)}`)
}));
vi.mock('@/lib/ai-engine/engine', () => ({
  readSpecForJob: vi.fn(async () => ({ output_format: 'text', max_answer_words: null })),
  shapeResult: vi.fn((_f: string, _m: number | null, answer: string) => ({ text: answer })),
  claimEngineJob: vi.fn(async () => null)
}));

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (fn: string) => {
      if (fn === 'fn_check_api_rate_limit') return { data: [{ allowed: db.rateAllowed, retry_after: 30 }], error: null };
      if (fn === 'fn_ai_engine_complete') return { data: { ok: true, status: db.completeStatus }, error: null };
      return { data: null, error: null };
    },
    from: (table: string) => {
      const filters: ((r: Row) => boolean)[] = [];
      let orderBy: { c: string; asc: boolean } | null = null;
      let lim = Infinity;
      let patch: Row | null = null;
      const rows = () => (db.tables[table] ??= []);
      const run = () => {
        const hit = rows().filter((r) => filters.every((f) => f(r)));
        if (patch) for (const r of hit) Object.assign(r, patch);
        if (orderBy) {
          const o = orderBy;
          hit.sort((a, b) => (String(a[o.c]) < String(b[o.c]) ? -1 : String(a[o.c]) > String(b[o.c]) ? 1 : 0) * (o.asc ? 1 : -1));
        }
        return { data: hit.slice(0, lim).map((r) => ({ ...r })), error: null };
      };
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), b),
        is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), b),
        like: (c: string, p: string) => (filters.push((r) => String(r[c]).startsWith(p.replace(/%$/, ''))), b),
        gte: (c: string, v: string) => (filters.push((r) => String(r[c]) >= v), b),
        in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[c])), b),
        order: (c: string, o?: { ascending?: boolean }) => ((orderBy = { c, asc: o?.ascending !== false }), b),
        limit: (n: number) => ((lim = n), b),
        update: (row: Row) => ((patch = row), b),
        upsert: async (row: Row) => {
          const found = rows().find((r) => r.label === row.label);
          if (found) Object.assign(found, row);
          else rows().push({ ...row });
          return { error: null };
        },
        insert: async (row: Row) => {
          rows().push({ fetched_at: new Date().toISOString(), ...row });
          return { error: null };
        },
        maybeSingle: async () => {
          const r = run();
          if (table === 'ai_accounts' && !patch && db.afterAccountRead) {
            const hook = db.afterAccountRead;
            db.afterAccountRead = null;
            await hook();
          }
          return { data: r.data[0] ?? null, error: null };
        },
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej)
      };
      return b;
    }
  })
}));

const { POST: REPORT } = await import('@/app/api/internal/ai-engine/account-limit/route');
const { POST: COMPLETE } = await import('@/app/api/internal/ai-engine/complete/route');
const { GET: LANE_KEY } = await import('@/app/api/internal/ai-engine/lane-key/route');
const { POST: USAGE_READING } = await import('@/app/api/internal/ai-engine/usage-reading/route');
const { pickAuto, chooseAccount, chooseLaneAccount } = await import('@/lib/ai-engine/accounts');
const { limitMarkUpdate, guardReading, limitFromRun, markedUntil, LIMIT_HOLD_MS } = await import(
  '@/lib/ai-engine/account-limit'
);

const H = 3600_000;
const iso = (t: number) => new Date(t).toISOString();
const LABELS = ['default', 'aimech', 'ainursing'];

function seed() {
  const now = Date.now();
  const week = iso(now + 3 * 24 * H);
  const five = iso(now + 2 * H);
  db.rateAllowed = true;
  db.completeStatus = 'queued';
  db.afterAccountRead = null;
  db.tables = {
    ai_runner_tokens: [
      { runner: 'jicate-3', token_sha256: sha(WORKER), revoked_at: null },
      { runner: 'jicate-4', token_sha256: sha(IDLE_WORKER), revoked_at: null },
      { runner: 'maxlane-biometric', token_sha256: sha(LANE), revoked_at: null },
      { runner: 'macusage-omm', token_sha256: sha(USAGE), revoked_at: null }
    ],
    ai_jobs: [{ id: JOB, claimed_by: 'jicate-3', status: 'running', claimed_at: iso(now - 60_000), attempts: 1, job_type: 'docs.summary', payload: {} }],
    ai_account_secrets: ['aimech', 'ainursing'].map((l) => ({ label: l, ciphertext: `sealed:${l}` })),
    ai_accounts: [
      // The Director's case: the reading still says 99% while Claude already refuses.
      { label: 'aimech', priority: 1, five_hour_util: 0.99, seven_day_util: 0.5, five_hour_resets_at: five, seven_day_resets_at: week, updated_at: iso(now - 5 * 60_000), reported_by: 'jicate-3' },
      { label: 'ainursing', priority: 2, five_hour_util: 0.1, seven_day_util: 0.2, five_hour_resets_at: five, seven_day_resets_at: week, updated_at: iso(now - 5 * 60_000), reported_by: 'jicate-3' },
      { label: 'aiahs', priority: 3, five_hour_util: 0.1, seven_day_util: 0.1, five_hour_resets_at: five, seven_day_resets_at: week, updated_at: iso(now - 5 * 60_000), reported_by: 'jicate-3' },
      { label: 'default', priority: 50, five_hour_util: 0, seven_day_util: 0, five_hour_resets_at: five, seven_day_resets_at: week, updated_at: iso(now) }
    ],
    // jicate-3's running job uses aimech (its box's choice) and was handed ainursing's key; never aiahs.
    ai_account_key_fetches: [{ runner: 'jicate-3', label: 'ainursing', job_id: JOB, granted: true, reason: 'ok', fetched_at: iso(now - 30_000) }],
    ai_account_readings: [],
    ai_runners: [{ name: 'jicate-3', account: 'auto', account_in_use: null, host: 'biometric' }],
    ai_boxes: [{ host: 'Biometric', account: 'auto', chosen_label: 'aimech' }]
  };
}

const account = (label: string) => db.tables.ai_accounts.find((a) => a.label === label)!;
const report = (body: unknown, token: string | null = WORKER) =>
  REPORT(
    new NextRequest('https://tower.example.com/api/internal/ai-engine/account-limit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body)
    })
  );
const complete = (body: Row) =>
  COMPLETE(
    new NextRequest('https://tower.example.com/api/internal/ai-engine/complete', {
      method: 'POST',
      headers: { authorization: `Bearer ${WORKER}`, 'content-type': 'application/json' },
      body: JSON.stringify({ job_id: JOB, ...body })
    })
  );
const laneKey = () =>
  LANE_KEY(new NextRequest('https://tower.example.com/api/internal/ai-engine/lane-key', { headers: { authorization: `Bearer ${LANE}` } }));

describe('POST /api/internal/ai-engine/account-limit', () => {
  beforeEach(seed);

  it('before any report, auto still picks the 99% account (the bug)', async () => {
    expect(await pickAuto((await import('@/lib/supabase/admin')).createAdminClient(), LABELS)).toBe('aimech');
  });

  it('a reported limit makes pickAuto skip that account at once', async () => {
    const resets = Math.floor((Date.now() + 2 * H) / 1000);
    const res = await report({ label: 'aimech', resets_at: resets });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'marked', label: 'aimech', window: 'five_hour', estimated: false });
    expect(account('aimech')).toMatchObject({ five_hour_util: 1, reported_by: 'limit:jicate-3' });
    expect(account('aimech').seven_day_util).toBe(0.5); // the other window is untouched
    const admin = (await import('@/lib/supabase/admin')).createAdminClient();
    expect(await pickAuto(admin, LABELS)).toBe('ainursing');
    // logged for AI Routines, never as a reading in the history
    expect(db.tables.ai_account_key_fetches.at(-1)).toMatchObject({ runner: 'jicate-3', label: 'aimech', granted: false, reason: 'limit reported', job_id: JOB });
    expect(db.tables.ai_account_readings).toHaveLength(0);
  });

  it('a reset more than 5 hours ahead marks the weekly window', async () => {
    const resets = Math.floor((Date.now() + 2 * 24 * H) / 1000);
    const body = await (await report({ label: 'aimech', resets_at: resets })).json();
    expect(body.window).toBe('seven_day');
    expect(account('aimech').seven_day_util).toBe(1);
  });

  it('without a reset time, the stored 99% window\'s own reset is used', async () => {
    const body = await (await report({ label: 'aimech' })).json();
    expect(body).toMatchObject({ window: 'five_hour', estimated: false });
    expect(body.until).toBe(account('aimech').five_hour_resets_at);
    expect(account('aimech').reported_by).toBe('limit:jicate-3');
  });

  it('without a reset time, a lightly used account keeps its real stored 5-hour reset', async () => {
    const stored = account('ainursing').five_hour_resets_at;
    const body = await (await report({ label: 'ainursing' })).json();
    expect(body).toMatchObject({ window: 'five_hour', estimated: true, until: stored });
    expect(account('ainursing')).toMatchObject({ five_hour_util: 1, five_hour_resets_at: stored, reported_by: 'limit?:jicate-3' });
  });

  it('that low-reading mark is freed by a later reading under 95%, not by 99%', async () => {
    await report({ label: 'ainursing' });
    const admin = (await import('@/lib/supabase/admin')).createAdminClient();
    expect(await pickAuto(admin, ['default', 'ainursing', 'aiahs'])).toBe('aiahs');
    const resets = Math.floor(new Date(account('ainursing').five_hour_resets_at as string).getTime() / 1000);
    db.completeStatus = 'done';
    await new Promise((r) => setTimeout(r, 5)); // the reading is taken after the mark
    await complete({ answer: 'ok', usage: { account: 'ainursing', limits: { five_hour: 0.99, seven_day: 0.2, five_hour_resets_at: resets, seven_day_resets_at: resets + 86_400 } } });
    expect(account('ainursing').five_hour_util).toBe(1);
    await new Promise((r) => setTimeout(r, 5));
    await complete({ answer: 'ok', usage: { account: 'ainursing', limits: { five_hour: 0.3, seven_day: 0.2, five_hour_resets_at: resets, seven_day_resets_at: resets + 86_400 } } });
    expect(account('ainursing')).toMatchObject({ five_hour_util: 0.3, reported_by: 'jicate-3' });
  });

  it('without any reset time, stored or given, the mark holds 30 minutes, an estimate', async () => {
    account('ainursing').five_hour_resets_at = null;
    const before = Date.now();
    const body = await (await report({ label: 'ainursing' })).json();
    expect(body.estimated).toBe(true);
    const until = new Date(body.until).getTime();
    expect(until).toBeGreaterThanOrEqual(before + LIMIT_HOLD_MS);
    expect(until).toBeLessThan(before + LIMIT_HOLD_MS + 60_000);
    expect(account('ainursing').reported_by).toBe('limit?:jicate-3');
  });

  it('auth is required: no token 401, a Mac usage token 403', async () => {
    expect((await report({ label: 'aimech' }, null)).status).toBe(401);
    expect((await report({ label: 'aimech' }, 'x'.repeat(64))).status).toBe(401);
    const res = await report({ label: 'aimech' }, USAGE);
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('NOT_A_WORKER_OR_LANE_TOKEN');
    expect(account('aimech').five_hour_util).toBe(0.99);
  });

  it('a worker cannot bench an account its running job does not use', async () => {
    const res = await report({ label: 'aiahs' });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('NOT_IN_USE');
    expect(account('aiahs').reported_by).toBe('jicate-3');
  });

  it('an 8-day reset on the 5-hour window is clamped to 5 h 15 min', async () => {
    const before = Date.now();
    const body = await (await report({ label: 'aimech', resets_at: Math.floor((before + 8 * 24 * H) / 1000), window: 'five_hour' })).json();
    expect(body.window).toBe('five_hour');
    const until = new Date(body.until).getTime();
    expect(until).toBeLessThanOrEqual(Date.now() + 5 * H + 15 * 60_000);
    expect(until).toBeGreaterThanOrEqual(before + 5 * H + 15 * 60_000);
  });

  it('a weekly reset is clamped to 1 hour past the stored weekly reset', async () => {
    const storedWeek = new Date(account('aimech').seven_day_resets_at as string).getTime();
    const body = await (await report({ label: 'aimech', resets_at: Math.floor((Date.now() + 6 * 24 * H) / 1000) })).json();
    expect(body.window).toBe('seven_day');
    expect(new Date(body.until).getTime()).toBe(storedWeek + H);
  });

  it('a worker with no running job cannot bench an account', async () => {
    const res = await report({ label: 'aimech' }, IDLE_WORKER);
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('NO_RUNNING_JOB');
    expect(account('aimech').reported_by).toBe('jicate-3');
  });

  it('a lane may report only an account it was handed in the last hour', async () => {
    const res = await report({ label: 'aimech' }, LANE);
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('NOT_HANDED');
    db.tables.ai_account_key_fetches.push({ runner: 'maxlane-biometric', label: 'aimech', granted: true, reason: 'lane: ok', fetched_at: iso(Date.now() - 10 * 60_000) });
    expect((await report({ label: 'aimech' }, LANE)).status).toBe(200);
    expect(account('aimech').reported_by).toBe('limit:maxlane-biometric');
  });

  it('never marks "default", refuses an unknown account, and rate limits', async () => {
    expect((await report({ label: 'default' })).status).toBe(400);
    db.tables.ai_boxes[0].chosen_label = 'nosuch';
    expect((await report({ label: 'nosuch' })).status).toBe(404);
    db.tables.ai_boxes[0].chosen_label = 'aimech';
    expect((await report({ label: 'Bad Label' })).status).toBe(400);
    db.rateAllowed = false;
    expect((await report({ label: 'aimech' })).status).toBe(429);
  });
});

describe('rate_limited on /complete marks the account', () => {
  beforeEach(seed);
  const admin = async () => (await import('@/lib/supabase/admin')).createAdminClient();

  it('marks the job account full, after storing the run\'s own 99% reading', async () => {
    const resets = Math.floor((Date.now() + 2 * H) / 1000);
    const res = await complete({
      error: "claude error: You've hit your 5-hour limit · resets 3pm",
      retry: true,
      rate_limited: true,
      usage: { account: 'aimech', limits: { five_hour: 0.99, seven_day: 0.5, five_hour_resets_at: resets, seven_day_resets_at: resets + 3 * 86_400 } }
    });
    expect(res.status).toBe(200);
    expect(account('aimech')).toMatchObject({ five_hour_util: 1, reported_by: 'limit:jicate-3' });
    expect(new Date(account('aimech').five_hour_resets_at as string).getTime()).toBe(resets * 1000);
    expect(await pickAuto(await admin(), LABELS)).toBe('ainursing');
    // the real reading still went into the history
    expect(db.tables.ai_account_readings.at(-1)).toMatchObject({ label: 'aimech', five_hour_util: 0.99 });
  });

  it('"overloaded", a bare 429 or "too many requests" never marks the account', async () => {
    for (const error of ['claude failed: overloaded', 'API Error: 429', 'claude error: too many requests']) {
      await complete({ error, retry: true, rate_limited: true, usage: { account: 'aimech' } });
      expect(account('aimech')).toMatchObject({ five_hour_util: 0.99, reported_by: 'jicate-3' });
    }
    expect(await pickAuto(await admin(), LABELS)).toBe('aimech');
  });

  it('a plan limit with no reset in the run keeps the real stored reset', async () => {
    const stored = account('ainursing').five_hour_resets_at;
    await complete({ error: "claude error: You've reached your Fable limit.", retry: true, rate_limited: true, usage: { account: 'ainursing' } });
    expect(account('ainursing')).toMatchObject({ five_hour_util: 1, five_hour_resets_at: stored, reported_by: 'limit?:jicate-3' });
  });

  it('a mark written while a success is being stored is not lost', async () => {
    const resets = Math.floor((Date.now() + 2 * H) / 1000);
    db.completeStatus = 'done';
    // The success reads the row, then a limit report lands, then the success writes.
    db.afterAccountRead = async () => {
      expect((await report({ label: 'aimech', resets_at: resets })).status).toBe(200);
    };
    await complete({ answer: 'ok', usage: { account: 'aimech', limits: { five_hour: 0.99, seven_day: 0.5, five_hour_resets_at: resets, seven_day_resets_at: resets + 86_400 } } });
    expect(account('aimech')).toMatchObject({ five_hour_util: 1, reported_by: 'limit:jicate-3' });
    expect(await pickAuto(await admin(), LABELS)).toBe('ainursing');
    // the success's real reading still reached the history
    expect(db.tables.ai_account_readings.at(-1)).toMatchObject({ label: 'aimech', five_hour_util: 0.99 });
  });

  it('a reading for an account with no row yet is inserted', async () => {
    db.completeStatus = 'done';
    await complete({ answer: 'ok', usage: { account: 'newacct', limits: { five_hour: 0.2, seven_day: 0.3 } } });
    expect(account('newacct')).toMatchObject({ five_hour_util: 0.2, seven_day_util: 0.3, reported_by: 'jicate-3' });
  });

  it('never marks "default"', async () => {
    await complete({ error: 'usage limit', retry: true, rate_limited: true, usage: { account: 'default' } });
    expect(account('default').five_hour_util).toBe(0);
  });

  it("another job's still-99% reading of the same window does not undo the mark", async () => {
    const resets = Math.floor((Date.now() + 2 * H) / 1000);
    await report({ label: 'aimech', resets_at: resets });
    db.completeStatus = 'done';
    await complete({ answer: 'ok', usage: { account: 'aimech', limits: { five_hour: 0.99, seven_day: 0.5, five_hour_resets_at: resets, seven_day_resets_at: resets + 86_400 } } });
    expect(account('aimech').five_hour_util).toBe(1);
    expect(await pickAuto(await admin(), LABELS)).toBe('ainursing');
  });

  it('a 99% reading whose reset is only a minute off the reported one does not clear it', async () => {
    const resets = Math.floor((Date.now() + 2 * H) / 1000);
    await report({ label: 'aimech', resets_at: resets });
    db.completeStatus = 'done';
    await complete({ answer: 'ok', usage: { account: 'aimech', limits: { five_hour: 0.99, seven_day: 0.5, five_hour_resets_at: resets + 60, seven_day_resets_at: resets + 86_400 } } });
    expect(account('aimech').five_hour_util).toBe(1);
  });

  it('a later reading of a NEW window period clears the mark', async () => {
    const resets = Math.floor((Date.now() + 2 * H) / 1000);
    await report({ label: 'aimech', resets_at: resets });
    db.completeStatus = 'done';
    await complete({ answer: 'ok', usage: { account: 'aimech', limits: { five_hour: 0.05, seven_day: 0.5, five_hour_resets_at: resets + 5 * 3600, seven_day_resets_at: resets + 86_400 } } });
    expect(account('aimech')).toMatchObject({ five_hour_util: 0.05, reported_by: 'jicate-3' });
    expect(await pickAuto(await admin(), LABELS)).toBe('aimech');
  });
});

describe('lane-key skips a marked account', () => {
  beforeEach(seed);

  it('hands out the next account while the mark holds', async () => {
    expect((await (await laneKey()).json()).label).toBe('aimech');
    await report({ label: 'aimech' }); // from a worker, so no NOT_HANDED rule here
    expect((await (await laneKey()).json()).label).toBe('ainursing');
  });

  it('answers 409 with a retry time when every account is marked', async () => {
    const resets = Math.floor((Date.now() + 2 * H) / 1000);
    await report({ label: 'aimech', resets_at: resets });
    await report({ label: 'ainursing', resets_at: resets });
    const res = await laneKey();
    expect(res.status).toBe(409);
    const wait = (await res.json()).error.retry_after_seconds;
    expect(wait).toBeGreaterThan(2 * 3600 - 120);
    expect(wait).toBeLessThanOrEqual(2 * 3600);
  });
});

describe('the Mac usage feed keeps a mark', () => {
  beforeEach(seed);
  const push = (body: Row) =>
    USAGE_READING(
      new NextRequest('https://tower.example.com/api/internal/ai-engine/usage-reading', {
        method: 'POST',
        headers: { authorization: `Bearer ${USAGE}`, 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'mac', ...body })
      })
    );

  it('a newer Mac reading of the same week does not lower a weekly mark; a new week does', async () => {
    const week = Math.floor((Date.now() + 2 * 24 * H) / 1000);
    await report({ label: 'aimech', resets_at: week, window: 'seven_day' });
    const readAt = Math.floor(Date.now() / 1000) + 1;
    expect((await push({ label: 'aimech', seven_day_util: 0.99, seven_day_resets_at: week, read_at: readAt })).status).toBe(200);
    expect(account('aimech').seven_day_util).toBe(1);
    expect(account('aimech').reported_by).toBe('limit:jicate-3');
    // a reading whose week ends later than the mark's is of a new period
    await push({ label: 'aimech', seven_day_util: 0.01, seven_day_resets_at: week + 2 * 3600, read_at: readAt + 1 });
    expect(account('aimech').seven_day_util).toBe(0.01);
  });
});

describe('account-limit (pure)', () => {
  const now = Date.UTC(2026, 11, 9, 6, 0, 0);
  const base = {
    label: 'aimech',
    priority: 1,
    five_hour_util: 0.99,
    seven_day_util: 0.5,
    five_hour_resets_at: iso(now + 2 * H),
    seven_day_resets_at: iso(now + 72 * H),
    updated_at: iso(now - 60_000),
    reported_by: 'jicate-3'
  };
  const other = { ...base, label: 'ainursing', priority: 2, five_hour_util: 0.1 };

  it('the mark ends at the reset time', () => {
    const marked = { ...base, ...limitMarkUpdate(base, { resetsAt: now + 2 * H }, 'jicate-3', now).update };
    expect(chooseAccount([marked as typeof base, other], ['aimech', 'ainursing'], now)).toBe('ainursing');
    expect(chooseAccount([marked as typeof base, other], ['aimech', 'ainursing'], now + 2 * H - 1)).toBe('ainursing');
    // the reading of the renewed window counts as 0 once its reset has passed
    const later = now + 2 * H + 1;
    const fresh = { ...other, updated_at: iso(later) };
    expect(chooseAccount([{ ...marked, updated_at: iso(later) } as typeof base, fresh], ['aimech', 'ainursing'], later)).toBe('aimech');
    expect(markedUntil(marked, later)).toBe(null);
  });

  it('a reset in the past is not believed; one too far ahead is clamped to its window', () => {
    expect(limitMarkUpdate(base, { resetsAt: now - 1 }, 'w', now).estimated).toBe(true);
    const far = limitMarkUpdate({ ...base, seven_day_resets_at: null }, { resetsAt: now + 30 * 24 * H }, 'w', now);
    expect(far).toMatchObject({ window: 'seven_day', until: now + 7 * 24 * H, estimated: false });
    expect(limitMarkUpdate(base, { resetsAt: now + 30 * 24 * H, window: 'five_hour' }, 'w', now).until).toBe(now + 5 * H + 15 * 60_000);
  });

  it('a shorter report never cuts a longer full window short', () => {
    const weekFull = { ...base, seven_day_util: 1 };
    const m = limitMarkUpdate(weekFull, { resetsAt: now + H, window: 'seven_day' }, 'w', now);
    expect(m.until).toBe(now + 72 * H);
    expect(m.estimated).toBe(false);
  });

  it('an estimated mark is freed by a later reading that clearly shows room, not by 99%', () => {
    const marked = { ...base, ...limitMarkUpdate(base, {}, 'w', now).update } as typeof base;
    const at = iso(now + 60_000);
    expect(guardReading(marked, { five_hour_util: 0.99, five_hour_resets_at: iso(now + 2 * H), updated_at: at, reported_by: 'x' }, now + 60_000).five_hour_util).toBe(1);
    expect(guardReading(marked, { five_hour_util: 0.4, five_hour_resets_at: iso(now + 2 * H), updated_at: at, reported_by: 'x' }, now + 60_000)).toMatchObject({ five_hour_util: 0.4, reported_by: 'x' });
    // a reading taken before the mark never frees it
    expect(guardReading(marked, { five_hour_util: 0.4, five_hour_resets_at: iso(now + 2 * H), updated_at: iso(now - 1000), reported_by: 'x' }, now).five_hour_util).toBe(1);
  });

  it('no mark: a reading passes through unchanged', () => {
    const r = { five_hour_util: 0.3, five_hour_resets_at: iso(now + H), updated_at: iso(now), reported_by: 'x' };
    expect(guardReading(base, r, now)).toEqual(r);
  });

  it('limitFromRun believes a reset only with plan-limit wording and a high reading', () => {
    const limits = { five_hour: 0.6, seven_day: 0.99, five_hour_resets_at: (now + H) / 1000, seven_day_resets_at: (now + 48 * H) / 1000 };
    expect(limitFromRun("You've hit your weekly limit · resets Dec 11", limits, now)).toEqual({ resetsAt: now + 48 * H, window: 'seven_day' });
    expect(limitFromRun('API Error: 429', limits, now)).toEqual({ resetsAt: null });
    expect(limitFromRun('overloaded', limits, now)).toEqual({ resetsAt: null });
    expect(limitFromRun("You've reached your Fable limit.", { ...limits, seven_day: 0.5 }, now)).toEqual({ resetsAt: null });
    expect(limitFromRun("You've hit your limit", { ...limits, five_hour: 0.95 }, now)).toEqual({ resetsAt: now + H, window: 'five_hour' });
    expect(limitFromRun("You've hit your limit", null, now)).toEqual({ resetsAt: null });
  });

  it('chooseLaneAccount leaves out a marked account, and still works without the new argument', () => {
    const readings = [base, other];
    expect(chooseLaneAccount(readings, ['aimech', 'ainursing'], [], new Map(), now)).toEqual({ label: 'aimech' });
    expect(chooseLaneAccount(readings, ['aimech', 'ainursing'], [], new Map(), now, new Map([['aimech', now + H]]))).toEqual({ label: 'ainursing' });
    const none = chooseLaneAccount(readings, ['aimech'], [], new Map(), now, new Map([['aimech', now + H]]));
    expect(none).toEqual({ label: null, retryAfterSeconds: 3600 });
  });
});
