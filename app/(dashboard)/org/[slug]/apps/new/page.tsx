/**
 * Create Application. Server wrapper: decides, on the server, whether the
 * viewer is the Director. Only then does the form carry the private
 * "Client value" section; for everyone else it is never rendered (no fields,
 * no data). The save action and the table's RLS check again.
 */

import { createClient } from '@/lib/supabase/server';
import { getClientValueAccess } from '@/lib/client-value/access';
import { NewApplicationClient } from './_components/new-application-client';

export const dynamic = 'force-dynamic';

export default async function NewApplicationPage() {
  const showClientValue = (await getClientValueAccess(await createClient())).allowed;
  return <NewApplicationClient showClientValue={showClientValue} />;
}
