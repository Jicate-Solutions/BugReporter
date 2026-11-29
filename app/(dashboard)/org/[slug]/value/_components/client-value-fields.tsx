'use client';

/**
 * The client value inputs, shared by the New Application form and the Edit form
 * on the value page. Rendered only when the server already decided the viewer
 * is the Director; the save action checks again.
 *
 * Everything is optional: a blank box is saved as "not set", never as 0.
 */

import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  DEFAULT_MIN_FEE_PER_SUPPORT_HOUR_INR,
  formatInr,
  type ClientValue,
  type FieldErrors
} from '@/lib/client-value/maths';

export type ClientValueDraft = Record<keyof ClientValue, string>;

export function draftFromValue(v: ClientValue | null): ClientValueDraft {
  const s = (x: string | number | null | undefined) => (x == null ? '' : String(x));
  return {
    client_name: s(v?.client_name),
    hours_per_week: s(v?.hours_per_week),
    cost_per_hour_inr: s(v?.cost_per_hour_inr),
    lost_orders_per_year_inr: s(v?.lost_orders_per_year_inr),
    problem_source: s(v?.problem_source),
    setup_fee_inr: s(v?.setup_fee_inr),
    monthly_fee_inr: s(v?.monthly_fee_inr),
    price_option: s(v?.price_option),
    start_date: s(v?.start_date),
    support_hours_per_month: s(v?.support_hours_per_month),
    hours_saved_per_week: s(v?.hours_saved_per_week),
    min_fee_per_support_hour_inr: s(v?.min_fee_per_support_hour_inr)
  };
}

export function draftHasAnything(d: ClientValueDraft): boolean {
  return Object.values(d).some((v) => v.trim() !== '');
}

function NumberField({
  id,
  label,
  hint,
  draft,
  errors,
  onChange,
  prefix
}: {
  id: keyof ClientValue;
  label: string;
  hint?: string;
  draft: ClientValueDraft;
  errors?: FieldErrors;
  onChange: (key: keyof ClientValue, value: string) => void;
  prefix?: string;
}) {
  const htmlId = `cv-${id}`;
  return (
    <div className='space-y-1.5'>
      <Label htmlFor={htmlId}>{label}</Label>
      <div className='flex items-center gap-2'>
        {prefix && <span className='text-muted-foreground text-sm'>{prefix}</span>}
        <Input
          id={htmlId}
          inputMode='decimal'
          placeholder='not set'
          value={draft[id]}
          onChange={(e) => onChange(id, e.target.value)}
          aria-invalid={Boolean(errors?.[id])}
        />
      </div>
      {hint && <p className='text-muted-foreground text-xs'>{hint}</p>}
      {errors?.[id] && <p className='text-destructive text-xs'>{errors[id]}</p>}
    </div>
  );
}

export function ClientValueFields({
  draft,
  onChange,
  errors,
  showLaterFields = false
}: {
  draft: ClientValueDraft;
  onChange: (key: keyof ClientValue, value: string) => void;
  errors?: FieldErrors;
  /** Support hours, hours saved and the worth-it threshold: on the Edit form only. */
  showLaterFields?: boolean;
}) {
  const common = { draft, errors, onChange };
  return (
    <div className='space-y-6'>
      <div className='space-y-1.5'>
        <Label htmlFor='cv-client_name'>Client or business name</Label>
        <Input
          id='cv-client_name'
          placeholder='not set'
          value={draft.client_name}
          onChange={(e) => onChange('client_name', e.target.value)}
        />
        {errors?.client_name && <p className='text-destructive text-xs'>{errors.client_name}</p>}
      </div>

      <fieldset className='space-y-3'>
        <legend className='text-sm font-semibold'>The problem: what it costs them</legend>
        <div className='grid gap-4 sm:grid-cols-3'>
          <NumberField id='hours_per_week' label='Hours lost a week' {...common} />
          <NumberField id='cost_per_hour_inr' label='Cost per hour' prefix='₹' {...common} />
          <NumberField
            id='lost_orders_per_year_inr'
            label='Lost or late orders a year'
            prefix='₹'
            hint='Optional'
            {...common}
          />
        </div>
        <div className='space-y-1.5'>
          <Label htmlFor='cv-problem_source'>Where these numbers came from</Label>
          <Textarea
            id='cv-problem_source'
            rows={2}
            placeholder='For example: CII pre-form 12 Dec, or discovery call'
            value={draft.problem_source}
            onChange={(e) => onChange('problem_source', e.target.value)}
          />
          {errors?.problem_source && <p className='text-destructive text-xs'>{errors.problem_source}</p>}
        </div>
      </fieldset>

      <fieldset className='space-y-3'>
        <legend className='text-sm font-semibold'>The price</legend>
        <div className='grid gap-4 sm:grid-cols-2'>
          <NumberField id='setup_fee_inr' label='Setup fee (one-off)' prefix='₹' {...common} />
          <NumberField id='monthly_fee_inr' label='Monthly fee' prefix='₹' {...common} />
          <div className='space-y-1.5'>
            <Label htmlFor='cv-price_option'>Option the client took</Label>
            <select
              id='cv-price_option'
              className='border-input bg-background h-9 w-full rounded-md border px-3 text-sm'
              value={draft.price_option}
              onChange={(e) => onChange('price_option', e.target.value)}
            >
              <option value=''>not set</option>
              <option value='smaller'>Smaller</option>
              <option value='fuller'>Fuller</option>
            </select>
            {errors?.price_option && <p className='text-destructive text-xs'>{errors.price_option}</p>}
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='cv-start_date'>Start date</Label>
            <Input
              id='cv-start_date'
              type='date'
              value={draft.start_date}
              onChange={(e) => onChange('start_date', e.target.value)}
            />
            {errors?.start_date && <p className='text-destructive text-xs'>{errors.start_date}</p>}
          </div>
        </div>
      </fieldset>

      {showLaterFields && (
        <fieldset className='space-y-3'>
          <legend className='text-sm font-semibold'>Looking after them, and results</legend>
          <div className='grid gap-4 sm:grid-cols-3'>
            <NumberField
              id='support_hours_per_month'
              label='Our support hours a month'
              hint='Needed for "worth it for us?"'
              {...common}
            />
            <NumberField
              id='hours_saved_per_week'
              label='Hours saved a week'
              hint='Optional; later from the 90-day results'
              {...common}
            />
            <NumberField
              id='min_fee_per_support_hour_inr'
              label='Worth it if fee per support hour is at least'
              prefix='₹'
              hint={`Blank uses ${formatInr(DEFAULT_MIN_FEE_PER_SUPPORT_HOUR_INR)}`}
              {...common}
            />
          </div>
        </fieldset>
      )}
    </div>
  );
}
