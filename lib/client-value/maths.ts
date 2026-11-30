/**
 * Client value maths: price against what the client's problem costs them, and
 * check the client is worth it for JICATE. Pure functions, no I/O.
 *
 * Rule for every number here: null means "not set" and is never treated as 0.
 * A figure that needs a missing input comes back null, so the page says
 * "not set" instead of showing a made-up number.
 */

export const PRICE_OPTIONS = ['smaller', 'fuller'] as const;
export type PriceOption = (typeof PRICE_OPTIONS)[number];

/** Default for the "worth it for us?" rule, used when an app has no threshold of its own. */
export const DEFAULT_MIN_FEE_PER_SUPPORT_HOUR_INR = 1000;

export const WEEKS_PER_YEAR = 52;

/** One row of public.app_commercials, as the page uses it. */
export interface ClientValue {
  client_name: string | null;
  hours_per_week: number | null;
  cost_per_hour_inr: number | null;
  lost_orders_per_year_inr: number | null;
  problem_source: string | null;
  setup_fee_inr: number | null;
  monthly_fee_inr: number | null;
  price_option: PriceOption | null;
  start_date: string | null;
  support_hours_per_month: number | null;
  hours_saved_per_week: number | null;
  min_fee_per_support_hour_inr: number | null;
}

export const CLIENT_VALUE_FIELDS = [
  'client_name',
  'hours_per_week',
  'cost_per_hour_inr',
  'lost_orders_per_year_inr',
  'problem_source',
  'setup_fee_inr',
  'monthly_fee_inr',
  'price_option',
  'start_date',
  'support_hours_per_month',
  'hours_saved_per_week',
  'min_fee_per_support_hour_inr'
] as const satisfies readonly (keyof ClientValue)[];

export function emptyClientValue(): ClientValue {
  return {
    client_name: null,
    hours_per_week: null,
    cost_per_hour_inr: null,
    lost_orders_per_year_inr: null,
    problem_source: null,
    setup_fee_inr: null,
    monthly_fee_inr: null,
    price_option: null,
    start_date: null,
    support_hours_per_month: null,
    hours_saved_per_week: null,
    min_fee_per_support_hour_inr: null
  };
}

/** Postgres numeric arrives as a string; turn a DB row into a ClientValue. */
export function clientValueFromRow(row: Record<string, unknown> | null | undefined): ClientValue | null {
  if (!row) return null;
  const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
  const str = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v : null);
  const opt = row.price_option;
  return {
    client_name: str(row.client_name),
    hours_per_week: num(row.hours_per_week),
    cost_per_hour_inr: num(row.cost_per_hour_inr),
    lost_orders_per_year_inr: num(row.lost_orders_per_year_inr),
    problem_source: str(row.problem_source),
    setup_fee_inr: num(row.setup_fee_inr),
    monthly_fee_inr: num(row.monthly_fee_inr),
    price_option: opt === 'smaller' || opt === 'fuller' ? opt : null,
    start_date: str(row.start_date),
    support_hours_per_month: num(row.support_hours_per_month),
    hours_saved_per_week: num(row.hours_saved_per_week),
    min_fee_per_support_hour_inr: num(row.min_fee_per_support_hour_inr)
  };
}

// ── the sums ──────────────────────────────────────────────────────────────────

/**
 * What the problem costs the client a year:
 * hours a week × cost per hour × 52, plus lost or late orders a year.
 * Lost orders are optional (blank adds nothing); hours and cost per hour are
 * both needed, otherwise "not set".
 */
export function yearlyProblemCost(c: ClientValue | null): number | null {
  if (!c || c.hours_per_week == null || c.cost_per_hour_inr == null) return null;
  return c.hours_per_week * c.cost_per_hour_inr * WEEKS_PER_YEAR + (c.lost_orders_per_year_inr ?? 0);
}

/** What the client pays us in year one: setup fee + 12 × monthly fee. */
export function firstYearPrice(c: ClientValue | null): number | null {
  if (!c || c.setup_fee_inr == null || c.monthly_fee_inr == null) return null;
  return c.setup_fee_inr + 12 * c.monthly_fee_inr;
}

export type Payback =
  | { kind: 'not_set' }
  | { kind: 'never' }
  | { kind: 'months'; months: number };

