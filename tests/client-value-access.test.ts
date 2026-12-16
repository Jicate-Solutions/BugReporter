import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  CLIENT_VALUE_NO_ACCESS,
  CLIENT_VALUE_OWNER_EMAIL,
  getClientValueAccess,
  isClientValueOwner,
  type AuthUserLike
} from '@/lib/client-value/access';
import { saveClientValueWith } from '@/lib/client-value/save';

/**
 * Client value is the Director's alone (Director, 29 Nov 2026 20:56 IST):
 * director@jkkn.ac.in may see and save; a super admin, an org admin and an
 * app viewer are all refused, and a refusal is a message, never a redirect.
 */

const CONFIRMED = '2026-01-01T00:00:00Z';
const PEOPLE: Record<string, AuthUserLike> = {
  director: { id: 'd0000000-0000-4000-8000-000000000001', email: 'director@jkkn.ac.in', email_confirmed_at: CONFIRMED },
  superAdmin: { id: 'a0000000-0000-4000-8000-000000000002', email: 'admin@jkkn.ac.in', email_confirmed_at: CONFIRMED },
  orgAdmin: { id: 'b0000000-0000-4000-8000-000000000003', email: 'owner@jicate.solutions', email_confirmed_at: CONFIRMED },
  appViewer: { id: 'c0000000-0000-4000-8000-000000000004', email: 'maghimma@example.com', email_confirmed_at: CONFIRMED }
};

const APP = 'e0000000-0000-4000-8000-000000000005';

function fakeSession(user: AuthUserLike | null, opts: { appExists?: boolean; upsertError?: string } = {}) {
  const writes: { table: string; row: Record<string, unknown> }[] = [];
  const reads: string[] = [];
  const client = {
    auth: { getUser: async () => ({ data: { user }, error: null }) },
    from(table: string) {
      return {
        select() {
          reads.push(table);
          return this;
        },
        eq() {
          return this;
        },
        maybeSingle: async () => ({ data: opts.appExists === false ? null : { id: APP }, error: null }),
        upsert: async (row: Record<string, unknown>) => {
          writes.push({ table, row });
          return { error: opts.upsertError ? { message: opts.upsertError } : null };
        }
      };
    }
  };
  return { client: client as unknown as SupabaseClient, writes, reads };
}

describe('who counts as the owner', () => {
  it('the director, matched without caring about case or spaces', () => {
    expect(isClientValueOwner(PEOPLE.director)).toBe(true);
    expect(isClientValueOwner({ ...PEOPLE.director, email: ' Director@JKKN.ac.in ' })).toBe(true);
  });
  it('not a super admin, an org admin or an app viewer', () => {
    expect(isClientValueOwner(PEOPLE.superAdmin)).toBe(false);
    expect(isClientValueOwner(PEOPLE.orgAdmin)).toBe(false);
    expect(isClientValueOwner(PEOPLE.appViewer)).toBe(false);
  });
  it('not someone with the director email that was never confirmed', () => {
    expect(isClientValueOwner({ ...PEOPLE.director, email_confirmed_at: null })).toBe(false);
  });
  it('not a look-alike address', () => {
    expect(isClientValueOwner({ ...PEOPLE.director, email: 'director@jkkn.ac.in.evil.com' })).toBe(false);
    expect(isClientValueOwner({ ...PEOPLE.director, email: 'xdirector@jkkn.ac.in' })).toBe(false);
  });
  it('not a signed-out visitor', () => {
    expect(isClientValueOwner(null)).toBe(false);
    expect(isClientValueOwner({ id: 'x', email: null })).toBe(false);
  });
  it('the email lives in one constant', () => {
    expect(CLIENT_VALUE_OWNER_EMAIL).toBe('director@jkkn.ac.in');
  });
});

describe('the server check reads the session user', () => {
  it('lets the director in', async () => {
    const { client } = fakeSession(PEOPLE.director);
    expect(await getClientValueAccess(client)).toEqual({ allowed: true, userId: PEOPLE.director.id });
  });
  for (const who of ['superAdmin', 'orgAdmin', 'appViewer'] as const) {
    it(`refuses the ${who}`, async () => {
      const { client } = fakeSession(PEOPLE[who]);
      expect(await getClientValueAccess(client)).toEqual({ allowed: false, signedIn: true });
    });
  }
  it('refuses a signed-out visitor, and a failing auth call', async () => {
    expect(await getClientValueAccess(fakeSession(null).client)).toEqual({ allowed: false, signedIn: false });
    const broken = { auth: { getUser: async () => { throw new Error('down'); } } } as unknown as SupabaseClient;
    expect(await getClientValueAccess(broken)).toEqual({ allowed: false, signedIn: false });
  });
});

