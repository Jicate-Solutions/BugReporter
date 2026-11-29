import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Internal notes are team only, enforced by the database itself
 * (supabase/migrations/20261130_hide_internal_notes_from_reporters.sql).
 *
 * This runs the REAL policies in a throwaway local Postgres: the two live
 * permissive SELECT policies on bug_report_messages (copied from production's
 * pg_policies on 29 Nov 2026), then the new restrictive one, and reads the
 * messages of one bug as each kind of person. It skips when no Postgres
 * binaries are on this machine (set PG_BIN to their folder to point at one).
 */

const MIGRATION = resolve(__dirname, '..', 'supabase', 'migrations', '20261130_hide_internal_notes_from_reporters.sql');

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
  superAdmin: '00000000-0000-0000-0000-00000000000a',
  orgMember: '00000000-0000-0000-0000-00000000000b',
  maintainer: '00000000-0000-0000-0000-00000000000c',
  developer: '00000000-0000-0000-0000-00000000000d',
  viewer: '00000000-0000-0000-0000-00000000000e',
  reporter: '00000000-0000-0000-0000-00000000000f',
  stranger: '00000000-0000-0000-0000-000000000010'
};

// The live schema, cut to what these policies read.
const SCHEMA = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END $$;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

CREATE TABLE super_admins (user_id uuid PRIMARY KEY);
CREATE TABLE organizations (id uuid PRIMARY KEY);
CREATE TABLE organization_members (organization_id uuid, user_id uuid, role text);
CREATE TABLE applications (id uuid PRIMARY KEY, organization_id uuid);
CREATE TABLE application_members (application_id uuid, user_id uuid, role text);
CREATE TABLE bug_reports (id uuid PRIMARY KEY, organization_id uuid, application_id uuid, reporter_user_id uuid);
CREATE TABLE bug_report_messages (
  id uuid PRIMARY KEY, bug_report_id uuid NOT NULL, sender_user_id uuid,
  message_text text NOT NULL, is_internal boolean DEFAULT false
);
GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;

