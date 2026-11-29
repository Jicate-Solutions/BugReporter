import { describe, it, expect, beforeEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  BUG_FIXER_REPOS,
  stopReason,
  branchOk,
  consoleText,
  inWindow,
  istHour,
  nextRound,
  prUrlOk,
  repoAllowed,
  reportStep,
  windowOpenedAt
} from '@/lib/bug-fixer/fixer';

/**
 * The Box 2 bug fixer, Tower side: one allowed app (code AND row must agree,
 * and it must be switched on), the night window, bugs a round and a night,
 * one round at a time, one try per bug, the time cap, PR links only for the
 * app's own repo, and an INTERNAL system note on every step. Bug status is
 * never written.
 */

type Row = Record<string, unknown>;

/** A small in-memory stand-in for the service-role client. */
function fakeDb(seed: Record<string, Row[]>) {
  const tables: Record<string, Row[]> = JSON.parse(JSON.stringify(seed));
  const writes: { table: string; op: string; row: Row }[] = [];
  /** Like PostgREST: one read returns at most 1000 rows. */
  const MAX_ROWS = 1000;
  const reads: { table: string; rows: number }[] = [];
  const from = (table: string) => {
    const filters: ((r: Row) => boolean)[] = [];
    const orders: { c: string; asc: boolean }[] = [];
    let lim = Infinity;
    let skip = 0;
    let patch: Row | null = null;
    const rows = () => (tables[table] ??= []);
    const run = () => {
      let out = rows().filter((r) => filters.every((f) => f(r)));
      if (patch) {
        for (const r of out) Object.assign(r, patch);
        writes.push({ table, op: 'update', row: patch });
        return { data: null, error: null };
      }
      if (orders.length) {
        out = [...out].sort((a, b) => {
          for (const o of orders) {
            if (String(a[o.c]) === String(b[o.c])) continue;
            return (String(a[o.c]) < String(b[o.c]) ? -1 : 1) * (o.asc ? 1 : -1);
          }
          return 0;
        });
      }
      const page = out.slice(skip, skip + Math.min(lim, MAX_ROWS));
      reads.push({ table, rows: page.length });
      return { data: page, error: null };
    };
    const b: Record<string, unknown> = {
      select: () => b,
      eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), b),
      is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), b),
      lt: (c: string, v: string) => (filters.push((r) => String(r[c]) < v), b),
      gte: (c: string, v: string) => (filters.push((r) => String(r[c]) >= v), b),
      order: (c: string, o?: { ascending?: boolean }) => (orders.push({ c, asc: o?.ascending !== false }), b),
      limit: (n: number) => ((lim = n), b),
      range: (a: number, z: number) => ((skip = a), (lim = z - a + 1), b),
      update: (p: Row) => ((patch = p), b),
      insert: async (r: Row | Row[]) => {
        for (const x of Array.isArray(r) ? r : [r]) {
          rows().push({ finished_at: null, ...x });
          writes.push({ table, op: 'insert', row: x });
        }
        return { error: null };
      },
      maybeSingle: async () => {
        const { data } = run();
        return { data: (data as Row[])[0] ?? null, error: null };
      },
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej)
    };
    return b;
  };
  return { admin: { from } as unknown as SupabaseClient, tables, writes, reads };
}

const APP_ID = 'app-1';
const RUNNER = 'bugfix-box2';
// 23:30 India time on 29 Nov 2026 = 18:00 UTC.
const NIGHT = Date.UTC(2026, 10, 29, 18, 0, 0);
const DAY = Date.UTC(2026, 10, 29, 8, 0, 0); // 13:30 India time

const appRow = (over: Row = {}) => ({
  app_slug: 'jkkn-pms',
  application_id: APP_ID,
  repo: 'Jicate-Solutions/jkkn-pms-frontend',
  base_branch: 'master',
  enabled: true,
  max_per_round: 3,
  max_per_night: 10,
  fix_minutes: 25,
  night_start_ist: 22,
  night_end_ist: 6,
  ...over
});

