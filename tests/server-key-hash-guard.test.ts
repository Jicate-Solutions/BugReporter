import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * applications.server_key_hash may only be written by the service role or by
 * fn_issue_app_server_key (supabase/migrations/20261011_application_server_key.sql).
 *
 * Runs the REAL migration in a throwaway local Postgres. As on Supabase, the
 * table belongs to a role that is not a superuser, and API callers connect as
 * one login role that switches to authenticated or service_role. Skips when no
 * Postgres binaries are on this machine (set PG_BIN to point at one).
 */

const MIGRATION = readFileSync(
  resolve(__dirname, '..', 'supabase', 'migrations', '20261011_application_server_key.sql'),
  'utf8'
);

function findPgBin(): string | null {
  const candidates = [
    process.env.PG_BIN,
    '/opt/homebrew/opt/postgresql@16/bin',
    '/opt/homebrew/opt/postgresql@17/bin',
    '/usr/local/opt/postgresql@16/bin',
    ...(existsSync('/usr/lib/postgresql') ? readdirSync('/usr/lib/postgresql').map((v) => `/usr/lib/postgresql/${v}/bin`) : []),
  ].filter(Boolean) as string[];
  return candidates.find((d) => existsSync(join(d, 'initdb')) && existsSync(join(d, 'pg_ctl'))) ?? null;
}

const PG_BIN = findPgBin();
const PG_ENV = { ...process.env, LC_ALL: 'C', LANG: 'C' };
const ORG = '10000000-0000-0000-0000-000000000001';
const APP = '20000000-0000-0000-0000-000000000001';
const MAINTAINER = '00000000-0000-0000-0000-0000000000a1';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

// Only what the migration and the checks need. The two policies let the
// signed-in user write the row, so any refusal below comes from the trigger.
const SCHEMA = `
CREATE ROLE table_owner NOLOGIN NOSUPERUSER;
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE authenticator LOGIN NOINHERIT;
GRANT anon, authenticated, service_role TO authenticator;
GRANT ALL ON SCHEMA public TO table_owner;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
SET ROLE table_owner;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
CREATE TABLE organizations (id uuid PRIMARY KEY, slug text UNIQUE);
CREATE TABLE applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id),
  name text NOT NULL,
  slug text NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  UNIQUE (organization_id, slug)
);
CREATE FUNCTION update_updated_at_column() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN NEW.updated_at = now(); RETURN NEW; END; $$;
CREATE TRIGGER update_applications_updated_at BEFORE UPDATE ON applications
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
ALTER TABLE applications ENABLE ROW LEVEL SECURITY;
CREATE POLICY "read" ON applications FOR SELECT USING (true);
CREATE POLICY "write" ON applications FOR ALL USING (
  nullif(current_setting('request.jwt.claim.sub', true), '') = '${MAINTAINER}');
INSERT INTO organizations VALUES ('${ORG}', 'org');
INSERT INTO applications (id, organization_id, name, slug) VALUES ('${APP}', '${ORG}', 'App', 'app');
`;

let dir = '';
let port = 0;

const run = (login: string, sql: string) => {
  const r = spawnSync(
    join(PG_BIN!, 'psql'),
    ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-h', dir, '-p', String(port), '-U', login, '-d', 'postgres'],
    { encoding: 'utf8', env: PG_ENV, input: sql }
  );
  return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr };
};
const must = (login: string, sql: string) => {
  const r = run(login, sql);
  if (!r.ok) throw new Error(r.err);
  return r.out;
};

/** Runs SQL the way the API does: log in as authenticator, switch role, set the user. */
const as = (role: 'authenticated' | 'service_role', sql: string) =>
  run('authenticator', `SET ROLE ${role}; SET request.jwt.claim.sub = '${role === 'authenticated' ? MAINTAINER : ''}'; ${sql}`);

const migrate = () => must('postgres', `SET ROLE table_owner; ${MIGRATION}`);
const hash = () => must('postgres', `SELECT coalesce(server_key_hash, 'null') FROM applications WHERE id = '${APP}'`);
const setHash = (v: string | null) =>
  `UPDATE applications SET server_key_hash = ${v ? `'${v}'` : 'NULL'} WHERE id = '${APP}';`;

const expectRefused = (r: { ok: boolean; err: string }) => {
  expect(r.ok).toBe(false);
  expect(r.err).toContain('42501: server_key_hash can only be changed by');
};

