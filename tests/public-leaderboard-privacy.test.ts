import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/** The public leaderboard ranks reporters without returning who they are by email or user id. */

const db = vi.hoisted(() => ({ bugs: [] as unknown[] }));

vi.mock('@/lib/middleware/api-key-auth', async (orig) => ({
  ...(await orig<typeof import('@/lib/middleware/api-key-auth')>()),
  withApiKeyAuth:
    (handler: (r: NextRequest, c: unknown, rc: unknown) => Promise<Response>) => (r: NextRequest, rc: unknown) =>
      handler(r, { application: { id: 'app-1', name: 'Test App' }, organization: { id: 'org-1' } }, rc)
}));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const config = { is_enabled: true, points_low: 1, points_medium: 2, points_high: 3, points_critical: 5 };
      const q: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'gte']) q[m] = () => q;
      q.single = async () => ({ data: config, error: null });
      q.then = (resolve: (r: unknown) => unknown) =>
        Promise.resolve({ data: table === 'bug_reports' ? db.bugs : [], error: null }).then(resolve);
      return q;
    }
  })
}));

import { GET } from '@/app/api/v1/public/leaderboard/[applicationId]/route';

const USER_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const bug = (category: string, email: string | null, name?: string, userId: string | null = null) => ({
  category,
  reporter_user_id: userId,
  created_at: '2026-01-01T00:00:00Z',
  metadata: { reporter_email: email ?? undefined, reporter_name: name }
});

async function read(query = '') {
  const res = await GET(new NextRequest(`https://tower.test/api/v1/public/leaderboard/app-1${query}`), {
    params: Promise.resolve({ applicationId: 'app-1' })
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  return { text, rows: JSON.parse(text).data.leaderboard as Array<Record<string, unknown>> };
}

describe('GET /api/v1/public/leaderboard/[applicationId]', () => {
  beforeEach(() => {
    db.bugs = [
      bug('bug', 'noname.one@example.com'),
      bug('security', 'asha.two@example.com', 'Asha'),
      bug('bug', 'asha.two@example.com', 'Asha'),
      bug('performance', 'mailname.three@example.com', 'mailname.three@example.com'),
      bug('other', null, undefined, USER_ID)
    ];
  });

  it('returns no email, no part of one and no user id', async () => {
    const { text, rows } = await read();
    expect(text).not.toContain('@');
    for (const secret of ['noname.one', 'asha.two', 'mailname.three', USER_ID]) expect(text).not.toContain(secret);
    expect(rows.map((r) => r.full_name)).toEqual(['Asha', 'Anonymous', 'Anonymous', 'Anonymous']);
  });

  it('keeps the row shape, the points, the order and a distinct user_id per row', async () => {
    const { rows } = await read();
    expect(rows[0]).toEqual({
      user_id: 'reporter-1', email: null, full_name: 'Asha', avatar_url: null, total_points: 7, total_bugs: 2, rank: 1
    });
    expect(rows.map((r) => r.total_points)).toEqual([7, 3, 2, 1]);
    expect(new Set(rows.map((r) => r.user_id)).size).toBe(4);
    expect((await read('?limit=2')).rows).toHaveLength(2);
  });

  it('a name that is not text reads as Anonymous', async () => {
    db.bugs = [bug('bug', 'ravi@example.com', 42 as unknown as string)];
    expect((await read()).rows[0].full_name).toBe('Anonymous');
  });

  it('shows a real name when a later report carries one', async () => {
    db.bugs = [bug('bug', 'ravi@example.com', 'ravi@example.com'), bug('bug', 'ravi@example.com', 'Ravi')];
    const { rows } = await read();
    expect(rows).toHaveLength(1);
    expect(rows[0].full_name).toBe('Ravi');
  });
});