/**
 * Payback, from the client's side: months until what the problem stops
 * costing them covers the setup fee, after paying the monthly fee.
 *   setup fee ÷ (problem cost a month − monthly fee)
 * If the monthly fee is as big as the monthly problem cost, it never pays back.
 */
export function paybackMonths(c: ClientValue | null): Payback {
  const yearly = yearlyProblemCost(c);
  if (!c || yearly == null || c.setup_fee_inr == null || c.monthly_fee_inr == null) return { kind: 'not_set' };
  const netPerMonth = yearly / 12 - c.monthly_fee_inr;
  if (netPerMonth <= 0) return { kind: 'never' };
  return { kind: 'months', months: Math.round((c.setup_fee_inr / netPerMonth) * 10) / 10 };
}

/** Value of hours saved a year (hours saved a week × cost per hour × 52), when both are set. */
export function hoursSavedValuePerYear(c: ClientValue | null): number | null {
  if (!c || c.hours_saved_per_week == null || c.cost_per_hour_inr == null) return null;
  return c.hours_saved_per_week * c.cost_per_hour_inr * WEEKS_PER_YEAR;
}

export type WorthIt =
  | { kind: 'not_set'; threshold: number; missing: string[] }
  | { kind: 'yes' | 'no'; threshold: number; feePerSupportHour: number | null };

/**
 * "Worth it for us?": the monthly fee per hour of support we give them, against
 * a threshold (the app's own, or DEFAULT_MIN_FEE_PER_SUPPORT_HOUR_INR).
 * AI jobs are on the ₹0 Max lane, so they are shown as counts and do not enter
 * this rule. Support hours must be entered; job or bug counts are never
 * turned into hours here.
 */
export function worthIt(c: ClientValue | null): WorthIt {
  const threshold = c?.min_fee_per_support_hour_inr ?? DEFAULT_MIN_FEE_PER_SUPPORT_HOUR_INR;
  const missing: string[] = [];
  if (c?.monthly_fee_inr == null) missing.push('monthly fee');
  if (c?.support_hours_per_month == null) missing.push('support hours a month');
  if (!c || c.monthly_fee_inr == null || c.support_hours_per_month == null) {
    return { kind: 'not_set', threshold, missing };
  }
  if (c.support_hours_per_month === 0) return { kind: 'yes', threshold, feePerSupportHour: null };
  const feePerSupportHour = c.monthly_fee_inr / c.support_hours_per_month;
  return { kind: feePerSupportHour >= threshold ? 'yes' : 'no', threshold, feePerSupportHour };
}

// ── what still needs entering ────────────────────────────────────────────────

/**
 * The fields the comparison needs, in plain words. Used by both the per-app
 * "Missing data" badge and the count on the summary list, so they agree.
 * Optional inputs (lost orders, hours saved, the threshold) are not listed.
 */
export const NEEDED_FIELDS: readonly { key: keyof ClientValue; label: string }[] = [
  { key: 'client_name', label: 'client name' },
  { key: 'hours_per_week', label: 'hours a week' },
  { key: 'cost_per_hour_inr', label: 'cost per hour' },
  { key: 'problem_source', label: 'source note' },
  { key: 'setup_fee_inr', label: 'setup fee' },
  { key: 'monthly_fee_inr', label: 'monthly fee' },
  { key: 'price_option', label: 'option' },
  { key: 'start_date', label: 'start date' },
  { key: 'support_hours_per_month', label: 'support hours a month' }
];

export function missingFields(c: ClientValue | null): string[] {
  return NEEDED_FIELDS.filter(({ key }) => c == null || c[key] == null).map(({ label }) => label);
}

/** True when not one field has been entered (no row counts as nothing). */
export function hasNoData(c: ClientValue | null): boolean {
  return c == null || CLIENT_VALUE_FIELDS.every((k) => c[k] == null);
}

export interface SummaryCounts {
  apps: number;
  nothingFilled: number;
  missingSome: number;
  complete: number;
}

export function summariseMissing(values: (ClientValue | null)[]): SummaryCounts {
  let nothingFilled = 0;
  let missingSome = 0;
  for (const v of values) {
    if (hasNoData(v)) nothingFilled++;
    else if (missingFields(v).length > 0) missingSome++;
  }
  return { apps: values.length, nothingFilled, missingSome, complete: values.length - nothingFilled - missingSome };
}

