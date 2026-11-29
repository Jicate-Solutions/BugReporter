import { describe, it, expect, beforeAll } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { claimEngineJob } from '@/lib/ai-engine/engine';

/**
 * Script kinds and routing (spotted plan PR-B): the kind-aware claim, the
 * migration staying add-only, the drain's script runner and transcribe.py's
 * pure parts. The SQL behaviour of fn_ai_engine_claim_v2 is checked for real
 * by supabase/tests/ai_engine_claim_v2_test.sql on a throwaway Postgres.
 */

const ROOT = resolve(__dirname, '..');
const migration = readFileSync(join(ROOT, 'supabase', 'migrations', '20261129_ai_engine_runner_kinds.sql'), 'utf8');
const SPEC = { instructions: 'Transcribe.', model: 'sonnet', output_format: 'json', timeout_seconds: 600, max_answer_words: null };

type Rpc = { name: string; args: Record<string, unknown> };
function fakeAdmin(opts: {
  job?: Record<string, unknown> | null;
  spec?: Record<string, unknown>;
  v2Missing?: boolean;
  row?: Record<string, unknown> | null;
}) {
  const calls: Rpc[] = [];
  const admin = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name === 'fn_ai_engine_claim_v2' && opts.v2Missing) {
        return { data: null, error: { code: 'PGRST202', message: 'not found' } };
      }
      const job = opts.job === undefined ? { id: 'j1', job_type: 'spotted.voiceover_text', attempts: 1, payload: {} } : opts.job;
      return { data: { job, spec: job ? { ...SPEC, ...opts.spec } : null }, error: null };
    },
    from: () => ({
      select: (cols: string) => {
        expect(cols).toBe('*');
        return { eq: () => ({ maybeSingle: async () => ({ data: opts.row ?? { effort: null } }) }) };
      }
    })
  } as unknown as SupabaseClient;
  return { admin, calls };
}

describe('claimEngineJob with kinds', () => {
  it('a worker that reports kinds claims through v2; an old drain through the old claim', async () => {
    const a = fakeAdmin({});
    await claimEngineJob(a.admin, 'jicate-1', ['claude', 'stt']);
    expect(a.calls).toEqual([{ name: 'fn_ai_engine_claim_v2', args: { p_runner: 'jicate-1', p_kinds: ['claude', 'stt'] } }]);
    const b = fakeAdmin({});
    await claimEngineJob(b.admin, 'jicate-1');
    expect(b.calls).toEqual([{ name: 'fn_ai_engine_claim', args: { p_runner: 'jicate-1' } }]);
  });

  it('v2 not in the database yet: a Claude-capable worker falls back, any other gets nothing', async () => {
    const a = fakeAdmin({ v2Missing: true });
    expect(await claimEngineJob(a.admin, 'w', ['claude', 'stt'])).not.toBeNull();
    expect(a.calls.map((c) => c.name)).toEqual(['fn_ai_engine_claim_v2', 'fn_ai_engine_claim']);
    const b = fakeAdmin({ v2Missing: true });
    expect(await claimEngineJob(b.admin, 'w', ['stt'])).toBeNull();
    expect(b.calls.map((c) => c.name)).toEqual(['fn_ai_engine_claim_v2']);
  });

  it('a script job carries its kind and the payload without links', async () => {
    const { admin } = fakeAdmin({
      spec: { runner_kind: 'stt' },
      job: {
        id: 'j1', job_type: 'spotted.voiceover_text', attempts: 1,
        payload: { lang_hint: 'ta', media: [{ url: 'https://abc.supabase.co/a.m4a?token=t', kind: 'audio' }] }
      }
    });
    const out = await claimEngineJob(admin, 'w', ['claude', 'stt']);
    expect(out?.runner_kind).toBe('stt');
    expect(out?.input).toEqual({ lang_hint: 'ta' });
    expect(out?.media).toEqual([{ url: 'https://abc.supabase.co/a.m4a?token=t', kind: 'audio' }]);
  });

  it('a Claude job (or a database without the column) is kind claude and has no input', async () => {
    const { admin } = fakeAdmin({ row: { effort: 'high' } });
    const out = await claimEngineJob(admin, 'w');
    expect(out?.runner_kind).toBe('claude');
    expect(out?.effort).toBe('high');
    expect(out).not.toHaveProperty('input');
    const junk = await claimEngineJob(fakeAdmin({ spec: { runner_kind: 'Bad Kind' } }).admin, 'w', ['claude']);
    expect(junk?.runner_kind).toBe('claude');
  });
});

