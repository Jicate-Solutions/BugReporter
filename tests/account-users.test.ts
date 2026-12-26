import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { boxLines, type BoxRow, type CardRunner } from '@/lib/ai-engine/accounts-card';
import { pickAutoFrom, type CheckResult } from '@/lib/ai-engine/accounts';
import {
  accountLines,
  COVERAGE_NOTES,
  dayLines,
  forgetAccountUsers,
  KEEP_MS,
  keyTakersText,
  MAC_FRESH_MS,
  macLines,
  macView,
  readAccountUsers,
  readKeyTakers,
  readMacSignIn,
  readUsedFor,
  READ_TIMEOUT_MS,
  troubleOf,
  unknownNow,
  usedForText,
  usersNow,
  type MacRead,
  type MacView
} from '@/lib/ai-engine/account-users';

/**
 * "How many computers are using this account, and who?" (Director, 1 Dec 2026).
 * Now, the last 24 hours and "used for" are three separate answers; what is
 * not known, not read or cut short is said and never shown as nobody; no line
 * names a person.
 */

const NOW = Date.parse('2026-12-01T10:10:00Z'); // Tue 1 Dec, 3:40 pm in India
const MIN = 60_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();
/** A Mac known to be on an account nobody asks about here. */
const MAC: MacView = { kind: 'ok', feeds: [{ name: 'the Mac', kind: 'on', label: 'elsewhere', at: ago(MIN) }] };
const NONE = 'No box or JICATE worker is set to it.';
const LOOSE = 'No box or JICATE worker is known to be set to it.';

const box = (host: string, over: Partial<BoxRow> = {}): BoxRow => ({
  host,
  account: 'aiece',
  chosen_label: 'aiece',
  applied_label: 'aiece',
  applied_at: ago(6 * 60 * MIN),
  agent_seen_at: ago(30_000),
  ...over
});
const worker = (name: string, host: string | null, account: string | null = 'auto', seenAgo = 5_000) => ({
  name,
  host,
  account,
  last_seen_at: ago(seenAgo),
  account_in_use: 'aimech' // stale on purpose: the last job's account
});
const B2 = 'DESKTOP-1LB1FCS';
const FOUR = ['jicate-1', 'jicate-2', 'jicate-3', 'jicate-4'].map((n) => worker(n, B2));
const nowOn = (label: string, boxes: BoxRow[], workers: CardRunner[], failed = {}, mac: MacView = MAC) =>
  usersNow(label, boxLines(boxes, workers, NOW), mac, NOW, failed);

const OF_KEY = { kind: 'ok' as const, hosts: [], nameless: null, cutAt: null, checks: 'out' as const };
const top = (boxes: BoxRow[], workers: CardRunner[], failed = {}) => unknownNow(boxLines(boxes, workers, NOW), NOW, failed);