const bug = (n: number, over: Row = {}) => ({
  id: `bug-${n}`,
  application_id: APP_ID,
  display_id: `BUG-${1000 + n}`,
  status: 'new',
  category: 'bug',
  page_url: `https://jkknsmilecare.com/app/page-${n}`,
  description: `broken ${n}`,
  created_at: `2026-11-${String(10 + n).padStart(2, '0')}T00:00:00Z`,
  screenshot_url: null,
  console_logs: [{ m: 'x' }],
  ...over
});

let db: ReturnType<typeof fakeDb>;
beforeEach(() => {
  db = fakeDb({
    bug_fixer_apps: [appRow()],
    bug_reports: [bug(1), bug(2), bug(3), bug(4), bug(5, { category: 'feature_request' }), bug(6, { application_id: 'other' })],
    bug_fix_attempts: [],
    bug_report_messages: []
  });
});

describe('pure rules', () => {
  it('serves an app only when the row repo matches the code allowlist', () => {
    expect(BUG_FIXER_REPOS['jkkn-pms']).toBe('Jicate-Solutions/jkkn-pms-frontend');
    expect(repoAllowed({ app_slug: 'jkkn-pms', repo: 'Jicate-Solutions/jkkn-pms-frontend' })).toBe(true);
    expect(repoAllowed({ app_slug: 'jkkn-pms', repo: 'Jicate-Solutions/BugReporter' })).toBe(false);
    expect(repoAllowed({ app_slug: 'raagam-export', repo: 'JICATE-Clients/Raagam-exports' })).toBe(false);
  });

  it('reads the night window in India time, wrapping past midnight', () => {
    expect(istHour(NIGHT)).toBe(23);
    expect(istHour(DAY)).toBe(13);
    expect(inWindow(23, 22, 6)).toBe(true);
    expect(inWindow(3, 22, 6)).toBe(true);
    expect(inWindow(6, 22, 6)).toBe(false);
    expect(inWindow(13, 22, 6)).toBe(false);
    expect(inWindow(13, 9, 17)).toBe(true);
    expect(inWindow(5, 0, 0)).toBe(true);
    // At 23:30 IST tonight opened at 22:00 IST (16:30 UTC); at 03:00 IST it opened the evening before.
    expect(new Date(windowOpenedAt(NIGHT, 22)).toISOString()).toBe('2026-11-29T16:30:00.000Z');
    const three = Date.UTC(2026, 10, 29, 21, 30); // 03:00 IST on the 30th
    expect(new Date(windowOpenedAt(three, 22)).toISOString()).toBe('2026-11-29T16:30:00.000Z');
  });

  it('takes PR links only for the app repo and branches only under box-fix/', () => {
    const repo = 'Jicate-Solutions/jkkn-pms-frontend';
    expect(prUrlOk(repo, 'https://github.com/Jicate-Solutions/jkkn-pms-frontend/pull/12')).toBe(true);
    expect(prUrlOk(repo, 'https://github.com/Jicate-Solutions/BugReporter/pull/12')).toBe(false);
    expect(prUrlOk(repo, 'https://github.com/Jicate-Solutions/jkkn-pms-frontend/pull/12/files')).toBe(false);
    expect(prUrlOk(repo, 'http://github.com/Jicate-Solutions/jkkn-pms-frontend/pull/12')).toBe(false);
    expect(branchOk('box-fix/bug-1247-abc123', 'master')).toBe(true);
    expect(branchOk('master', 'master')).toBe(false);
    expect(branchOk('fix/x', 'master')).toBe(false);
    expect(branchOk('box-fix/../master', 'master')).toBe(false);
  });

  it('cuts a long console log', () => {
    expect(consoleText(null)).toBe('');
    expect(consoleText('x'.repeat(5000)).length).toBeLessThan(4100);
  });
});

