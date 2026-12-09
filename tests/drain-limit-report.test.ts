import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * windows/jicate-ai-engine/jicate-ai-drain.mjs: when Claude refuses an account
 * for its PLAN limit, the worker tells the Tower (POST /account-limit, its own
 * runner token) before moving to the next account; it never reports
 * "overloaded", a bare 429 or a bad key; and the job still finishes when the
 * report route is down. Runs runWithAccounts end to end with a fake claude.
 */

const TOKEN = 'R'.repeat(64);
const dir = mkdtempSync(join(tmpdir(), 'drain-limit-'));
const accounts = join(dir, 'accounts');
mkdirSync(accounts);
// A fresh failing label per case: the drain remembers a cool-down per account
// for 30 minutes (6 h for a bad key), so a label reused across cases would be
// skipped and prove nothing. "aimech" always works and is where jobs end up.
for (const l of ['aimech', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6']) writeFileSync(join(accounts, `${l}.token`), `key-${l}`);

// Answers by the key it was started with; what each account does is in FAKE_MODE.
writeFileSync(
  join(dir, 'fake-claude.mjs'),
  `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => {
  const who = (process.env.CLAUDE_CODE_OAUTH_TOKEN || 'key-default').slice(4);
  const mode = JSON.parse(process.env.FAKE_MODE || '{}')[who] || 'ok';
  const words = {
    limit: "You've hit your weekly limit · resets Dec 11, 2:30pm",
    epoch: 'Claude AI usage limit reached|' + (Math.floor(Date.now() / 1000) + 3600),
    fable: "You've reached your Fable limit. Switch to another model",
    overloaded: 'API Error: overloaded',
    bare429: 'API Error: 429 too many requests',
    badkey: 'Failed to authenticate. API Error: 401 Invalid bearer token'
  };
  if (mode === 'ok') console.log(JSON.stringify({ type: 'result', is_error: false, result: 'answer from ' + who, modelUsage: {} }));
  else console.log(JSON.stringify({ type: 'result', is_error: true, result: words[mode] }));
});
`
);
chmodSync(join(dir, 'fake-claude.mjs'), 0o755);

const reports: { auth: string | null; body: Record<string, unknown> }[] = [];
let status = 200; // 0 = drop the connection (route down)
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    if (req.url?.endsWith('/api/internal/ai-engine/account-limit')) {
      reports.push({ auth: req.headers.authorization ?? null, body: JSON.parse(raw || '{}') });
      if (status === 0) return void req.socket.destroy();
      return void res.writeHead(status, { 'content-type': 'application/json' }).end('{}');
    }
    res.writeHead(404).end('{}');
  });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const addr = server.address();
const url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

Object.assign(process.env, {
  JICATE_AI_DRAIN_NO_MAIN: '1',
  JICATE_AI_URL: url,
  JICATE_AI_RUNNER_TOKEN: TOKEN,
  CLAUDE_BIN: join(dir, 'fake-claude.mjs'),
  ACCOUNTS_DIR: accounts,
  SANDBOX: join(dir, 'sandbox'),
  ENV_FILE: join(dir, 'none.env')
});
const drain = await import('../windows/jicate-ai-engine/jicate-ai-drain.mjs');