describe('usersNow and unknownNow (one row, and what is said once for the card)', () => {
  it('counts the computers and says which box the workers are on', () => {
    expect(nowOn('aiece', [box('Biometric'), box(B2)], FOUR)).toEqual({
      count: 2,
      text: '2 computers now: Box 1 (no JICATE workers), Box 2 (4 JICATE workers).',
      nothing: false
    });
    // the workers' stale "account of the last job" counts for nothing
    expect(nowOn('aimech', [box('Biometric'), box(B2)], FOUR)).toEqual({ count: 0, text: NONE, nothing: true });
    expect(top([box('Biometric'), box(B2)], FOUR)).toEqual([]);
  });

  it('an account nothing is set to: says that only, and never that nobody uses it', () => {
    expect(NONE).not.toMatch(/seen|use|now/);
    expect(COVERAGE_NOTES.join(' ')).toContain('So an account nobody is set to can still be in use.');
  });

  it('a silent box is said once for the card, and on the row of the account it was last on', () => {
    const row = box('Biometric', { agent_seen_at: ago(40 * MIN) });
    const text = 'Not known now: Box 1 (silent for 40 min, last on aiece).';
    expect(top([row], [])).toEqual([text]);
    expect(nowOn('aiece', [row], [])).toMatchObject({ count: 0, text });
    expect(nowOn('aimech', [row], []).text).toBe(NONE); // the Tower has it set to aiece
    const free = box('Biometric', { account: null, chosen_label: null, agent_seen_at: ago(40 * MIN) });
    expect(nowOn('aimech', [free], []).text).toBe(LOOSE);
    expect(nowOn('aiece', [free], []).text).toBe(text); // no choice made, last on aiece
  });

  it('a box that never said its account, or is on its own Windows sign-in, is said once', () => {
    const never = { account: null, chosen_label: null, applied_label: null };
    expect(top([box('Biometric', { ...never, agent_seen_at: ago(40 * MIN) })], [])).toEqual(['Not known now: Box 1 (silent for 40 min).']);
    expect(top([box('Biometric', { ...never, agent_seen_at: null })], [])).toEqual(['Not known now: Box 1 (its box helper has never reported).']);
    expect(top([box('Biometric', never)], [])).toEqual(['Not known now: Box 1 (has not said which account it is on).']);
    expect(nowOn('aiece', [box('Biometric', never)], []).text).toBe(LOOSE);
    // told to go to aiece: that one row says it too
    expect(nowOn('aiece', [box('Biometric', { applied_label: null })], []).text).toBe('Not known now: Box 1 (has not said which account it is on).');
    const own = box('Biometric', { account: 'default', chosen_label: null, applied_label: 'default' });
    expect(top([own], [])).toEqual(['Not known now: Box 1 (on its own Windows sign-in, which can be any account).']);
    expect(nowOn('aiece', [own], []).text).toBe(NONE);
    expect(top([box(B2, { account: 'default', chosen_label: null, applied_label: 'default' })], FOUR)).toEqual([
      'Not known now: Box 2 (on its own Windows sign-in, which can be any account).'
    ]);
  });

  it('a silent box with a live worker on the account counts, by its worker', () => {
    expect(nowOn('aiece', [box(B2, { agent_seen_at: ago(40 * MIN) })], FOUR.slice(0, 1)).text).toBe(
      '1 computer now: Box 2 (1 JICATE worker set to it: jicate-1).'
    );
  });

  it('one worker on a different account from its box is on its own line, and not on the box\'s', () => {
    const rows = [box(B2, { account: null, chosen_label: null })];
    const workers = [worker('jicate-1', B2, 'aiece'), worker('jicate-2', B2, 'aimech')];
    expect(nowOn('aiece', rows, workers).text).toBe('1 computer now: Box 2 (1 of its 2 JICATE workers).');
    expect(nowOn('aimech', rows, workers).text).toBe(
      '1 computer now: Box 2 (1 JICATE worker set to it: jicate-2; the box itself is on aiece).'
    );
  });

  it('a box told to change account: on the rows of the two accounts only', () => {
    const rows = [box(B2, { account: 'aimech' })];
    const text = 'Not known now: Box 2 (on aiece at its last report, switching to aimech; its JICATE workers change at their next job).';
    expect(nowOn('aiece', rows, FOUR)).toEqual({ count: 0, text, nothing: false });
    expect(nowOn('aimech', rows, FOUR)).toEqual({ count: 0, text, nothing: false });
    expect(nowOn('aicivil', rows, FOUR).text).toBe(NONE);
    expect(top(rows, FOUR)).toEqual([]);
    expect(nowOn('aiece', [box('Biometric', { account: 'auto', chosen_label: 'aimech' })], []).text).toBe(
      'Not known now: Box 1 (on aiece at its last report, switching to aimech).'
    );
  });

  it('a silent box told to change account is said once too, also when its workers are already asking', () => {
    const rows = [box(B2, { account: 'aimech', agent_seen_at: ago(40 * MIN) })];
    const text = 'Not known now: Box 2 (silent for 40 min, last on aiece, switching to aimech; its JICATE workers change at their next job).';
    for (const label of ['aiece', 'aimech']) expect(nowOn(label, rows, FOUR), label).toMatchObject({ count: 0, text });
    expect(top(rows, FOUR)).toEqual([text]);
    expect(nowOn('aicivil', rows, FOUR).text).toBe(NONE);
  });

  it('a switch from or to the own Windows sign-in can be any account: said once', () => {
    const to = [box('Biometric', { account: 'default', chosen_label: null })];
    const from = [box('Biometric', { applied_label: 'default' })];
    expect(top(to, [])).toEqual(['Not known now: Box 1 (on aiece at its last report, switching to the own Windows sign-in).']);
    expect(top(from, [])).toEqual(['Not known now: Box 1 (on the own Windows sign-in at its last report, switching to aiece).']);
    for (const rows of [to, from]) expect(nowOn('aiece', rows, []).text).toBe(top(rows, [])[0]);
    expect(nowOn('aicivil', to, []).text).toBe(NONE);
    expect(top([box(B2, { account: 'default', chosen_label: null })], FOUR)).toHaveLength(1);
    expect(top([box(B2, { account: 'default', chosen_label: null })], FOUR)[0]).not.toContain('4 JICATE workers');
  });

  it('quiet workers may be in a job: said once for the card, never "not running", counted on no account', () => {
    const quiet = [4, 7].map((m, i) => worker(`jicate-${i + 1}`, B2, 'auto', m * MIN));
    expect(top([box(B2)], quiet)).toEqual(['Not known now: 2 JICATE workers on Box 2 (not heard from for 4 min to 7 min, may be in a job).']);
    expect(nowOn('aiece', [box(B2)], quiet).text).toBe('1 computer now: Box 2 (2 JICATE workers, not heard from for 4 min to 7 min).');
    expect(nowOn('aimech', [box(B2)], quiet).text).toBe(NONE);
    expect(top([box(B2)], [worker('jicate-1', B2, 'auto', 119_000)])).toEqual([]);
    expect(top([box(B2)], [worker('jicate-1', B2, 'auto', 120_000)])[0]).toContain('not heard from for 2 min');
    const some = [...FOUR.slice(0, 2), worker('jicate-3', B2, 'auto', 3 * MIN), worker('jicate-4', B2, 'auto', 3 * MIN)];
    expect(nowOn('aiece', [box(B2)], some).text).toBe('1 computer now: Box 2 (2 of its 4 JICATE workers).');
  });

  it('a quiet worker stays on a row only when its own setting is that account', () => {
    const rows = [box(B2, { account: null, chosen_label: null })];
    const mixed = [worker('jicate-1', B2, 'aimech'), worker('jicate-2', B2, 'aicivil', 3 * MIN)];
    expect(nowOn('aicivil', rows, mixed)).toMatchObject({ count: 0, text: 'Not known now: 1 JICATE worker on Box 2 set to it, not heard from for 3 min.' });
    expect(nowOn('aiece', rows, mixed).text).toBe('1 computer now: Box 2 (JICATE workers set to aimech from their next job).');
    expect(nowOn('other', rows, mixed).text).toBe(NONE);
    expect(nowOn('other', rows, [worker('jicate-1', B2, 'auto', 3 * MIN)]).text).toBe(LOOSE); // picks at each job
    expect(nowOn('aicivil', [], [worker('jicate-2', null, 'aicivil', 3 * MIN)]).text).toBe(
      'Not known now: 1 JICATE worker on a computer that gave no name set to it, not heard from for 3 min.'
    );
  });

  it('a worker quiet for an hour or more is still not known, without the guess that it is in a job', () => {
    const two = [worker('jicate-1', B2, 'auto', 59 * MIN), worker('jicate-2', B2, 'auto', 60 * MIN)];
    expect(top([box(B2)], two)).toEqual([
      'Not known now: 1 JICATE worker on Box 2 (not heard from for 59 min, may be in a job), 1 JICATE worker on Box 2 (not heard from for 1 h).'
    ]);
  });

  it('a worker silent for 40 days is never "not heard from just now": every line says how long', () => {
    const old = [worker('jicate-1', B2, 'aiece', 40 * 24 * 60 * MIN)];
    expect(nowOn('aiece', [box(B2)], old).text).toBe('1 computer now: Box 2 (1 JICATE worker, not heard from for 40 d).');
    const free = [box(B2, { account: null, chosen_label: null, applied_label: 'aimech' })];
    expect(nowOn('aiece', free, old).text).toBe('Not known now: 1 JICATE worker on Box 2 set to it, not heard from for 40 d.');
  });

  it('workers that pick at each job, or are on the own sign-in, are said once', () => {
    const rows = [box(B2, { account: null, chosen_label: null })];
    const auto = [worker('jicate-1', B2, 'auto')];
    expect(top(rows, auto)).toEqual(['Not known now: 1 JICATE worker on Box 2 (the account is picked at each job).']);
    expect(top(rows, auto, { pick: true })).toEqual(['Not known now: 1 JICATE worker on Box 2 (could not read what "auto" gives).']);
    expect(nowOn('aiece', rows, auto).text).toBe('1 computer now: Box 2 (account of its JICATE workers not known).');
    expect(nowOn('aimech', rows, auto).text).toBe(LOOSE);
    expect(top(rows, [worker('jicate-1', B2, null)])).toEqual([
      'Not known now: 1 JICATE worker on Box 2 (on the own Windows sign-in, which can be any account).'
    ]);
  });

  it('a worker whose computer is not known is named, never counted as a computer', () => {
    expect(nowOn('aiece', [], [worker('jicate-9', null, 'aiece')])).toMatchObject({
      count: 0,
      text: 'Not known now: 1 JICATE worker on a computer that gave no name (jicate-9).'
    });
    expect(nowOn('aiece', [box(B2)], [worker('jicate-9', null, 'aiece')]).count).toBe(1);
    expect(top([], [worker('jicate-9', null, 'auto')])[0]).toContain('1 JICATE worker on a computer that gave no name');
    expect(top([], [worker('jicate-9', null, null)])[0]).toContain('own Windows sign-in');
    expect(top([], [worker('jicate-9', null, 'aiece')])).toEqual([]);
  });

  it('a failed read is said once, and no row says "none" for it', () => {
    expect(top([], FOUR, { boxes: true })).toEqual(['Could not read the boxes just now.']);
    expect(top([], [], { workers: true, keys: true })).toEqual(['Could not read the JICATE workers and the saved keys just now.']);
    for (const failed of [{ boxes: true }, { workers: true }]) {
      expect(nowOn('aimech', [box(B2)], [], failed).text).toBe('Boxes and JICATE workers: not known just now.');
    }
    expect(nowOn('aiece', [box(B2)], [], { workers: true }).text).toBe('1 computer now: Box 2.');
  });

  it('an account that cannot be used: a box whose own helper says it is on it still counts, only its workers are doubted', () => {
    const why = troubleOf(true, 'working', true);
    const on = boxLines([box('Biometric'), box(B2)], FOUR, NOW);
    expect(usersNow('aiece', on, MAC, NOW, {}, why)).toEqual({
      count: 2,
      text:
        '2 computers now: Box 1 (no JICATE workers), Box 2 (4 JICATE workers). ' +
        'But it reads full, so the JICATE workers of Box 2 may be on another account.',
      nothing: false
    });
    const mac: MacView = { kind: 'ok', feeds: [{ name: 'the Mac', kind: 'on', label: 'aiece', at: ago(MIN) }] };
    expect(usersNow('aiece', on, mac, NOW, {}, why)).toMatchObject({ count: 3 });
    expect(usersNow('aimech', on, MAC, NOW, {}, why).text).toBe(NONE);
    // no worker on the box, or none heard from on this account: nothing to doubt
    expect(usersNow('aiece', boxLines([box('Biometric')], [], NOW), MAC, NOW, {}, why).text).toBe('1 computer now: Box 1 (no JICATE workers).');
  });

  it('an account that cannot be used: a box that is there only by its workers is named, not counted', () => {
    const why = troubleOf(false, 'key-rejected', true);
    const byWorker = boxLines([box('Biometric'), box(B2, { account: null, chosen_label: null, applied_label: 'aimech' })], [worker('jicate-1', B2, 'aiece')], NOW);
    expect(usersNow('aiece', byWorker, MAC, NOW, {}, why)).toMatchObject({
      count: 1,
      text:
        '1 computer now: Box 1 (no JICATE workers). ' +
        'Set to it: Box 2 (1 JICATE worker set to it: jicate-1; the box itself is on aimech); but its key is refused, so they may be on another account.'
    });
    // a silent helper says nothing about now
    const silent = boxLines([box(B2, { agent_seen_at: ago(40 * MIN) })], FOUR, NOW);
    expect(usersNow('aiece', silent, MAC, NOW, {}, why)).toMatchObject({ count: 0 });
  });

  it('knows why an account cannot be used, and does not guess', () => {
    expect(troubleOf(false, 'key-rejected', true)).toBe('its key is refused');
    expect(troubleOf(false, 'blocked', true)).toBe('it is blocked');
    expect(troubleOf(false, undefined, false)).toBe('it has no key saved in the Control Tower');
    expect(troubleOf(true, 'working', true)).toBe('it reads full');
    expect(troubleOf(false, 'no-allowance', true)).toContain('no allowance');
    for (const kind of ['working', 'too-slow', 'failed', 'unknown', undefined] as const) expect(troubleOf(false, kind, true)).toBeNull();
    expect(troubleOf(false, undefined, undefined)).toBeNull(); // the keys could not be read
  });
});

