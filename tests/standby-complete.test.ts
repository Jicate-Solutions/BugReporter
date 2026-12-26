import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createHash } from 'crypto';

/**
 * /api/internal/ai-engine/complete for a standby worker (runner "standby-*"):
 * a job it could not run because its own sign-in was refused goes back without
 * losing a try, and its usage reading never replaces the shared "default" one.
 * Each rule has a twin showing a main worker is handled as before.
 */

const STANDBY = 'S'.repeat(64);
const MAIN = 'N'.repeat(64);
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
const JOB = '3f2b8c1e-5a47-4d09-9c3e-6b1f0a2d7e84';
const H = 3600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

type Row = Record<string, any>;
const db = vi.hoisted(() => ({ tables: {} as Record<string, Row[]> }));

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (fn: string, a: Row) => {
      if (fn !== 'fn_ai_engine_complete') return { data: null, error: null };
      // As the real function (20261024_usage_api_cost.sql): 3 tries, then the job ends in error.
      const j = db.tables.ai_jobs.find((x) => x.id === a.p_job_id && x.status === 'running' && x.claimed_by === a.p_runner);
      if (!j) return { data: { ok: false }, error: null };
      j.status = a.p_ok ? 'done' : a.p_retry && j.attempts < 3 ? 'queued' : 'error';
      if (j.status === 'queued') j.claimed_by = null;
      return { data: { ok: true, status: j.status }, error: null };
    },
    from: (table: string) => {
      const filters: ((r: Row) => boolean)[] = [];
      let patch: Row | null = null;
      const run = () => {
        const hit = (db.tables[table] ??= []).filter((r) => filters.every((f) => f(r)));
        if (patch) hit.forEach((r) => Object.assign(r, patch));
        return { data: hit.map((r) => ({ ...r })), error: null };
      };
      const b: Row = {
        select: () => b,
        eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), b),
        is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), b),
        in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[c])), b),
        order: () => b,
        limit: () => b,
        gte: () => b,
        lt: () => b,
        update: (p: Row) => ((patch = p), b),
        insert: async (r: Row) => ((db.tables[table] ??= []).push(r), { error: null }),
        maybeSingle: async () => ({ data: run().data[0] ?? null, error: null }),
        then: (res: (v: unknown) => unknown) => res(run())
      };
      return b;
    }
  })
}));

import { POST } from '@/app/api/internal/ai-engine/complete/route';
import { createAdminClient } from '@/lib/supabase/admin';
import { pickAuto } from '@/lib/ai-engine/accounts';

const seed = (runner: string, attempts: number) => {
  db.tables = {
    ai_runner_tokens: [
      { token_sha256: sha(STANDBY), runner: 'standby-1' },
      { token_sha256: sha(MAIN), runner: 'jicate-1' }
    ],
    ai_jobs: [{ id: JOB, job_type: 'docs.summary', status: 'running', claimed_by: runner, attempts }],
    ai_runners: [{ name: runner }],
    // No reading is under an hour old, so whichever account is read afresh wins "auto".
    ai_accounts: ['acct1', 'default'].map((label, i) => ({
      label, priority: i + 1, five_hour_util: 0.2, seven_day_util: 0.2, five_hour_resets_at: null,
      seven_day_resets_at: null, reported_by: 'jicate-1', updated_at: ago(2 * H)
    }))
  };
};
const complete = async (token: string, body: Row) => {
  const res = await POST(
    new NextRequest('http://t/api/internal/ai-engine/complete', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ job_id: JOB, ...body })
    })
  );
  return { http: res.status, ...(await res.json()) };
};
const job = () => db.tables.ai_jobs[0];
const REFUSED = { error: 'claude error: Not logged in', retry: true, rate_limited: false, auth_failed: true, usage: { account: 'default' } };

beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));

describe('a standby whose own sign-in is refused', () => {
  it.each([1, 3])('gives the job back with the try not counted (try %i)', async (attempts) => {
    seed('standby-1', attempts);
    expect(await complete(STANDBY, REFUSED)).toEqual({ http: 200, status: 'queued' });
    expect(job()).toMatchObject({ status: 'queued', attempts: attempts - 1, claimed_by: null });
  });

  it('any other failure of a standby still uses up a try', async () => {
    seed('standby-1', 3);
    expect(await complete(STANDBY, { error: 'timed out', retry: true })).toEqual({ http: 200, status: 'error' });
    expect(job().attempts).toBe(3);
  });

  it('a main worker is unchanged: a refused key uses up a try, whatever it sends', async () => {
    seed('jicate-1', 3);
    expect(await complete(MAIN, REFUSED)).toEqual({ http: 200, status: 'error' });
    expect(job().attempts).toBe(3);
  });
});

describe('the shared "default" reading', () => {
  const limits = { five_hour: 0.01, seven_day: 0.01, five_hour_resets_at: null, seven_day_resets_at: null };
  const done = { answer: 'ok', usage: { account: 'default', limits } };
  const row = () => db.tables.ai_accounts.find((a) => a.label === 'default')!;
  beforeEach(() => {
    db.tables = {};
  });
  const prep = (runner: string) => {
    seed(runner, 1);
    db.tables.ai_tasks = [{ job_type: 'docs.summary', output_format: 'text', max_answer_words: null }];
  };

  it('is left alone by a standby run, so "auto" does not move to it', async () => {
    prep('standby-1');
    const before = { ...row() };
    expect(await pickAuto(createAdminClient(), ['default', 'acct1'])).toBe('acct1');
    expect((await complete(STANDBY, done)).status).toBe('done');
    expect(row()).toEqual(before);
    expect(db.tables.ai_account_readings ?? []).toEqual([]);
    expect(await pickAuto(createAdminClient(), ['default', 'acct1'])).toBe('acct1');
  });

  it('is still refreshed by a main worker, as before', async () => {
    prep('jicate-1');
    expect((await complete(MAIN, done)).status).toBe('done');
    expect(row()).toMatchObject({ five_hour_util: 0.01, reported_by: 'jicate-1' });
    expect(await pickAuto(createAdminClient(), ['default', 'acct1'])).toBe('default');
  });
});
