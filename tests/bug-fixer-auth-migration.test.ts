import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { checkEngineRunnerAuth } from '@/lib/ai-engine/runner-auth';

/**
 * A "bugfix-" runner token opens only the bug fixer routes, and the job
 * routes refuse it; a JICATE worker token cannot use the bug fixer routes.
 * The migration is add-only and ships the one allowed app switched off.
 */

const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
const FIX = 'F'.repeat(64);
const WORK = 'W'.repeat(64);
const rows = [
  { token_sha256: sha(FIX), runner: 'bugfix-box2', revoked_at: null },
  { token_sha256: sha(WORK), runner: 'jicate-1', revoked_at: null }
];
const admin = {
  from: () => {
    const f: ((r: Record<string, unknown>) => boolean)[] = [];
    const b: Record<string, unknown> = {
      select: () => b,
      eq: (c: string, v: unknown) => (f.push((r) => r[c] === v), b),
      is: (c: string, v: unknown) => (f.push((r) => (r[c] ?? null) === v), b),
      maybeSingle: async () => ({ data: rows.find((r) => f.every((x) => x(r))) ?? null, error: null })
    };
    return b;
  }
} as unknown as SupabaseClient;
const req = (token: string) => new Request('https://x/api', { headers: { Authorization: `Bearer ${token}` } });

describe('bug fixer tokens', () => {
  it('a bugfix token passes only where bugfix is asked for', async () => {
    expect(await checkEngineRunnerAuth(req(FIX), admin, { bugfix: true })).toEqual({ ok: true, runner: 'bugfix-box2' });
    const onJobs = await checkEngineRunnerAuth(req(FIX), admin);
    expect(onJobs.ok).toBe(false);
    if (!onJobs.ok) {
      expect(onJobs.response.status).toBe(403);
      expect((await onJobs.response.json()).error.code).toBe('BUGFIX_TOKEN_NOT_ACCEPTED');
    }
    expect((await checkEngineRunnerAuth(req(FIX), admin, { lane: true })).ok).toBe(false);
    expect((await checkEngineRunnerAuth(req(FIX), admin, { usage: true })).ok).toBe(false);
  });

  it('a worker token cannot use the bug fixer routes, but still the job routes', async () => {
    const r = await checkEngineRunnerAuth(req(WORK), admin, { bugfix: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect((await r.response.json()).error.code).toBe('NOT_A_BUGFIX_TOKEN');
    expect(await checkEngineRunnerAuth(req(WORK), admin)).toEqual({ ok: true, runner: 'jicate-1' });
  });
});

describe('20261129_box_bug_fixer.sql', () => {
  const sql = readFileSync(join(resolve(__dirname, '..', 'supabase', 'migrations'), '20261129_box_bug_fixer.sql'), 'utf8');
  const code = sql.replace(/--.*$/gm, '');

  it('is add-only: new tables, indexes, policies and one row, nothing existing changed', () => {
    const stmts = code.replace(/ON DELETE CASCADE/g, '');
    expect(stmts).not.toMatch(/\b(UPDATE|DELETE|DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE|ALTER\s+TABLE\s+public\.(?!bug_fixer_apps|bug_fix_attempts))\b/i);
    expect([...code.matchAll(/CREATE TABLE IF NOT EXISTS public\.(\w+)/g)].map((m) => m[1])).toEqual(['bug_fixer_apps', 'bug_fix_attempts']);
    expect(code).toMatch(/ON CONFLICT \(app_slug\) DO NOTHING;\s*$/);
  });

  it('ships exactly one allowed app, jkkn-pms, switched off, with the repo the code pins', () => {
    expect(code).toMatch(/enabled\s+boolean NOT NULL DEFAULT false/);
    expect(code).toMatch(/SELECT 'jkkn-pms', a\.id, 'Jicate-Solutions\/jkkn-pms-frontend', 'master', false,/);
    expect([...code.matchAll(/INSERT INTO/g)]).toHaveLength(1);
  });

  it('only platform admins can read; no write policy', () => {
    expect(code).not.toMatch(/FOR (INSERT|UPDATE|DELETE|ALL)/i);
    expect([...code.matchAll(/FOR SELECT TO authenticated/g)]).toHaveLength(2);
  });
});
