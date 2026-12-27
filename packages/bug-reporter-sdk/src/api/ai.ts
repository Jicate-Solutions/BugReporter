/**
 * Run a pre-approved AI task through the platform's AI door
 * (`/api/v1/public/ai/run`).
 *
 * This helper sends the app's public API key and nothing else. The door also
 * asks for a server key (`X-Server-Key`) from every app except the few that had
 * AI before that rule; any other app gets `rejected` with `SERVER_KEY_REQUIRED`
 * here and must call the door from its own server instead (see the README).
 * There is no option for the server key on purpose: this package runs in
 * browsers, and that key must never reach one.
 *
 * The door is a queue, not a chat endpoint: POST enqueues and answers 202 with
 * a job id, then the job is polled until it is `done` or `error`. This file
 * does both and hands back one settled outcome.
 *
 * Deliberately React-free so it works in server code, scripts and tests. The
 * `useAiTask` hook wraps it for components inside `BugReporterProvider`.
 *
 * Expected outcomes are returned, never thrown: a refused request (AI not
 * switched on, task not on the app's menu, rate limit), a failed job and a
 * timeout all come back as `{ status, error }`. Only a wiring mistake (no
 * apiKey, apiUrl or task) throws.
 */

/**
 * How a run settled:
 * - `done`: the job answered; `result` holds it.
 * - `error`: the job ran and failed.
 * - `timeout`: the helper stopped waiting; the job may still finish.
 * - `rejected`: the door refused the request or could not be reached.
 */
export type AiTaskStatus = 'done' | 'error' | 'timeout' | 'rejected';

export interface AiTaskError {
  /**
   * The platform's code, as sent. Common ones: `ai_not_enabled`,
   * `task_not_permitted`, `task_switched_off`, `RATE_LIMIT_EXCEEDED`
   * (or `RATE_LIMITED`), `payload_too_large`, `BAD_REQUEST`, `NOT_FOUND`,
   * `AI_UNAVAILABLE`, `SERVER_KEY_REQUIRED` (the app must call the door from
   * its own server). Added by this helper: `job_failed`, `timeout`,
   * `network_error`.
   */
  code: string;
  message: string;
  /** HTTP status of the refusing response, when there was one. */
  httpStatus?: number;
  /** For rate limits: seconds to wait before trying again. */
  retryAfterSeconds?: number;
}

export interface AiTaskOutcome<TResult = unknown> {
  status: AiTaskStatus;
  /** The job's `result` when status is `done`, otherwise null. */
  result: TResult | null;
  error: AiTaskError | null;
  /** Null only when the request was rejected before a job was queued. */
  job_id: string | null;
}

export interface RunAiTaskOptions {
  /** Task key, e.g. "leak.coach". Must be on the app's approved menu. */
  task: string;
  /** The task's input object (sent as `payload`). */
  payload?: Record<string, unknown>;
  /** Optional: the platform returns the running job for a repeated key and payload. */
  dedupe_key?: string;
  /** The app's Bug Reporter API key. */
  apiKey: string;
  /** The platform's base URL, same value given to BugReporterProvider. */
  apiUrl: string;
  /** Stop waiting after this long. Default 180000 (3 minutes); held to 1 s .. 15 min. */
  timeoutMs?: number;
  /** First wait between polls; grows 1.5x per poll up to 15 s. Default 2500, at least 500. */
  pollMs?: number;
  debug?: boolean;
}

const AI_RUN_PATH = '/api/v1/public/ai/run';
const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_MS = 2_500;
const MAX_POLL_MS = 15_000;
const BACKOFF = 1.5;
/** One HTTP call never waits longer than this, whatever time remains. */
const REQUEST_TIMEOUT_MS = 30_000;

interface Reply {
  httpStatus: number;
  body: {
    success?: boolean;
    data?: {
      job_id?: string;
      status?: string;
      result?: unknown;
      error?: unknown;
    };
    error?: {
      code?: string;
      message?: string;
      details?: { retry_after_seconds?: unknown };
    };
  } | null;
  retryAfterHeader: string | null;
}

const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 15 * 60_000;
const MIN_POLL_MS = 500;

/**
 * A non-finite timeout (Infinity, NaN) would make the deadline NaN and the
 * poll loop spin forever, so it falls back to the default; finite values are
 * held to 1 s .. 15 min.
 */
function clampTimeout(ms: number | undefined): number {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, ms));
}