describe('accountLines (three answers, one line when there is nothing)', () => {
  const none = { text: NONE, nothing: true };
  const used = { kind: 'ok' as const, rows: [], cutAt: null };
  const CUT = ago(60 * MIN);

  it('one short line when nothing is set to it, nobody took its key and no job ran', () => {
    expect(accountLines(none, OF_KEY, used)).toEqual([
      'No box or JICATE worker is set to it. In 24 hours: no key taken, no JICATE job (key checks and test runs aside).'
    ]);
  });

  it('three lines as soon as one of them has an answer', () => {
    const took = { ...OF_KEY, hosts: [{ host: 'Biometric', at: ago(MIN) }] };
    expect(accountLines(none, took, used)).toEqual([
      NONE,
      'Last 24 hours: a computer that says it is Box 1 (last Tue 1 Dec, 3:39 pm) took its key.',
      'Used for, last 24 hours: no JICATE job (test runs not counted).'
    ]);
    expect(accountLines(none, { ...OF_KEY, nameless: ago(MIN) }, used)).toHaveLength(3);
    expect(accountLines(none, OF_KEY, { ...used, rows: [{ app_slug: 'a', job_type: 'b' }] })).toHaveLength(3);
    expect(accountLines({ text: 'x', nothing: false }, OF_KEY, used)).toHaveLength(3);
  });

  it('a cut or failed read never turns into "nothing in 24 hours"', () => {
    expect(accountLines(none, { ...OF_KEY, cutAt: CUT }, { ...used, cutAt: CUT })[0]).toContain(
      'no key taken since Tue 1 Dec, 2:40 pm, no JICATE job since Tue 1 Dec, 2:40 pm'
    );
    expect(accountLines(none, { kind: 'failed' }, { kind: 'failed' })[0]).toContain('keys taken not known, jobs not known');
    expect(accountLines(none, undefined, undefined)[0]).toContain('keys taken not known, jobs not known');
    expect(accountLines(none, { ...OF_KEY, checks: 'in' }, used)[0]).toContain('(test runs aside)');
  });

  it('what is wrong with the 24-hour answers is a line of the card', () => {
    expect(dayLines(OF_KEY, used)).toEqual([]);
    expect(dayLines({ ...OF_KEY, cutAt: CUT, checks: 'in' }, { ...used, cutAt: CUT })).toEqual([
      'Keys taken: could not count all 24 hours, only since Tue 1 Dec, 2:40 pm. An older use is not shown.',
      'Automatic key checks could not be told apart just now, so they count as taking a key.',
      'Used for: could not count all 24 hours, only since Tue 1 Dec, 2:40 pm.'
    ]);
    expect(dayLines({ kind: 'failed' }, { kind: 'failed' })).toEqual(dayLines(undefined, undefined));
    expect(dayLines(undefined, undefined)).toHaveLength(2);
  });
});