describe('migration 20261129_ai_engine_runner_kinds stays add-only', () => {
  const code = migration.replace(/--.*$/gm, '');
  it('adds columns and a NEW function only; the old claim is not replaced', () => {
    expect(code).not.toMatch(/\bDROP\b/i);
    expect(code).not.toMatch(/ALTER\s+COLUMN/i);
    expect(code).not.toMatch(/fn_ai_engine_claim\s*\(/);
    expect(code).toMatch(/ADD COLUMN IF NOT EXISTS runner_kind text NOT NULL DEFAULT 'claude'/);
    expect(code).toMatch(/ADD COLUMN IF NOT EXISTS kinds text\[\]/);
    expect(code).toMatch(/CREATE OR REPLACE FUNCTION public\.fn_ai_engine_claim_v2\(p_runner text, p_kinds text\[\]\)/);
  });
  it('v2 shares the old claim lock and filters by kind inside the WHERE', () => {
    expect(code).toContain("pg_advisory_xact_lock(hashtext('fn_ai_engine_claim'))");
    const where = code.slice(code.indexOf("WHERE q.status = 'queued'"), code.indexOf('ORDER BY q.interactive'));
    expect(where).toContain('qt.runner_kind = ANY (k)');
    expect(code).toMatch(/GRANT EXECUTE ON FUNCTION public\.fn_ai_engine_claim_v2\(text, text\[\]\) TO service_role/);
  });
});

// ── drain ───────────────────────────────────────────────────────────────────

process.env.JICATE_AI_DRAIN_NO_MAIN = '1';
type Drain = Record<string, any>;
let drain: Drain;
beforeAll(async () => {
  drain = await import('@/windows/jicate-ai-engine/jicate-ai-drain.mjs');
});

const KINDS = { stt: { python: ['C:\\stt\\venv\\Scripts\\python.exe', 'C:\\stt\\Scripts\\python.exe'], script: 'C:\\stt\\transcribe.py' } };
const has = (...paths: string[]) => (p: string) => paths.includes(p);

describe('drain: kinds and scripts', () => {
  it('reports stt only when both the venv python and the script are on the box', () => {
    expect(drain.detectKinds({ env: {}, exists: has(), kinds: KINDS })).toEqual(['claude']);
    expect(drain.detectKinds({ env: {}, exists: has('C:\\stt\\Scripts\\python.exe'), kinds: KINDS })).toEqual(['claude']);
    expect(drain.detectKinds({ env: {}, exists: has('C:\\stt\\Scripts\\python.exe', 'C:\\stt\\transcribe.py'), kinds: KINDS }))
      .toEqual(['claude', 'stt']);
    expect(drain.scriptFor('stt', { exists: has('C:\\stt\\venv\\Scripts\\python.exe', 'C:\\stt\\Scripts\\python.exe', 'C:\\stt\\transcribe.py'), kinds: KINDS }))
      .toEqual({ python: 'C:\\stt\\venv\\Scripts\\python.exe', script: 'C:\\stt\\transcribe.py' });
  });

  it('KINDS can narrow but never add a kind this file does not know or the box lacks', () => {
    const all = has('C:\\stt\\Scripts\\python.exe', 'C:\\stt\\transcribe.py');
    expect(drain.detectKinds({ env: { KINDS: 'stt' }, exists: all, kinds: KINDS })).toEqual(['stt']);
    expect(drain.detectKinds({ env: { KINDS: 'claude,bash,stt' }, exists: has(), kinds: KINDS })).toEqual(['claude']);
    expect(drain.scriptFor('toString', { exists: all, kinds: KINDS })).toBeNull();
    expect(drain.scriptFor('__proto__', { exists: all, kinds: KINDS })).toBeNull();
  });

  it('the script never sees the Claude or Tower secrets, and gets UTF-8', () => {
    const env = drain.scriptEnv({
      PATH: 'p', SARVAM_API_KEY: 's', CLAUDE_CODE_OAUTH_TOKEN: 'c', JICATE_AI_RUNNER_TOKEN: 'r', ANTHROPIC_API_KEY: 'a'
    });
    expect(env).toEqual({ PATH: 'p', SARVAM_API_KEY: 's', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' });
  });

  it('takes the last JSON object the script printed', () => {
    expect(JSON.parse(drain.parseScriptOutput('loading model\n{"text":"hi","engine":"faster-whisper-small"}\n')))
      .toEqual({ text: 'hi', engine: 'faster-whisper-small' });
    expect(() => drain.parseScriptOutput('[1,2]\nnope')).toThrow(/no JSON object/);
  });

  it('runs <python> <script> <input.json> with an argument list, and exit 3 is not retried', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'script-test-'));
    try {
      const seen: { file?: string; args?: string[]; opts?: Record<string, any> } = {};
      const exists = () => true;
      const job = { job_type: 'spotted.voiceover_text', runner_kind: 'stt', timeout_ms: 600_000, input: { lang_hint: 'ta' } };
      const files = [{ index: 0, kind: 'audio', path: join(dir, 'media-0.audio'), bytes: 10, contentType: 'audio/mp4' }];
      const ok = await drain.runScript(job, files, dir, {
        exists,
        execImpl: (file: string, args: string[], opts: Record<string, any>, cb: (e: unknown, out: string, err: string) => void) => {
          Object.assign(seen, { file, args, opts });
          cb(null, '{"text":"vanakkam","language":"ta","engine":"sarvam"}\n', '');
        }
      });
      expect(seen.args).toEqual([drain.SCRIPT_KINDS.stt.script, join(dir, 'input.json')]);
      expect(seen.opts?.cwd).toBe(dir);
      expect(seen.opts).not.toHaveProperty('shell');
      expect(JSON.parse(readFileSync(join(dir, 'input.json'), 'utf8'))).toEqual({
        job_type: 'spotted.voiceover_text',
        input: { lang_hint: 'ta' },
        media: [{ index: 0, kind: 'audio', path: files[0].path, bytes: 10, content_type: 'audio/mp4' }]
      });
      expect(ok.usage.model_id).toBe('sarvam');

      const bad = drain.runScript(job, files, dir, {
        exists,
        execImpl: (_f: string, _a: string[], _o: unknown, cb: (e: unknown, out: string, err: string) => void) =>
          cb(Object.assign(new Error('x'), { code: 3 }), '', 'bad input: the job has no audio or video item')
      });
      await expect(bad).rejects.toMatchObject({ retry: false });
      const flaky = drain.runScript(job, files, dir, {
        exists,
        execImpl: (_f: string, _a: string[], _o: unknown, cb: (e: unknown, out: string, err: string) => void) =>
          cb(Object.assign(new Error('x'), { code: 1 }), '', 'Traceback ...')
      });
      await expect(flaky).rejects.toMatchObject({ retry: true });
      await expect(drain.runScript(job, files, dir, { exists: () => false })).rejects.toThrow(/not installed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── transcribe.py (pure parts; faster-whisper is only on Box 2) ─────────────

const PY = 'python3';
const hasPython = spawnSync(PY, ['--version']).status === 0;
const SCRIPT_DIR = join(ROOT, 'windows', 'jicate-ai-engine');
function py(code: string) {
  const r = spawnSync(PY, ['-I', '-B', '-c', `import sys; sys.path.insert(0, ${JSON.stringify(SCRIPT_DIR)})\nimport transcribe as t\n${code}`], {
    encoding: 'utf8'
  });
  return r;
}

describe.skipIf(!hasPython)('transcribe.py', () => {
  it('cuts audio for Sarvam at segment boundaries, at most 25 s a piece', () => {
    const r = py('print(t.chunk_spans([(0,10),(10,20),(20,28),(28,40),(41,90)], 90))');
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('[(0.0, 20.0), (20.0, 40.0), (41.0, 66.0), (66.0, 90.0)]');
  });

  it('asks Sarvam only for unsure Tamil with a key present', () => {
    const r = py(
      'print([t.should_use_sarvam("ta",0.4,"k"), t.should_use_sarvam("ta",0.9,"k"), t.should_use_sarvam("en",0.1,"k"), t.should_use_sarvam("ta",0.1,"")])'
    );
    expect(r.stdout.trim()).toBe('[True, False, False, False]');
  });

  it('a job with no audio exits 3 (no retry) before loading whisper', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stt-test-'));
    try {
      const input = join(dir, 'input.json');
      writeFileSync(input, JSON.stringify({ job_type: 'x', input: {}, media: [{ index: 0, kind: 'image', path: 'a' }] }));
      const r = spawnSync(PY, ['-I', '-B', join(SCRIPT_DIR, 'transcribe.py'), input], { encoding: 'utf8' });
      expect(r.status).toBe(3);
      expect(r.stdout).toBe('');
      expect(r.stderr).toMatch(/no audio or video item/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never prints or sends the key anywhere but the request header', () => {
    const src = readFileSync(join(SCRIPT_DIR, 'transcribe.py'), 'utf8');
    expect(src).toMatch(/os\.environ\.get\("SARVAM_API_KEY"/);
    expect(src.match(/\bkey\b/g)?.length).toBeGreaterThan(0);
    expect(src).not.toMatch(/print\([^)]*key/);
    expect(src).toMatch(/"api-subscription-key": key/);
  });
});
