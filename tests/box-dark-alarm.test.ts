import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * One Windows box going quiet while the other keeps working gets its own
 * email (the all-workers-down email never fires in that case), once per
 * outage, plus one "back" email.
 */

const mails: { subject: string; html: string }[] = [];
vi.mock('resend', () => ({
  Resend: class {
    emails = {
      send: async (m: { subject: string; html: string }) => {
        mails.push(m);
        return { error: null };
      }
    };
  }
}));

import { darkHosts, runEngineWatch, BOX_DARK_AFTER_MS } from '@/lib/ai-engine/watch';

const NOW = Date.parse('2026-10-23T19:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe('darkHosts', () => {
  it('names a host only when every worker on it is silent', () => {
    const runners = [
      { host: 'Biometric', last_seen_at: ago(BOX_DARK_AFTER_MS + 60_000) },
      { host: 'Biometric', last_seen_at: ago(BOX_DARK_AFTER_MS + 120_000) },
      { host: 'DESKTOP-1LB1FCS', last_seen_at: ago(30_000) },
      { host: 'DESKTOP-1LB1FCS', last_seen_at: ago(BOX_DARK_AFTER_MS + 60_000) }
    ];
    expect(darkHosts(runners, [], NOW)).toEqual(['Biometric']);
  });

  it('counts a fresh box-agent check-in as alive', () => {
    const runners = [{ host: 'Biometric', last_seen_at: ago(BOX_DARK_AFTER_MS + 60_000) }];
    const boxes = [{ host: 'Biometric', agent_seen_at: ago(60_000) }];
    expect(darkHosts(runners, boxes, NOW)).toEqual([]);
  });

  it('treats a missing check-in as silent and ignores workers with no host', () => {
    const runners = [
      { host: 'Biometric', last_seen_at: null },
      { host: null, last_seen_at: ago(BOX_DARK_AFTER_MS * 10) }
    ];
    expect(darkHosts(runners, [], NOW)).toEqual(['Biometric']);
  });

  it('is not dark just under 10 minutes', () => {
    const runners = [{ host: 'Biometric', last_seen_at: ago(BOX_DARK_AFTER_MS - 1000) }];
    expect(darkHosts(runners, [], NOW)).toEqual([]);
  });
});

/** A tiny stand-in for the database: each table returns fixed rows. */
function fakeAdmin(
  tables: Record<string, unknown[]>,
  state: { value: Record<string, unknown> },
  failing: string[] = []
) {
  const builder = (table: string) => {
    const b: Record<string, unknown> = {};
    const self = () => b;
    for (const m of ['select', 'eq', 'neq', 'is', 'gt', 'lt', 'in', 'order', 'limit', 'update']) b[m] = self;
    b.maybeSingle = async () => ({ data: table === 'ai_engine_watch' ? { value: state.value } : null });
    b.upsert = async (row: { value: Record<string, unknown> }) => {
      state.value = row.value;
      return { error: null };
    };
    b.then = (res: (v: unknown) => unknown) =>
      res(
        failing.includes(table)
          ? { data: null, error: { message: 'network down' }, count: 0 }
          : { data: tables[table] ?? [], count: 0 }
      );
    return b;
  };
  return { from: builder, rpc: async () => ({ data: null }) } as unknown as SupabaseClient;
}

