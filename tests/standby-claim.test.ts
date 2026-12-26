import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createHash } from 'crypto';

/**
 * /api/internal/ai-engine/claim for a standby worker (runner "standby-*"): a job
 * only when one it could run has waited 45 seconds, never a fresh one
 * (not even when a normal worker is quicker), and always the box's own sign-in.
 * A normal worker is answered as before.
 */

const STANDBY = 'S'.repeat(64);
const NORMAL = 'N'.repeat(64);
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
const NOW = Date.parse('2026-12-26T06:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  rpc: [] as { name: string; args: Row }[],
  /** "<table>:<select|update>" whose call fails. */
  fail: null as string | null,
  failRpc: false,
  /** Runs just before the claim's UPDATE of ai_jobs: a normal worker being quicker. */
  beforeClaim: null as null | (() => void)
}));

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (name: string, args: Row) => {
      db.rpc.push({ name, args });
      if (db.failRpc) return { data: null, error: { message: 'down' } };
      const runner = db.tables.ai_runners.find((r) => r.name === args.p_runner);
      if (runner) Object.assign(runner, { last_seen_at: new Date().toISOString(), kinds: args.p_kinds });
      // As the real function: no kinds = check-in only. Else it hands out the next queued job, however fresh.
      const job = args.p_kinds?.length ? db.tables.ai_jobs.find((j) => j.status === 'queued') : undefined;
      if (!job) return { data: { job: null, spec: null }, error: null };
      Object.assign(job, { status: 'running', claimed_by: args.p_runner, attempts: job.attempts + 1 });
      return { data: { job, spec: db.tables.ai_tasks.find((t) => t.job_type === job.job_type) }, error: null };
    },
    from: (table: string) => {
      const filters: ((r: Row) => boolean)[] = [];
      const orders: { c: string; asc: boolean }[] = [];
      let lim = Infinity;
      let patch: Row | null = null;
      const run = () => {
        if (db.fail === `${table}:${patch ? 'update' : 'select'}`) return { data: null, error: { message: 'down' } };
        if (patch && table === 'ai_jobs') db.beforeClaim?.();
        const rows = (db.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
        if (patch) rows.forEach((r) => Object.assign(r, patch));
        rows.sort((a, b) => {
          for (const o of orders) if (a[o.c] !== b[o.c]) return (a[o.c] < b[o.c] ? -1 : 1) * (o.asc ? 1 : -1);
          return 0;
        });
        return { data: rows.slice(0, lim), error: null };
      };
      const b: Row = {
        select: () => b,
        eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), b),
        neq: (c: string, v: unknown) => (filters.push((r) => r[c] !== v), b),
        is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), b),
        lte: (c: string, v: string) => (filters.push((r) => r[c] <= v), b),
        in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[c])), b),
        order: (c: string, o?: { ascending?: boolean }) => (orders.push({ c, asc: o?.ascending !== false }), b),
        limit: (n: number) => ((lim = n), b),
        update: (p: Row) => ((patch = p), b),
        upsert: async () => ({ error: null }),
        maybeSingle: async () => {
          const { data, error } = run();
          return { data: data?.[0] ?? null, error };
        },
        then: (res: (v: unknown) => unknown) => res(run())
      };
      return b;
    }
  })
}));

import { POST } from '@/app/api/internal/ai-engine/claim/route';

