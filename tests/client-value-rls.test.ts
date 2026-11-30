import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * app_commercials is the Director's alone, enforced by the database itself
 * (supabase/migrations/20261130_app_commercials.sql).
 *
 * Runs the REAL migration in a throwaway local Postgres and tries to read,
 * add and change a row as each kind of person. A super admin, an org admin
 * and an app viewer are real members here (their rows exist in the member
 * tables), so this proves the rule does not fall back to membership. Skips
 * when no Postgres binaries are on this machine (set PG_BIN to point at one).
 */

const MIGRATION = resolve(__dirname, '..', 'supabase', 'migrations', '20261130_app_commercials.sql');

function findPgBin(): string | null {
  const candidates = [
    process.env.PG_BIN,
    '/opt/homebrew/opt/postgresql@16/bin',
    '/opt/homebrew/opt/postgresql@17/bin',
    '/usr/local/opt/postgresql@16/bin',
    ...(existsSync('/usr/lib/postgresql') ? readdirSync('/usr/lib/postgresql').map((v) => `/usr/lib/postgresql/${v}/bin`) : [])
  ].filter(Boolean) as string[];
  return candidates.find((d) => existsSync(join(d, 'initdb')) && existsSync(join(d, 'pg_ctl'))) ?? null;
}

const PG_BIN = findPgBin();

const U = {
  director: '00000000-0000-0000-0000-0000000000d1',
  superAdmin: '00000000-0000-0000-0000-0000000000a1',
  orgAdmin: '00000000-0000-0000-0000-0000000000b1',
  appViewer: '00000000-0000-0000-0000-0000000000c1',
  unconfirmed: '00000000-0000-0000-0000-0000000000e1'
};
const APP = '20000000-0000-0000-0000-000000000001';
const APP2 = '20000000-0000-0000-0000-000000000002';

const SCHEMA = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END $$;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz);
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
-- As on Supabase: every new public table starts out granted to everyone.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;

CREATE TABLE super_admins (user_id uuid PRIMARY KEY);
CREATE TABLE organizations (id uuid PRIMARY KEY);
CREATE TABLE organization_members (organization_id uuid, user_id uuid, role text);
CREATE TABLE applications (id uuid PRIMARY KEY, organization_id uuid);
CREATE TABLE application_members (application_id uuid, user_id uuid, role text);

INSERT INTO auth.users VALUES
  ('${U.director}', 'Director@JKKN.ac.in', now()),
  ('${U.superAdmin}', 'admin@jkkn.ac.in', now()),
  ('${U.orgAdmin}', 'owner@jicate.solutions', now()),
  ('${U.appViewer}', 'maghimma@example.com', now()),
  ('${U.unconfirmed}', 'director@jkkn.ac.in', NULL); -- same email, never confirmed
INSERT INTO organizations VALUES ('10000000-0000-0000-0000-000000000001');
INSERT INTO applications VALUES
  ('${APP}', '10000000-0000-0000-0000-000000000001'),
  ('${APP2}', '10000000-0000-0000-0000-000000000001');
INSERT INTO super_admins VALUES ('${U.superAdmin}'), ('${U.director}');
INSERT INTO organization_members VALUES
  ('10000000-0000-0000-0000-000000000001', '${U.orgAdmin}', 'owner'),
  ('10000000-0000-0000-0000-000000000001', '${U.director}', 'owner');