afterAll(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
/** Chosen account `use` behaves as `mode` says; every other account answers. */
const run = (mode: Record<string, string>, use: string) => {
  process.env.FAKE_MODE = JSON.stringify(mode);
  return drain.runWithAccounts({ job_id: `job-${++n}`, prompt: 'hi', model: 'sonnet', timeout_ms: 20_000 }, { use, fallback: true });
};

beforeEach(() => {
  reports.length = 0;
  status = 200;
});

describe('jicate-ai-drain: limit reports', () => {
  it('reports a plan limit with the runner token, then finishes on the next account', async () => {
    const out = await run({ b1: 'limit' }, 'b1');
    expect(out).toMatchObject({ label: 'aimech', answer: 'answer from aimech' });
    expect(reports).toEqual([{ auth: `Bearer ${TOKEN}`, body: { label: 'b1' } }]);
  }, 30_000);

  it('sends the reset time when Claude gives it as epoch seconds', async () => {
    expect((await run({ b2: 'epoch' }, 'b2')).label).toBe('aimech');
    expect(reports).toHaveLength(1);
    expect(reports[0].body.label).toBe('b2');
    expect(Number(reports[0].body.resets_at)).toBeGreaterThan(Date.now() / 1000);
  }, 30_000);

  it('does not report "overloaded", a bare 429 or a bad key', async () => {
    for (const [label, mode] of [['b3', 'overloaded'], ['b4', 'bare429'], ['b5', 'badkey']]) {
      const out = await run({ [label]: mode }, label);
      expect(out.label).toBe('aimech'); // it did fail on the chosen account and roll on
      expect(reports).toEqual([]);
    }
    expect(drain.PLAN_LIMIT_RE.test('API Error: overloaded')).toBe(false);
    expect(drain.PLAN_LIMIT_RE.test('API Error: 429 too many requests')).toBe(false);
  }, 30_000);

  it('still finishes the job when the report route is down or refuses', async () => {
    for (const s of [0, 503]) {
      reports.length = 0;
      status = s;
      const fetchStub = (async () => {
        if (s === 0) throw new TypeError('fetch failed');
        return new Response('{}', { status: s });
      }) as typeof fetch;
      expect(await drain.reportLimit('aimech', "You've hit your limit", { base: url, token: TOKEN, fetchImpl: fetchStub })).toBe(false);
    }
    // end to end through the real route-down server: the job still completes
    status = 0;
    const out = await run({ b6: 'fable' }, 'b6');
    expect(out.label).toBe('aimech');
    expect(reports.map((r) => r.body.label)).toEqual(['b6']);
  }, 30_000);

  it('a 403 NOT_IN_USE reply is a plain log line; other refusals stay errors', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const reply = (status: number, code: string) =>
        (async () => new Response(JSON.stringify({ error: { code } }), { status })) as unknown as typeof fetch;
      expect(await drain.reportLimit('aimech', "You've hit your limit", { base: url, token: TOKEN, fetchImpl: reply(403, 'NOT_IN_USE') })).toBe(false);
      expect(out.mock.calls.flat().join(' ')).toContain('403 NOT_IN_USE');
      expect(err).not.toHaveBeenCalled();
      await drain.reportLimit('aimech', "You've hit your limit", { base: url, token: TOKEN, fetchImpl: reply(403, 'NO_RUNNING_JOB') });
      await drain.reportLimit('aimech', "You've hit your limit", { base: url, token: TOKEN, fetchImpl: reply(503, 'WRITE_FAILED') });
      expect(err.mock.calls.flat().join(' ')).toMatch(/403 NO_RUNNING_JOB[\s\S]*503 WRITE_FAILED/);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it('reportLimit never reports "default" and gives up after its timeout', async () => {
    expect(await drain.reportLimit('default', "You've hit your limit")).toBe(false);
    const hang = ((_u: string, init: RequestInit) =>
      new Promise((_res, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted'))))) as unknown as typeof fetch;
    const t = Date.now();
    expect(await drain.reportLimit('aimech', "You've hit your limit", { base: url, token: TOKEN, fetchImpl: hang, timeoutMs: 50 })).toBe(false);
    expect(Date.now() - t).toBeLessThan(2_000);
  });

  it('limitResetEpoch reads only the exact epoch form', () => {
    const s = Math.floor(Date.now() / 1000) + 600;
    expect(drain.limitResetEpoch(`Claude AI usage limit reached|${s}`)).toBe(s);
    expect(drain.limitResetEpoch("You've hit your weekly limit · resets 3pm")).toBe(null);
    expect(drain.limitResetEpoch('Claude AI usage limit reached|1000000000')).toBe(null); // in the past
  });
});