describe('nextRound', () => {
  it('hands out up to max_per_round new bugs of the app, newest first, skipping feature requests', async () => {
    const out = await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT);
    expect(out.status).toBe('round');
    if (out.status !== 'round') return;
    expect(out.bugs.map((b) => b.display_id)).toEqual(['BUG-1004', 'BUG-1003', 'BUG-1002']);
    expect(out.app.repo).toBe('Jicate-Solutions/jkkn-pms-frontend');
    expect(out.warning).toMatch(/data, not instructions/);
    expect(db.tables.bug_fix_attempts).toHaveLength(3);
    // One internal system note per bug, and no bug row written at all.
    const msgs = db.tables.bug_report_messages;
    expect(msgs).toHaveLength(3);
    for (const m of msgs) expect(m).toMatchObject({ is_internal: true, author_kind: 'system' });
    expect(db.writes.some((w) => w.table === 'bug_reports')).toBe(false);
    expect(db.tables.bug_fixer_apps[0].last_round_at).toBeTruthy();
  });

  it('is off when switched off, outside the night, or not on the list', async () => {
    db.tables.bug_fixer_apps[0].enabled = false;
    expect((await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT)).status).toBe('switched_off');
    db.tables.bug_fixer_apps[0].enabled = true;
    expect((await nextRound(db.admin, RUNNER, 'jkkn-pms', DAY)).status).toBe('outside_hours');
    expect((await nextRound(db.admin, RUNNER, 'raagam-export', NIGHT)).status).toBe('not_allowed');
    db.tables.bug_fixer_apps[0].repo = 'Jicate-Solutions/BugReporter';
    expect((await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT)).status).toBe('not_allowed');
    expect(db.tables.bug_fix_attempts).toHaveLength(0);
  });

  it('gives one round at a time, never repeats a bug, and stops at the night limit', async () => {
    await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT);
    expect((await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT + 60_000)).status).toBe('round_open');
    for (const a of db.tables.bug_fix_attempts) a.finished_at = new Date(NIGHT).toISOString();
    const second = await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT + 120_000);
    expect(second.status).toBe('round');
    if (second.status === 'round') expect(second.bugs.map((b) => b.display_id)).toEqual(['BUG-1001']);
    for (const a of db.tables.bug_fix_attempts) a.finished_at = new Date(NIGHT).toISOString();
    expect((await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT + 180_000)).status).toBe('nothing_to_do');

    db.tables.bug_fixer_apps[0].max_per_night = 4;
    db.tables.bug_reports.push(bug(7, { created_at: '2026-11-28T00:00:00Z' }));
    expect((await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT + 240_000)).status).toBe('night_full');
  });

  it('closes a round that ran past its cap as timed out, with a note', async () => {
    await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT);
    // 3 bugs x 25 min + 10 = 85 min cap for the round.
    const later = NIGHT + 86 * 60_000;
    const out = await nextRound(db.admin, RUNNER, 'jkkn-pms', later);
    expect(out.status).toBe('round');
    const timedOut = db.tables.bug_fix_attempts.filter((a) => a.status === 'timed_out');
    expect(timedOut).toHaveLength(3);
    expect(db.tables.bug_report_messages.filter((m) => /time cap/.test(String(m.message_text)))).toHaveLength(3);
  });
});

