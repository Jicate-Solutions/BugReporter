import Link from 'next/link';
import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { listMyApps } from '@/lib/services/app-viewer/server';
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle
} from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Bug, ChevronRight } from 'lucide-react';
import { AccessMessage, CONTACT_ADMIN } from './_components/access-message';

export const dynamic = 'force-dynamic';

/**
 * "My apps": the landing page for people who were added to one or more
 * applications but not to an organization. It lists only their own apps.
 */
export default async function MyAppsPage() {
  const supabase = await createClient();
  const result = await listMyApps(supabase);

  if (!result.ok) {
    if (result.reason === 'signed_out') redirect('/login');
    if (result.reason === 'not_approved') {
      return (
        <AccessMessage
          title='Your account is not approved yet'
          body={`An administrator has to approve your account before you can see your apps. ${CONTACT_ADMIN}`}
        />
      );
    }
    return (
      <AccessMessage
        title='Could not load your apps'
        body='Something went wrong while loading your apps. Please refresh the page in a minute.'
      />
    );
  }

  const apps = result.data;

  return (
    <div className='container mx-auto max-w-3xl space-y-6 p-6'>
      <div>
        <h1 className='text-3xl font-bold tracking-tight'>My apps</h1>
        <p className='text-muted-foreground'>
          The applications you have been given access to.
        </p>
      </div>

      {apps.length === 0 ? (
        <AccessMessage
          title='No apps yet'
          body={`You have not been added to any application yet. ${CONTACT_ADMIN}`}
        />
      ) : (
        <div className='grid gap-3'>
          {apps.map((app) => (
            <Link key={app.id} href={`/my-apps/${app.id}`} className='block'>
              <Card className='transition-colors hover:bg-muted/50'>
                <CardHeader className='flex flex-row items-center justify-between gap-3 space-y-0'>
                  <div className='flex min-w-0 items-center gap-3'>
                    <div className='rounded-lg bg-primary/10 p-2'>
                      <Bug className='h-5 w-5 text-primary' />
                    </div>
                    <div className='min-w-0'>
                      <CardTitle className='truncate text-lg'>{app.name}</CardTitle>
                      <CardDescription className='truncate'>{app.app_url}</CardDescription>
                    </div>
                  </div>
                  <div className='flex items-center gap-2'>
                    <Badge variant='secondary' className='capitalize'>
                      {app.role}
                    </Badge>
                    <ChevronRight className='h-4 w-4 text-muted-foreground' />
                  </div>
                </CardHeader>
              </Card>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
