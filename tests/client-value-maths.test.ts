import { describe, it, expect } from 'vitest';
import {
  clientValueFromRow,
  DEFAULT_MIN_FEE_PER_SUPPORT_HOUR_INR,
  emptyClientValue,
  firstYearPrice,
  formatInr,
  formatNumber,
  formatPayback,
  hasNoData,
  hoursSavedValuePerYear,
  missingFields,
  NOT_SET,
  parseClientValueInput,
  paybackMonths,
  summariseMissing,
  worthIt,
  yearlyProblemCost,
  type ClientValue
} from '@/lib/client-value/maths';
import { countIncidents } from '@/lib/client-value/data';

const v = (over: Partial<ClientValue>): ClientValue => ({ ...emptyClientValue(), ...over });

const FULL = v({
  client_name: 'Elevar',
  hours_per_week: 10,
  cost_per_hour_inr: 500,
  lost_orders_per_year_inr: 40_000,
  problem_source: 'discovery call',
  setup_fee_inr: 60_000,
  monthly_fee_inr: 10_000,
  price_option: 'smaller',
  start_date: '2026-12-01',
  support_hours_per_month: 4
});

describe('problem cost a year', () => {
  it('is hours a week × cost per hour × 52 plus lost orders', () => {
    // 10 × 500 × 52 = 2,60,000; + 40,000 = 3,00,000
    expect(yearlyProblemCost(FULL)).toBe(300_000);
  });
  it('treats blank lost orders as nothing added (they are optional)', () => {
    expect(yearlyProblemCost(v({ hours_per_week: 2, cost_per_hour_inr: 1000 }))).toBe(104_000);
  });
  it('is not set when hours or cost per hour is missing, even with lost orders', () => {
    expect(yearlyProblemCost(v({ cost_per_hour_inr: 500, lost_orders_per_year_inr: 1 }))).toBeNull();
    expect(yearlyProblemCost(v({ hours_per_week: 10 }))).toBeNull();
    expect(yearlyProblemCost(null)).toBeNull();
  });
  it('keeps a real 0 as 0, not "not set"', () => {
    expect(yearlyProblemCost(v({ hours_per_week: 0, cost_per_hour_inr: 500 }))).toBe(0);
  });
});

describe('price in year one', () => {
  it('is setup + 12 × monthly', () => {
    expect(firstYearPrice(FULL)).toBe(180_000);
  });
  it('allows a ₹0 setup fee', () => {
    expect(firstYearPrice(v({ setup_fee_inr: 0, monthly_fee_inr: 5000 }))).toBe(60_000);
  });
  it('is not set when either fee is missing', () => {
    expect(firstYearPrice(v({ setup_fee_inr: 1 }))).toBeNull();
    expect(firstYearPrice(v({ monthly_fee_inr: 1 }))).toBeNull();
  });
});

describe('payback for the client', () => {
  it('is setup ÷ (problem a month − monthly fee)', () => {
    // 3,00,000 / 12 = 25,000 a month; − 10,000 = 15,000; 60,000 / 15,000 = 4
    expect(paybackMonths(FULL)).toEqual({ kind: 'months', months: 4 });
  });
  it('rounds to one decimal', () => {
    expect(paybackMonths(v({ ...FULL, setup_fee_inr: 50_000 }))).toEqual({ kind: 'months', months: 3.3 });
  });
  it('is 0 months with no setup fee', () => {
    expect(paybackMonths(v({ ...FULL, setup_fee_inr: 0 }))).toEqual({ kind: 'months', months: 0 });
  });
  it('never pays back when the monthly fee is as big as the monthly problem cost', () => {
    expect(paybackMonths(v({ ...FULL, monthly_fee_inr: 25_000 }))).toEqual({ kind: 'never' });
    expect(paybackMonths(v({ ...FULL, monthly_fee_inr: 30_000 }))).toEqual({ kind: 'never' });
  });
  it('is not set when any input is missing', () => {
    expect(paybackMonths(v({ ...FULL, setup_fee_inr: null }))).toEqual({ kind: 'not_set' });
    expect(paybackMonths(v({ ...FULL, hours_per_week: null }))).toEqual({ kind: 'not_set' });
    expect(paybackMonths(null)).toEqual({ kind: 'not_set' });
  });
  it('reads in plain words', () => {
    expect(formatPayback({ kind: 'months', months: 4 })).toBe('4 months');
    expect(formatPayback({ kind: 'months', months: 1 })).toBe('1 month');
    expect(formatPayback({ kind: 'never' })).toBe('never pays back');
    expect(formatPayback({ kind: 'not_set' })).toBe(NOT_SET);
  });
});