describe('what "auto" gives, from what the page has already read', () => {
  const r = (label: string, priority: number) => ({
    label,
    priority,
    five_hour_util: 0.1,
    seven_day_util: 0.1,
    five_hour_resets_at: new Date(NOW + 60 * MIN).toISOString(),
    seven_day_resets_at: new Date(NOW + 60 * MIN).toISOString(),
    updated_at: ago(MIN)
  });
  const readings = [r('a', 1), r('b', 2)];
  const checks = (a: CheckResult['kind'], b: CheckResult['kind']) =>
    new Map<string, CheckResult>([['a', { kind: a, at: null }], ['b', { kind: b, at: null }]]);

  it('takes the first, or the next one when its check says it cannot be used', () => {
    expect(pickAutoFrom(readings, ['default', 'a', 'b'], checks('working', 'working'), NOW)).toBe('a');
    expect(pickAutoFrom(readings, ['default', 'a', 'b'], checks('blocked', 'working'), NOW)).toBe('b');
    expect(pickAutoFrom(readings, ['a'], checks('blocked', 'working'), NOW)).toBe('a'); // the last one standing
  });

  it('is not known when the check that decides could not be read', () => {
    expect(pickAutoFrom(readings, ['default', 'a', 'b'], checks('unknown', 'working'), NOW)).toBeUndefined();
    expect(pickAutoFrom(readings, ['default', 'a', 'b'], new Map(), NOW)).toBeUndefined();
  });
});

