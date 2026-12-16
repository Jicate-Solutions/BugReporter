'use client';

import { useState } from 'react';
import toast from 'react-hot-toast';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from '@/components/ui/card';
import { ApplicationForm } from '../../_components/application-form';
import { useCreateApplication } from '@/hooks/applications/use-applications';
import { useOrganizationContext } from '@/hooks/organizations/use-organization-context';
import { Skeleton } from '@/components/ui/skeleton';
import { saveClientValueAction } from '@/lib/client-value/actions';
import { parseClientValueInput, type ClientValue, type FieldErrors } from '@/lib/client-value/maths';
import {
  ClientValueFields,
  draftFromValue,
  draftHasAnything,
  type ClientValueDraft
} from '../../../value/_components/client-value-fields';

export function NewApplicationClient({ showClientValue }: { showClientValue: boolean }) {
  const { organization, loading } = useOrganizationContext();
  const { createApplication, creating } = useCreateApplication(
    organization?.slug || ''
  );
  const [draft, setDraft] = useState<ClientValueDraft>(() => draftFromValue(null));
  const [cvErrors, setCvErrors] = useState<FieldErrors>({});

  if (loading) {
    return (
      <div className='max-w-2xl space-y-6'>
        <Skeleton className='h-12 w-full' />
        <Skeleton className='h-96 w-full' />
      </div>
    );
  }

  if (!organization) {
    return <div>Organization not found</div>;
  }

  const onCvChange = (key: keyof ClientValue, value: string) => setDraft((d) => ({ ...d, [key]: value }));

  const clientValueSection = showClientValue ? (
    <Card className='border-dashed'>
      <CardHeader>
        <CardTitle className='text-base'>Client value (private)</CardTitle>
        <CardDescription>
          Only you can see this. All optional: leave a box blank and it shows as &quot;not set&quot;. You can add
          or change it later on the app&apos;s Client value tab.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ClientValueFields draft={draft} onChange={onCvChange} errors={cvErrors} />
      </CardContent>
    </Card>
  ) : null;

  return (
    <div className='max-w-7xl space-y-6'>
      <div>
        <h1 className='text-3xl font-bold'>Create Application</h1>
        <p className='text-muted-foreground'>
          Register a new application to start tracking bug reports
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Application Details</CardTitle>
          <CardDescription>
            Fill in the information about your application
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ApplicationForm
            extraSection={clientValueSection}
            onSubmit={async (values) => {
              const withValue = showClientValue && draftHasAnything(draft);
              if (withValue) {
                // Check the client value first, so a typo never leaves a new
                // app behind with its numbers lost.
                const parsed = parseClientValueInput(draft);
                if (!parsed.ok) {
                  setCvErrors(parsed.errors);
                  toast.error('Fix the client value boxes marked in red.');
                  return;
                }
                setCvErrors({});
              }
              await createApplication(
                {
                  organization_id: organization.id,
                  ...values
                },
                withValue
                  ? {
                      afterCreate: async (app) => {
                        const r = await saveClientValueAction(app.id, draft);
                        if (!r.success) {
                          toast.error(
                            `App created, but client value was not saved (${r.error}). Add it on the Client value tab.`
                          );
                        }
                      }
                    }
                  : undefined
              );
            }}
            submitLabel={creating ? 'Creating...' : 'Create Application'}
          />
        </CardContent>
      </Card>
    </div>
  );
}