describe.skipIf(!PG_BIN)('who may write server_key_hash (real Postgres)', () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir().length > 60 ? '/tmp' : tmpdir(), 'pgsk-'));
    port = 55000 + Math.floor(Math.random() * 900);
    execFileSync(join(PG_BIN!, 'initdb'), ['-D', join(dir, 'data'), '-U', 'postgres', '-A', 'trust', '--no-sync'], { stdio: 'ignore', env: PG_ENV });
    execFileSync(
      join(PG_BIN!, 'pg_ctl'),
      ['-D', join(dir, 'data'), '-l', join(dir, 'log'), '-w', '-o', `-k ${dir} -h '' -p ${port} -F`, 'start'],
      { stdio: 'ignore', env: PG_ENV }
    );
    must('postgres', SCHEMA);
    migrate();
    migrate(); // safe to run twice: everything below is checked after the second run
  }, 60_000);

  afterAll(() => {
    if (!dir) return;
    spawnSync(join(PG_BIN!, 'pg_ctl'), ['-D', join(dir, 'data'), '-m', 'immediate', 'stop'], { stdio: 'ignore', env: PG_ENV });
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    must('postgres', `SET ROLE service_role; ${setHash(HASH_A)}`);
  });

  it('refuses a signed-in user setting, changing or clearing it, by update, insert or upsert', () => {
    expectRefused(as('authenticated', setHash(HASH_B)));
    expectRefused(as('authenticated', setHash(null)));
    const insert = `INSERT INTO applications (id, organization_id, name, slug, server_key_hash)`;
    expectRefused(as('authenticated', `${insert} VALUES (gen_random_uuid(), '${ORG}', 'N', 'n', '${HASH_B}');`));
    expectRefused(as('authenticated', `INSERT INTO applications (id, organization_id, name, slug) VALUES ('${APP}', '${ORG}', 'App', 'app')
      ON CONFLICT (id) DO UPDATE SET server_key_hash = '${HASH_B}';`));
    expect(hash()).toBe(HASH_A);

    must('postgres', `SET ROLE service_role; ${setHash(null)}`);
    expectRefused(as('authenticated', setHash(HASH_B)));
    expect(hash()).toBe('null');
  });

  it('lets a signed-in user change everything else', () => {
    expect(as('authenticated', `UPDATE applications SET name = 'Renamed' WHERE id = '${APP}' RETURNING name;`).out).toBe('Renamed');
    // Sending the whole row back, hash unchanged, is fine too.
    expect(as('authenticated', `UPDATE applications SET name = 'Again', server_key_hash = '${HASH_A}' WHERE id = '${APP}' RETURNING name;`).out).toBe('Again');
    expect(as('authenticated', `INSERT INTO applications (organization_id, name, slug) VALUES ('${ORG}', 'New', 'new') RETURNING name;`).out).toBe('New');
    expect(hash()).toBe(HASH_A);
  });

  it('cannot be talked round by session settings, switched off, or reached through the functions', () => {
    expectRefused(
      as('authenticated', `SET request.jwt.claim.role = 'service_role'; SET request.jwt.claims = '{"role":"service_role"}';
        SET app.server_key_write = 'on'; SET application_name = 'service_role'; ${setHash(HASH_B)}`)
    );
    for (const sql of [
      `SET session_replication_role = replica;`,
      `ALTER TABLE applications DISABLE TRIGGER zz_guard_app_server_key_hash;`,
      `SELECT fn_issue_app_server_key('org', 'app');`,
    ]) {
      const r = as('authenticated', sql);
      expect(r.ok).toBe(false);
      expect(r.err).toContain('42501');
    }
    expect(hash()).toBe(HASH_A);
  });

  it('lets the service role set and clear it, and issue a key', () => {
    expect(as('service_role', setHash(HASH_B)).ok).toBe(true);
    expect(hash()).toBe(HASH_B);
    expect(as('service_role', setHash(null)).ok).toBe(true);
    expect(hash()).toBe('null');

    const key = as('service_role', `SELECT fn_issue_app_server_key('org', 'app');`).out;
    expect(key).toMatch(/^brs_[0-9a-f]{64}$/);
    expect(hash()).toBe(createHash('sha256').update(key).digest('hex'));
  });

  it('leaves one guard trigger, and the hash untouched, when run again', () => {
    migrate();
    expect(must('postgres', `SELECT count(*) FROM pg_trigger WHERE tgname = 'zz_guard_app_server_key_hash' AND tgenabled = 'O'`)).toBe('1');
    expect(hash()).toBe(HASH_A);
  });
});
