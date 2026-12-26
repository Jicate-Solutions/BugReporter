import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';

/**
 * The public AI door needs X-Server-Key for every app except the seven legacy
 * ones in lib/ai/ai-door-server-key.ts. Real route, real guard; Supabase, the
 * engine and the rate limit are fakes (no network, no database).
 */

const TASK = 'test.task';
const PUBLIC_KEY = 'br_public-key';
const SERVER_KEY = 'brs_test-server-key';
const SERVER_KEY_HASH = createHash('sha256').update(SERVER_KEY).digest('hex');
const NEW_APP = '00000000-0000-0000-0000-0000000000f1';
const LEGACY_APP = '67709239-b4d4-4b4d-ba60-5da172cd02e3'; // spotted
const JOB = '11111111-2222-4333-8444-555555555555';

const w = vi.hoisted(() => ({
  appId: '',
  appSettings: {} as Record<string, unknown>,
  ai: { enabled: true, allowed_tasks: ['test.task'] } as Record<string, unknown>,
  /** applications.server_key_hash; undefined = column missing (migration not applied). */
  hash: null as string | null | undefined,
  enqueued: 0,
  rateChecks: 0
}));

vi.mock('@/lib/middleware/api-key-auth', async (orig) => ({
  ...(await orig<typeof import('@/lib/middleware/api-key-auth')>()),
  withApiKeyAuth: (handler: (r: NextRequest, c: unknown) => Promise<Response>) => (r: NextRequest) =>
    handler(r, {
      application: { id: w.appId, slug: 'some-app', organization_id: 'org-1', settings: w.appSettings }
    })
}));
vi.mock('@/lib/middleware/rate-limit', async (orig) => ({
  ...(await orig<typeof import('@/lib/middleware/rate-limit')>()),
  enforceRateLimit: async () => {
    w.rateChecks++;
    return null;
  }
}));
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => ({
      select: (cols: string) => ({
        eq: () => ({
          single: async () => {
            if (cols.includes('server_key_hash')) {
              if (w.hash === undefined) {
                return { data: null, error: { message: 'column applications.server_key_hash does not exist' } };
              }
              return { data: { server_key_hash: w.hash }, error: null };
            }
            return { data: { settings: { ai: w.ai } }, error: null };
          }
        })
      })
    })
  })
}));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async () => {
      w.enqueued++;
      return { data: { ok: true, job_id: JOB, interactive: false }, error: null };
    }
  })
}));
vi.mock('@/lib/ai-engine/engine', async (orig) => ({
  ...(await orig<typeof import('@/lib/ai-engine/engine')>()),
  getEngineTask: async () => ({ job_type: 'test.task', enabled: true, interactive: false }),
  readEngineResult: async () => ({
    status: 'done',
    result: { ok: 1 },
    interactive: false,
    requested_at: '2026-12-18T00:00:00Z',
    completed_at: '2026-12-18T00:00:05Z'
  })
}));

import { GET, OPTIONS, POST } from '@/app/api/v1/public/ai/run/route';
import { AI_DOOR_LEGACY_APP_IDS, aiDoorNeedsServerKey } from '@/lib/ai/ai-door-server-key';

type Call = (r: NextRequest) => Promise<Response>;

function headers(serverKey?: string): Record<string, string> {
  return {
    'X-API-Key': PUBLIC_KEY,
    'Content-Type': 'application/json',
    ...(serverKey !== undefined ? { 'X-Server-Key': serverKey } : {})
  };
}
function post(serverKey?: string, task = TASK): Promise<Response> {
  return (POST as unknown as Call)(
    new NextRequest('https://tower.test/api/v1/public/ai/run', {
      method: 'POST',
      headers: headers(serverKey),
      body: JSON.stringify({ task, payload: { q: 1 } })
    })
  );
}
function get(serverKey?: string): Promise<Response> {
  return (GET as unknown as Call)(
    new NextRequest(`https://tower.test/api/v1/public/ai/run?job_id=${JOB}`, {
      headers: headers(serverKey)
    })
  );
}

beforeEach(() => {
  w.appId = NEW_APP;
  w.appSettings = {};
  w.ai = { enabled: true, allowed_tasks: [TASK] };
  w.hash = SERVER_KEY_HASH;
  w.enqueued = 0;
  w.rateChecks = 0;
});

describe('who needs the server key', () => {
  it('lists exactly the seven apps that had AI on', () => {
    expect(AI_DOOR_LEGACY_APP_IDS.size).toBe(7);
  });
  it('every app not on the list needs it', () => {
    expect(aiDoorNeedsServerKey(NEW_APP)).toBe(true);
  });
  it('a listed app does not: only the list decides', () => {
    expect(aiDoorNeedsServerKey(LEGACY_APP)).toBe(false);
  });
});

