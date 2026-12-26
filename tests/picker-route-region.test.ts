import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';

/**
 * Every fenced Claude run on a box waits for /lane-key, and a run that rolls
 * waits for /account-limit too. Both make several database reads in a row, so
 * they must run beside the database (Mumbai): from Washington each read cost
 * about 0.23 s and a key took about 2 s (measured 26 Dec 2026).
 */
describe('the account picker routes run beside the database', () => {
  const { functions } = JSON.parse(readFileSync('vercel.json', 'utf8'));
  for (const name of ['lane-key', 'account-limit']) {
    it(`${name} is pinned to Mumbai, and the pinned file exists`, () => {
      const file = `app/api/internal/ai-engine/${name}/route.ts`;
      expect(existsSync(file)).toBe(true);
      expect(functions[file]?.regions).toEqual(['bom1']);
    });
  }
});
