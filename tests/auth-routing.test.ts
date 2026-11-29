import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * Sign-in routing:
 *  - proxy: a signed-out visitor on an org or My-apps page is sent to /login
 *    (not a bare 404) and the page is remembered in a cookie;
 *  - OAuth callback: org members land exactly where they did before; an
 *    app-only member lands on /my-apps; the remembered page is honoured.
 */

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  user: null as null | { id: string; email: string; user_metadata?: Row },
  superAdmin: false,
  invitations: [] as Row[],
  tables: {} as Record<string, Row[]>,
  cookies: new Map<string, string>(),
  deleted: [] as string[]
}));

function fakeSupabase() {
  return {
    auth: {
      getUser: async () => ({ data: { user: state.user }, error: null }),
      exchangeCodeForSession: async () => ({ error: null })
    },
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = [];
      let head = false;
      const rows = () => (state.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
      const b: Record<string, unknown> = {
        select(_c: string, o?: { head?: boolean }) {
          head = !!o?.head;
          return b;
        },
        eq(c: string, v: unknown) {
          filters.push((r) => r[c] === v);
          return b;
        },
        insert: async () => ({ error: null }),
        single: async () => ({ data: rows()[0] ?? null, error: null }),
        then(resolve: (v: unknown) => void) {
          const r = rows();
          resolve(head ? { count: r.length, data: null, error: null } : { data: r, error: null });
        }
      };
      return b;
    }
  };
}

vi.mock('@supabase/ssr', () => ({ createServerClient: () => fakeSupabase() }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    getAll: () => [...state.cookies].map(([name, value]) => ({ name, value })),
    get: (n: string) => (state.cookies.has(n) ? { name: n, value: state.cookies.get(n) } : undefined),
    set: (n: string, v: string) => state.cookies.set(n, v),
    delete: (n: string) => {
      state.deleted.push(n);
      state.cookies.delete(n);
    }
  })
}));
vi.mock('@/lib/services/super-admins/server', () => ({
  SuperAdminServerService: {
    bootstrapSuperAdminIfNeeded: async () => false,
    checkIsSuperAdmin: async () => state.superAdmin
  }
}));
vi.mock('@/lib/services/invitations/server', () => ({
  InvitationServerService: { getPendingInvitationsByEmail: async () => state.invitations }
}));

import { proxy } from '@/proxy';
import { GET as callback } from '@/app/auth/callback/route';
import { NEXT_PATH_COOKIE } from '@/lib/auth/next-path';

const ORIGIN = 'https://tower.example';
const U = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  state.user = null;
  state.superAdmin = false;
  state.invitations = [];
  state.tables = {};
  state.cookies = new Map();
  state.deleted = [];
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://x.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon';
  delete process.env.INITIAL_SUPER_ADMIN_EMAIL;
});

describe('proxy', () => {
  it('signed-out visitor on an org app page is sent to /login, page remembered', async () => {
    const res = await proxy(new NextRequest(`${ORIGIN}/org/jicate-solution/apps/spotted`));
    expect(res.status).toBe(307);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.pathname).toBe('/login');
    const cookie = res.cookies.get(NEXT_PATH_COOKIE);
    expect(decodeURIComponent(cookie!.value)).toBe('/org/jicate-solution/apps/spotted');
    expect(cookie!.httpOnly).toBe(true);
  });

  it('signed-out visitor on My apps is sent to /login', async () => {
    const res = await proxy(new NextRequest(`${ORIGIN}/my-apps`));
    expect(new URL(res.headers.get('location')!).pathname).toBe('/login');
  });

  it('signed-in user passes straight through', async () => {
    state.user = { id: U, email: 'a@b.c' };
    const res = await proxy(new NextRequest(`${ORIGIN}/org/jicate-solution/apps/spotted`));
    expect(res.headers.get('location')).toBeNull();
  });

  it('public pages are untouched', async () => {
    for (const p of ['/', '/login', '/portal/spotted/1', '/api/v1/public/x']) {
      const res = await proxy(new NextRequest(`${ORIGIN}${p}`));
      expect(res.headers.get('location'), p).toBeNull();
    }
  });
});

async function signIn() {
  const res = await callback(new NextRequest(`${ORIGIN}/auth/callback?code=abc`));
  return new URL(res.headers.get('location')!).toString().replace(ORIGIN, '');
}

describe('OAuth callback', () => {
  beforeEach(() => {
    state.user = { id: U, email: 'person@example.com' };
    state.tables.user_approvals = [{ user_id: U, status: 'approved' }];
  });

  it('org member lands on their first org, exactly as before', async () => {
    state.tables.organization_members = [
      { user_id: U, organization_id: 'o1', organizations: { id: 'o1', slug: 'jicate-solution', name: 'J' } }
    ];
    state.tables.application_members = [{ user_id: U, application_id: 'a1', role: 'viewer' }];
    expect(await signIn()).toBe('/org/jicate-solution');
  });

  it('org member goes back to the page they asked for', async () => {
    state.tables.organization_members = [
      { user_id: U, organization_id: 'o1', organizations: { id: 'o1', slug: 'jicate-solution', name: 'J' } }
    ];
    state.cookies.set(NEXT_PATH_COOKIE, encodeURIComponent('/org/jicate-solution/apps/spotted'));
    expect(await signIn()).toBe('/org/jicate-solution/apps/spotted');
    expect(state.deleted).toContain(NEXT_PATH_COOKIE);
  });

  it('a remembered off-site address is ignored', async () => {
    state.tables.organization_members = [
      { user_id: U, organization_id: 'o1', organizations: { id: 'o1', slug: 'jicate-solution', name: 'J' } }
    ];
    state.cookies.set(NEXT_PATH_COOKIE, encodeURIComponent('//evil.example/x'));
    expect(await signIn()).toBe('/org/jicate-solution');
  });

  it('app-only viewer lands on My apps', async () => {
    state.tables.application_members = [{ user_id: U, application_id: 'a1', role: 'viewer' }];
    expect(await signIn()).toBe('/my-apps');
  });

  it('pending invitation still wins over app membership', async () => {
    state.tables.application_members = [{ user_id: U, application_id: 'a1', role: 'viewer' }];
    state.invitations = [{ id: 'i1' }];
    expect(await signIn()).toBe('/auth/accept-invitations?email=person%40example.com');
  });

  it('no org and no app: the no-organization waiting page, as before', async () => {
    expect(await signIn()).toBe('/auth/waiting-access?email=person%40example.com&reason=no_organization');
  });

  it('pending approval still waits, even with an app membership', async () => {
    state.tables.user_approvals = [{ user_id: U, status: 'pending' }];
    state.tables.application_members = [{ user_id: U, application_id: 'a1', role: 'viewer' }];
    expect(await signIn()).toBe('/auth/waiting-access?email=person%40example.com&reason=pending_approval');
  });

  it('super admin still goes to the admin dashboard', async () => {
    state.superAdmin = true;
    expect(await signIn()).toBe('/admin/dashboard');
  });
});
