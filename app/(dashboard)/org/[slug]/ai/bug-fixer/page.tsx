/**
 * Box 2 bug fixer — what the overnight bug fixer desk on Box 2 has done.
 *
 * Platform admins only. Per allowed app: switched on or off, its limits, the
 * desk's last check-in and last round, bugs done tonight, errors; then the
 * latest bugs it picked up: still real or stale, the draft PR link, the tests.
 * Each step is also an internal note on the bug itself.
 *
 * Read-only on purpose: switching it on or off is a change to the
 * bug_fixer_apps row, made on the Director's word.
 *
 * Server component.
 */

import Link from 'next/link';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { ago, isSuperAdmin } from '@/lib/ai-engine/admin';
import { windowOpenedAt } from '@/lib/bug-fixer/fixer';

export const dynamic = 'force-dynamic';

interface AppRow {
  app_slug: string;
  repo: string;
  base_branch: string;
  enabled: boolean;
  max_per_round: number;
  max_per_night: number;
  fix_minutes: number;
  night_start_ist: number;
  night_end_ist: number;
  last_seen_at: string | null;
  last_round_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
}

interface AttemptRow {
  id: string;
  bug_id: string;
  app_slug: string;
  status: string;
  still_real: boolean | null;
  pr_url: string | null;
  tests: string | null;
  tests_note: string | null;
  picked_at: string;
  finished_at: string | null;
  bug_reports: { display_id: string | null } | null;
}

const DONE = new Set(['pr_opened', 'stale', 'already_fixed', 'not_a_bug', 'cant_fix', 'tests_failed']);
const BAD = new Set(['error', 'timed_out']);

const LABEL: Record<string, string> = {
  picked: 'picked up',
  checking: 'checking',
  fixing: 'fixing',
  pr_opened: 'draft PR open',
  stale: 'stale',
  already_fixed: 'already fixed',
  not_a_bug: 'not a bug',
  cant_fix: 'no safe fix',
  tests_failed: 'tests failed',
  timed_out: 'timed out',
  error: 'error'
};

/** One clock read, outside render. */
function nowMs() {
  return Date.now();
}

const when = (iso: string | null, now: number) =>
  iso ? `${new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} (${ago(iso, now)})` : 'never';