describe('worth it for us?', () => {
  it('yes when the monthly fee per support hour meets the default threshold', () => {
    // 10,000 / 4 = 2,500 per hour ≥ 1,000
    expect(worthIt(FULL)).toEqual({ kind: 'yes', threshold: DEFAULT_MIN_FEE_PER_SUPPORT_HOUR_INR, feePerSupportHour: 2500 });
  });
  it('no when it falls below', () => {
    expect(worthIt(v({ monthly_fee_inr: 3000, support_hours_per_month: 6 })).kind).toBe('no');
  });
  it('uses the app’s own threshold when set', () => {
    const w = worthIt(v({ ...FULL, min_fee_per_support_hour_inr: 3000 }));
    expect(w).toEqual({ kind: 'no', threshold: 3000, feePerSupportHour: 2500 });
  });
  it('exactly at the threshold counts as yes', () => {
    expect(worthIt(v({ monthly_fee_inr: 4000, support_hours_per_month: 4 })).kind).toBe('yes');
  });
  it('yes with zero support hours', () => {
    expect(worthIt(v({ monthly_fee_inr: 1, support_hours_per_month: 0 }))).toMatchObject({ kind: 'yes', feePerSupportHour: null });
  });
  it('not set, naming what is missing, when fee or support hours are blank', () => {
    expect(worthIt(v({ monthly_fee_inr: 10_000 }))).toMatchObject({ kind: 'not_set', missing: ['support hours a month'] });
    expect(worthIt(null)).toMatchObject({ kind: 'not_set', missing: ['monthly fee', 'support hours a month'] });
  });
});

describe('hours saved', () => {
  it('is hours saved a week × cost per hour × 52', () => {
    expect(hoursSavedValuePerYear(v({ hours_saved_per_week: 5, cost_per_hour_inr: 400 }))).toBe(104_000);
  });
  it('is not set without both', () => {
    expect(hoursSavedValuePerYear(v({ hours_saved_per_week: 5 }))).toBeNull();
  });
});

describe('missing data', () => {
  it('lists every needed field for an app with nothing', () => {
    expect(missingFields(null)).toHaveLength(9);
    expect(hasNoData(null)).toBe(true);
    expect(hasNoData(emptyClientValue())).toBe(true);
  });
  it('lists nothing for a complete app, and optional fields are not needed', () => {
    expect(missingFields(FULL)).toEqual([]);
  });
  it('names the gaps in plain words', () => {
    expect(missingFields(v({ ...FULL, monthly_fee_inr: null, start_date: null }))).toEqual(['monthly fee', 'start date']);
  });
  it('one optional field entered still counts as started', () => {
    expect(hasNoData(v({ lost_orders_per_year_inr: 0 }))).toBe(false);
  });
  it('the summary counts agree with the badge', () => {
    const counts = summariseMissing([null, emptyClientValue(), v({ client_name: 'X' }), FULL]);
    expect(counts).toEqual({ apps: 4, nothingFilled: 2, missingSome: 1, complete: 1 });
  });
});

describe('Indian number format', () => {
  it('groups in lakhs and crores', () => {
    expect(formatInr(120000)).toBe('₹1,20,000');
    expect(formatInr(12_345_678)).toBe('₹1,23,45,678');
    expect(formatInr(0)).toBe('₹0');
  });
  it('rounds to whole rupees', () => {
    expect(formatInr(999.6)).toBe('₹1,000');
  });
  it('shows "not set" for missing, never ₹0', () => {
    expect(formatInr(null)).toBe(NOT_SET);
    expect(formatInr(undefined)).toBe(NOT_SET);
    expect(formatNumber(null)).toBe(NOT_SET);
    expect(formatNumber(150000)).toBe('1,50,000');
  });
});