describe('runEngineWatch, one box dark', () => {
  beforeEach(() => {
    mails.length = 0;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    process.env.AI_ALERT_EMAIL = 'director@example.com';
  });
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.AI_ALERT_EMAIL;
  });

  const quietFirstBox = () => ({
    ai_runners: [
      { name: 'jicate-1', host: 'DESKTOP-1LB1FCS', last_seen_at: ago(20_000) },
      { name: 'jicate-3', host: 'Biometric', last_seen_at: ago(BOX_DARK_AFTER_MS + 60_000) }
    ],
    ai_boxes: [{ host: 'Biometric', agent_seen_at: ago(BOX_DARK_AFTER_MS + 60_000) }]
  });

  it('sends one email per outage, then one when the box is back', async () => {
    const state = { value: { last_reminder_date: '2026-10-24' } as Record<string, unknown> };

    const first = await runEngineWatch(fakeAdmin(quietFirstBox(), state), 'https://tower.test');
    expect(first.workers).toBe('up');
    expect(first.sent).toEqual(['box-dark:Biometric']);
    expect(mails[0].subject).toBe('Windows box Biometric has gone quiet');
    expect(state.value.dark_boxes).toEqual(['Biometric']);

    const again = await runEngineWatch(fakeAdmin(quietFirstBox(), state), 'https://tower.test');
    expect(again.sent).toEqual([]);

    const back = {
      ...quietFirstBox(),
      ai_boxes: [{ host: 'Biometric', agent_seen_at: ago(30_000) }]
    };
    const third = await runEngineWatch(fakeAdmin(back, state), 'https://tower.test');
    expect(third.sent).toEqual(['box-back:Biometric']);
    expect(mails[1].subject).toBe('Windows box Biometric is back');
    expect(state.value.dark_boxes).toBeUndefined();
  });

  it('a standby worker checking in does not hide that every normal worker is down', async () => {
    const state = { value: { last_reminder_date: '2026-10-24' } as Record<string, unknown> };
    const tables = {
      ai_runners: [
        { name: 'jicate-1', host: 'DESKTOP-1LB1FCS', last_seen_at: ago(16 * 60_000) },
        { name: 'standby-1', host: 'Biometric', last_seen_at: ago(10_000) }
      ],
      ai_boxes: []
    };
    const r = await runEngineWatch(fakeAdmin(tables, state), 'https://tower.test');
    expect(r.workers).toBe('down');
    expect(r.sent).toEqual(['workers-down', 'box-dark:DESKTOP-1LB1FCS']);
  });

  describe('the workers-are-offline email and a standby', () => {
    const NO_COVER =
      'No JICATE AI worker has checked in for 15 minutes. Until the Windows box is back, students asking the Plug the Leak coach are told it is resting, and other AI jobs wait.';
    const mailWith = async (more: Record<string, unknown[]>, failing: string[] = []) => {
      const state = { value: { last_reminder_date: '2026-10-24' } as Record<string, unknown> };
      const { ai_runners = [], ...rest } = more;
      const down = { name: 'jicate-1', host: null, last_seen_at: ago(16 * 60_000) };
      const r = await runEngineWatch(fakeAdmin({ ai_runners: [down, ...ai_runners], ...rest }, state, failing), 'https://tower.test');
      expect(r.workers).toBe('down');
      expect(r.sent).toEqual(['workers-down']);
      expect(state.value.workers_down).toBe(true);
      return mails[0];
    };
    const standby = (seen: number) => [{ name: 'standby-1', host: null, last_seen_at: ago(seen) }];

    it.each([['its last run worked', [{ success: true }]], ['it has not run a job yet', []]])(
      'says main workers are down AND that a standby is helping, when %s',
      async (_n, ai_usage) => {
        const m = await mailWith({ ai_runners: standby(10_000), ai_usage });
        expect(m.subject).toBe('JICATE AI main workers are offline (a standby is helping)');
        expect(m.html).toContain('No main JICATE AI worker has checked in for 15 minutes.');
        expect(m.html).toContain('once they have waited 45 seconds');
        expect(m.html).not.toContain('other AI jobs wait');
        expect(m.html).toContain('Last check-in:'); // of a main worker, not the standby's
      }
    );

    it.each([
      ['there is no standby', {}, []],
      ['the standby has gone quiet too', { ai_runners: standby(16 * 60_000), ai_usage: [{ success: true }] }, []],
      ['the standby\'s last run failed', { ai_runners: standby(10_000), ai_usage: [{ success: false }] }, []],
      ['its last run cannot be read', { ai_runners: standby(10_000) }, ['ai_usage']]
    ] as [string, Record<string, unknown[]>, string[]][])('is worded as before when %s', async (_n, more, failing) => {
      const m = await mailWith(more, failing);
      expect(m.subject).toBe('JICATE AI workers are offline');
      expect(m.html).toContain(NO_COVER);
    });
  });

  it('keeps a dark box dark, with no false "back" email, when a read fails', async () => {
    const state = { value: { dark_boxes: ['Biometric'], last_reminder_date: '2026-10-24' } as Record<string, unknown> };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await runEngineWatch(fakeAdmin(quietFirstBox(), state, ['ai_boxes']), 'https://tower.test');
    expect(r.sent).toEqual([]);
    expect(mails).toHaveLength(0);
    expect(state.value.dark_boxes).toEqual(['Biometric']);
  });

  it('sends no email for a nearly used account, while learner-safety and box-dark emails still go', async () => {
    const state = { value: { last_reminder_date: '2026-10-24' } as Record<string, unknown> };
    const r = await runEngineWatch(
      fakeAdmin(
        {
          ...quietFirstBox(),
          ai_accounts: [{ label: 'director', five_hour_util: 0, seven_day_util: 0.99, alerted_at: null }],
          ai_safety_alerts: [{ id: 'a1', organization_id: null, created_at: ago(60_000) }]
        },
        state
      ),
      'https://tower.test'
    );
    expect(r.sent).toEqual(['safety:1', 'box-dark:Biometric']);
    expect(mails.some((m) => m.subject.includes('used'))).toBe(false);
  });

  it('sends nothing and keeps no outage when no one is set to receive alerts', async () => {
    delete process.env.AI_ALERT_EMAIL;
    const state = { value: {} as Record<string, unknown> };
    const r = await runEngineWatch(fakeAdmin(quietFirstBox(), state), 'https://tower.test');
    expect(r.sent).toEqual([]);
    expect(mails).toHaveLength(0);
    expect(state.value.dark_boxes).toBeUndefined();
  });
});
