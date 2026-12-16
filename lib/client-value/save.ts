/**
 * The save logic behind saveClientValueAction, kept free of Next.js imports so
 * tests can run it with a fake client. Order matters: access first, then the
 * input check, then the app must exist, then one upsert.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { CLIENT_VALUE_NO_ACCESS, type ClientValueAccess } from './access';
import { parseClientValueInput, type FieldErrors } from './maths';

export type SaveClientValueResult =
  | { success: true; error: null }
  | { success: false; error: string; fieldErrors?: FieldErrors };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function saveClientValueWith(
  session: SupabaseClient,
  checkAccess: () => Promise<ClientValueAccess>,
  applicationId: string,
  raw: Record<string, unknown>
): Promise<SaveClientValueResult> {
  const access = await checkAccess();
  if (!access.allowed) return { success: false, error: CLIENT_VALUE_NO_ACCESS.title };

  if (typeof applicationId !== 'string' || !UUID.test(applicationId)) {
    return { success: false, error: 'That application was not found.' };
  }

  const parsed = parseClientValueInput(raw);
  if (!parsed.ok) return { success: false, error: 'Some values need fixing.', fieldErrors: parsed.errors };

  const { data: app, error: appError } = await session
    .from('applications')
    .select('id')
    .eq('id', applicationId)
    .maybeSingle();
  if (appError || !app) return { success: false, error: 'That application was not found.' };

  const { error } = await session.from('app_commercials').upsert(
    {
      application_id: applicationId,
      ...parsed.value,
      updated_at: new Date().toISOString(),
      updated_by: access.userId
    },
    { onConflict: 'application_id' }
  );
  if (error) {
    return { success: false, error: `Client value was not saved: ${error.message}` };
  }
  return { success: true, error: null };
}
