import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * The four Spotted task rows go in switched off, add-only, after the two
 * column migrations they need. The rows themselves were inserted twice on a
 * throwaway Postgres (never the live Tower) to prove the SQL runs.
 */

const DIR = resolve(__dirname, '..', 'supabase', 'migrations');
const sql = readFileSync(join(DIR, '20261129_spotted_ai_tasks.sql'), 'utf8');
const code = sql.replace(/--.*$/gm, '');

describe('20261129_spotted_ai_tasks.sql', () => {
  it('inserts exactly the four spotted tasks, never changing an existing row', () => {
    const keys = [...code.matchAll(/\(\s*'(spotted\.[a-z_]+)'/g)].map((m) => m[1]);
    expect(keys).toEqual(['spotted.reel_places', 'spotted.best_frame', 'spotted.voiceover_text', 'spotted.place_address']);
    expect(code).toMatch(/ON CONFLICT \(job_type\) DO NOTHING;\s*$/);
    expect(code).not.toMatch(/\b(UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i);
  });

  it('every row is switched off, with owner_app left for later', () => {
    // interactive, enabled, max_inflight: the "false, false, N" triple in each row.
    const flags = [...code.matchAll(/\n\s+(true|false), (true|false), (\d+), (\d+), (\d+), NULL,/g)];
    expect(flags).toHaveLength(4);
    for (const f of flags) expect(f[2]).toBe('false');
    expect(code).not.toMatch(/owner_app/);
    expect(sql).toMatch(/PLACEHOLDER/);
  });

  it('voiceover runs on the stt kind and place_address gets WebSearch only', () => {
    expect(code).toMatch(/'\{\}', 'stt', '\{\}'\)/);
    expect(code).toMatch(/'\{name,city\}', 'claude', '\{WebSearch\}'\)/);
  });

  it('sorts after the column migrations it needs', () => {
    const files = readdirSync(DIR).sort();
    const at = (f: string) => files.indexOf(f);
    expect(at('20261129_spotted_ai_tasks.sql')).toBeGreaterThan(at('20261129_ai_engine_runner_kinds.sql'));
    expect(at('20261129_spotted_ai_tasks.sql')).toBeGreaterThan(at('20261129_ai_engine_task_tools.sql'));
    expect(at('20261129_ai_engine_runner_kinds.sql')).toBeGreaterThan(-1);
  });
});
