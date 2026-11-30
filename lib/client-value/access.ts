/**
 * Who may see client value (Director, 29 Nov 2026 20:56 IST): ONE person, the
 * signed-in user whose email is CLIENT_VALUE_OWNER_EMAIL. Not other super
 * admins, not org owners or admins, not app viewers.
 *
 * This is the one place the email lives in code. Its database twin is
 * public.fn_is_client_value_owner() in
 * supabase/migrations/20261130_app_commercials.sql; a test fails if the two
 * ever name different emails, so change both together.
 *
 * Every page and server action that touches client value calls
 * getClientValueAccess() first, before reading anything.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

export const CLIENT_VALUE_OWNER_EMAIL = 'director@jkkn.ac.in';

export const CLIENT_VALUE_NO_ACCESS = {
  title: "You don't have access to this page",
  body: 'Client value is private to the Director. If you think you need it, contact the Director.'
} as const;

export interface AuthUserLike {
  id: string;
  email?: string | null;
  email_confirmed_at?: string | null;
}

/** True only for the owner email, matched case-insensitively, with a confirmed email. */
export function isClientValueOwner(user: AuthUserLike | null | undefined): boolean {
  if (!user?.id || !user.email) return false;
  if (!user.email_confirmed_at) return false;
  return user.email.trim().toLowerCase() === CLIENT_VALUE_OWNER_EMAIL;
}

export type ClientValueAccess =
  | { allowed: true; userId: string }
  | { allowed: false; signedIn: boolean };

/**
 * Reads the session user from Supabase Auth (getUser verifies the token with
 * the auth server; it never trusts a cookie on its own) and applies the rule.
 */
export async function getClientValueAccess(session: SupabaseClient): Promise<ClientValueAccess> {
  try {
    const {
      data: { user }
    } = await session.auth.getUser();
    if (!user) return { allowed: false, signedIn: false };
    if (!isClientValueOwner(user)) return { allowed: false, signedIn: true };
    return { allowed: true, userId: user.id };
  } catch {
    return { allowed: false, signedIn: false };
  }
}