// ── display ──────────────────────────────────────────────────────────────────

export const NOT_SET = 'not set';

const INR = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const PLAIN = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 1 });

/** ₹1,20,000 (Indian grouping, whole rupees); null → "not set". */
export function formatInr(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return NOT_SET;
  return INR.format(Math.round(n));
}

/** 1,234.5 (Indian grouping); null → "not set". */
export function formatNumber(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return NOT_SET;
  return PLAIN.format(n);
}

export function formatPayback(p: Payback): string {
  if (p.kind === 'not_set') return NOT_SET;
  if (p.kind === 'never') return 'never pays back';
  return `${PLAIN.format(p.months)} ${p.months === 1 ? 'month' : 'months'}`;
}

// ── checking what was typed ──────────────────────────────────────────────────

export type FieldErrors = Partial<Record<keyof ClientValue, string>>;
export type ParseResult = { ok: true; value: ClientValue } | { ok: false; errors: FieldErrors };

const MONEY_MAX = 1e12;
const HOURS_PER_WEEK_MAX = 168;
const HOURS_PER_MONTH_MAX = 744;

const NUMBER_RULES: Partial<Record<keyof ClientValue, { max: number; label: string }>> = {
  hours_per_week: { max: HOURS_PER_WEEK_MAX, label: 'Hours a week' },
  cost_per_hour_inr: { max: MONEY_MAX, label: 'Cost per hour' },
  lost_orders_per_year_inr: { max: MONEY_MAX, label: 'Lost or late orders a year' },
  setup_fee_inr: { max: MONEY_MAX, label: 'Setup fee' },
  monthly_fee_inr: { max: MONEY_MAX, label: 'Monthly fee' },
  support_hours_per_month: { max: HOURS_PER_MONTH_MAX, label: 'Support hours a month' },
  hours_saved_per_week: { max: HOURS_PER_WEEK_MAX, label: 'Hours saved a week' },
  min_fee_per_support_hour_inr: { max: MONEY_MAX, label: 'Worth-it threshold' }
};

const TEXT_RULES: Partial<Record<keyof ClientValue, number>> = {
  client_name: 200,
  problem_source: 500
};

function blank(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

/**
 * Checks what was typed. Blank stays blank ("not set"). Numbers may carry ₹,
 * commas or spaces ("1,20,000") and must be 0 or more. Used by the server
 * action, so whatever the browser sends is checked again here.
 */
export function parseClientValueInput(raw: Record<string, unknown> | null | undefined): ParseResult {
  const input = raw ?? {};
  const value = emptyClientValue();
  const errors: FieldErrors = {};

  for (const [key, rule] of Object.entries(NUMBER_RULES) as [keyof ClientValue, { max: number; label: string }][]) {
    const v = input[key];
    if (blank(v)) continue;
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(/[₹,\s]/g, '')) : NaN;
    if (!Number.isFinite(n)) errors[key] = `${rule.label} must be a number.`;
    else if (n < 0) errors[key] = `${rule.label} can't be below 0.`;
    else if (n > rule.max) errors[key] = `${rule.label} is too large.`;
    else (value as unknown as Record<string, unknown>)[key] = n;
  }

  for (const [key, max] of Object.entries(TEXT_RULES) as [keyof ClientValue, number][]) {
    const v = input[key];
    if (blank(v)) continue;
    if (typeof v !== 'string') errors[key] = 'Must be text.';
    else if (v.trim().length > max) errors[key] = `Keep it under ${max} characters.`;
    else (value as unknown as Record<string, unknown>)[key] = v.trim();
  }

  const opt = input.price_option;
  if (!blank(opt)) {
    if (opt === 'smaller' || opt === 'fuller') value.price_option = opt;
    else errors.price_option = 'Option must be smaller or fuller.';
  }

  const date = input.start_date;
  if (!blank(date)) {
    const s = typeof date === 'string' ? date.trim() : '';
    const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : null;
    if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
      errors.start_date = 'Start date must be a real date.';
    } else value.start_date = s;
  }

  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, value };
}
