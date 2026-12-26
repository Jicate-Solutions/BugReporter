import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The whole AI Routines page, rendered against a stand-in database: who may
 * see the "who is using it" lines and cause their reads, what each failed read
 * looks like on the page, and how many reads one opening costs.
 */

type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({ tables: {} as Record<string, Row[]>, fail: new Set<string>(), asked: [] as string[] }));

function client() {
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    rpc: async () => ({ data: null, error: null }),
    from(table: string) {
      db.asked.push(table);
      const filters: ((r: Row) => boolean)[] = [];
      const orders: [string, number][] = [];
      let max = 1000;
      const run = () => {
        if (db.fail.has(table)) return { data: null, error: { code: '57014', message: 'down' }, count: null };
        const hits = (db.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
        hits.sort((x, y) => {
          for (const [c, up] of orders) {
            const [a, b] = [String(x[c] ?? ''), String(y[c] ?? '')];
            if (a !== b) return up * (a < b ? -1 : 1);
          }
          return 0;
        });
        return { data: hits.slice(0, max), error: null, count: hits.length };
      };
      const one = async () => {
        const r = run();
        return { ...r, data: r.data?.[0] ?? null };
      };
      const b = {
        select: () => b,
        // "payload->>label" is how a check names its account.
        eq: (c: string, v: unknown) => (filters.push((r) => r[c.replace(/^payload->>/, '')] === v), b),
        neq: (c: string, v: unknown) => (filters.push((r) => r[c] != null && r[c] !== v), b),
        in: (c: string, v: unknown[]) => (filters.push((r) => v.includes(r[c])), b),
        is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), b),
        gte: (c: string, v: string) => (filters.push((r) => String(r[c]) >= v), b),
        order: (c: string, o?: { ascending?: boolean }) => (orders.push([c, o?.ascending === false ? -1 : 1]), b),
        limit: (n: number) => ((max = n), b),
        single: one,
        maybeSingle: one,
        then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, no)
      };
      return b;
    }
  };
}
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: client }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => client() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }) }));
vi.mock('@/app/(dashboard)/org/[slug]/ai/safety/_components/safety-alert-banner', () => ({ SafetyAlertBanner: () => null }));

import { renderToStaticMarkup } from 'react-dom/server';
import AiRoutinesPage from '@/app/(dashboard)/org/[slug]/ai/routines/page';
import { COVERAGE_NOTES, COVERAGE_TITLE, forgetAccountUsers } from '@/lib/ai-engine/account-users';

const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const B2 = 'DESKTOP-1LB1FCS';
const account = (label: string, priority: number): Row => ({
  label,
  priority,
  five_hour_util: 0.1,
  seven_day_util: 0.4,
  five_hour_resets_at: ago(-60 * MIN),
  seven_day_resets_at: ago(-3000 * MIN),
  reported_by: 'macusage-mac',
  updated_at: ago(12 * MIN)
});
const check = (label: string): Row => ({
  id: `check-${label}`,
  app_slug: 'control-tower',
  job_type: 'system.account_probe',
  label,
  status: 'done',
  error: null,
  requested_at: ago(20 * MIN),
  claimed_at: ago(20 * MIN),
  completed_at: ago(19 * MIN)
});
const box = (host: string, over: Row = {}): Row => ({
  host,
  account: 'aiece',
  chosen_label: 'aiece',
  applied_label: 'aiece',
  applied_at: ago(300 * MIN),
  agent_seen_at: ago(20_000),
  ...over
});

