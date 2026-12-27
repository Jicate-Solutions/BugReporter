import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * The real worker program (jicate-ai-drain.mjs, its own loop included) against a
 * small stand-in Tower and a fake claude: a standby whose sign-in is refused
 * says so and stops asking for jobs; a main worker does what it did before; and
 * a Tower that answers 500 makes the worker wait, not stop.
 */

const dir = mkdtempSync(join(tmpdir(), 'drain-standby-'));
writeFileSync(
  join(dir, 'fake-claude.mjs'),
  `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', is_error: true, result: process.env.FAKE_WORDS })));
`
);
chmodSync(join(dir, 'fake-claude.mjs'), 0o755);

type Body = Record<string, unknown>;
let claims = 0;
let completes: Body[] = [];
let reply: { status: number; body: Body } = { status: 200, body: {} };
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const claim = req.url?.endsWith('/claim');
    if (claim) claims += 1;
    else completes.push(JSON.parse(raw));
    const out = claim ? reply : { status: 200, body: { status: 'queued' } };
    res.writeHead(out.status, { 'content-type': 'application/json' }).end(JSON.stringify(out.body));
  });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const addr = server.address();
const url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

let child: ChildProcess | null = null;
let log = '';
const start = (words: string, next: typeof reply) => {
  claims = 0;
  completes = [];
  log = '';
  reply = next;
  const env: NodeJS.ProcessEnv = {
    ...process.env, JICATE_AI_URL: url, JICATE_AI_RUNNER_TOKEN: 'R'.repeat(64), CLAUDE_BIN: join(dir, 'fake-claude.mjs'),
    ACCOUNTS_DIR: join(dir, 'none'), SANDBOX: join(dir, 'sandbox'), ENV_FILE: join(dir, 'none.env'), IDLE_MS: '20',
    KINDS: 'claude', FAKE_WORDS: words
  };
  for (const k of ['JICATE_AI_DRAIN_NO_MAIN', 'SELFTEST', 'ONESHOT']) delete env[k];
  child = spawn(process.execPath, [resolve('windows/jicate-ai-engine/jicate-ai-drain.mjs')], { env });
  child.stdout!.on('data', (d) => (log += d));
  child.stderr!.on('data', (d) => (log += d));
};
const until = async (ok: () => boolean) => {
  for (const end = Date.now() + 15_000; !ok(); await new Promise((r) => setTimeout(r, 20))) {
    if (Date.now() > end) throw new Error(`waited too long; the worker said:\n${log}`);
  }
};
/** Long enough for many more claims at IDLE_MS=20, had the worker not been waiting. */
const settle = () => new Promise((r) => setTimeout(r, 1_000));

afterEach(() => void child?.kill('SIGKILL'));
afterAll(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const job = { job_id: 'j1', job_type: 't', attempts: 1, model: 'sonnet', timeout_ms: 20_000, prompt: 'hi', runner_kind: 'claude' };
const OWN = { use: null, fallback: false, central: [] };
const forStandby = { status: 200, body: { job, account: { ...OWN, standby: true } } };
const LOGIN = 'Not logged in · Please run /login';

describe('jicate-ai-drain as a standby', () => {
  it.each([LOGIN, 'Your organization has disabled Claude subscription access for Claude Code'])(
    'sign-in refused (%s): says so once, then stops claiming',
    async (words) => {
      start(words, forStandby);
      await until(() => completes.length > 0);
      await settle();
      expect(claims).toBe(1);
      expect(completes).toHaveLength(1);
      expect(completes[0]).toMatchObject({ job_id: 'j1', retry: true, rate_limited: false, auth_failed: true });
      expect(log).toContain('pausing 30 min');
      expect(child!.exitCode).toBeNull();
    },
    30_000
  );

  it.each([
    'API Error: 401 {"type":"error","error":{"type":"x","message":"no"}}',
    'Request failed with status code 401',
    '401 Unauthorized',
    '401 Invalid bearer token'
  ])('a 401 in the words of a refused sign-in (%s) still pauses it', async (words) => {
    start(words, forStandby);
    await until(() => completes.length > 0);
    await settle();
    expect(claims).toBe(1);
    expect(completes[0]).toMatchObject({ auth_failed: true });
  }, 30_000);

  it.each(['Room 401 is not in the list', 'the answer stopped at line 401 of 900'])(
    'the number 401 in other words (%s) is an ordinary failure: it goes on claiming',
    async (words) => {
      start(words, forStandby);
      await until(() => claims >= 3);
      expect(completes[0]).not.toHaveProperty('auth_failed');
      expect(log).not.toContain('pausing');
    },
    30_000
  );

  it('any other failure is reported as before, and it goes on claiming', async () => {
    start('something broke', forStandby);
    await until(() => claims >= 3);
    expect(completes[0]).not.toHaveProperty('auth_failed');
  }, 30_000);

  it('a Tower that answers 500 (its look at the queue failed): waits 10 s, does not stop', async () => {
    start(LOGIN, { status: 500, body: { error: { code: 'CLAIM_FAILED', message: 'Could not claim a job.' } } });
    await until(() => log.includes('waiting 10s'));
    await settle();
    expect(claims).toBe(1);
    expect(child!.exitCode).toBeNull();
  }, 30_000);
});

describe('jicate-ai-drain as a main worker is unchanged', () => {
  it('sign-in refused on the same account setting: same report as before, and it goes on claiming', async () => {
    start(LOGIN, { status: 200, body: { job, account: OWN } });
    await until(() => claims >= 3);
    const { duration_ms, ...usage } = completes[0].usage as Body;
    expect(typeof duration_ms).toBe('number');
    expect(Object.keys(completes[0]).sort()).toEqual(['error', 'job_id', 'rate_limited', 'retry', 'usage']);
    expect(completes[0]).toMatchObject({ job_id: 'j1', error: `claude error: ${LOGIN}`, retry: true, rate_limited: false });
    expect(usage.account).toBe('default');
    expect(log).not.toContain('pausing');
  }, 30_000);

  it('the raw API words of a refused sign-in, with no "API Error" in front, still count as one', async () => {
    start('401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', {
      status: 200,
      body: { job, account: OWN }
    });
    await until(() => completes.length > 0);
    expect(log).toContain('account default key failed');
  }, 30_000);
});