CREATE FUNCTION is_super_admin(user_uuid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT EXISTS (SELECT 1 FROM super_admins WHERE user_id = user_uuid) $$;
CREATE FUNCTION get_user_application_ids(user_uuid uuid) RETURNS TABLE (application_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT am.application_id FROM application_members am WHERE am.user_id = user_uuid $$;

ALTER TABLE super_admins ENABLE ROW LEVEL SECURITY;
CREATE POLICY super_admins_select_policy ON super_admins FOR SELECT USING (is_super_admin(auth.uid()));

ALTER TABLE bug_reports ENABLE ROW LEVEL SECURITY;
CREATE POLICY members_view_bugs ON bug_reports FOR SELECT USING (
  organization_id IN (SELECT organization_members.organization_id FROM organization_members WHERE organization_members.user_id = auth.uid()));
CREATE POLICY view_bugs_by_app_membership ON bug_reports FOR SELECT USING (
  (EXISTS (SELECT 1 FROM super_admins WHERE super_admins.user_id = auth.uid()))
  OR (application_id IN (SELECT get_user_application_ids.application_id FROM get_user_application_ids(auth.uid()) get_user_application_ids(application_id)))
  OR (reporter_user_id = auth.uid()));

ALTER TABLE bug_report_messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY participants_view_messages ON bug_report_messages FOR SELECT USING (
  bug_report_id IN (SELECT bug_reports.id FROM bug_reports WHERE bug_reports.organization_id IN (
    SELECT organization_members.organization_id FROM organization_members WHERE organization_members.user_id = auth.uid())));
CREATE POLICY view_messages_by_bug_access ON bug_report_messages FOR SELECT USING (
  (EXISTS (SELECT 1 FROM super_admins WHERE super_admins.user_id = auth.uid()))
  OR (bug_report_id IN (SELECT br.id FROM bug_reports br WHERE br.application_id IN (
      SELECT get_user_application_ids.application_id FROM get_user_application_ids(auth.uid()) get_user_application_ids(application_id))))
  OR (bug_report_id IN (SELECT bug_reports.id FROM bug_reports WHERE bug_reports.reporter_user_id = auth.uid())));

INSERT INTO organizations VALUES ('10000000-0000-0000-0000-000000000001');
INSERT INTO applications VALUES ('20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001');
INSERT INTO super_admins VALUES ('${U.superAdmin}');
INSERT INTO organization_members VALUES ('10000000-0000-0000-0000-000000000001', '${U.orgMember}', 'developer');
INSERT INTO application_members VALUES
  ('20000000-0000-0000-0000-000000000001', '${U.maintainer}', 'maintainer'),
  ('20000000-0000-0000-0000-000000000001', '${U.developer}', 'developer'),
  ('20000000-0000-0000-0000-000000000001', '${U.viewer}', 'viewer');
INSERT INTO bug_reports VALUES
  ('30000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', '${U.reporter}');
INSERT INTO bug_report_messages (id, bug_report_id, message_text, is_internal) VALUES
  ('40000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000001', 'public reply', false),
  ('40000000-0000-0000-0000-000000000002', '30000000-0000-0000-0000-000000000001', 'internal note', true),
  ('40000000-0000-0000-0000-000000000003', '30000000-0000-0000-0000-000000000001', 'old row, no flag', NULL);
`;

// Postgres refuses to start on macOS without a valid locale in the environment.
const PG_ENV = { ...process.env, LC_ALL: 'C', LANG: 'C', PGUSER: 'postgres' };

let dir = '';
let sock = '';
let port = 0;

const psql = (sql: string) =>
  execFileSync(join(PG_BIN!, 'psql'), ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-h', sock, '-p', String(port), '-d', 'postgres', '-c', sql], {
    encoding: 'utf8',
    env: PG_ENV
  }).trim();

/** The message texts one person sees on the bug, through their own RLS. */
const seenBy = (role: 'authenticated' | 'anon' | 'service_role', user: string | null) =>
  psql(
    `SET ROLE ${role}; SELECT set_config('request.jwt.claim.sub', '${user ?? ''}', false);` +
      ` SELECT 'seen:' || coalesce(string_agg(message_text, '|' ORDER BY id), '') FROM bug_report_messages;`
  )
    .split('\n')
    .pop()!
    .replace(/^seen:/, '');

const ALL = 'public reply|internal note|old row, no flag';
const PUBLIC_ONLY = 'public reply|old row, no flag';

describe.skipIf(!PG_BIN)('internal notes: team only, in the database itself (real Postgres)', () => {
  beforeAll(() => {
    // Unix socket paths are short-limited: keep the folder near the root.
    dir = mkdtempSync(join(tmpdir().length > 60 ? '/tmp' : tmpdir(), 'pgrls-'));
    sock = dir;
    port = 54000 + Math.floor(Math.random() * 900);
    execFileSync(join(PG_BIN!, 'initdb'), ['-D', join(dir, 'data'), '-U', 'postgres', '-A', 'trust', '--no-sync'], { stdio: 'ignore', env: PG_ENV });
    execFileSync(
      join(PG_BIN!, 'pg_ctl'),
      ['-D', join(dir, 'data'), '-l', join(dir, 'log'), '-w', '-o', `-k ${sock} -h '' -p ${port} -F`, 'start'],
      { stdio: 'ignore', env: PG_ENV }
    );
    psql(SCHEMA);
  }, 60_000);

  afterAll(() => {
    if (!dir) return;
    spawnSync(join(PG_BIN!, 'pg_ctl'), ['-D', join(dir, 'data'), '-m', 'immediate', 'stop'], { stdio: 'ignore', env: PG_ENV });
    rmSync(dir, { recursive: true, force: true });
  });

  it('before the migration: the reporter can read the internal note (the leak)', () => {
    expect(seenBy('authenticated', U.reporter)).toBe(ALL);
  });

  it('after it: team members see every note, everyone else only the public ones', () => {
    psql(readFileSync(MIGRATION, 'utf8'));
    expect(seenBy('authenticated', U.superAdmin)).toBe(ALL);
    expect(seenBy('authenticated', U.orgMember)).toBe(ALL);
    expect(seenBy('authenticated', U.maintainer)).toBe(ALL);
    expect(seenBy('authenticated', U.developer)).toBe(ALL);
    expect(seenBy('authenticated', U.reporter)).toBe(PUBLIC_ONLY);
    expect(seenBy('authenticated', U.viewer)).toBe(PUBLIC_ONLY);
    // Never saw anything, still sees nothing.
    expect(seenBy('authenticated', U.stranger)).toBe('');
    expect(seenBy('anon', null)).toBe('');
    // Server routes (service role) are untouched.
    expect(seenBy('service_role', null)).toBe(ALL);
  });

  it('is add-only and safe to run twice', () => {
    psql(readFileSync(MIGRATION, 'utf8'));
    const policies = psql(
      `SELECT string_agg(policyname || ':' || permissive, ',' ORDER BY policyname) FROM pg_policies WHERE tablename = 'bug_report_messages'`
    );
    expect(policies).toBe(
      'bug_messages_internal_team_only:RESTRICTIVE,participants_view_messages:PERMISSIVE,view_messages_by_bug_access:PERMISSIVE'
    );
    expect(seenBy('authenticated', U.reporter)).toBe(PUBLIC_ONLY);
  });
});

describe('internal notes migration, by its text', () => {
  const sql = readFileSync(MIGRATION, 'utf8');
  const code = sql.replace(/--.*$/gm, '');
  it('adds a restrictive SELECT policy and a definer function, and drops or alters nothing existing', () => {
    expect(code).toMatch(/AS RESTRICTIVE\s+FOR SELECT/);
    expect(code).toMatch(/is_internal IS NOT TRUE/);
    expect(code).toMatch(/SECURITY DEFINER\s+SET search_path = public/);
    expect(code).not.toMatch(/ALTER\s+(TABLE|POLICY)/i);
    expect(code).not.toMatch(/DROP\s+(TABLE|COLUMN|FUNCTION)/i);
    // The only DROP is of its own new policy, so it can run twice.
    expect(code.match(/DROP POLICY[^;]*/g)).toEqual(['DROP POLICY IF EXISTS bug_messages_internal_team_only ON public.bug_report_messages']);
  });
});