/** A zero or negative poll interval would hammer the door; at least 500 ms. */
function clampPoll(ms: number | undefined): number {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return DEFAULT_POLL_MS;
  return Math.max(MIN_POLL_MS, ms);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(
  url: string,
  apiKey: string,
  init: RequestInit,
  waitMs: number
): Promise<Reply> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, waitMs));
  try {
    const response = await fetch(url, {
      ...init,
      // Only these two headers: the door's CORS allows nothing else.
      headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
      signal: controller.signal,
    });
    const body = (await response.json().catch(() => null)) as Reply['body'];
    return {
      httpStatus: response.status,
      body,
      retryAfterHeader: response.headers?.get?.('Retry-After') ?? null,
    };
  } finally {
    clearTimeout(timer);
  }
}

function refusal(reply: Reply): AiTaskError {
  const err = reply.body?.error;
  const detail = Number(err?.details?.retry_after_seconds);
  const header = Number(reply.retryAfterHeader);
  const retryAfterSeconds = Number.isFinite(detail) && detail > 0
    ? detail
    : Number.isFinite(header) && header > 0
      ? header
      : undefined;
  return {
    code: err?.code || `HTTP_${reply.httpStatus}`,
    message: err?.message || `The AI door answered HTTP ${reply.httpStatus}.`,
    httpStatus: reply.httpStatus,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

function networkError(error: unknown): AiTaskError {
  const aborted = (error as Error)?.name === 'AbortError';
  return {
    code: 'network_error',
    message: aborted
      ? 'The AI door did not answer in time.'
      : `Could not reach the AI door: ${(error as Error)?.message ?? error}`,
  };
}

/**
 * Enqueue `task` and wait for its answer.
 *
 * Answers are queued behind other work, so expect anything from a few seconds
 * to a few minutes. On `timeout` the job keeps running on the platform; its
 * `job_id` is returned.
 */
export async function runAiTask<TResult = unknown>(
  options: RunAiTaskOptions
): Promise<AiTaskOutcome<TResult>> {
  const { task, payload, dedupe_key, apiKey, debug } = options;
  if (!apiKey) throw new Error('runAiTask: apiKey is required');
  if (!options.apiUrl) throw new Error('runAiTask: apiUrl is required');
  if (!task) throw new Error('runAiTask: task is required');

  const base = options.apiUrl.replace(/\/+$/, '');
  const timeoutMs = clampTimeout(options.timeoutMs);
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now());
  const log = (...args: unknown[]) => {
    if (debug) console.log('[BugReporter SDK] AI:', ...args);
  };

  // ── Enqueue ──
  let posted: Reply;
  try {
    posted = await call(
      `${base}${AI_RUN_PATH}`,
      apiKey,
      {
        method: 'POST',
        body: JSON.stringify({
          task,
          payload: payload ?? {},
          ...(dedupe_key ? { dedupe_key } : {}),
        }),
      },
      remaining()
    );
  } catch (error) {
    return { status: 'rejected', result: null, error: networkError(error), job_id: null };
  }

  const jobId = posted.body?.data?.job_id;
  if (posted.httpStatus !== 202 || !posted.body?.success || !jobId) {
    const error = refusal(posted);
    log('refused', error.code);
    return { status: 'rejected', result: null, error, job_id: null };
  }
  log('queued', jobId);

  // ── Poll ──
  let wait = clampPoll(options.pollMs);
  let lastProblem: AiTaskError | null = null;
  const pollUrl = `${base}${AI_RUN_PATH}?job_id=${encodeURIComponent(jobId)}`;

  while (true) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(wait, left));
    wait = Math.min(wait * BACKOFF, MAX_POLL_MS);
    if (deadline - Date.now() <= 0) break;

    let reply: Reply;
    try {
      reply = await call(pollUrl, apiKey, { method: 'GET' }, remaining());
    } catch (error) {
      lastProblem = networkError(error); // transient: keep polling
      continue;
    }

    if (reply.httpStatus === 429 || reply.httpStatus >= 500) {
      lastProblem = refusal(reply); // transient: keep polling
      continue;
    }
    if (reply.httpStatus !== 200 || !reply.body?.success) {
      // 401/403/404 and the like will not get better by asking again.
      return { status: 'rejected', result: null, error: refusal(reply), job_id: jobId };
    }

    const job = reply.body.data ?? {};
    log('status', job.status);
    if (job.status === 'done') {
      return {
        status: 'done',
        result: (job.result ?? null) as TResult | null,
        error: null,
        job_id: jobId,
      };
    }
    if (job.status === 'error') {
      return {
        status: 'error',
        result: null,
        error: {
          code: 'job_failed',
          message: typeof job.error === 'string' ? job.error : 'job failed',
        },
        job_id: jobId,
      };
    }
    lastProblem = null; // queued, running (or unknown): wait again
  }

  return {
    status: 'timeout',
    result: null,
    error: {
      code: 'timeout',
      message:
        `No answer within ${Math.round(timeoutMs / 1000)} s; the job may still finish.` +
        (lastProblem ? ` Last problem: ${lastProblem.message}` : ''),
    },
    job_id: jobId,
  };
}