describe.each([
  ['POST', post],
  ['GET', get]
] as const)('%s /api/v1/public/ai/run for an app not on the list', (_m, call) => {
  it.each([
    ['no X-Server-Key', undefined, SERVER_KEY_HASH, 'SERVER_KEY_REQUIRED'],
    ['a wrong key', 'brs_wrong', SERVER_KEY_HASH, 'INVALID_SERVER_KEY'],
    ['the public key sent again', PUBLIC_KEY, SERVER_KEY_HASH, 'INVALID_SERVER_KEY'],
    ['no key issued yet', SERVER_KEY, null, 'INVALID_SERVER_KEY'],
    ['the column missing (migration not applied)', SERVER_KEY, undefined, 'INVALID_SERVER_KEY']
  ] as const)('refuses %s with 401 and touches nothing', async (_c, key, hash, code) => {
    w.hash = hash;
    const res = await call(key);
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe(code);
    expect(w.enqueued).toBe(0);
    expect(w.rateChecks).toBe(0);
  });

  it('lets the right key through', async () => {
    const res = await call(SERVER_KEY);
    expect([200, 202]).toContain(res.status);
  });
});

describe('the other gates still stand behind the server key', () => {
  it('right key, AI off → 403 ai_not_enabled', async () => {
    w.ai = { enabled: false, allowed_tasks: [TASK] };
    const res = await post(SERVER_KEY);
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('ai_not_enabled');
    expect(w.enqueued).toBe(0);
  });
  it('right key, task not on the menu → 403 task_not_permitted', async () => {
    const res = await post(SERVER_KEY, 'other.task');
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('task_not_permitted');
    expect(w.enqueued).toBe(0);
  });
  it('right key → enqueued once, rate limit checked', async () => {
    const res = await post(SERVER_KEY);
    expect(res.status).toBe(202);
    expect(w.enqueued).toBe(1);
    expect(w.rateChecks).toBe(1);
  });
});

describe('the seven legacy apps keep working on the public key', () => {
  it('POST without X-Server-Key → 202', async () => {
    w.appId = LEGACY_APP;
    w.hash = undefined; // no column needed for them
    const res = await post();
    expect(res.status).toBe(202);
    expect(w.enqueued).toBe(1);
  });
  it('GET without X-Server-Key → 200', async () => {
    w.appId = LEGACY_APP;
    w.hash = undefined;
    expect((await get()).status).toBe(200);
  });
  // The app form drops settings it does not know at every save, so a guard kept
  // in the settings would come and go by itself. Only the list in code decides.
  it('no setting changes who needs the key, in either direction', async () => {
    w.appSettings = { ai: { require_server_key: true } };
    w.appId = LEGACY_APP;
    expect((await post()).status).toBe(202);
    w.appSettings = { ai: { require_server_key: false } };
    w.appId = NEW_APP;
    expect((await post()).status).toBe(401);
  });
});

describe('browsers cannot send the server key', () => {
  it('OPTIONS does not allow X-Server-Key cross-origin', async () => {
    const res = await OPTIONS();
    const allowed = (res.headers.get('Access-Control-Allow-Headers') ?? '').toLowerCase();
    expect(allowed).not.toContain('x-server-key');
  });
});

describe('what builders are told is what the door does', () => {
  const read = (file: string) => readFileSync(path.resolve(__dirname, '..', file), 'utf8').replace(/\s+/g, ' ');
  const README = read('packages/bug-reporter-sdk/README.md');
  const FORM = read('app/(dashboard)/org/[slug]/apps/_components/application-form.tsx');

  it('the SDK guide says a server key is needed, that the SDK does not send it, and to keep it off the browser', () => {
    expect(README).not.toMatch(/No extra key/i);
    expect(README).not.toMatch(/approved AI tasks with the bug reporter API key/);
    expect(README).toContain('X-Server-Key');
    expect(README).toContain('This SDK never sends the server key');
    expect(README).toContain('Never put it in a `NEXT_PUBLIC_` variable');
    for (const code of ['SERVER_KEY_REQUIRED', 'INVALID_SERVER_KEY']) expect(README).toContain(code);
  });

  it('the app form does not promise that the existing API key is enough', () => {
    expect(FORM).not.toContain('using its existing API key');
    expect(FORM).toContain('X-Server-Key');
  });

  it('the comments in the SDK do not promise it either', () => {
    for (const file of ['src/api/ai.ts', 'src/index.ts', 'src/hooks/useAiTask.ts']) {
      const text = read(`packages/bug-reporter-sdk/${file}`);
      expect(text, file).not.toMatch(/with the same API key/);
      expect(text, file).toContain('server key');
    }
  });
});
