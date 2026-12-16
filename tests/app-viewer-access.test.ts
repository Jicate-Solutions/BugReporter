import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import * as viewer from '@/lib/services/app-viewer/server';
import { getMyApp, listMyApps, hasAppMemberships } from '@/lib/services/app-viewer/server';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * App-only members (application_members row, no organization_members row):
 * they see their own app's name, URL and API key, never another app, never
 * the app's settings, and nothing here can write.
 *
 * The fake client deliberately does NOT apply RLS: it returns any row asked
 * for, so these tests prove the service's own checks, not the database's.
 */

const VIEWER = '11111111-1111-4111-8111-111111111111';
const SPOTTED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FAKE_KEY = 'br_test_' + 'x'.repeat(24);

type Row = Record<string, unknown>;

function fakeClient(opts: {
  userId: string | null;
  tables: Record<string, Row[]>;
}) {
  const calls = { selects: [] as { table: string; cols: string }[], writes: [] as string[] };
  const client = {
    auth: {
      getUser: async () => ({ data: { user: opts.userId ? { id: opts.userId } : null }, error: null })
    },
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = [];
      let head = false;
      const rows = () => (opts.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
      const b: Record<string, unknown> = {
        select(cols: string, o?: { head?: boolean }) {
          calls.selects.push({ table, cols });
          head = !!o?.head;
          return b;
        },
        eq(c: string, v: unknown) {
          filters.push((r) => r[c] === v);
          return b;
        },
        in(c: string, vs: unknown[]) {
          filters.push((r) => vs.includes(r[c]));
          return b;
        },
        order() {
          return b;
        },
        maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
        then(resolve: (v: unknown) => void) {
          const r = rows();
          resolve(head ? { count: r.length, data: null, error: null } : { data: r, error: null });
        }
      };
      for (const w of ['update', 'insert', 'upsert', 'delete']) {
        b[w] = () => {
          calls.writes.push(`${w}:${table}`);
          return b;
        };
      }
      return b;
    }
  };
  return { client: client as unknown as SupabaseClient, calls };
}

let tables: Record<string, Row[]>;

beforeEach(() => {
  tables = {
    user_approvals: [{ user_id: VIEWER, status: 'approved' }],
    application_members: [{ id: 'm1', user_id: VIEWER, application_id: SPOTTED, role: 'viewer' }],
    applications: [
      {
        id: SPOTTED,
        name: 'Spotted',
        slug: 'spotted',
        app_url: 'https://spotted.example',
        api_key: FAKE_KEY,
        organization_id: 'org-1',
        settings: { ai: { allowed_tasks: ['spotted.caption'] }, deploy_hook_url: 'https://hook' }
      },
      {
        id: OTHER,
        name: 'Other App',
        slug: 'other',
        app_url: 'https://other.example',
        api_key: 'br_other_' + 'y'.repeat(24),
        organization_id: 'org-1',
        settings: {}
      }
    ]
  };
});

describe('viewer sees their own app', () => {
  it('lists only the apps they are a member of, without keys or settings', async () => {
    const { client } = fakeClient({ userId: VIEWER, tables });
    const out = await listMyApps(client);
    expect(out).toEqual({
      ok: true,
      data: [{ id: SPOTTED, name: 'Spotted', slug: 'spotted', app_url: 'https://spotted.example', role: 'viewer' }]
    });
  });

  it('opens their app with name, URL and API key only', async () => {
    const { client } = fakeClient({ userId: VIEWER, tables });
    const out = await getMyApp(client, SPOTTED);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(Object.keys(out.data).sort()).toEqual(['api_key', 'app_url', 'id', 'name', 'role', 'slug']);
    expect(out.data.api_key).toBe(FAKE_KEY);
    expect(out.data).not.toHaveProperty('settings');
    expect(out.data).not.toHaveProperty('organization_id');
  });

  it('never asks the database for settings or *', async () => {
    const { client, calls } = fakeClient({ userId: VIEWER, tables });
    await listMyApps(client);
    await getMyApp(client, SPOTTED);
    const appSelects = calls.selects.filter((s) => s.table === 'applications');
    expect(appSelects.length).toBeGreaterThan(0);
    for (const s of appSelects) {
      expect(s.cols).not.toMatch(/settings|\*/);
    }
  });
});

describe('viewer cannot see another app', () => {
  it('refuses an app they are not a member of, even if the row is readable', async () => {
    const { client } = fakeClient({ userId: VIEWER, tables });
    expect(await getMyApp(client, OTHER)).toEqual({ ok: false, reason: 'no_access' });
  });

  it('refuses a non-uuid id', async () => {
    const { client } = fakeClient({ userId: VIEWER, tables });
    expect(await getMyApp(client, 'spotted')).toEqual({ ok: false, reason: 'no_access' });
  });

  it('drops any app row not backed by a membership', async () => {
    // Even if the IN() came back with an extra row, it is not listed.
    const { client } = fakeClient({ userId: VIEWER, tables });
    const out = await listMyApps(client);
    expect(out.ok && out.data.map((a) => a.id)).toEqual([SPOTTED]);
  });
});

describe('only signed-in, approved users get in', () => {
  it('signed out', async () => {
    const { client } = fakeClient({ userId: null, tables });
    expect(await listMyApps(client)).toEqual({ ok: false, reason: 'signed_out' });
    expect(await getMyApp(client, SPOTTED)).toEqual({ ok: false, reason: 'signed_out' });
  });

  for (const status of ['pending', 'rejected']) {
    it(`${status} approval is refused even with a membership row`, async () => {
      tables.user_approvals = [{ user_id: VIEWER, status }];
      const { client } = fakeClient({ userId: VIEWER, tables });
      expect(await listMyApps(client)).toEqual({ ok: false, reason: 'not_approved' });
      expect(await getMyApp(client, SPOTTED)).toEqual({ ok: false, reason: 'not_approved' });
    });
  }

  it('no approval row is refused', async () => {
    tables.user_approvals = [];
    const { client } = fakeClient({ userId: VIEWER, tables });
    expect(await getMyApp(client, SPOTTED)).toEqual({ ok: false, reason: 'not_approved' });
  });

  it('hasAppMemberships counts only that user', async () => {
    const { client } = fakeClient({ userId: VIEWER, tables });
    expect(await hasAppMemberships(client, VIEWER)).toBe(true);
    expect(await hasAppMemberships(client, '22222222-2222-4222-8222-222222222222')).toBe(false);
  });
});

describe('viewer cannot change the app or its settings', () => {
  it('the viewer service exposes only reads', () => {
    expect(Object.keys(viewer).sort()).toEqual(['getMyApp', 'hasAppMemberships', 'listMyApps']);
  });

  it('no call ever writes', async () => {
    const { client, calls } = fakeClient({ userId: VIEWER, tables });
    await listMyApps(client);
    await getMyApp(client, SPOTTED);
    await getMyApp(client, OTHER);
    expect(calls.writes).toEqual([]);
  });

  it('the My apps pages contain no server action and no write', () => {
    const root = path.resolve(__dirname, '..', 'app', '(dashboard)', 'my-apps');
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = path.join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(f)) files.push(p);
      }
    };
    walk(root);
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      expect(src, f).not.toMatch(/['"]use server['"]/);
      expect(src, f).not.toMatch(/\.(update|insert|upsert|delete)\(/);
      expect(src, f).not.toMatch(/createAdminClient|ApplicationClientService|\.settings\b/);
    }
  });
});
