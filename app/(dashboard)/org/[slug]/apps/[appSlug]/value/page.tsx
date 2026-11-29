/**
 * Client value for one app: what the client's problem costs them, what we
 * charge, what it costs us to look after them, and whether it is worth it.
 *
 * Director only (lib/client-value/access.ts). The check runs here on the
 * server before any read; anyone else gets an explicit "You don't have
 * access" message, never a redirect (CLAUDE.md rule 27).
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
import { AccessMessage } from '../../../../../my-apps/_components/access-message';
import { CLIENT_VALUE_NO_ACCESS, getClientValueAccess } from '@/lib/client-value/access';
import { readCommercials, readSupportLoad, readUptimeLoad, LOAD_WINDOW_DAYS, UPTIME_WINDOW_DAYS } from '@/lib/client-value/data';
import {
  firstYearPrice,
  formatInr,
  formatNumber,
  formatPayback,
  hoursSavedValuePerYear,
  NOT_SET,
  paybackMonths,
  worthIt,
  yearlyProblemCost
} from '@/lib/client-value/maths';
import {
  countOrUnavailable,
  MissingBadge,
  paybackNote,
  Row,
  WorthItBadge,
  worthItNote
} from '../../../value/_components/client-value-view';
import { ClientValueEditForm } from '../../../value/_components/client-value-edit-form';

export const dynamic = 'force-dynamic';

export default async function AppClientValuePage({
  params
}: {
  params: Promise<{ slug: string; appSlug: string }>;
}) {
  const { slug, appSlug } = await params;
  const session = await createClient();
  const access = await getClientValueAccess(session);
  if (!access.allowed) {
    return <AccessMessage title={CLIENT_VALUE_NO_ACCESS.title} body={CLIENT_VALUE_NO_ACCESS.body} />;
  }

  const organization = await OrganizationServerService.getOrganizationBySlug(slug);
  if (!organization) notFound();
  const application = await ApplicationServerService.getApplicationBySlug(organization.id, appSlug);
  if (!application) notFound();

  const admin = createAdminClient();
  const [commercials, load, uptime] = await Promise.all([
    readCommercials(session, [application.id]),
    readSupportLoad(admin, application.id),
    readUptimeLoad(admin, application.id)
  ]);
  const value = commercials.byApp.get(application.id) ?? null;

  const yearly = yearlyProblemCost(value);
  const firstYear = firstYearPrice(value);
  const payback = paybackMonths(value);
  const worth = worthIt(value);
  const savedValue = hoursSavedValuePerYear(value);

  return (
    <div className='space-y-6'>
      <div className='flex flex-wrap items-start justify-between gap-3'>
        <div className='space-y-1'>
          <h2 className='text-lg font-semibold tracking-tight'>
            Client value: {value?.client_name ?? application.name}
          </h2>
          <p className='text-muted-foreground text-sm'>
            Private to the Director. We price against what the problem costs the client, and check the client is
            worth it for us. <Link className='underline' href={`/org/${slug}/value`}>All solutions</Link>
          </p>
        </div>
        <div className='flex gap-2'>
          <MissingBadge value={value} />
          <WorthItBadge w={worth} />
        </div>
      </div>

      {!commercials.ok && (
        <div className='rounded-md border border-amber-400 bg-amber-50 p-3 text-sm text-amber-900'>
          The client value table could not be read (it may not be switched on yet). Numbers you enter can&apos;t be
          saved until it is.
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle>The comparison</CardTitle>
          <CardDescription>What the problem costs them in a year, next to what they pay us in year one.</CardDescription>
        </CardHeader>
        <CardContent>
          <Row label='Problem cost a year' value={formatInr(yearly)} note='Hours a week × cost per hour × 52, plus lost or late orders' />
          <Row label='Price in year one' value={formatInr(firstYear)} note='Setup fee + 12 × monthly fee' />
          <Row label='Payback for the client' value={formatPayback(payback)} note={payback.kind === 'not_set' ? undefined : paybackNote(payback)} />
          <Row label='Worth it for us?' value={worth.kind === 'not_set' ? NOT_SET : worth.kind} note={worthItNote(worth)} />
        </CardContent>
      </Card>

      <div className='grid gap-6 lg:grid-cols-2'>
        <Card>
          <CardHeader>
            <CardTitle>The problem</CardTitle>
          </CardHeader>
          <CardContent>
            <Row label='Hours lost a week' value={formatNumber(value?.hours_per_week)} />
            <Row label='Cost per hour' value={formatInr(value?.cost_per_hour_inr)} />
            <Row label='Lost or late orders a year' value={formatInr(value?.lost_orders_per_year_inr)} />
            <Row label='Source' value={value?.problem_source ?? NOT_SET} />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>The price</CardTitle>
          </CardHeader>
          <CardContent>
            <Row label='Setup fee (one-off)' value={formatInr(value?.setup_fee_inr)} />
            <Row label='Monthly fee' value={formatInr(value?.monthly_fee_inr)} />
            <Row label='Option' value={value?.price_option ?? NOT_SET} />
            <Row label='Start date' value={value?.start_date ?? NOT_SET} />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>What it costs us to look after them</CardTitle>
            <CardDescription>
              From the Tower&apos;s own records, last {LOAD_WINDOW_DAYS} days. AI runs on the ₹0 Max lane, so it is a
              count of jobs, not money.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Row label='AI jobs' value={countOrUnavailable(load.aiJobs)} />
            <Row label='Bugs reported' value={countOrUnavailable(load.bugsReported)} />
            <Row label='Bugs closed' value={countOrUnavailable(load.bugsResolved)} note='Resolved, closed or won’t fix' />
            <Row
              label={`Times it went down (last ${UPTIME_WINDOW_DAYS} days)`}
              value={uptime ? formatNumber(uptime.incidents) : 'not available'}
              note={uptime ? `${formatNumber(uptime.downChecks)} failed of ${formatNumber(uptime.checks)} checks; the Tower keeps ${UPTIME_WINDOW_DAYS} days of uptime history` : undefined}
            />
            <Row label='Our support hours a month' value={formatNumber(value?.support_hours_per_month)} note='Entered by hand' />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Hours saved</CardTitle>
            <CardDescription>Entered by hand for now; later from the 90-day results.</CardDescription>
          </CardHeader>
          <CardContent>
            <Row label='Hours saved a week' value={formatNumber(value?.hours_saved_per_week)} />
            <Row label='Worth to the client a year' value={formatInr(savedValue)} note='Hours saved a week × cost per hour × 52' />
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Edit client value</CardTitle>
          <CardDescription>Leave a box blank if you don&apos;t know it yet. It shows as &quot;not set&quot;.</CardDescription>
        </CardHeader>
        <CardContent>
          <ClientValueEditForm applicationId={application.id} slug={slug} appSlug={appSlug} initial={value} />
        </CardContent>
      </Card>
    </div>
  );
}
