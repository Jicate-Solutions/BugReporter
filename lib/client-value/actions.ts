'use server';

/**
 * The one write path for client value. Re-checks, on the server, that the
 * caller is the Director before anything else, whatever the page showed.
 * Writes through the SESSION client, so the table's RLS checks a second time.
 */

import { revalidatePath } from 'next/cache';
import { createClient } from '@/lib/supabase/server';
import { getClientValueAccess } from './access';
import { saveClientValueWith, type SaveClientValueResult } from './save';

export async function saveClientValueAction(
  applicationId: string,
  raw: Record<string, unknown>,
  revalidate?: { slug: string; appSlug: string }
): Promise<SaveClientValueResult> {
  const session = await createClient();
  const result = await saveClientValueWith(session, () => getClientValueAccess(session), applicationId, raw);
  if (result.success && revalidate) {
    revalidatePath(`/org/${revalidate.slug}/value`);
    revalidatePath(`/org/${revalidate.slug}/apps/${revalidate.appSlug}/value`);
  }
  return result;
}