describe('the Mac', () => {
  const LABELS = ['aiece', 'aimech'];
  const row = (label: string | null, msAgo: number, runner = 'macusage-mac') => ({ runner, label, seen_at: ago(msAgo) });
  const view = (rows: ReturnType<typeof row>[], readings: [string | null, number][] = []) =>
    macView(
      { kind: 'ok', rows },
      readings.map(([reported_by, ms]) => ({ reported_by, updated_at: ago(ms) })),
      LABELS,
      NOW
    );
  const on = (label: string, mac: MacView) => nowOn(label, [], [], {}, mac);

  it('counts as a computer on the account of its latest push, with the time of that push', () => {
    const mac = view([row('aiece', 10 * MIN)], [['macusage-mac', 12 * MIN]]);
    expect(nowOn('aiece', [box(B2)], FOUR, {}, mac)).toEqual({
      count: 2,
      text: '2 computers now: Box 2 (4 JICATE workers), the Mac (push of Tue 1 Dec, 3:30 pm).',
      nothing: false
    });
    expect(on('aimech', mac).text).toBe(NONE); // no claim about the Mac on the other rows
    expect(macLines(mac)).toEqual(['The Mac: on aiece at its push of Tue 1 Dec, 3:30 pm; tabs already open may still be on another.']);
  });

  it('the Mac pushes every 10 minutes: after two missed ones the old account is no longer said to be in use', () => {
    // It can have moved to an account its usage list does not hold; then no push names one.
    expect(on('aiece', view([row('aiece', 24 * MIN)])).count).toBe(1);
    expect(on('aiece', view([row('aiece', 26 * MIN)])).count).toBe(0);
    expect(COVERAGE_NOTES.join(' ')).toContain('up to 25 minutes');
  });

  it('a push older than 25 minutes is not known now', () => {
    expect(view([row('aiece', MAC_FRESH_MS)])).toMatchObject({ feeds: [{ kind: 'on' }] });
    const mac = view([row('aimech', MAC_FRESH_MS + 1000)]);
    expect(on('aimech', mac)).toMatchObject({
      count: 0,
      text: 'Not known now: the Mac (on this account at its push of Tue 1 Dec, 3:14 pm).'
    });
    expect(on('aiece', mac).text).toBe(NONE);
    expect(macLines(mac)).toEqual(['The Mac: not known now. It was on aimech at its push of Tue 1 Dec, 3:14 pm.']);
  });

  it('a later push that named no account leaves the old account not known', () => {
    const mac = view([row('aiece', 20 * MIN)], [['macusage-mac', 5 * MIN]]);
    expect(on('aiece', mac)).toMatchObject({
      count: 0,
      text: 'Not known now: the Mac (on this account at its push of Tue 1 Dec, 3:20 pm).'
    });
    expect(macLines(mac)).toEqual(['The Mac: not known now. It was on aiece at its push of Tue 1 Dec, 3:20 pm, and a later push did not say.']);
  });

  it('two feeds are two computers, and the readings of one say nothing about the other', () => {
    const mac = view([row('aimech', 2 * MIN, 'macusage-two'), row('aiece', 20 * MIN)], [['macusage-two', 3 * MIN], ['jicate-1', MIN], [null, MIN]]);
    expect(on('aiece', mac).text).toBe('1 computer now: the Mac (push of Tue 1 Dec, 3:20 pm).');
    expect(on('aimech', mac).text).toBe('1 computer now: the Mac "two" (push of Tue 1 Dec, 3:38 pm).');
    expect(macLines(mac)).toHaveLength(2);
  });

  it('takes the newest of a feed\'s own readings', () => {
    const mac = view([row('aiece', 20 * MIN)], [['macusage-mac', 40 * MIN], ['macusage-mac', 5 * MIN], ['macusage-mac', 35 * MIN]]);
    expect(mac).toMatchObject({ feeds: [{ kind: 'unsaid' }] });
  });

  it('an account the Tower does not have, or no longer has, is shown as one not on this list', () => {
    for (const label of [null, 'renamed-away']) {
      const mac = view([row(label, 5 * MIN)]);
      expect(on('aiece', mac).count).toBe(0);
      expect(macLines(mac)).toEqual([
        'The Mac: on an account that is not on this list at its push of Tue 1 Dec, 3:35 pm; tabs already open may still be on another.'
      ]);
    }
  });

  it('no row, no table and a failed read are three different sentences, and the rows claim nothing about the Mac', () => {
    const reads: MacRead[] = [{ kind: 'ok', rows: [] }, { kind: 'missing' }, { kind: 'failed' }];
    const views = reads.map((r) => macView(r, [], LABELS, NOW));
    expect(new Set(views.map((v) => macLines(v)[0])).size).toBe(3);
    for (const v of views) expect(on('aiece', v).text).not.toMatch(/Mac/);
    expect(nowOn('aiece', [box(B2)], FOUR, {}, views[1]).text).toBe('1 computer now: Box 2 (4 JICATE workers).');
  });
});

// ── the reads, against a small stand-in for the database ─────────────────────

type Row = Record<string, unknown>;
type Call = { table: string; limit: number };
function fakeDb(tables: Record<string, Row[]>, opts: { fail?: (table: string) => unknown; noCount?: boolean; maxRows?: number; hangs?: (table: string) => boolean } = {}) {
  const asked: Call[] = [];
  const from = (table: string) => {
    const filters: ((r: Row) => boolean)[] = [];
    let order: ((x: Row, y: Row) => number) | null = null;
    let counted = false;
    const b = {
      select: (_c: string, o?: { count?: string }) => ((counted = o?.count === 'exact'), b),
      eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), b),
      neq: (c: string, v: unknown) => (filters.push((r) => r[c] != null && r[c] !== v), b),
      in: (c: string, v: unknown[]) => (filters.push((r) => v.includes(r[c])), b),
      gte: (c: string, v: string) => (filters.push((r) => String(r[c]) >= v), b),
      order: (c: string, o?: { ascending?: boolean }) => {
        const up = o?.ascending === false ? -1 : 1;
        order = (x, y) => up * (String(x[c]) < String(y[c]) ? -1 : String(x[c]) > String(y[c]) ? 1 : 0);
        return b;
      },
      limit: async (n: number) => {
        asked.push({ table, limit: n });
        if (opts.hangs?.(table)) return new Promise<never>(() => {});
        const error = opts.fail?.(table);
        if (error) return { data: null, error, count: null };
        const hits = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
        if (order) hits.sort(order);
        return { data: hits.slice(0, Math.min(n, opts.maxRows ?? 1000)), error: null, count: counted && !opts.noCount ? hits.length : null };
      }
    };
    return b;
  };
  return { admin: { from } as unknown as SupabaseClient, asked };
}
const DOWN = { fail: () => ({ code: '57014', message: 'down' }) };
const THROWS = {
  fail: () => {
    throw new Error('connection lost');
  }
};

