/**
 * Read-only: the tax transactions a SUBSCRIPTION Checkout Session committed
 * beside its first invoice's own, before one tax transaction per charge was
 * enforced at completion (`services/checkout/completion.ts`).
 *
 * A subscription session's charge is its first invoice's payment, and the
 * engine commits that invoice's tax when it is paid. The session committed
 * its own calculation as well, so the same sale was recorded twice in the tax
 * report. This counts, per month of commitment and mode, the session
 * originals that have such an invoice twin (`duplicate`), and those that do
 * not (`session_only`: the session's is then the sale's only record and must
 * NOT be removed), with their tax totals. It writes nothing.
 */
import { sql } from 'drizzle-orm';
import type { DatabaseOrTransaction } from '../../db/postgres';

export interface DuplicateSessionTaxRow {
  readonly month: string;
  readonly livemode: boolean;
  readonly kind: 'duplicate' | 'session_only';
  readonly transactions: number;
  readonly merchants: number;
  /** Per currency, the summed tax (exclusive + inclusive) of the session calculations, base units. */
  readonly taxByCurrency: Record<string, string>;
}

export async function duplicateSessionTaxReport(
  db: DatabaseOrTransaction,
): Promise<DuplicateSessionTaxRow[]> {
  const rows = await db.execute<{
    month: string;
    livemode: boolean;
    kind: 'duplicate' | 'session_only';
    currency: string | null;
    transactions: string;
    merchants: string;
    amount_tax: string | null;
  }>(sql`
    with session_originals as (
      select t.id, t.merchant_id, t.committed_at, cs.payment_intent_id, c.currency,
             (coalesce(c.result->>'tax_amount_exclusive', '0')::numeric
              + coalesce(c.result->>'tax_amount_inclusive', '0')::numeric) as amount_tax
        from tax_transactions t
        join checkout_sessions cs
          on cs.public_id = t.reference and cs.merchant_id = t.merchant_id
        join tax_calculations c on c.id = t.calculation_id
       where t.reversal_of_id is null
         and cs.mode = 'subscription'
    )
    select to_char(date_trunc('month', s.committed_at at time zone 'UTC'), 'YYYY-MM') as month,
           m.livemode,
           case when exists (
             select 1
               from invoices i
               join tax_transactions it
                 on it.reference = i.public_id and it.merchant_id = i.merchant_id
                and it.reversal_of_id is null
              where i.payment_intent_id = s.payment_intent_id
                and i.merchant_id = s.merchant_id
           ) then 'duplicate' else 'session_only' end as kind,
           s.currency,
           count(*)::text as transactions,
           count(distinct s.merchant_id)::text as merchants,
           sum(s.amount_tax)::text as amount_tax
      from session_originals s
      join merchants m on m.id = s.merchant_id
     group by 1, 2, 3, 4
     order by 1, 2, 3, 4
  `);
  const grouped = new Map<
    string,
    DuplicateSessionTaxRow & { taxByCurrency: Record<string, string> }
  >();
  for (const row of rows) {
    const key = `${row.month}|${row.livemode}|${row.kind}`;
    const entry = grouped.get(key) ?? {
      month: row.month,
      livemode: row.livemode,
      kind: row.kind,
      transactions: 0,
      merchants: 0,
      taxByCurrency: {},
    };
    entry.taxByCurrency[row.currency ?? 'unknown'] = row.amount_tax ?? '0';
    grouped.set(key, {
      ...entry,
      transactions: entry.transactions + Number(row.transactions),
      merchants: Math.max(entry.merchants, Number(row.merchants)),
    });
  }
  return [...grouped.values()];
}