describe('saving client value', () => {
  const save = (s: ReturnType<typeof fakeSession>, raw: Record<string, unknown>, app = APP) =>
    saveClientValueWith(s.client, () => getClientValueAccess(s.client), app, raw);

  for (const who of ['superAdmin', 'orgAdmin', 'appViewer'] as const) {
    it(`refuses the ${who} before reading or writing anything`, async () => {
      const s = fakeSession(PEOPLE[who]);
      const r = await save(s, { setup_fee_inr: '1000' });
      expect(r).toEqual({ success: false, error: CLIENT_VALUE_NO_ACCESS.title });
      expect(s.writes).toEqual([]);
      expect(s.reads).toEqual([]);
    });
  }

  it('saves for the director, with blanks as null (not set) and who saved it', async () => {
    const s = fakeSession(PEOPLE.director);
    const r = await save(s, { client_name: 'Venbro', setup_fee_inr: '₹1,20,000', monthly_fee_inr: '', price_option: 'fuller' });
    expect(r).toEqual({ success: true, error: null });
    expect(s.writes).toHaveLength(1);
    expect(s.writes[0].table).toBe('app_commercials');
    expect(s.writes[0].row).toMatchObject({
      application_id: APP,
      client_name: 'Venbro',
      setup_fee_inr: 120000,
      monthly_fee_inr: null,
      price_option: 'fuller',
      updated_by: PEOPLE.director.id
    });
  });

  it('re-checks numbers on the server: below 0 is refused and nothing is written', async () => {
    const s = fakeSession(PEOPLE.director);
    const r = await save(s, { monthly_fee_inr: '-5' });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.fieldErrors?.monthly_fee_inr).toMatch(/below 0/);
    expect(s.writes).toEqual([]);
  });

  it('refuses a bad or unknown application id', async () => {
    const s = fakeSession(PEOPLE.director);
    expect((await save(s, {}, 'not-a-uuid')).success).toBe(false);
    const gone = fakeSession(PEOPLE.director, { appExists: false });
    expect((await save(gone, {})).success).toBe(false);
    expect(gone.writes).toEqual([]);
  });

  it('says plainly when the database refuses the write', async () => {
    const s = fakeSession(PEOPLE.director, { upsertError: 'relation "app_commercials" does not exist' });
    const r = await save(s, { setup_fee_inr: '1' });
    expect(r).toMatchObject({ success: false });
    if (!r.success) expect(r.error).toMatch(/not saved/);
  });
});

describe('every way in checks on the server, and never redirects', () => {
  const root = resolve(__dirname, '..');
  const read = (p: string) => readFileSync(resolve(root, p), 'utf8');
  const PAGES = [
    'app/(dashboard)/org/[slug]/value/page.tsx',
    'app/(dashboard)/org/[slug]/apps/[appSlug]/value/page.tsx'
  ];

  for (const p of PAGES) {
    it(`${p} checks access before any read and shows a message`, () => {
      const src = read(p);
      const check = src.indexOf('getClientValueAccess(session)');
      expect(check).toBeGreaterThan(-1);
      for (const read of ['createAdminClient()', 'readCommercials(', 'getOrganizationBySlug(']) {
        expect(src.indexOf(read, src.indexOf('export default'))).toBeGreaterThan(check);
      }
      expect(src).toMatch(/if \(!access\.allowed\) \{\s*return <AccessMessage title=\{CLIENT_VALUE_NO_ACCESS\.title\}/);
      expect(src).not.toMatch(/\bredirect\(/);
    });
  }

  it('the save action checks access itself', () => {
    const src = read('lib/client-value/actions.ts');
    expect(src).toMatch(/^'use server';/);
    expect(src).toMatch(/saveClientValueWith\(session, \(\) => getClientValueAccess\(session\)/);
  });

  it('the nav link, the app tab and the new-app section are decided on the server', () => {
    expect(read('app/(dashboard)/org/[slug]/layout.tsx')).toMatch(/showClientValue = \(await getClientValueAccess\(/);
    expect(read('app/(dashboard)/org/[slug]/apps/[appSlug]/layout.tsx')).toMatch(/showValue = \(await getClientValueAccess\(/);
    const newPage = read('app/(dashboard)/org/[slug]/apps/new/page.tsx');
    expect(newPage).not.toMatch(/^'use client'/);
    expect(newPage).toMatch(/showClientValue = \(await getClientValueAccess\(/);
    // The links default to hidden.
    expect(read('components/dashboard/app-sidebar.tsx')).toMatch(/showClientValue = false/);
    expect(read('app/(dashboard)/org/[slug]/apps/[appSlug]/_components/app-tab-nav.tsx')).toMatch(/showValue = false/);
  });
});

describe('the database rule names the same person', () => {
  it('the migration email equals CLIENT_VALUE_OWNER_EMAIL', () => {
    const sql = readFileSync(resolve(__dirname, '..', 'supabase', 'migrations', '20261130_app_commercials.sql'), 'utf8');
    const code = sql.replace(/--.*$/gm, '');
    const emails = [...code.matchAll(/'([^']+@[^']+)'/g)].map((m) => m[1]);
    expect(emails).toEqual([CLIENT_VALUE_OWNER_EMAIL]);
  });
});