const took = (label: string, host: string | null, msAgo: number, granted = true, job_id: string | null = null): Row => ({
  label,
  host,
  granted,
  job_id,
  fetched_at: ago(msAgo)
});
/** An automatic key check, or any other job, as the job table holds it. */
const job = (id: string, claimedAgo: number, over: Row = {}): Row => ({
  id,
  app_slug: 'control-tower',
  job_type: 'system.account_probe',
  claimed_at: ago(claimedAgo),
  ...over
});

describe('readKeyTakers (the last 24 hours)', () => {
  const read = async (rows: Row[], label = 'aiece', opts = {}) =>
    keyTakersText((await readKeyTakers(fakeDb({ ai_account_key_fetches: rows }, opts).admin, ['aiece', 'aimech'], NOW)).get(label));

  it('names each computer once, newest first, with the LAST time it took the key', async () => {
    expect(
      await read([took('aiece', B2, 70 * MIN), took('aiece', 'Biometric', 10 * MIN), took('aiece', 'Biometric', 9 * MIN), took('aiece', B2, 90 * MIN)])
    ).toBe('Last 24 hours: computers that say they are Box 1 (last Tue 1 Dec, 3:31 pm), Box 2 (last Tue 1 Dec, 2:30 pm) took its key.');
  });

  it('counts given keys only, of this account only, in the last 24 hours only', async () => {
    const rows = [
      took('aiece', 'Biometric', MIN, false),
      took('aimech', 'Biometric', MIN),
      took('some-box-key', 'Biometric', MIN),
      took('aiece', B2, 24 * 60 * MIN + 1000)
    ];
    expect(await read(rows)).toBe('Last 24 hours: no computer took its key (key checks not counted).');
    expect(await read(rows, 'aimech')).toContain('a computer that says it is Box 1');
  });

  it('a name is what the caller gave: no computer is counted by it, known name or not', async () => {
    for (const name of ['Biometric', 'made-up-pc']) {
      const text = await read([took('aiece', name, MIN)]);
      expect(text).toContain('that says it is');
      expect(text).not.toMatch(/\d computers? took/);
    }
    expect(COVERAGE_NOTES.join(' ')).toContain('the name each one gave itself');
  });

  it('counts one computer in two spellings once, and never adds a nameless one to the count', async () => {
    expect(await read([took('aiece', 'Biometric', 5 * MIN), took('aiece', 'BIOMETRIC', MIN), took('aiece', null, 10 * MIN)])).toBe(
      'Last 24 hours: a computer that says it is Box 1 (last Tue 1 Dec, 3:39 pm) took its key; also a computer that gave no name took it (last Tue 1 Dec, 3:30 pm).'
    );
    expect(await read([took('aiece', null, 10 * MIN)])).toBe(
      'Last 24 hours: a computer that gave no name took it (last Tue 1 Dec, 3:30 pm).'
    );
  });

  it('a day with more rows than one read brings says how far back it goes, for every account', async () => {
    const rows = [...Array.from({ length: 1500 }, (_, i) => took('aiece', 'Biometric', i * 3600)), took('aimech', B2, 20 * 60 * MIN)];
    expect(await read(rows)).toBe(
      'Since Tue 1 Dec, 2:40 pm: a computer that says it is Box 1 (last Tue 1 Dec, 3:40 pm) took its key.'
    );
    // Box 2's old one could not be read: it may not be said that nobody took it in 24 hours
    expect(await read(rows, 'aimech')).toBe('Since Tue 1 Dec, 2:40 pm: no computer took its key (key checks not counted).');
  });

  it('notices the cut also when the database hands out fewer rows, or gives no total', async () => {
    const rows = Array.from({ length: 300 }, () => took('aiece', 'Biometric', MIN));
    expect(await read(rows, 'aiece', { maxRows: 200 })).toContain('Since Tue');
    expect(await read(rows, 'aiece', { noCount: true })).toContain('Last 24 hours');
    const full = Array.from({ length: 1000 }, () => took('aiece', 'Biometric', MIN));
    expect(await read(full)).toContain('Last 24 hours');
    expect(await read(full, 'aiece', { noCount: true })).toContain('Since Tue');
    expect(await read(rows, 'aiece', { maxRows: 0 })).toContain('not known just now');
  });

  describe('automatic key checks', () => {
    const rows = [took('aiece', B2, MIN, true, 'check'), took('aiece', 'Biometric', 2 * MIN), took('aimech', B2, 5 * MIN, true, 'real')];
    const withJobs = async (jobs: Row[], opts = {}) =>
      readKeyTakers(fakeDb({ ai_account_key_fetches: rows, ai_jobs: jobs }, opts).admin, ['aiece', 'aimech'], NOW);

    it('are left out, by the job the log says the worker was running; a job\'s own fetch stays', async () => {
      const got = await withJobs([job('check', 2 * MIN), job('real', 6 * MIN, { app_slug: 'spotted', job_type: 'reel.read' })]);
      expect(keyTakersText(got.get('aiece'))).toBe('Last 24 hours: a computer that says it is Box 1 (last Tue 1 Dec, 3:38 pm) took its key.');
      expect(keyTakersText(got.get('aimech'))).toContain('a computer that says it is Box 2');
      expect(got.get('aiece')).toMatchObject({ checks: 'out' });
    });

    it('another app\'s job of the same kind, or another kind of job, is not a check', async () => {
      expect(keyTakersText((await withJobs([job('check', 2 * MIN, { job_type: 'system.other' })])).get('aiece'))).toContain('computers that say they are Box 2');
      expect(keyTakersText((await withJobs([job('check', 2 * MIN, { app_slug: 'spotted' })])).get('aiece'))).toContain('computers that say they are Box 2');
    });

    it('claimed just before the 24 hours are found too, older ones are not read', async () => {
      const edge = (claimed: number) =>
        readKeyTakers(
          fakeDb({ ai_account_key_fetches: [took('aiece', B2, 24 * 60 * MIN - 1000, true, 'check')], ai_jobs: [job('check', claimed)] }).admin,
          ['aiece'],
          NOW
        );
      expect(keyTakersText((await edge(24 * 60 * MIN + 5 * MIN)).get('aiece'))).toContain('no computer');
      expect(keyTakersText((await edge(26 * 60 * MIN)).get('aiece'))).toContain('a computer that says it is Box 2');
    });

    it('that cannot all be read stay in, and that is said', async () => {
      const many = Array.from({ length: 1001 }, (_, i) => job(`c${i}`, MIN));
      expect((await withJobs([job('check', MIN), ...many])).get('aiece')).toMatchObject({ checks: 'in', hosts: [{ host: B2 }, { host: 'Biometric' }] });
      for (const fail of [DOWN.fail, THROWS.fail]) {
        const got = await withJobs([job('check', MIN)], { fail: (t: string) => (t === 'ai_jobs' ? fail() : null) });
        expect(got.get('aiece')).toMatchObject({ kind: 'ok', checks: 'unread' });
      }
      expect((await withJobs([job('check', MIN)], { noCount: true })).get('aiece')).toMatchObject({ checks: 'in' });
    });
  });

  it('"no computer" says that key checks are not counted, unless they are', () => {
    expect(keyTakersText(OF_KEY)).toBe('Last 24 hours: no computer took its key (key checks not counted).');
    expect(keyTakersText({ ...OF_KEY, checks: 'in' })).toBe('Last 24 hours: no computer took its key.');
  });

  it('a failed read is said for every account, whether it answers with an error or throws', async () => {
    for (const opts of [DOWN, THROWS]) {
      for (const label of ['aiece', 'aimech']) {
        expect(await read([], label, opts)).toBe('Keys taken: not known just now.');
      }
    }
    expect(keyTakersText(undefined)).toContain('not known just now');
  });
});