describe('checking what was typed', () => {
  it('keeps blanks as not set', () => {
    const r = parseClientValueInput({ hours_per_week: '', client_name: '  ', price_option: '' });
    expect(r).toEqual({ ok: true, value: emptyClientValue() });
    expect(parseClientValueInput(undefined)).toEqual({ ok: true, value: emptyClientValue() });
  });
  it('accepts ₹, commas and spaces', () => {
    const r = parseClientValueInput({ setup_fee_inr: '₹1,20,000', monthly_fee_inr: ' 15 000 ', hours_per_week: 7.5 });
    expect(r.ok && r.value).toMatchObject({ setup_fee_inr: 120000, monthly_fee_inr: 15000, hours_per_week: 7.5 });
  });
  it('accepts 0', () => {
    const r = parseClientValueInput({ setup_fee_inr: '0' });
    expect(r.ok && r.value.setup_fee_inr).toBe(0);
  });
  it('refuses numbers below 0', () => {
    const r = parseClientValueInput({ monthly_fee_inr: '-1', support_hours_per_month: -0.5 });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.monthly_fee_inr).toMatch(/below 0/);
      expect(r.errors.support_hours_per_month).toMatch(/below 0/);
    }
  });
  it('refuses words, too-large values and more than 168 hours a week', () => {
    const r = parseClientValueInput({ cost_per_hour_inr: 'abc', setup_fee_inr: '1e13', hours_per_week: 169 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.errors).sort()).toEqual(['cost_per_hour_inr', 'hours_per_week', 'setup_fee_inr']);
  });
  it('checks the option and the date', () => {
    expect(parseClientValueInput({ price_option: 'fuller' })).toMatchObject({ ok: true, value: { price_option: 'fuller' } });
    expect(parseClientValueInput({ price_option: 'biggest' }).ok).toBe(false);
    expect(parseClientValueInput({ start_date: '2026-12-01' })).toMatchObject({ ok: true, value: { start_date: '2026-12-01' } });
    expect(parseClientValueInput({ start_date: '2026-02-30' }).ok).toBe(false);
    expect(parseClientValueInput({ start_date: '1 Dec' }).ok).toBe(false);
  });
  it('trims text and caps its length', () => {
    expect(parseClientValueInput({ client_name: '  Rigs  ' })).toMatchObject({ ok: true, value: { client_name: 'Rigs' } });
    expect(parseClientValueInput({ problem_source: 'x'.repeat(501) }).ok).toBe(false);
  });
  it('ignores keys it does not know', () => {
    const r = parseClientValueInput({ application_id: 'evil', updated_by: 'x', hours_per_week: '1' });
    expect(r.ok && Object.keys(r.value).sort()).toEqual(Object.keys(emptyClientValue()).sort());
  });
});

describe('reading a database row', () => {
  it('turns numeric strings into numbers and keeps nulls', () => {
    expect(clientValueFromRow({ setup_fee_inr: '60000.00', monthly_fee_inr: null, price_option: 'smaller' })).toMatchObject({
      setup_fee_inr: 60000,
      monthly_fee_inr: null,
      price_option: 'smaller'
    });
    expect(clientValueFromRow(null)).toBeNull();
  });
});

describe('uptime incidents', () => {
  it('counts a run of failed checks once', () => {
    const ok = { ok: true };
    const down = { ok: false };
    expect(countIncidents([ok, down, down, ok, down, ok])).toEqual({ checks: 6, downChecks: 3, incidents: 2 });
    expect(countIncidents([])).toEqual({ checks: 0, downChecks: 0, incidents: 0 });
    expect(countIncidents([down])).toEqual({ checks: 1, downChecks: 1, incidents: 1 });
  });
});