INSERT INTO application_members VALUES ('${APP}', '${U.appViewer}', 'viewer');
`;

const PG_ENV = { ...process.env, LC_ALL: 'C', LANG: 'C', PGUSER: 'postgres' };

let dir = '';
let sock = '';
let port = 0;

const psql = (sql: string) =>
  execFileSync(join(PG_BIN!, 'psql'), ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-h', sock, '-p', String(port), '-d', 'postgres', '-c', sql], {
    encoding: 'utf8',
    env: PG_ENV,
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();

const as = (role: 'authenticated' | 'anon' | 'service_role', user: string | null, sql: string) =>
  `SET ROLE ${role}; SELECT set_config('request.jwt.claim.sub', '${user ?? ''}', false); ${sql}`;

/** Number of app_commercials rows this person can read. */
const rowsSeen = (role: 'authenticated' | 'anon' | 'service_role', user: string | null) =>
  psql(as(role, user, `SELECT 'n:' || count(*) FROM app_commercials;`))
    .split('\n')
    .pop()!
    .replace(/^n:/, '');

/** Tries a statement; returns 'ok' or 'refused'. */
const attempt = (role: 'authenticated' | 'anon' | 'service_role', user: string | null, sql: string): 'ok' | 'refused' => {
  try {
    psql(as(role, user, sql));
    return 'ok';
  } catch {
    return 'refused';
  }
};

/** Rows an UPDATE actually changed (RLS hides rows rather than erroring). */
const updated = (user: string) =>
  psql(as('authenticated', user, `WITH u AS (UPDATE app_commercials SET monthly_fee_inr = 1 RETURNING 1) SELECT 'n:' || count(*) FROM u;`))
    .split('\n')
    .pop()!
    .replace(/^n:/, '');

describe.skipIf(!PG_BIN)('client value: director only, in the database itself (real Postgres)', () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir().length > 60 ? '/tmp' : tmpdir(), 'pgcv-'));
    sock = dir;
    port = 54000 + Math.floor(Math.random() * 900);
    execFileSync(join(PG_BIN!, 'initdb'), ['-D', join(dir, 'data'), '-U', 'postgres', '-A', 'trust', '--no-sync'], { stdio: 'ignore', env: PG_ENV });
    execFileSync(
      join(PG_BIN!, 'pg_ctl'),
      ['-D', join(dir, 'data'), '-l', join(dir, 'log'), '-w', '-o', `-k ${sock} -h '' -p ${port} -F`, 'start'],
      { stdio: 'ignore', env: PG_ENV }
    );
    psql(SCHEMA);
    psql(readFileSync(MIGRATION, 'utf8'));
  }, 60_000);

  afterAll(() => {
    if (!dir) return;
    spawnSync(join(PG_BIN!, 'pg_ctl'), ['-D', join(dir, 'data'), '-m', 'immediate', 'stop'], { stdio: 'ignore', env: PG_ENV });
    rmSync(dir, { recursive: true, force: true });
  });

  it('the director can add, read and change a row', () => {
    expect(
      attempt('authenticated', U.director, `INSERT INTO app_commercials (application_id, setup_fee_inr, monthly_fee_inr) VALUES ('${APP}', 120000, 15000);`)
    ).toBe('ok');
    expect(rowsSeen('authenticated', U.director)).toBe('1');
    expect(updated(U.director)).toBe('1');
  });

  // The app saves with an upsert (INSERT ... ON CONFLICT DO UPDATE).
  const upsert = (app: string, fee: number) =>
    `INSERT INTO app_commercials (application_id, monthly_fee_inr) VALUES ('${app}', ${fee})` +
    ` ON CONFLICT (application_id) DO UPDATE SET monthly_fee_inr = EXCLUDED.monthly_fee_inr;`;

  it('the director can save the way the app does (upsert), both new and existing rows', () => {
    expect(attempt('authenticated', U.director, upsert(APP, 20000))).toBe('ok');
    expect(psql(`SELECT monthly_fee_inr::int FROM app_commercials WHERE application_id = '${APP}'`)).toBe('20000');
  });

  for (const who of ['superAdmin', 'orgAdmin', 'appViewer', 'unconfirmed'] as const) {
    it(`the ${who} can't read, add, upsert, change, delete or empty anything`, () => {
      expect(rowsSeen('authenticated', U[who])).toBe('0');
      expect(attempt('authenticated', U[who], `INSERT INTO app_commercials (application_id) VALUES ('${APP2}');`)).toBe('refused');
      expect(attempt('authenticated', U[who], upsert(APP, 1))).toBe('refused');
      expect(updated(U[who])).toBe('0');
      expect(attempt('authenticated', U[who], `DELETE FROM app_commercials;`)).toBe('refused');
      expect(attempt('authenticated', U[who], `TRUNCATE app_commercials;`)).toBe('refused');
      expect(rowsSeen('service_role', null)).toBe('1');
    });
  }

  it('a signed-out visitor gets nothing at all', () => {
    expect(attempt('anon', null, `SELECT count(*) FROM app_commercials;`)).toBe('refused');
  });

  it('nobody signed in can delete or empty the table, the director included', () => {
    expect(attempt('authenticated', U.director, `DELETE FROM app_commercials;`)).toBe('refused');
    expect(attempt('authenticated', U.director, `TRUNCATE app_commercials;`)).toBe('refused');
    expect(rowsSeen('service_role', null)).toBe('1');
  });

  it('the database refuses numbers below 0 and unknown options', () => {
    expect(attempt('service_role', null, `INSERT INTO app_commercials (application_id, monthly_fee_inr) VALUES ('${APP2}', -1);`)).toBe('refused');
    expect(attempt('service_role', null, `INSERT INTO app_commercials (application_id, price_option) VALUES ('${APP2}', 'biggest');`)).toBe('refused');
  });

  it('is add-only and safe to run twice', () => {
    psql(readFileSync(MIGRATION, 'utf8'));
    const policies = psql(
      `SELECT string_agg(policyname || ':' || cmd, ',' ORDER BY policyname) FROM pg_policies WHERE tablename = 'app_commercials'`
    );
    expect(policies).toBe('app_commercials_owner_insert:INSERT,app_commercials_owner_select:SELECT,app_commercials_owner_update:UPDATE');
    expect(rowsSeen('authenticated', U.director)).toBe('1');
  });
});

describe('client value migration, by its text', () => {
  const code = readFileSync(MIGRATION, 'utf8').replace(/--.*$/gm, '');
  it('creates one new table with RLS on, and alters or drops nothing existing', () => {
    expect(code).toMatch(/CREATE TABLE IF NOT EXISTS public\.app_commercials/);
    expect(code).toMatch(/ALTER TABLE public\.app_commercials ENABLE ROW LEVEL SECURITY/);
    // The only ALTER is switching RLS on for the new table.
    expect(code.match(/ALTER\s+\w+[^;]*/gi)).toEqual(['ALTER TABLE public.app_commercials ENABLE ROW LEVEL SECURITY']);
    expect(code).not.toMatch(/DROP\s+(TABLE|COLUMN|FUNCTION)/i);
    for (const m of code.match(/DROP POLICY[^;]*/g) ?? []) expect(m).toMatch(/ON public\.app_commercials$/);
  });
  it('checks the person by email through auth.uid(), with no hardcoded user id', () => {
    expect(code).toMatch(/u\.id = auth\.uid\(\)/);
    expect(code).toMatch(/SECURITY DEFINER SET search_path = public, auth/);
    expect(code).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(code).not.toMatch(/is_super_admin|organization_members|application_members/);
  });
});