beforeEach(() => {
  forgetAccountUsers();
  db.fail.clear();
  db.asked = [];
  db.tables = {
    organizations: [{ id: 'o1', name: 'JICATE', slug: 'j' }],
    super_admins: [{ user_id: 'u1' }],
    ai_accounts: [{ ...account('default', 9), reported_by: null }, account('aiece', 1), account('aimech', 2)],
    ai_account_secrets: ['aiece', 'aimech'].map((label) => ({ label, added_at: ago(9 * 24 * 60 * MIN) })),
    ai_jobs: ['aiece', 'aimech'].map(check),
    ai_boxes: [box('Biometric'), box(B2)],
    ai_runners: ['jicate-1', 'jicate-2'].map((name) => ({ name, host: B2, account: 'auto', last_seen_at: ago(5_000), last_job_at: ago(MIN), accounts_available: [] })),
    ai_account_key_fetches: [{ id: 1, runner: 'maxlane-box1', label: 'aimech', host: 'Biometric', job_id: null, granted: true, reason: 'lane: ok', fetched_at: ago(MIN) }],
    ai_usage: [{ account: 'aiece', app_slug: 'sample-app', job_type: 'reel.read', is_test: false, invoked_at: ago(MIN) }],
    ai_mac_signin: [{ runner: 'macusage-mac', label: 'aimech', seen_at: ago(5 * MIN) }]
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

async function open() {
  db.asked = [];
  const html = renderToStaticMarkup(await AiRoutinesPage({ params: Promise.resolve({ slug: 'j' }) }));
  return html.replace(/&quot;/g, '"').replace(/&#x27;/g, "'");
}
/** The text of the page, one line per element. */
const lines = (html: string) => html.split(/<[^>]+>/).map((s) => s.trim()).filter(Boolean);
/** The lines said once for the whole card: between the first note and the folded notes. */
const cardLines = (html: string) => {
  const all = lines(html);
  return all.slice(all.findIndex((l) => l.includes('cannot be seen from here')) + 1, all.indexOf(COVERAGE_TITLE));
};
/** The lines under one account. */
const rowOf = (html: string, label: string) => {
  const all = lines(html);
  const from = all.findIndex((l, i) => l === label && i > all.indexOf('Claude accounts'));
  const to = all.findIndex((l, i) => i > from && /^(Key works|No key saved|Key rejected:|Blocked:|No recent check|Check failed:|Could not read the last|Full until|Still checking)/.test(l));
  return all.slice(from + 1, to).filter((l) => !['priority', 'remove key', 'Full', 'In use', 'Key rejected', 'Blocked'].includes(l));
};
const NEW_TABLES = ['ai_mac_signin', 'ai_usage'];

describe('the accounts card on the AI Routines page', () => {
  it('shows a platform admin who is on each account, and marks an account only the Mac is on as in use', async () => {
    const html = await open();
    expect(rowOf(html, 'aiece')[0]).toBe('2 computers now: Box 1 (no JICATE workers), Box 2 (2 JICATE workers).');
    expect(rowOf(html, 'aimech')[0]).toMatch(/^1 computer now: the Mac \(push of .*\)\.$/);
    expect(html).toContain('a computer that says it is Box 1 (last ');
    expect(html).toContain('sample-app · reel.read (1 run)');
    expect(html).toContain('cannot be seen from here');
    expect(lines(html).filter((l) => l === 'In use')).toHaveLength(2);
  });

  it('anyone else gets none of it, and causes none of its reads', async () => {
    db.tables.super_admins = [];
    const html = await open();
    for (const secret of ['Claude accounts', 'aimech', 'reel.read', 'took its key', 'computer now', 'The Mac']) {
      expect(html, secret).not.toContain(secret);
    }
    for (const table of NEW_TABLES) expect(db.asked).not.toContain(table);
    // the list of the latest handouts, which the page always read
    expect(db.asked.filter((t) => t === 'ai_account_key_fetches')).toHaveLength(1);
  });

  it('costs four reads whatever the number of accounts, and none when the page re-reads itself', async () => {
    for (let i = 0; i < 7; i++) {
      db.tables.ai_accounts.push(account(`more${i}`, 10 + i));
      db.tables.ai_account_secrets.push({ label: `more${i}`, added_at: ago(9 * 24 * 60 * MIN) });
      db.tables.ai_jobs.push(check(`more${i}`));
    }
    const key = (asked: string[]) => asked.filter((t) => t === 'ai_account_key_fetches').length;
    await open();
    const first = [...db.asked];
    expect(NEW_TABLES.map((t) => first.filter((x) => x === t).length)).toEqual([1, 1]);
    expect(key(first)).toBe(2); // one of them is the list of the latest handouts
    await open();
    expect(NEW_TABLES.map((t) => db.asked.filter((x) => x === t).length)).toEqual([0, 0]);
    expect(key(db.asked)).toBe(1);
    expect(first.length - db.asked.length).toBe(4); // the fourth: which jobs were key checks
  });

  it('boxes that could not be read: said, with no box line and no "none"', async () => {
    db.fail.add('ai_boxes');
    const html = await open();
    expect(cardLines(html)).toContain('Could not read the boxes just now.');
    expect(rowOf(html, 'aiece')[0]).toBe('Boxes and JICATE workers: not known just now.');
    expect(html).toContain('Could not read the boxes just now. Open this page again in a minute.');
    expect(html).not.toMatch(/is set to it|not in use|box helper is not installed/i);
  });

  it('workers that could not be read: said, and no box is called free of them', async () => {
    db.fail.add('ai_runners');
    const html = await open();
    expect(cardLines(html)).toContain('Could not read the JICATE workers just now.');
    expect(rowOf(html, 'aiece')[0]).toBe('2 computers now: Box 1, Box 2.');
    expect(html).not.toContain('no JICATE workers)');
  });

  it('workers that could not be read: no box row calls the box free of them either', async () => {
    db.fail.add('ai_runners');
    const html = await open();
    expect(html).not.toContain('no JICATE workers on it');
    expect(html.split('could not read its JICATE workers')).toHaveLength(3); // both boxes
    db.fail.clear();
    expect(await open()).toContain('no JICATE workers on it'); // Box 1, when they were read
  });

  it('workers busy in a job for over 2 minutes: said once, never "not running"', async () => {
    db.tables.ai_mac_signin = [];
    for (const r of db.tables.ai_runners) r.last_seen_at = ago(6 * MIN);
    const html = await open();
    expect(cardLines(html)).toContain('Not known now: 2 JICATE workers on Box 2 (not heard from for 6 min, may be in a job).');
    expect(rowOf(html, 'aiece')[0]).toBe('2 computers now: Box 1 (no JICATE workers), Box 2 (2 JICATE workers, not heard from for 6 min).');
    expect(html.split('not heard from for')).toHaveLength(3); // the card's line and that row, no other
    expect(html).not.toMatch(/worker running|seen on it now/);
    // one of the two asks for a job again
    db.tables.ai_runners[0].last_seen_at = ago(5_000);
    expect(rowOf(await open(), 'aiece')[0]).toContain('Box 2 (1 of its 2 JICATE workers)');
  });

  it('a box in the middle of a switch: not known for both accounts, and neither is marked as in use', async () => {
    db.tables.ai_mac_signin = [];
    db.tables.ai_boxes = [box(B2, { account: 'aimech', chosen_label: 'aimech' })];
    const html = await open();
    const text = 'Not known now: Box 2 (on aiece at its last report, switching to aimech; its JICATE workers change at their next job).';
    expect([rowOf(html, 'aiece')[0], rowOf(html, 'aimech')[0]]).toEqual([text, text]);
    expect(cardLines(html).join()).not.toContain('switching');
    expect(lines(html)).not.toContain('In use');
  });

  it('a normal evening: the busy account answers, the other eight are one short line each, the unknown is said once', async () => {
    for (let i = 0; i < 7; i++) {
      db.tables.ai_accounts.push(account(`more${i}`, 10 + i));
      db.tables.ai_account_secrets.push({ label: `more${i}`, added_at: ago(9 * 24 * 60 * MIN) });
      db.tables.ai_jobs.push(check(`more${i}`));
      // an automatic check took the key of every account
      db.tables.ai_account_key_fetches.push({ label: `more${i}`, host: B2, job_id: `check-more${i}`, granted: true, fetched_at: ago(19 * MIN) });
    }
    db.tables.ai_account_key_fetches = db.tables.ai_account_key_fetches.filter((f) => f.label !== 'aimech');
    db.tables.ai_mac_signin[0].label = 'aiece';
    db.tables.ai_runners = [1, 2, 3, 4].map((n) => ({
      name: `jicate-${n}`, host: B2, account: 'auto', last_seen_at: ago(n > 2 ? 4 * MIN : 5_000), last_job_at: ago(MIN), accounts_available: []
    }));
    const html = await open();
    expect(rowOf(html, 'aiece')[0]).toMatch(
      /^3 computers now: Box 1 \(no JICATE workers\), Box 2 \(2 of its 4 JICATE workers\), the Mac \(push of .*\)\.$/
    );
    for (const label of ['aimech', ...Array.from({ length: 7 }, (_, i) => `more${i}`)]) {
      expect(rowOf(html, label), label).toEqual([
        'No box or JICATE worker is set to it. In 24 hours: no key taken, no JICATE job (key checks and test runs aside).'
      ]);
    }
    expect(cardLines(html)).toEqual([
      expect.stringMatching(/^The Mac: on aiece at its push of .*; tabs already open may still be on another\.$/),
      'Not known now: 2 JICATE workers on Box 2 (not heard from for 4 min, may be in a job).'
    ]);
    expect(html.split('not heard from')).toHaveLength(2);
  });

  it('an account nothing is set to while a MyJKKN helper has just taken its key: nothing reads as "nobody"', async () => {
    db.tables.ai_mac_signin = [];
    const html = await open();
    expect(rowOf(html, 'aimech')).toEqual([
      'No box or JICATE worker is set to it.',
      expect.stringMatching(/^Last 24 hours: a computer that says it is Box 1 \(last .*\) took its key\.$/),
      'Used for, last 24 hours: no JICATE job (test runs not counted).'
    ]);
    expect(html).not.toMatch(/seen on it|not in use|no Mac|or Mac/i);
    for (const note of COVERAGE_NOTES) expect(html).toContain(note);
  });

  it('an account that is full, refused or without a key: the boxes that report being on it count, their workers are doubted', async () => {
    db.tables.ai_mac_signin = [];
    const text = (why: string) =>
      `2 computers now: Box 1 (no JICATE workers), Box 2 (2 JICATE workers). But ${why}, so the JICATE workers of Box 2 may be on another account.`;
    const aiece = db.tables.ai_accounts[1];
    aiece.seven_day_util = 1;
    let html = await open();
    expect(rowOf(html, 'aiece')[0]).toBe(text('it reads full'));
    expect(lines(html)).toContain('In use');
    aiece.seven_day_util = 0.4;
    Object.assign(db.tables.ai_jobs[0], { status: 'error', error: 'claude error: 401 invalid bearer token' });
    html = await open();
    expect(rowOf(html, 'aiece')[0]).toBe(text('its key is refused'));
    Object.assign(db.tables.ai_jobs[0], { status: 'done', error: null });
    db.tables.ai_account_secrets = db.tables.ai_account_secrets.filter((k) => k.label !== 'aiece');
    html = await open();
    expect(rowOf(html, 'aiece')[0]).toBe(text('it has no key saved in the Control Tower'));
    // the same account with no box helper on it: only its workers are set to it, and nothing counts
    db.tables.ai_boxes = [box(B2, { agent_seen_at: null })];
    html = await open();
    expect(rowOf(html, 'aiece')[0]).toMatch(/^Set to it: Box 2 .*so they may be on another account\.$/);
    expect(lines(html)).not.toContain('In use');
    db.tables.ai_boxes = [box('Biometric'), box(B2)];
    // keys that could not be read are not "no key"
    db.fail.add('ai_account_secrets');
    html = await open();
    expect(rowOf(html, 'aiece')[0]).toMatch(/^2 computers now/);
    expect(cardLines(html)).toContain('Could not read the saved keys just now.');
  });

  it('only a test run in 24 hours: "no JICATE job" says that test runs are not counted', async () => {
    db.tables.ai_usage[0].is_test = true;
    expect(rowOf(await open(), 'aiece')).toContain('Used for, last 24 hours: no JICATE job (test runs not counted).');
  });

  it('a key log longer than one read is said once, and the rows carry its time', async () => {
    const busy = Array.from({ length: 1200 }, (_, i) => ({ label: 'aiece', host: 'Biometric', job_id: null, granted: true, fetched_at: ago(i * 1000) }));
    db.tables.ai_account_key_fetches = busy;
    const html = await open();
    expect(html.split('could not count all 24 hours')).toHaveLength(2);
    expect(cardLines(html).join()).toContain('Keys taken: could not count all 24 hours, only since');
    expect(rowOf(html, 'aiece')[1]).toMatch(/^Since .*: a computer that says it is Box 1 .* took its key/);
  });

  it('a worker of no known computer does not mark the account as in use', async () => {
    db.tables.ai_mac_signin = [];
    db.tables.ai_boxes = [];
    db.tables.ai_runners = [{ name: 'jicate-9', host: null, account: 'aiece', last_seen_at: ago(5_000), last_job_at: null, accounts_available: [] }];
    const html = await open();
    expect(rowOf(html, 'aiece')[0]).toBe('Not known now: 1 JICATE worker on a computer that gave no name (jicate-9).');
    expect(lines(html)).not.toContain('In use');
  });

  it('accounts that could not be read: said, instead of "No accounts yet", and nothing is claimed about the Mac', async () => {
    db.fail.add('ai_accounts');
    const html = await open();
    expect(html).toContain('Could not read the accounts just now.');
    expect(html).not.toContain('No accounts yet');
    expect(html).not.toContain('not on this list');
    expect(html).toContain('The Mac: could not read which account it is signed in to.');
  });

  it('key log, ledger and sign-in that could not be read: each said on its own', async () => {
    for (const table of ['ai_account_key_fetches', 'ai_usage', 'ai_mac_signin', 'ai_jobs']) {
      forgetAccountUsers();
      db.fail = new Set([table]);
      const html = await open();
      expect(html.includes('Could not read which computers took a key.'), table).toBe(table === 'ai_account_key_fetches');
      expect(html.includes('Could not read what the accounts were used for.'), table).toBe(table === 'ai_usage');
      expect(html.includes('The Mac: could not read'), table).toBe(table === 'ai_mac_signin');
      expect(html.includes('key checks could not be told apart'), table).toBe(table === 'ai_jobs');
      expect(html.match(/Could not read w|could not be told|The Mac: could not/g), table).toHaveLength(1);
    }
  });

  it('the Mac signed in to an account no longer on the list', async () => {
    db.tables.ai_mac_signin[0].label = 'renamed-away';
    expect(await open()).toContain('The Mac: on an account that is not on this list at its push of ');
  });

  it('the Mac with a later push that did not name its account', async () => {
    db.tables.ai_mac_signin[0].seen_at = ago(20 * MIN);
    const html = await open();
    expect(rowOf(html, 'aimech')[0]).toMatch(/^Not known now: the Mac \(on this account at its push of .*\)\.$/);
    expect(cardLines(html)[0]).toMatch(/^The Mac: not known now\. It was on aimech at its push of .*, and a later push did not say\.$/);
  });

  describe('workers on "auto" on a box with no choice of its own', () => {
    beforeEach(() => {
      db.tables.ai_boxes = [box(B2, { account: null, chosen_label: null, applied_label: 'aimech' })];
      db.tables.ai_mac_signin = [];
    });

    it('count on what "auto" gives now', async () => {
      expect(rowOf(await open(), 'aiece')[0]).toBe('1 computer now: Box 2 (2 JICATE workers set to it: jicate-1, jicate-2; the box itself is on aimech).');
    });

    it('are not known when the keys, or the check that decides, could not be read', async () => {
      db.fail.add('ai_account_secrets');
      expect(cardLines(await open())).toContain('Not known now: 2 JICATE workers on Box 2 (could not read what "auto" gives).');
      db.fail = new Set(['ai_jobs']);
      forgetAccountUsers();
      const html = await open();
      expect(cardLines(html)).toContain('Not known now: 2 JICATE workers on Box 2 (the account is picked at each job).');
      expect(rowOf(html, 'aiece')[0]).toContain('No box or JICATE worker is known to be set to it.');
    });
  });
});
