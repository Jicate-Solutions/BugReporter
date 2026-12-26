import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/** A repeated dedupe_key shares the running job only when the payload is the same too. */

const TASK = 'test.task';
const door = vi.hoisted(() => ({ jobs: new Map<string, string>(), keys: [] as unknown[], made: 0 }));

// The server-key rule is tested in ai-door-server-key.test.ts; off here.
vi.mock('@/lib/ai/ai-door-server-key', () => ({ aiDoorServerKeyRefusal: async () => null }));
vi.mock('@/lib/middleware/api-key-auth', async (orig) => ({
  ...(await orig<typeof import('@/lib/middleware/api-key-auth')>()),
  withApiKeyAuth: (handler: (r: NextRequest, c: unknown) => Promise<Response>) => (r: NextRequest) =>
    handler(r, { application: { id: 'app-1', slug: 'test-app', organization_id: 'org-1' } })
}));
vi.mock('@/lib/middleware/rate-limit', async (orig) => ({
  ...(await orig<typeof import('@/lib/middleware/rate-limit')>()),
  enforceRateLimit: async () => null
}));
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          single: async () => ({ data: { settings: { ai: { enabled: true, allowed_tasks: [TASK] } } }, error: null })
        })
      })
    })
  })
}));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    // Stands in for fn_ai_engine_enqueue: one live job per stored key.
    rpc: async (_fn: string, p: { p_dedupe_key: string | null }) => {
      door.keys.push(p.p_dedupe_key);
      const old = p.p_dedupe_key === null ? undefined : door.jobs.get(p.p_dedupe_key);
      const job_id = old ?? `job-${++door.made}`;
      if (p.p_dedupe_key !== null) door.jobs.set(p.p_dedupe_key, job_id);
      return { data: { ok: true, job_id, interactive: false }, error: null };
    }
  })
}));
vi.mock('@/lib/ai-engine/engine', async (orig) => ({
  ...(await orig<typeof import('@/lib/ai-engine/engine')>()),
  getEngineTask: async () => ({ job_type: TASK, enabled: true, interactive: false })
}));

import { POST } from '@/app/api/v1/public/ai/run/route';

async function run(payload: unknown, dedupe_key?: string): Promise<string> {
  const res = await (POST as unknown as (r: NextRequest) => Promise<Response>)(
    new NextRequest('https://tower.test/api/v1/public/ai/run', {
      method: 'POST',
      body: JSON.stringify({ task: TASK, payload, dedupe_key })
    })
  );
  expect(res.status).toBe(202);
  return (await res.json()).data.job_id;
}

describe('POST /api/v1/public/ai/run dedupe_key', () => {
  beforeEach(() => {
    door.jobs.clear();
    door.keys = [];
    door.made = 0;
  });

  it('the same key and payload return the same job', async () => {
    expect(await run({ q: 'one' }, 'k')).toBe(await run({ q: 'one' }, 'k'));
  });

  it('the same key with another payload is its own job', async () => {
    const first = await run({ q: 'one' }, 'k');
    expect(await run({ q: 'two' }, 'k')).not.toBe(first);
    expect(await run({}, 'k')).not.toBe(first);
    expect(await run({ q: 'one' }, '')).not.toBe(await run({ q: 'two' }, ''));
  });

  it('different keys stay apart, and no key means no de-duplication', async () => {
    expect(await run({ q: 'one' }, 'a')).not.toBe(await run({ q: 'one' }, 'b'));
    expect(await run({ q: 'one' })).not.toBe(await run({ q: 'one' }));
    expect(door.keys.slice(2)).toEqual([null, null]);
  });
});
