/**
 * "Back to the page you asked for" after sign-in.
 *
 * The proxy bounces a signed-out visitor to /login and remembers the page in a
 * short-lived cookie; the OAuth callback reads it back. A cookie (not a
 * ?next= on the OAuth redirectTo) keeps the Supabase redirect allow-list and
 * the login page untouched.
 *
 * Only a same-site path is ever honoured: never another host, never a
 * protocol-relative "//evil", never a backslash trick.
 */

export const NEXT_PATH_COOKIE = 'tower_next_path';
export const NEXT_PATH_MAX_AGE_SECONDS = 600;

/** Pages that need a signed-in user; a signed-out visitor is sent to /login. */
const PROTECTED_PREFIXES = [
  '/org',
  '/my-apps',
  '/dashboard',
  '/organizations',
  '/applications',
  '/bugs'
];

export function isProtectedPath(pathname: string): boolean {
  return PROTECTED_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/** Prefixes that must never be a post-login destination (they would loop). */
const NEVER = ['/login', '/auth/', '/api/'];

export function safeNextPath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value: string;
  try {
    value = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (value.length > 512) return null;
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  if (value.includes('\\')) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;

  let parsed: URL;
  try {
    parsed = new URL(value, 'http://tower.invalid');
  } catch {
    return null;
  }
  if (parsed.origin !== 'http://tower.invalid') return null;

  const path = `${parsed.pathname}${parsed.search}`;
  if (NEVER.some((p) => path === p.replace(/\/$/, '') || path.startsWith(p))) return null;
  return path;
}

/**
 * Where an approved user goes after Google sign-in. The checks run in this
 * order and the first match wins: org member, pending invitation, app-only
 * member, then the "no organization yet" waiting page.
 */
export function destinationAfterApproval(input: {
  next: string | null;
  firstOrgSlug: string | null;
  hasInvitations: boolean;
  hasAppMemberships: boolean;
  email: string;
}): string {
  const { next, firstOrgSlug, hasInvitations, hasAppMemberships, email } = input;
  const mail = encodeURIComponent(email);

  if (firstOrgSlug) return next ?? `/org/${firstOrgSlug}`;
  if (hasInvitations) return `/auth/accept-invitations?email=${mail}`;
  if (hasAppMemberships) {
    return next && (next === '/my-apps' || next.startsWith('/my-apps/')) ? next : '/my-apps';
  }
  return `/auth/waiting-access?email=${mail}&reason=no_organization`;
}