export default async function BugFixerPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const session = await createClient();
  const {
    data: { user }
  } = await session.auth.getUser();
  const admin = createAdminClient();

  if (!user || !(await isSuperAdmin(admin, user.id))) {
    return (
      <div className="rounded-md border p-6">
        <h1 className="text-lg font-semibold">You don&apos;t have access to this page</h1>
        <p className="text-muted-foreground mt-1 text-sm">
          The Box 2 bug fixer page is for platform admins only. Contact the platform admin.
        </p>
      </div>
    );
  }

  const [appsRes, attemptsRes] = await Promise.all([
    admin
      .from('bug_fixer_apps')
      .select(
        'app_slug, repo, base_branch, enabled, max_per_round, max_per_night, fix_minutes, night_start_ist, night_end_ist, last_seen_at, last_round_at, last_error, last_error_at'
      )
      .order('app_slug'),
    admin
      .from('bug_fix_attempts')
      .select('id, bug_id, app_slug, status, still_real, pr_url, tests, tests_note, picked_at, finished_at, bug_reports(display_id)')
      .order('picked_at', { ascending: false })
      .limit(60)
  ]);
  const notReady = Boolean(appsRes.error);
  const apps = (appsRes.data ?? []) as AppRow[];
  const attempts = (attemptsRes.data ?? []) as unknown as AttemptRow[];
  const now = nowMs();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Box 2 bug fixer</h1>
        <p className="text-muted-foreground text-sm">
          A Claude Code desk on Box 2 picks bugs of one allowed app at night, checks whether each is
          still real, fixes it, runs the tests and opens a <strong>draft</strong> pull request. It never
          merges, never deploys and never changes a bug&apos;s status. Each step is also an internal note
          on the bug. Back to{' '}
          <Link href={`/org/${slug}/ai`} className="underline">
            AI
          </Link>
          .
        </p>
      </div>

      {notReady && (
        <div className="rounded-md border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          The bug fixer is not set up yet: its database change has not been applied.
        </div>
      )}

      {apps.map((a) => {
        const mine = attempts.filter((t) => t.app_slug === a.app_slug);
        const since = windowOpenedAt(now, a.night_start_ist);
        const tonight = mine.filter((t) => new Date(t.picked_at).getTime() >= since);
        const doneTonight = tonight.filter((t) => DONE.has(t.status)).length;
        const errorsTonight = tonight.filter((t) => BAD.has(t.status)).length;
        const prsTonight = tonight.filter((t) => t.status === 'pr_opened').length;
        return (
          <Card key={a.app_slug}>
            <CardHeader className="pb-2">
              <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                <span className="font-mono">{a.app_slug}</span>
                {a.enabled ? (
                  <Badge className="bg-green-100 text-green-800 hover:bg-green-100">switched on</Badge>
                ) : (
                  <Badge variant="secondary">switched off</Badge>
                )}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[10rem_1fr]">
                <dt className="text-muted-foreground">Repo</dt>
                <dd className="font-mono break-all">
                  {a.repo} (base {a.base_branch}, never touched)
                </dd>
                <dt className="text-muted-foreground">Limits</dt>
                <dd>
                  {a.max_per_round} a round · {a.max_per_night} a night · {a.fix_minutes} min a bug ·{' '}
                  {a.night_start_ist}:00 to {a.night_end_ist}:00 India time
                </dd>
                <dt className="text-muted-foreground">Desk last seen</dt>
                <dd>{when(a.last_seen_at, now)}</dd>
                <dt className="text-muted-foreground">Last round</dt>
                <dd>{when(a.last_round_at, now)}</dd>
                <dt className="text-muted-foreground">Tonight</dt>
                <dd>
                  {tonight.length} picked up · {doneTonight} done ({prsTonight} draft PR
                  {prsTonight === 1 ? '' : 's'}) · {errorsTonight} error{errorsTonight === 1 ? '' : 's'} or
                  timed out
                </dd>
                <dt className="text-muted-foreground">Last desk error</dt>
                <dd>{a.last_error ? `${a.last_error} (${ago(a.last_error_at, now)})` : 'none'}</dd>
              </dl>

              {mine.length === 0 ? (
                <p className="text-muted-foreground text-xs">No bugs picked up yet.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="text-muted-foreground text-left">
                      <tr>
                        <th className="py-1 pr-3 font-normal">Bug</th>
                        <th className="py-1 pr-3 font-normal">Where it is</th>
                        <th className="py-1 pr-3 font-normal">Still real?</th>
                        <th className="py-1 pr-3 font-normal">Draft PR</th>
                        <th className="py-1 pr-3 font-normal">Tests</th>
                        <th className="py-1 font-normal">Picked up</th>
                      </tr>
                    </thead>
                    <tbody>
                      {mine.map((t) => (
                        <tr key={t.id} className="border-t">
                          <td className="py-1 pr-3">
                            <Link href={`/org/${slug}/bugs/${t.bug_id}`} className="underline">
                              {t.bug_reports?.display_id ?? t.bug_id.slice(0, 8)}
                            </Link>
                          </td>
                          <td className="py-1 pr-3">
                            <Badge variant={BAD.has(t.status) ? 'destructive' : 'outline'}>
                              {LABEL[t.status] ?? t.status}
                            </Badge>
                          </td>
                          <td className="py-1 pr-3">
                            {t.still_real === null ? '—' : t.still_real ? 'yes' : 'no'}
                          </td>
                          <td className="py-1 pr-3">
                            {t.pr_url ? (
                              <a href={t.pr_url} className="underline" target="_blank" rel="noreferrer">
                                #{t.pr_url.split('/').pop()}
                              </a>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="py-1 pr-3" title={t.tests_note ?? undefined}>
                            {t.tests ?? '—'}
                          </td>
                          <td className="py-1">{ago(t.picked_at, now)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>
        );
      })}

      {!notReady && apps.length === 0 && (
        <p className="text-muted-foreground text-sm">No app is on the bug fixer list.</p>
      )}
    </div>
  );
}