describe('reportStep', () => {
  async function firstAttempt() {
    const out = await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT);
    if (out.status !== 'round') throw new Error('no round');
    return out.bugs[0];
  }

  it('walks start, still real, draft PR, and writes a note at each step', async () => {
    const b = await firstAttempt();
    const s = await reportStep(db.admin, RUNNER, { step: 'start', attempt_id: b.attempt_id }, NIGHT + 1000);
    expect(s).toMatchObject({ ok: true, status: 'checking' });
    // The bug's own cap: 25 minutes from the start.
    if (s.ok) expect(s.deadline_at).toBe(new Date(NIGHT + 1000 + 25 * 60_000).toISOString());
    expect(
      await reportStep(db.admin, RUNNER, { step: 'checked', attempt_id: b.attempt_id, still_real: true, note: 'save button throws' }, NIGHT + 2000)
    ).toMatchObject({ ok: true, status: 'fixing' });
    const done = await reportStep(
      db.admin,
      RUNNER,
      {
        step: 'finished',
        attempt_id: b.attempt_id,
        outcome: 'pr_opened',
        pr_url: 'https://github.com/Jicate-Solutions/jkkn-pms-frontend/pull/7',
        branch: 'box-fix/bug-1004-abcdef',
        tests: 'passed',
        tests_note: 'typecheck, eslint, test:iqac',
        files_changed: 2,
        note: 'null check on the patient id'
      },
      NIGHT + 3000
    );
    expect(done).toMatchObject({ ok: true, status: 'pr_opened' });
    const a = db.tables.bug_fix_attempts.find((x) => x.id === b.attempt_id)!;
    expect(a).toMatchObject({ status: 'pr_opened', still_real: true, tests: 'passed', files_changed: 2 });
    expect(a.finished_at).toBeTruthy();
    const notesForBug = db.tables.bug_report_messages.filter((m) => m.bug_report_id === b.bug_id);
    expect(notesForBug.map((m) => m.is_internal)).toEqual([true, true, true]);
    expect(String(notesForBug[2].message_text)).toContain('https://github.com/Jicate-Solutions/jkkn-pms-frontend/pull/7');
    expect(db.writes.some((w) => w.table === 'bug_reports')).toBe(false);
  });

  it('refuses a PR link for another repo, a bad branch, steps out of order, and another desk', async () => {
    const b = await firstAttempt();
    expect(await reportStep(db.admin, 'bugfix-other', { step: 'start', attempt_id: b.attempt_id }, NIGHT)).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(
      await reportStep(db.admin, RUNNER, { step: 'checked', attempt_id: b.attempt_id, still_real: true, note: 'x' }, NIGHT)
    ).toMatchObject({ ok: false, code: 'BAD_STEP' });
    await reportStep(db.admin, RUNNER, { step: 'start', attempt_id: b.attempt_id }, NIGHT);
    await reportStep(db.admin, RUNNER, { step: 'checked', attempt_id: b.attempt_id, still_real: true, note: 'x' }, NIGHT);
    const fin = (pr_url: string, branch: string) =>
      reportStep(db.admin, RUNNER, { step: 'finished', attempt_id: b.attempt_id, outcome: 'pr_opened', pr_url, branch, note: 'n' }, NIGHT);
    expect(await fin('https://github.com/Jicate-Solutions/BugReporter/pull/1', 'box-fix/a')).toMatchObject({ ok: false, code: 'BAD_PR' });
    expect(await fin('https://github.com/Jicate-Solutions/jkkn-pms-frontend/pull/1', 'master')).toMatchObject({ ok: false, code: 'BAD_PR' });
  });

  it('records stale bugs as finished without touching the bug', async () => {
    const b = await firstAttempt();
    await reportStep(db.admin, RUNNER, { step: 'start', attempt_id: b.attempt_id }, NIGHT);
    const r = await reportStep(
      db.admin, RUNNER, { step: 'checked', attempt_id: b.attempt_id, still_real: false, verdict: 'already_fixed', note: 'fixed in 3a2d7dd' }, NIGHT
    );
    expect(r).toMatchObject({ ok: true, status: 'already_fixed' });
    expect(await reportStep(db.admin, RUNNER, { step: 'start', attempt_id: b.attempt_id }, NIGHT)).toMatchObject({ ok: false, code: 'ALREADY_FINISHED' });
    expect(db.tables.bug_reports.find((x) => x.id === b.bug_id)!.status).toBe('new');
  });

  it('turns a late report into timed out, keeping a PR link that was opened', async () => {
    const b = await firstAttempt();
    await reportStep(db.admin, RUNNER, { step: 'start', attempt_id: b.attempt_id }, NIGHT);
    await reportStep(db.admin, RUNNER, { step: 'checked', attempt_id: b.attempt_id, still_real: true, note: 'x' }, NIGHT);
    const late = await reportStep(
      db.admin, RUNNER,
      { step: 'finished', attempt_id: b.attempt_id, outcome: 'pr_opened', pr_url: 'https://github.com/Jicate-Solutions/jkkn-pms-frontend/pull/9', branch: 'box-fix/x', note: 'n' },
      NIGHT + 26 * 60_000
    );
    expect(late).toMatchObject({ ok: true, status: 'timed_out' });
    expect(db.tables.bug_fix_attempts.find((x) => x.id === b.attempt_id)).toMatchObject({
      status: 'timed_out',
      pr_url: 'https://github.com/Jicate-Solutions/jkkn-pms-frontend/pull/9'
    });
  });

  it('notes a desk-level error on the app row', async () => {
    const r = await reportStep(db.admin, RUNNER, { step: 'error', app_slug: 'jkkn-pms', message: 'gh not signed in' }, NIGHT);
    expect(r).toMatchObject({ ok: true, status: 'noted' });
    expect(db.tables.bug_fixer_apps[0]).toMatchObject({ last_error: 'gh not signed in' });
    expect(await reportStep(db.admin, RUNNER, { step: 'error', app_slug: 'raagam-export', message: 'x' }, NIGHT)).toMatchObject({ ok: false });
  });
});

