import { describe, it, expect } from 'vitest';
import { destinationAfterApproval, isProtectedPath, safeNextPath } from '@/lib/auth/next-path';
import { maskApiKey, sdkSnippet } from '@/lib/utils/mask-api-key';

describe('safeNextPath: only same-site paths come back', () => {
  it('keeps a plain path with its query', () => {
    expect(safeNextPath('/org/jicate-solution/apps/spotted')).toBe('/org/jicate-solution/apps/spotted');
    expect(safeNextPath(encodeURIComponent('/org/x/bugs?status=open'))).toBe('/org/x/bugs?status=open');
  });

  it.each([
    [null],
    [''],
    ['https://evil.example/org'],
    ['//evil.example/org'],
    ['/\\evil.example'],
    ['org/x'],
    ['javascript:alert(1)'],
    ['/login'],
    ['/auth/callback'],
    ['/api/internal/ai'],
    ['/org/%0d%0aSet-Cookie:x'],
    ['%E0%A4%A'],
    ['/' + 'a'.repeat(600)]
  ])('refuses %s', (raw) => {
    expect(safeNextPath(raw as string | null)).toBeNull();
  });
});

describe('destinationAfterApproval', () => {
  const base = { next: null, firstOrgSlug: null, hasInvitations: false, hasAppMemberships: false, email: 'a@b.c' };

  it('org member, nothing remembered: first org, exactly as before', () => {
    expect(destinationAfterApproval({ ...base, firstOrgSlug: 'jicate-solution' })).toBe('/org/jicate-solution');
  });

  it('org member with a remembered page goes back to it', () => {
    expect(
      destinationAfterApproval({ ...base, firstOrgSlug: 'jicate-solution', next: '/org/jicate-solution/apps/spotted' })
    ).toBe('/org/jicate-solution/apps/spotted');
  });

  it('org membership beats app membership', () => {
    expect(destinationAfterApproval({ ...base, firstOrgSlug: 'o', hasAppMemberships: true })).toBe('/org/o');
  });

  it('pending invitation goes to the accept page, as before', () => {
    expect(destinationAfterApproval({ ...base, hasInvitations: true, hasAppMemberships: true })).toBe(
      '/auth/accept-invitations?email=a%40b.c'
    );
  });

  it('app-only member goes to My apps', () => {
    expect(destinationAfterApproval({ ...base, hasAppMemberships: true })).toBe('/my-apps');
  });

  it('app-only member is not sent to an org page they cannot open', () => {
    expect(
      destinationAfterApproval({ ...base, hasAppMemberships: true, next: '/org/jicate-solution/apps/spotted' })
    ).toBe('/my-apps');
    expect(
      destinationAfterApproval({ ...base, hasAppMemberships: true, next: '/my-apps/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
    ).toBe('/my-apps/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  });

  it('nothing at all: the no-organization waiting page, as before', () => {
    expect(destinationAfterApproval(base)).toBe('/auth/waiting-access?email=a%40b.c&reason=no_organization');
  });
});

describe('isProtectedPath', () => {
  it.each(['/org', '/org/jicate-solution/apps/spotted', '/my-apps', '/my-apps/x', '/dashboard'])(
    '%s needs sign-in',
    (p) => expect(isProtectedPath(p)).toBe(true)
  );
  it.each(['/', '/login', '/portal/x', '/auth/callback', '/api/v1/public/bug-reports', '/docs', '/organisation'])(
    '%s does not',
    (p) => expect(isProtectedPath(p)).toBe(false)
  );
});

describe('SDK snippet masking', () => {
  const key = 'br_live_' + 'k'.repeat(24);
  it('the shown snippet never holds the key', () => {
    const shown = sdkSnippet(maskApiKey(key));
    expect(shown).not.toContain(key);
    expect(shown).toContain('br_');
    expect(shown).toContain('•');
  });
  it('the copied snippet holds the real key', () => {
    expect(sdkSnippet(key)).toContain(`apiKey="${key}"`);
  });
});
