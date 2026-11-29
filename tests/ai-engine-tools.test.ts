import { describe, it, expect, beforeAll } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { allowedToolsFor, claimEngineJob, ENGINE_TOOL_ALLOWLIST } from '@/lib/ai-engine/engine';

/**
 * Per-task tools (spotted plan PR-C): WebSearch is the only tool a task may
 * turn on, checked on the server and again on the box. UNPROVEN (U2): that
 * WebSearch works in `claude -p` on Box 2's Max seat (SELFTEST=websearch).
 */

const ROOT = resolve(__dirname, '..');

function fakeAdmin(row: Record<string, unknown>, runnerKind?: string) {
  return {
    rpc: async () => ({
      data: {
        job: { id: 'j1', job_type: 'spotted.place_address', attempts: 1, payload: { name: 'X', city: 'Erode' } },
        spec: { instructions: 'Find it.', model: 'sonnet', output_format: 'json', timeout_seconds: 120, max_answer_words: null, ...(runnerKind ? { runner_kind: runnerKind } : {}) }
      },
      error: null
    }),
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row }) }) }) })
  } as unknown as SupabaseClient;
}

describe('server tool allowlist', () => {
  it('is WebSearch alone', () => {
    expect([...ENGINE_TOOL_ALLOWLIST]).toEqual(['WebSearch']);
  });

  it('keeps only allow-listed tools', () => {
    expect(allowedToolsFor(['WebSearch', 'WebFetch', 'Bash', 'Read', 'WebSearch', 7])).toEqual(['WebSearch']);
    expect(allowedToolsFor('WebSearch')).toEqual([]);
    expect(allowedToolsFor(undefined)).toEqual([]);
  });

  it('the claim hands a Claude job its allowed tools, and none when it has none', async () => {
    const withSearch = await claimEngineJob(fakeAdmin({ tools: ['WebSearch', 'Bash'] }), 'w', ['claude']);
    expect(withSearch?.tools).toEqual(['WebSearch']);
    const none = await claimEngineJob(fakeAdmin({ tools: [] }), 'w', ['claude']);
    expect(none).not.toHaveProperty('tools');
    const oldDb = await claimEngineJob(fakeAdmin({ effort: null }), 'w');
    expect(oldDb).not.toHaveProperty('tools');
    const script = await claimEngineJob(fakeAdmin({ tools: ['WebSearch'] }, 'stt'), 'w', ['stt']);
    expect(script).not.toHaveProperty('tools');
  });
});

describe('migration 20261129_ai_engine_task_tools stays add-only', () => {
  it('adds one column with a default and nothing else', () => {
    const code = readFileSync(join(ROOT, 'supabase', 'migrations', '20261129_ai_engine_task_tools.sql'), 'utf8')
      .replace(/--.*$/gm, '')
      .trim();
    expect(code).toBe("ALTER TABLE public.ai_tasks\n  ADD COLUMN IF NOT EXISTS tools text[] NOT NULL DEFAULT '{}';");
  });
});

process.env.JICATE_AI_DRAIN_NO_MAIN = '1';
type Drain = Record<string, any>;
let drain: Drain;
beforeAll(async () => {
  drain = await import('@/windows/jicate-ai-engine/jicate-ai-drain.mjs');
});

describe('drain tool allowlist', () => {
  it('matches the server list', () => {
    expect([...drain.TOOL_ALLOWLIST]).toEqual([...ENGINE_TOOL_ALLOWLIST]);
  });

  it('refuses a job that asks for any other tool, without retry', () => {
    expect(drain.toolsFor({})).toEqual([]);
    expect(drain.toolsFor({ tools: ['WebSearch', 'WebSearch'] })).toEqual(['WebSearch']);
    for (const t of ['WebFetch', 'Bash', 'Read', 'mcp__x__y']) {
      expect(() => drain.toolsFor({ tools: ['WebSearch', t] })).toThrow(/tool not allowed/);
      try {
        drain.toolsFor({ tools: [t] });
      } catch (e) {
        expect((e as { retry: boolean }).retry).toBe(false);
      }
    }
    expect(() => drain.toolsFor({ tools: 'WebSearch' })).toThrow(/must be a list/);
  });

  it('no tools: none even LOADED (--tools ""), and --allowedTools "" as before', () => {
    const args = drain.claudeArgs({ model: 'sonnet' });
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('');
    expect(args).not.toContain('--disallowedTools');
  });

  it('WebSearch on: --tools loads WebSearch alone', () => {
    const args = drain.claudeArgs({ model: 'sonnet' }, { tools: ['WebSearch'] });
    expect(args[args.indexOf('--tools') + 1]).toBe('WebSearch');
  });

  it('WebSearch on: only it is allowed, and WebFetch, Read, Bash and the file tools are named off', () => {
    const args = drain.claudeArgs({ model: 'sonnet' }, { tools: ['WebSearch'] });
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('WebSearch');
    const off = args[args.indexOf('--disallowedTools') + 1].split(',');
    for (const t of ['WebFetch', 'Read', 'Bash', 'Write', 'Edit', 'Glob', 'Grep']) expect(off).toContain(t);
    expect(off).not.toContain('WebSearch');
    expect(args).toContain('--strict-mcp-config');
  });

  it('claudeArgs ignores an unlisted tool even if one slipped past toolsFor', () => {
    const args = drain.claudeArgs({ model: 'sonnet' }, { tools: ['Bash'] });
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
  });
});
