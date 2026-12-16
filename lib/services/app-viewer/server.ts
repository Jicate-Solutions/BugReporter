import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Read-only access for people who belong to an application but not to its
 * organization (an application_members row, no organization_members row).
 *
 * Every call:
 *  - takes the user only from the session (auth.getUser), never from input;
 *  - re-checks user_approvals: a session exists before the callback's
 *    approval gate, so a pending or rejected user must not get in by typing
 *    the URL;
 *  - checks application_members explicitly, on top of RLS;
 *  - selects only the columns the viewer page shows. `settings` (AI switches,
 *    recipes, deploy hook, test notes) is never read, so it never reaches the
 *    browser.
 *
 * There is deliberately no write here. A viewer cannot update the app row in
 * the database either: the applications UPDATE policies need super admin,
 * an app maintainer, or an org owner/admin/creator.
 */

export interface ViewerApp {
  id: string;
  name: string;
  slug: string;
  app_url: string;
  role: string;
}

export interface ViewerAppDetail extends ViewerApp {
  api_key: string;
}

export type ViewerResult<T> =
  | { ok: true; data: T }
  | { ok: false; reason: 'signed_out' | 'not_approved' | 'no_access' | 'error' };

const LIST_COLUMNS = 'id, name, slug, app_url';
const DETAIL_COLUMNS = 'id, name, slug, app_url, api_key';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function approvedUserId(
  supabase: SupabaseClient
): Promise<{ ok: true; userId: string } | { ok: false; reason: 'signed_out' | 'not_approved' | 'error' }> {
  const {
    data: { user }
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: 'signed_out' };

  const { data, error } = await supabase
    .from('user_approvals')
    .select('status')
    .eq('user_id', user.id)
    .maybeSingle();
  if (error) return { ok: false, reason: 'error' };
  if (data?.status !== 'approved') return { ok: false, reason: 'not_approved' };
  return { ok: true, userId: user.id };
}

/** Applications the signed-in, approved user is a member of. */
export async function listMyApps(supabase: SupabaseClient): Promise<ViewerResult<ViewerApp[]>> {
  const who = await approvedUserId(supabase);
  if (!who.ok) return who;

  const { data: memberships, error: memberError } = await supabase
    .from('application_members')
    .select('application_id, role')
    .eq('user_id', who.userId);
  if (memberError) return { ok: false, reason: 'error' };

  const roleById = new Map(
    ((memberships ?? []) as { application_id: string; role: string }[]).map((m) => [
      m.application_id,
      m.role
    ])
  );
  if (roleById.size === 0) return { ok: true, data: [] };

  const { data: apps, error: appError } = await supabase
    .from('applications')
    .select(LIST_COLUMNS)
    .in('id', [...roleById.keys()])
    .order('name');
  if (appError) return { ok: false, reason: 'error' };

  const rows = (apps ?? []) as Omit<ViewerApp, 'role'>[];
  return {
    ok: true,
    data: rows
      .filter((a) => roleById.has(a.id))
      .map((a) => ({
        id: a.id,
        name: a.name,
        slug: a.slug,
        app_url: a.app_url,
        role: roleById.get(a.id) as string
      }))
  };
}

/** One application, only if the signed-in, approved user is its member. */
export async function getMyApp(
  supabase: SupabaseClient,
  appId: string
): Promise<ViewerResult<ViewerAppDetail>> {
  if (!UUID_RE.test(appId)) return { ok: false, reason: 'no_access' };

  const who = await approvedUserId(supabase);
  if (!who.ok) return who;

  const { data: membership, error: memberError } = await supabase
    .from('application_members')
    .select('role')
    .eq('user_id', who.userId)
    .eq('application_id', appId)
    .maybeSingle();
  if (memberError) return { ok: false, reason: 'error' };
  if (!membership) return { ok: false, reason: 'no_access' };

  const { data: app, error: appError } = await supabase
    .from('applications')
    .select(DETAIL_COLUMNS)
    .eq('id', appId)
    .maybeSingle();
  if (appError) return { ok: false, reason: 'error' };
  if (!app) return { ok: false, reason: 'no_access' };

  const row = app as Omit<ViewerAppDetail, 'role'>;
  return {
    ok: true,
    data: {
      id: row.id,
      name: row.name,
      slug: row.slug,
      app_url: row.app_url,
      api_key: row.api_key,
      role: (membership as { role: string }).role
    }
  };
}

/** True when the signed-in user has at least one application membership. */
export async function hasAppMemberships(supabase: SupabaseClient, userId: string): Promise<boolean> {
  const { count, error } = await supabase
    .from('application_members')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId);
  if (error) return false;
  return (count ?? 0) > 0;
}
