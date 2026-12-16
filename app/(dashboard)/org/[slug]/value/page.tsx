/**
 * Client value, every app in the organization on one list: problem cost a
 * year, price in year one, payback, "worth it for us?", AI jobs and bugs in
 * the last 30 days, and what still needs entering.
 *
 * Director only (lib/client-value/access.ts), checked here on the server
 * before any read. Anyone else gets an explicit "You don't have access"
 * message, never a redirect (CLAUDE.md rule 27).
 *
 * Server component.
 */

import Link from 'next/link';
import { notFound } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { OrganizationServerService } from '@/lib/services/organizations/server';
import { ApplicationServerService } from '@/lib/services/applications/server';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { AccessMessage } from '../../../my-apps/_components/access-message';
import { CLIENT_VALUE_NO_ACCESS, getClientValueAccess } from '@/lib/client-value/access';
import { readCommercials, readSupportLoad, LOAD_WINDOW_DAYS } from '@/lib/client-value/data';
import {
  firstYearPrice,
  formatInr,
  formatNumber,
  formatPayback,
  paybackMonths,
  summariseMissing,
  worthIt,
  yearlyProblemCost
} from '@/lib/client-value/maths';
import { countOrUnavailable, MissingBadge, WorthItBadge } from './_components/client-value-view';

export const dynamic = 'force-dynamic';

export default async function ClientValueSummaryPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const session = await createClient();
  const access = await getClientValueAccess(session);
  if (!access.allowed) {
    return <AccessMessage title={CLIENT_VALUE_NO_ACCESS.title} body={CLIENT_VALUE_NO_ACCESS.body} />;
  }

  const organization = await OrganizationServerService.getOrganizationBySlug(slug);
  if (!organization) notFound();
  const apps = await ApplicationServerService.getOrganizationApplications(organization.id);

  const admin = createAdminClient();
  const [commercials, loads] = await Promise.all([
    readCommercials(
      session,
      apps.map((a) => a.id)
    ),
    Promise.all(apps.map((a) => readSupportLoad(admin, a.id)))
  ]);

  const rows = apps.map((app, i) => {
    const value = commercials.byApp.get(app.id) ?? null;
    return { app, value, load: loads[i] };
  });
  const counts = summariseMissing(rows.map((r) => r.value));

  return (
    <div className='space-y-6'>
      <div className='space-y-1'>
        <h1 className='text-2xl font-bold tracking-tight'>Client value</h1>
        <p className='text-muted-foreground text-sm'>
          Private to the Director. Each solution priced against what the client&apos;s problem costs them, and
          checked against what it costs us to look after them. Blank means &quot;not set&quot;, never zero.
        </p>
      </div>

      {!commercials.ok && (
        <div className='rounded-md border border-amber-400 bg-amber-50 p-3 text-sm text-amber-900'>
          The client value table could not be read (it may not be switched on yet), so every app shows as not set.
        </div>
      )}

      <div className='grid gap-4 sm:grid-cols-3'>
        <Card>
          <CardHeader className='pb-2'>
            <CardDescription>Nothing filled in yet</CardDescription>
            <CardTitle className='text-3xl tabular-nums'>{formatNumber(counts.nothingFilled)}</CardTitle>
          </CardHeader>
          <CardContent className='text-muted-foreground text-xs'>of {formatNumber(counts.apps)} apps</CardContent>
        </Card>
        <Card>
          <CardHeader className='pb-2'>
            <CardDescription>Started, some data missing</CardDescription>
            <CardTitle className='text-3xl tabular-nums'>{formatNumber(counts.missingSome)}</CardTitle>
          </CardHeader>
          <CardContent className='text-muted-foreground text-xs'>open an app to fill the gaps</CardContent>
        </Card>
        <Card>
          <CardHeader className='pb-2'>
            <CardDescription>Complete</CardDescription>
            <CardTitle className='text-3xl tabular-nums'>{formatNumber(counts.complete)}</CardTitle>
          </CardHeader>
          <CardContent className='text-muted-foreground text-xs'>every needed field entered</CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>All solutions</CardTitle>
          <CardDescription>AI jobs and bugs are the last {LOAD_WINDOW_DAYS} days.</CardDescription>
        </CardHeader>
        <CardContent className='overflow-x-auto'>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>App / client</TableHead>
                <TableHead className='text-right'>Problem cost a year</TableHead>
                <TableHead className='text-right'>Price in year one</TableHead>
                <TableHead className='text-right'>Payback</TableHead>
                <TableHead>Worth it?</TableHead>
                <TableHead className='text-right'>AI jobs</TableHead>
                <TableHead className='text-right'>Bugs reported</TableHead>
                <TableHead>Data</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className='text-muted-foreground text-center text-sm'>
                    No apps in this organization yet.
                  </TableCell>
                </TableRow>
              )}
              {rows.map(({ app, value, load }) => (
                <TableRow key={app.id}>
                  <TableCell>
                    <Link className='font-medium underline-offset-2 hover:underline' href={`/org/${slug}/apps/${app.slug}/value`}>
                      {app.name}
                    </Link>
                    <div className='text-muted-foreground text-xs'>{value?.client_name ?? 'client not set'}</div>
                  </TableCell>
                  <TableCell className='text-right tabular-nums'>{formatInr(yearlyProblemCost(value))}</TableCell>
                  <TableCell className='text-right tabular-nums'>{formatInr(firstYearPrice(value))}</TableCell>
                  <TableCell className='text-right tabular-nums'>{formatPayback(paybackMonths(value))}</TableCell>
                  <TableCell>
                    <WorthItBadge w={worthIt(value)} />
                  </TableCell>
                  <TableCell className='text-right tabular-nums'>{countOrUnavailable(load.aiJobs)}</TableCell>
                  <TableCell className='text-right tabular-nums'>{countOrUnavailable(load.bugsReported)}</TableCell>
                  <TableCell>
                    <MissingBadge value={value} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