describe('readUsedFor (what it is used for)', () => {
  const run = (app: string | null, job: string, over: Row = {}): Row => ({
    account: 'aiece',
    app_slug: app,
    job_type: job,
    is_test: false,
    invoked_at: ago(MIN),
    ...over
  });
  const read = async (rows: Row[], label = 'aiece', opts = {}) =>
    usedForText((await readUsedFor(fakeDb({ ai_usage: rows }, opts).admin, ['aiece', 'aimech'], NOW)).get(label));

  it('names the busiest apps and tasks, counts the rest, and leaves out key checks, test runs, old runs and other accounts', async () => {
    const times = (n: number, r: Row) => Array.from({ length: n }, () => r);
    const rows = [
      ...times(5, run('spotted', 'reel.read')),
      ...times(3, run('venbro', 'quote.draft')),
      ...times(2, run('rigs', 'mail.sort')),
      run('elevar', 'note.short'),
      run(null, 'other.task'),
      ...times(50, run('control-tower', 'system.account_probe')),
      run('spotted', 'reel.read', { is_test: true }),
      run('spotted', 'reel.read', { invoked_at: ago(25 * 60 * MIN) }),
      run('spotted', 'reel.read', { account: 'aimech' })
    ];
    expect(await read(rows)).toBe(
      'Used for, last 24 hours: spotted · reel.read (5 runs), venbro · quote.draft (3 runs), rigs · mail.sort (2 runs), 2 other kinds of job (2 runs).'
    );
    expect(await read(rows, 'aimech')).toBe('Used for, last 24 hours: spotted · reel.read (1 run).');
  });

  it('no usage, and nothing but key checks: no JICATE job', async () => {
    expect(await read([])).toBe('Used for, last 24 hours: no JICATE job (test runs not counted).');
    expect(await read([run('control-tower', 'system.account_probe')])).toBe('Used for, last 24 hours: no JICATE job (test runs not counted).');
  });

  it('a day with more runs than one read brings says how far back it goes, for every account', async () => {
    const rows = [
      run('rigs', 'mail.sort', { account: 'aimech', invoked_at: ago(20 * 60 * MIN) }),
      ...Array.from({ length: 1500 }, (_, i) => run('spotted', 'reel.read', { invoked_at: ago(i * 3600) }))
    ];
    expect(await read(rows)).toBe('Used for, since Tue 1 Dec, 2:40 pm: spotted · reel.read (1000 runs).');
    expect(await read(rows, 'aimech')).toBe('Used for, since Tue 1 Dec, 2:40 pm: no JICATE job (test runs not counted).');
  });

  it('a failed read is said', async () => {
    for (const opts of [DOWN, THROWS]) expect(await read([], 'aiece', opts)).toBe('Used for: not known just now.');
    expect(await read([run('a', 'b')], 'aiece', { maxRows: 0 })).toBe('Used for: not known just now.');
    expect(usedForText(undefined)).toBe('Used for: not known just now.');
  });
});

