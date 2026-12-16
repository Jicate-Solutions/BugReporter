'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/button';
import { saveClientValueAction } from '@/lib/client-value/actions';
import type { ClientValue, FieldErrors } from '@/lib/client-value/maths';
import { ClientValueFields, draftFromValue, type ClientValueDraft } from './client-value-fields';

export function ClientValueEditForm({
  applicationId,
  slug,
  appSlug,
  initial
}: {
  applicationId: string;
  slug: string;
  appSlug: string;
  initial: ClientValue | null;
}) {
  const router = useRouter();
  const [draft, setDraft] = useState<ClientValueDraft>(() => draftFromValue(initial));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const onChange = (key: keyof ClientValue, value: string) => setDraft((d) => ({ ...d, [key]: value }));

  const save = () =>
    startTransition(async () => {
      const result = await saveClientValueAction(applicationId, draft, { slug, appSlug });
      if (result.success) {
        setErrors({});
        setMessage(null);
        toast.success('Client value saved');
        router.refresh();
      } else {
        setErrors(result.fieldErrors ?? {});
        setMessage(result.error);
        toast.error(result.error);
      }
    });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
      className='space-y-6'
    >
      <ClientValueFields draft={draft} onChange={onChange} errors={errors} showLaterFields />
      {message && <p className='text-destructive text-sm'>{message}</p>}
      <Button type='submit' disabled={pending}>
        {pending ? 'Saving...' : 'Save client value'}
      </Button>
    </form>
  );
}