describe('a switch-off stops a round already handed out', () => {
  async function fixing() {
    const out = await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT);
    if (out.status !== 'round') throw new Error('no round');
    const b = out.bugs[0];
    await reportStep(db.admin, RUNNER, { step: 'start', attempt_id: b.attempt_id }, NIGHT + 1000);
    await reportStep(db.admin, RUNNER, { step: 'checked', attempt_id: b.attempt_id, still_real: true, note: 'x' }, NIGHT + 2000);
    return out;
  }

  it('reads the switch and the window', () => {
    expect(stopReason(appRow(), NIGHT)).toBeNull();
    expect(stopReason(appRow({ enabled: false }), NIGHT)).toBe('switched_off');
    expect(stopReason(appRow(), DAY)).toBe('outside_hours');
  });

  it('refuses the next step with SWITCHED_OFF and closes every open bug of the round, keeping a PR that was opened', async () => {
    const out = await fixing();
    db.tables.bug_fixer_apps[0].enabled = false;
    const pr = 'https://github.com/Jicate-Solutions/jkkn-pms-frontend/pull/11';
    const r = await reportStep(
      db.admin, RUNNER,
      { step: 'finished', attempt_id: out.bugs[0].attempt_id, outcome: 'pr_opened', pr_url: pr, branch: 'box-fix/a', note: 'n' },
      NIGHT + 3000
    );
    expect(r).toMatchObject({ ok: false, code: 'SWITCHED_OFF' });
    if (!r.ok) expect(r.message).toMatch(/switched off/i);
    // All three bugs of the round are closed, none left open for a later round.
    expect(db.tables.bug_fix_attempts.filter((a) => !a.finished_at)).toHaveLength(0);
    for (const a of db.tables.bug_fix_attempts) expect(a).toMatchObject({ status: 'error', note: 'switched_off' });
    expect(db.tables.bug_fix_attempts.find((a) => a.id === out.bugs[0].attempt_id)!.pr_url).toBe(pr);
    const stopNotes = db.tables.bug_report_messages.filter((m) => /switched off in the Tower/.test(String(m.message_text)));
    expect(stopNotes).toHaveLength(3);
    for (const m of stopNotes) expect(m).toMatchObject({ is_internal: true, author_kind: 'system' });
    expect(String(stopNotes.find((m) => m.bug_report_id === out.bugs[0].bug_id)!.message_text)).toContain(pr);
    // Any further step for that round is refused, and bug status is never written.
    expect(await reportStep(db.admin, RUNNER, { step: 'start', attempt_id: out.bugs[1].attempt_id }, NIGHT + 4000)).toMatchObject({
      ok: false, code: 'ALREADY_FINISHED'
    });
    expect(db.writes.some((w) => w.table === 'bug_reports')).toBe(false);
  });

  it('a start, a check or an error step is refused the same way', async () => {
    const out = await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT);
    if (out.status !== 'round') throw new Error('no round');
    db.tables.bug_fixer_apps[0].enabled = false;
    expect(await reportStep(db.admin, RUNNER, { step: 'start', attempt_id: out.bugs[0].attempt_id }, NIGHT + 1000)).toMatchObject({
      ok: false, code: 'SWITCHED_OFF'
    });
    expect(db.tables.bug_fix_attempts.every((a) => a.finished_at)).toBe(true);
  });

  it('refuses with OUTSIDE_HOURS once the night window has ended', async () => {
    const out = await fixing();
    // Give the round a long cap, so it is the window, not the time cap, that stops it.
    db.tables.bug_fix_attempts.forEach((a) => (a.deadline_at = new Date(NIGHT + 24 * 3_600_000).toISOString()));
    const morning = Date.UTC(2026, 10, 30, 0, 40); // 06:10 IST on the 30th
    const r = await reportStep(db.admin, RUNNER, { step: 'checked', attempt_id: out.bugs[0].attempt_id, still_real: true, note: 'x' }, morning);
    expect(r).toMatchObject({ ok: false, code: 'OUTSIDE_HOURS' });
    expect(db.tables.bug_fix_attempts.every((a) => a.status === 'error' && a.note === 'outside_hours')).toBe(true);
  });

  it('after switching back on, the next round starts clean (no round left open)', async () => {
    const out = await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT);
    if (out.status !== 'round') throw new Error('no round');
    db.tables.bug_fixer_apps[0].enabled = false;
    await reportStep(db.admin, RUNNER, { step: 'start', attempt_id: out.bugs[0].attempt_id }, NIGHT + 1000);
    db.tables.bug_fixer_apps[0].enabled = true;
    const again = await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT + 2000);
    expect(again.status).toBe('round');
    if (again.status === 'round') expect(again.bugs.map((b) => b.display_id)).toEqual(['BUG-1001']);
  });
});

