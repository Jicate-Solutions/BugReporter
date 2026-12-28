import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resolveAppOwnerRecipient } from '@/lib/services/notifications/app-owner';

const USERS: Record<string, { email: string; user_metadata: { full_name: string } }> = {
  creator: { email: 'creator@example.com', user_metadata: { full_name: 'Creator' } },
};

function db(app: { created_by_user_id: string | null; settings: unknown } | null) {
  const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: app, error: null }) };
  return {
    from: () => q,
    auth: {
      admin: {
        getUserById: async (id: string) =>
          USERS[id]
            ? { data: { user: USERS[id] }, error: null }
            : { data: { user: null }, error: { message: 'User not found' } },
      },
    },
  } as unknown as Parameters<typeof resolveAppOwnerRecipient>[0];
}

describe('who gets an app bug email', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each([[null], [{}], [{ bug_alert_email: '' }], [{ bug_alert_email: 5 }], [{ bug_alert_email: 'not an address' }], [{ bug_alert_email: 'a@example.com, b@example.com' }]])(
    'is the creator when settings are %j',
    async (settings) => {
      const r = await resolveAppOwnerRecipient(db({ created_by_user_id: 'creator', settings }), 'app');
      expect(r?.email).toBe('creator@example.com');
    }
  );

  it('is only the chosen person when one is set', async () => {
    const r = await resolveAppOwnerRecipient(
      db({ created_by_user_id: 'creator', settings: { bug_alert_email: ' chosen@example.com ' } }),
      'app'
    );
    expect(r).toEqual({ email: 'chosen@example.com' });
  });

  it("is nobody when set to 'none'", async () => {
    const r = await resolveAppOwnerRecipient(
      db({ created_by_user_id: 'creator', settings: { bug_alert_email: 'none' } }),
      'app'
    );
    expect(r).toBeNull();
  });

  it('is nobody when the app has neither', async () => {
    expect(await resolveAppOwnerRecipient(db({ created_by_user_id: null, settings: {} }), 'app')).toBeNull();
    expect(await resolveAppOwnerRecipient(db(null), 'app')).toBeNull();
  });
});
