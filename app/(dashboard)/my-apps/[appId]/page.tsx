import Link from 'next/link';
import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { getMyApp } from '@/lib/services/app-viewer/server';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from '@/components/ui/card';
import { ArrowLeft, Bug, ExternalLink, Globe, Shield } from 'lucide-react';
import { ApiKeyDisplay } from '../../org/[slug]/apps/_components/api-key-display';
import { SdkSnippet } from '../../org/[slug]/apps/_components/sdk-snippet';
import { AccessMessage, CONTACT_ADMIN } from '../_components/access-message';

export const dynamic = 'force-dynamic';

/**
 * One app, for a member who is not in its organization: name, URL, the API key
 * (masked, with reveal and copy) and the SDK setup snippet. Nothing else: no
 * organization data, no other apps, no AI switches or settings, no edit.
 */
export default async function MyAppPage({
  params
}: {
  params: Promise<{ appId: string }>;
}) {
  const { appId } = await params;
  const supabase = await createClient();
  const result = await getMyApp(supabase, appId);

  if (!result.ok) {
    if (result.reason === 'signed_out') redirect('/login');
    const back = [{ href: '/my-apps', label: 'Back to My apps' }];
    if (result.reason === 'not_approved') {
      return (
        <AccessMessage
          title='Your account is not approved yet'
          body={`An administrator has to approve your account first. ${CONTACT_ADMIN}`}
        />
      );
    }
    if (result.reason === 'no_access') {
      return (
        <AccessMessage
          title="You don't have access to this app"
          body={`This app does not exist, or you have not been added to it. ${CONTACT_ADMIN}`}
          links={back}
        />
      );
    }
    return (
      <AccessMessage
        title='Could not load this app'
        body='Something went wrong while loading this app. Please refresh the page in a minute.'
        links={back}
      />
    );
  }

  const app = result.data;

  return (
    <div className='container mx-auto max-w-3xl space-y-6 p-6'>
      <Button variant='ghost' size='sm' asChild className='-ml-2 gap-2'>
        <Link href='/my-apps'>
          <ArrowLeft className='h-4 w-4' />
          My apps
        </Link>
      </Button>

      <div className='flex items-center gap-3'>
        <div className='rounded-lg bg-primary/10 p-3'>
          <Bug className='h-6 w-6 text-primary' />
        </div>
        <div>
          <h1 className='text-3xl font-bold tracking-tight'>{app.name}</h1>
          <p className='text-muted-foreground capitalize'>Your access: {app.role}</p>
        </div>
      </div>

      <Card className='border-l-4 border-l-primary'>
        <CardHeader>
          <CardTitle className='flex items-center gap-2 text-base'>
            <Globe className='h-4 w-4' />
            Application URL
          </CardTitle>
        </CardHeader>
        <CardContent>
          <a
            href={app.app_url}
            target='_blank'
            rel='noopener noreferrer'
            className='flex items-center gap-2 text-sm text-primary hover:underline'
          >
            <span className='break-all'>{app.app_url}</span>
            <ExternalLink className='h-4 w-4 flex-shrink-0' />
          </a>
        </CardContent>
      </Card>

      <Card className='border-l-4 border-l-blue-500'>
        <CardHeader>
          <div className='flex items-center gap-2'>
            <div className='rounded-md bg-blue-500/10 p-2'>
              <Shield className='h-4 w-4 text-blue-600' />
            </div>
            <div>
              <CardTitle>API Configuration</CardTitle>
              <CardDescription>SDK integration credentials</CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <ApiKeyDisplay apiKey={app.api_key} />
          <SdkSnippet apiKey={app.api_key} />
        </CardContent>
      </Card>
    </div>
  );
}