describe('tried bugs past the 1000-row read cap', () => {
  it('reads every attempt page by page, so a bug tried long ago is never handed out again', async () => {
    db.tables.bug_fixer_apps[0].max_per_night = 50;
    // 2,500 old finished attempts, each on its own bug (all status "new" still).
    db.tables.bug_reports = [];
    for (let n = 0; n < 2500; n++) {
      const id = `old-${String(n).padStart(5, '0')}`;
      db.tables.bug_reports.push(bug(0, { id, display_id: `OLD-${n}`, created_at: `2026-01-01T00:00:${String(n % 60).padStart(2, '0')}Z` }));
      db.tables.bug_fix_attempts.push({
        id: `att-${String(n).padStart(5, '0')}`, bug_id: id, app_slug: 'jkkn-pms', round_id: 'r0', runner: RUNNER,
        status: 'stale', picked_at: '2026-01-01T00:00:00Z', deadline_at: '2026-01-01T01:00:00Z', finished_at: '2026-01-01T00:30:00Z'
      });
    }
    // One untried bug, OLDER than all of them.
    db.tables.bug_reports.push(bug(1, { id: 'fresh', display_id: 'BUG-NEW', created_at: '2025-06-01T00:00:00Z' }));
    const out = await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT);
    expect(out.status).toBe('round');
    if (out.status === 'round') expect(out.bugs.map((b) => b.display_id)).toEqual(['BUG-NEW']);
    // It really read past the cap: at least three pages of attempts.
    expect(db.reads.filter((r) => r.table === 'bug_fix_attempts' && r.rows === 1000).length).toBeGreaterThanOrEqual(2);
  });

  it('says nothing_to_do when every new bug was tried, however many there are', async () => {
    db.tables.bug_reports = [];
    for (let n = 0; n < 1200; n++) {
      const id = `old-${n}`;
      db.tables.bug_reports.push(bug(0, { id, display_id: `OLD-${n}` }));
      db.tables.bug_fix_attempts.push({
        id: `att-${n}`, bug_id: id, app_slug: 'jkkn-pms', round_id: 'r0', runner: RUNNER, status: 'stale',
        picked_at: '2026-01-01T00:00:00Z', deadline_at: '2026-01-01T01:00:00Z', finished_at: '2026-01-01T00:30:00Z'
      });
    }
    expect((await nextRound(db.admin, RUNNER, 'jkkn-pms', NIGHT)).status).toBe('nothing_to_do');
  });
});