const task = (job_type: string, more: Row = {}): Row => ({
  job_type, instructions: 'Help.', model: 'sonnet', output_format: 'text', timeout_seconds: 60,
  max_answer_words: null, runner_kind: 'claude', max_inflight: 2, effort: 'high', ...more
});
const job = (id: string, waited: number, more: Row = {}): Row => ({
  id, job_type: 'leak.coach', app_slug: 'app', attempts: 0, payload: {}, status: 'queued', interactive: true,
  priority: 100, claimed_by: null, requested_at: ago(waited), ...more
});
const claim = async (token = STANDBY, body: Row = { kinds: ['claude'], host: 'Biometric', accounts: ['acct2'] }) => {
  const res = await POST(
    new NextRequest('http://t/api/internal/ai-engine/claim', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(body)
    })
  );
  return { status: res.status, body: await res.json() };
};
const jobs = () => db.tables.ai_jobs;
const standbyRow = () => db.tables.ai_runners.find((r) => r.name === 'standby-1')!;
const OWN_SIGN_IN = { use: null, fallback: false, central: [], standby: true };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  Object.assign(db, { rpc: [], fail: null, failRpc: false, beforeClaim: null });
  db.tables = {
    ai_runner_tokens: [
      { token_sha256: sha(STANDBY), runner: 'standby-1' },
      { token_sha256: sha(NORMAL), runner: 'jicate-1' }
    ],
    // Every setting that could send a worker to another account.
    ai_runners: ['standby-1', 'jicate-1'].map((name) => ({
      name, account: 'auto', account_fallback: true, accounts_available: ['acct2'], host: null, last_seen_at: ago(3_600_000)
    })),
    ai_boxes: [{ host: 'Biometric', account: 'acct1', chosen_label: 'acct1' }],
    ai_account_secrets: [{ label: 'acct1' }],
    ai_accounts: [],
    ai_tasks: [task('leak.coach'), task('app.stt', { runner_kind: 'stt' }), task('system.account_probe')],
    ai_jobs: []
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('claim by a standby worker', () => {
  it.each([['fresh', 1_000], ['just under 45 s', 44_999]])('leaves a job that is %s, and still checks in', async (_n, waited) => {
    db.tables.ai_jobs = [job('a', waited)];
    expect(await claim()).toEqual({ status: 200, body: { job: null, account: OWN_SIGN_IN } });
    expect(jobs()[0]).toMatchObject({ status: 'queued', attempts: 0, claimed_by: null });
    expect(standbyRow()).toMatchObject({ last_seen_at: new Date(NOW).toISOString(), kinds: ['claude'], host: 'Biometric' });
    expect(standbyRow().last_job_at).toBeUndefined();
  });

  it('takes a job that has waited 45 s, on the box\'s own sign-in only', async () => {
    db.tables.ai_jobs = [job('a', 45_000)];
    const { body } = await claim();
    expect(body.job).toMatchObject({ job_id: 'a', job_type: 'leak.coach', attempts: 1, model: 'sonnet', timeout_ms: 60_000, effort: 'high', runner_kind: 'claude' });
    expect(body.job).not.toHaveProperty('account_pin');
    expect(body.account).toEqual(OWN_SIGN_IN);
    expect(jobs()[0]).toMatchObject({ status: 'running', claimed_by: 'standby-1', attempts: 1, claimed_at: new Date(NOW).toISOString() });
    expect(standbyRow().last_job_at).toBe(new Date(NOW).toISOString());
  });

  it('the race: a normal worker takes the old job first, and the standby gets nothing, not the fresh one', async () => {
    db.tables.ai_jobs = [job('old', 60_000), job('fresh', 1_000)];
    db.beforeClaim = () => Object.assign(jobs()[0], { status: 'running', claimed_by: 'jicate-1', attempts: 1 });
    expect((await claim()).body.job).toBeNull();
    expect(jobs()[0]).toMatchObject({ claimed_by: 'jicate-1', attempts: 1 });
    expect(jobs()[1]).toMatchObject({ status: 'queued', attempts: 0, claimed_by: null });
  });

  it('the race: a job that is running is never taken, even when its try was refunded', async () => {
    db.tables.ai_jobs = [job('old', 60_000)];
    db.beforeClaim = () => Object.assign(jobs()[0], { status: 'running', claimed_by: 'jicate-1' });
    expect((await claim()).body.job).toBeNull();
    expect(jobs()[0].claimed_by).toBe('jicate-1');
  });

  it('the race: a job taken and put back in between has changed, so it is left for the next look', async () => {
    db.tables.ai_jobs = [job('old', 60_000)];
    db.beforeClaim = () => Object.assign(jobs()[0], { attempts: 1 });
    expect((await claim()).body.job).toBeNull();
    expect(jobs()[0]).toMatchObject({ status: 'queued', attempts: 1 });
  });

  it.each(['ai_tasks:select', 'ai_jobs:select'])('a failed look (%s) is an error, not "no jobs", and claims nothing', async (fail) => {
    db.tables.ai_jobs = [job('a', 60_000)];
    db.fail = fail;
    const { status, body } = await claim();
    expect(status).toBe(500);
    expect(body.error.code).toBe('CLAIM_FAILED');
    expect(jobs()[0]).toMatchObject({ status: 'queued', attempts: 0 });
  });

  it('a failed check-in is an error, as for any worker, and claims nothing', async () => {
    db.tables.ai_jobs = [job('a', 60_000)];
    db.failRpc = true;
    expect((await claim()).status).toBe(500);
    expect(jobs()[0].status).toBe('queued');
  });

  it('a job put back in the queue counts from when it was first asked for', async () => {
    db.tables.ai_jobs = [job('a', 60_000, { attempts: 1 })];
    expect((await claim()).body.job).toMatchObject({ job_id: 'a', attempts: 2 });
  });

  it('a fresh person-waiting job does not hide an older background job', async () => {
    db.tables.ai_jobs = [job('person', 1_000), job('background', 600_000, { interactive: false })];
    expect((await claim()).body.job.job_id).toBe('background');
    expect(jobs()[0]).toMatchObject({ status: 'queued', attempts: 0, claimed_by: null });
  });

  it('among jobs that have waited long enough, keeps the queue\'s own order: person waiting, priority, oldest', async () => {
    db.tables.ai_jobs = [
      job('background', 600_000, { interactive: false }),
      job('later', 50_000),
      job('oldest', 60_000),
      job('urgent', 45_000, { priority: 50 })
    ];
    const order = [];
    for (let i = 0; i < 4; i++) {
      const id = (await claim()).body.job.job_id;
      order.push(id);
      jobs().find((j) => j.id === id)!.status = 'done';
    }
    expect(order).toEqual(['urgent', 'oldest', 'later', 'background']);
  });

  it('skips jobs it cannot run: another kind, an account check, a task already at its limit', async () => {
    db.tables.ai_tasks.push(task('app.full', { max_inflight: 1 }));
    db.tables.ai_jobs = [
      job('stt', 90_000, { job_type: 'app.stt' }),
      job('probe', 90_000, { job_type: 'system.account_probe', app_slug: 'control-tower', payload: { label: 'acct1' } }),
      job('busy', 90_000, { job_type: 'app.full', status: 'running', claimed_by: 'jicate-1' }),
      job('full', 90_000, { job_type: 'app.full' })
    ];
    expect((await claim()).body.job).toBeNull();
    jobs().push(job('mine', 50_000));
    expect((await claim()).body.job.job_id).toBe('mine');
  });

  it('checks in through the claim function with no kinds, which hands out nothing but frees dead workers\' jobs', async () => {
    db.tables.ai_jobs = [job('a', 45_000)];
    await claim();
    expect(db.rpc).toEqual([{ name: 'fn_ai_engine_claim_v2', args: { p_runner: 'standby-1', p_kinds: [] } }]);
  });
});

describe('claim by a normal worker is unchanged', () => {
  it('gets a fresh job through the claim function, on the account the box is set to', async () => {
    db.tables.ai_jobs = [job('a', 0)];
    const { body } = await claim(NORMAL);
    expect(body.job).toMatchObject({ job_id: 'a', attempts: 1, effort: 'high' });
    expect(body.account).toEqual({ use: 'acct1', fallback: true, central: ['acct1'] });
    expect(db.rpc).toEqual([{ name: 'fn_ai_engine_claim_v2', args: { p_runner: 'jicate-1', p_kinds: ['claude'] } }]);
  });
});
