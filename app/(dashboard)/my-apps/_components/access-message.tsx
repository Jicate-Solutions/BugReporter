import Link from 'next/link';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from '@/components/ui/card';
import { ShieldAlert } from 'lucide-react';

/**
 * An explicit "you can't see this" page (CLAUDE.md rule 27: permission failures
 * are never a silent redirect or a bare 404).
 */
export function AccessMessage({
  title,
  body,
  links = []
}: {
  title: string;
  body: string;
  links?: { href: string; label: string }[];
}) {
  return (
    <div className='flex items-center justify-center p-4 pt-16'>
      <Card className='w-full max-w-lg border-2'>
        <CardHeader className='space-y-3'>
          <div className='flex justify-center'>
            <div className='rounded-2xl bg-amber-100 p-3'>
              <ShieldAlert className='h-8 w-8 text-amber-700' />
            </div>
          </div>
          <CardTitle className='text-center text-xl'>{title}</CardTitle>
          <CardDescription className='text-center text-base'>{body}</CardDescription>
        </CardHeader>
        {links.length > 0 && (
          <CardContent className='flex flex-wrap justify-center gap-2'>
            {links.map((l) => (
              <Button key={l.href} variant='outline' asChild>
                <Link href={l.href}>{l.label}</Link>
              </Button>
            ))}
          </CardContent>
        )}
      </Card>
    </div>
  );
}

export const CONTACT_ADMIN =
  'If you think you should have access, contact your JICATE Control Tower administrator.';