describe('readMacSignIn', () => {
  it('gives every feed newest first, nothing yet, no table, or a failure', async () => {
    const rows = [
      { runner: 'macusage-old', label: 'aimech', seen_at: ago(90 * MIN) },
      { runner: 'macusage-mac', label: 'aiece', seen_at: ago(5 * MIN) }
    ];
    expect(await readMacSignIn(fakeDb({ ai_mac_signin: rows }).admin)).toEqual({ kind: 'ok', rows: [rows[1], rows[0]] });
    expect(await readMacSignIn(fakeDb({}).admin)).toEqual({ kind: 'ok', rows: [] });
    for (const code of ['PGRST205', '42P01']) {
      expect(await readMacSignIn(fakeDb({}, { fail: () => ({ code, message: 'no such table' }) }).admin)).toEqual({ kind: 'missing' });
    }
    for (const opts of [DOWN, THROWS]) expect(await readMacSignIn(fakeDb({}, opts).admin)).toEqual({ kind: 'failed' });
  });

  it('with more feeds than are read, it keeps the newest', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ runner: `macusage-${i}`, label: 'aiece', seen_at: ago((30 - i) * MIN) }));
    const read = await readMacSignIn(fakeDb({ ai_mac_signin: rows }).admin);
    expect(read.kind === 'ok' && read.rows[0].runner).toBe('macusage-29');
  });
});

describe('readAccountUsers (one round of reads, kept for a minute)', () => {
  beforeEach(() => forgetAccountUsers());
  const LABELS = Array.from({ length: 9 }, (_, i) => `acc${i}`);

  it('asks four times for nine accounts, once per table, and not again within a minute', async () => {
    const db = fakeDb({});
    await readAccountUsers(db.admin, LABELS, [], NOW);
    expect(db.asked.map((a) => a.table).sort()).toEqual(['ai_account_key_fetches', 'ai_jobs', 'ai_mac_signin', 'ai_usage']);
    expect(Math.max(...db.asked.map((a) => a.limit))).toBeLessThanOrEqual(1000);
    for (let t = 10_000; t < KEEP_MS; t += 10_000) await readAccountUsers(db.admin, [...LABELS].reverse(), [], NOW + t);
    expect(db.asked).toHaveLength(4);
    await readAccountUsers(db.admin, LABELS, [], NOW + KEEP_MS);
    expect(db.asked).toHaveLength(8);
  });

  it('two pages opened at once share one round', async () => {
    const db = fakeDb({});
    await Promise.all([readAccountUsers(db.admin, LABELS, [], NOW), readAccountUsers(db.admin, LABELS, [], NOW)]);
    expect(db.asked).toHaveLength(4);
  });

  it('asks again when an account was added, and never keeps a failed round', async () => {
    const db = fakeDb({});
    await readAccountUsers(db.admin, LABELS, [], NOW);
    expect((await readAccountUsers(db.admin, [...LABELS, 'new'], [], NOW + 1)).keyTakers.has('new')).toBe(true);
    expect(db.asked).toHaveLength(8);
    for (const table of ['ai_mac_signin', 'ai_account_key_fetches', 'ai_usage', 'ai_jobs']) {
      forgetAccountUsers();
      let down = true;
      const flaky = fakeDb({}, { fail: (t) => (down && t === table ? { code: '57014', message: 'down' } : null) });
      await readAccountUsers(flaky.admin, LABELS, [], NOW);
      down = false;
      await readAccountUsers(flaky.admin, LABELS, [], NOW + 1);
      expect(flaky.asked, table).toHaveLength(8);
    }
  });

  it('keeps the account rows of the same round, so a newer reading does not make the Mac look unsaid', async () => {
    const db = fakeDb({ ai_mac_signin: [{ runner: 'macusage-mac', label: 'acc0', seen_at: ago(20 * MIN) }] });
    const before = [{ reported_by: 'macusage-mac', updated_at: ago(22 * MIN) }];
    await readAccountUsers(db.admin, LABELS, before, NOW);
    const again = await readAccountUsers(db.admin, LABELS, [{ reported_by: 'macusage-mac', updated_at: ago(MIN) }], NOW + 1000);
    expect(macView(again.mac, again.accounts, LABELS, NOW + 1000)).toMatchObject({ feeds: [{ kind: 'on' }] });
  });

  it('a read that hangs is given up after 5 seconds, said as failed, and not kept for the next page', async () => {
    for (const table of ['ai_mac_signin', 'ai_account_key_fetches', 'ai_usage']) {
      forgetAccountUsers();
      vi.useFakeTimers();
      try {
        let hangs = true;
        const db = fakeDb({}, { hangs: (t) => hangs && t === table });
        let got: Awaited<ReturnType<typeof readAccountUsers>> | null = null;
        const page = readAccountUsers(db.admin, ['acc0'], [], NOW).then((r) => (got = r));
        await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1);
        expect(got, table).toBeNull();
        await vi.advanceTimersByTimeAsync(1);
        const read = await page;
        const failed = [read.mac.kind, read.keyTakers.get('acc0')?.kind, read.usedFor.get('acc0')?.kind];
        expect(failed.filter((k) => k === 'failed'), table).toHaveLength(1);
        expect(failed[['ai_mac_signin', 'ai_account_key_fetches', 'ai_usage'].indexOf(table)], table).toBe('failed');
        hangs = false;
        await readAccountUsers(db.admin, ['acc0'], [], NOW + READ_TIMEOUT_MS);
        expect(db.asked, table).toHaveLength(8);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it('asks about no account when there is none', async () => {
    const db = fakeDb({});
    await readAccountUsers(db.admin, [], [], NOW);
    expect(db.asked.map((a) => a.table)).toEqual(['ai_mac_signin']);
  });
});

vi.spyOn(console, 'error').mockImplementation(() => {});
