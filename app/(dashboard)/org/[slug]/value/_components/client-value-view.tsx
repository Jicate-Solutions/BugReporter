/**
 * Server-rendered pieces of the client value pages.
 */

import { Badge } from '@/components/ui/badge';
import {
  formatInr,
  formatNumber,
  missingFields,
  NOT_SET,
  type Payback,
  type WorthIt
} from '@/lib/client-value/maths';
import type { ClientValue } from '@/lib/client-value/maths';

export function Row({ label, value, note }: { label: string; value: string; note?: string }) {
  const unset = value === NOT_SET || value === NOT_AVAILABLE;
  return (
    <div className='flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b py-2 last:border-b-0'>
      <span className='text-muted-foreground text-sm'>{label}</span>
      <span className='text-right'>
        <span className={unset ? 'text-muted-foreground text-sm italic' : 'font-medium tabular-nums'}>{value}</span>
        {note && <span className='text-muted-foreground block text-xs'>{note}</span>}
      </span>
    </div>
  );
}

export function WorthItBadge({ w }: { w: WorthIt }) {
  if (w.kind === 'not_set') return <Badge variant='outline'>Worth it: not set</Badge>;
  if (w.kind === 'yes') return <Badge className='bg-green-600 text-white hover:bg-green-600'>Worth it: yes</Badge>;
  return <Badge className='bg-red-600 text-white hover:bg-red-600'>Worth it: no</Badge>;
}

export function worthItNote(w: WorthIt): string {
  const rule = `rule: monthly fee per support hour at least ${formatInr(w.threshold)}`;
  if (w.kind === 'not_set') return `Needs ${w.missing.join(' and ')} (${rule})`;
  if (w.feePerSupportHour == null) return `No support hours yet (${rule})`;
  return `${formatInr(w.feePerSupportHour)} per support hour (${rule})`;
}

export function paybackNote(p: Payback): string | undefined {
  if (p.kind === 'never') return 'The monthly fee is as big as the monthly problem cost';
  return 'Setup fee ÷ (problem cost a month − monthly fee)';
}

export function MissingBadge({ value }: { value: ClientValue | null }) {
  const missing = missingFields(value);
  if (missing.length === 0) return <Badge variant='outline'>Complete</Badge>;
  return (
    <Badge variant='outline' className='border-amber-500 text-amber-700' title={`Missing: ${missing.join(', ')}`}>
      Missing data ({missing.length})
    </Badge>
  );
}

export const NOT_AVAILABLE = 'not available';

export function countOrUnavailable(n: number | null): string {
  return n == null ? NOT_AVAILABLE : formatNumber(n);
}
