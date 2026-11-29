import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAiTask, type RunAiTaskOptions } from '@/packages/bug-reporter-sdk/src/api/ai';

// The SDK's AI helper against a mocked AI door. Response bodies mirror what
// app/api/v1/public/ai/run/route.ts and lib/middleware/rate-limit.ts send.

const JOB = '11111111-2222-4333-8444-555555555555';
const BASE = { task: 'leak.coach', apiKey: 'test-key', apiUrl: 'https://door.test/' };

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}
const queued = () => reply(202, { success: true, data: { job_id: JOB, status: 'queued', retry_after: 3 } });
const poll = (data: Record<string, unknown>) =>
  reply(200, { success: true, data: { job_id: JOB, ...data } });
const refused = (status: number, code: string, message: string, details?: unknown, headers?: Record<string, string>) =>
  reply(status, { success: false, error: { code, message, details } }, headers);

function mockFetch(...responses: Array<() => Response>) {
  const fn = vi.fn();
  for (const r of responses) fn.mockImplementationOnce(async () => r());
  vi.stubGlobal('fetch', fn);
  return fn;
}

// Fake timers (and Date): the helper's waits are real seconds, the tests are not.
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Start a run and fast-forward every timer until it settles. */
async function settle(opts: Partial<RunAiTaskOptions> = {}) {
  const pending = runAiTask({ ...BASE, ...opts });
  await vi.runAllTimersAsync();
  return pending;
}

describe('runAiTask', () => {
  it('posts the task, polls until done, and returns the result', async () => {
    const fetchMock = mockFetch(
      queued,
      () => poll({ status: 'queued', retry_after: 3 }),
      () => poll({ status: 'running', retry_after: 3 }),
      () => poll({ status: 'done', result: { reply: 'hello' } })
    );

    const out = await settle({ payload: { q: 'hi' } });

    expect(out).toEqual({ status: 'done', result: { reply: 'hello' }, error: null, job_id: JOB });
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const [postUrl, postInit] = fetchMock.mock.calls[0];
    expect(postUrl).toBe('https://door.test/api/v1/public/ai/run');
    expect(postInit.method).toBe('POST');
    expect(postInit.headers).toEqual({ 'Content-Type': 'application/json', 'X-API-Key': 'test-key' });
    expect(JSON.parse(postInit.body)).toEqual({ task: 'leak.coach', payload: { q: 'hi' } });

    const [pollUrl, pollInit] = fetchMock.mock.calls[1];
    expect(pollUrl).toBe(`https://door.test/api/v1/public/ai/run?job_id=${JOB}`);
    expect(pollInit.method).toBe('GET');
  });

  it('returns a failed job as status error with the job message', async () => {
    mockFetch(queued, () => poll({ status: 'error', error: 'model refused the input' }));

    const out = await settle();

    expect(out).toEqual({
      status: 'error',
      result: null,
      error: { code: 'job_failed', message: 'model refused the input' },
      job_id: JOB,
    });
  });

  it('gives up at timeoutMs and still returns the job id', async () => {
    const fn = vi.fn(async (_url: string, init: RequestInit) =>
      init.method === 'POST' ? queued() : poll({ status: 'running', retry_after: 3 })
    );
    vi.stubGlobal('fetch', fn);

    const started = Date.now();
    const out = await settle({ timeoutMs: 5_000 });

    expect(out.status).toBe('timeout');
    expect(out.result).toBeNull();
    expect(out.error?.code).toBe('timeout');
    expect(out.job_id).toBe(JOB);
    expect(Date.now() - started).toBe(5_000);
    expect(fn.mock.calls.length).toBeGreaterThan(1);
  });

  it('reports 403 ai_not_enabled as rejected, without polling', async () => {
    const fetchMock = mockFetch(() =>
      refused(403, 'ai_not_enabled', 'AI is not switched on for this app. Ask the platform admin to enable it.')
    );

    const out = await settle();

    expect(out).toEqual({
      status: 'rejected',
      result: null,
      error: {
        code: 'ai_not_enabled',
        message: 'AI is not switched on for this app. Ask the platform admin to enable it.',
        httpStatus: 403,
      },
      job_id: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports 403 task_not_permitted as rejected', async () => {
    mockFetch(() =>
      refused(403, 'task_not_permitted', 'Task "leak.coach" is not in this app\'s approved menu. Approved: (none yet)')
    );

    const out = await settle();

    expect(out.status).toBe('rejected');
    expect(out.job_id).toBeNull();
    expect(out.error?.code).toBe('task_not_permitted');
    expect(out.error?.httpStatus).toBe(403);
  });

  it('reports 429 with the seconds to wait, and does not retry', async () => {
    const fetchMock = mockFetch(() =>
      refused(
        429,
        'RATE_LIMIT_EXCEEDED',
        'Too many requests. Try again in 42 seconds.',
        { scope: 'ai:run', limit: 30, window_seconds: 60, retry_after_seconds: 42 },
        { 'Retry-After': '42' }
      )
    );

    const out = await settle();

    expect(out.status).toBe('rejected');
    expect(out.error).toEqual({
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many requests. Try again in 42 seconds.',
      httpStatus: 429,
      retryAfterSeconds: 42,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps polling through a passing 502 and finishes', async () => {
    mockFetch(
      queued,
      () => refused(502, 'AI_UNAVAILABLE', 'Could not read the job right now. Try again shortly.'),
      () => poll({ status: 'done', result: 'ok' })
    );

    const out = await settle();

    expect(out.status).toBe('done');
    expect(out.result).toBe('ok');
  });

  it.each([Infinity, NaN])('treats timeoutMs %s as the 3-minute default, not forever', async (bad) => {
    const fn = vi.fn(async (_url: string, init: RequestInit) =>
      init.method === 'POST' ? queued() : poll({ status: 'running', retry_after: 3 })
    );
    vi.stubGlobal('fetch', fn);

    const started = Date.now();
    const out = await settle({ timeoutMs: bad });

    expect(out.status).toBe('timeout');
    expect(out.job_id).toBe(JOB);
    expect(Date.now() - started).toBe(180_000);
    // 2.5 s growing 1.5x to a 15 s cap: about 20 polls in 3 minutes, not thousands.
    expect(fn.mock.calls.length).toBeLessThan(30);
  });

  it('holds pollMs 0 to at least 500 ms between calls', async () => {
    const at: number[] = [];
    const fn = vi.fn(async (_url: string, init: RequestInit) => {
      at.push(Date.now());
      return init.method === 'POST' ? queued() : poll({ status: 'running', retry_after: 3 });
    });
    vi.stubGlobal('fetch', fn);

    const out = await settle({ pollMs: 0, timeoutMs: 2_000 });

    expect(out.status).toBe('timeout');
    expect(at.length).toBeGreaterThan(1);
    expect(at[1] - at[0]).toBe(500);
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(500);
  });

  it('throws on a wiring mistake (no api key)', async () => {
    await expect(runAiTask({ ...BASE, apiKey: '' })).rejects.toThrow('apiKey is required');
  });
});
