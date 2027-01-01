import type { PaymentIntent } from '@peable.to/contracts';
import { CURRENCY_DECIMALS } from '@peable.to/contracts/vocabulary/money';

/** The seller-facing fields of a payment, without payer secrets or metadata. */
export type SellerPayment = Pick<
  PaymentIntent,
  | 'id'
  | 'amount'
  | 'currency'
  | 'status'
  | 'description'
  | 'created'
  | 'application_fee_amount'
  | 'application_fee_rate_bps'
> & { readonly connected_account: string };

export type ListSellerPayments = (query: {
  connected_account: string;
  starting_after?: string;
}) => Promise<{ data: readonly SellerPayment[]; has_more: boolean }>;

/** What the fee column is called unless the platform names it: Peable's own default fee. */
export const DEFAULT_FEE_LABEL = 'Peable application fee';

function formatAmount(amount: string, currency: SellerPayment['currency']): string {
  const places = CURRENCY_DECIMALS[currency];
  const padded = amount.padStart(places + 1, '0');
  const value = places === 0 ? padded : `${padded.slice(0, -places)}.${padded.slice(-places)}`;
  return `${value} ${currency}`;
}

/** A seller's payment list with expandable detail for each row. */
export function renderSellerPayments(
  document: Document,
  account: string,
  listPayments: ListSellerPayments,
  locale?: string,
  /** A platform that sets its own application fee names it (its commission). */
  feeLabel: string = DEFAULT_FEE_LABEL,
): HTMLElement {
  const section = document.createElement('section');
  const table = document.createElement('table');
  table.createCaption().textContent = 'Payments';
  const header = table.createTHead().insertRow();
  for (const title of ['Payment', 'Amount', feeLabel, 'Status', 'Date']) {
    const cell = document.createElement('th');
    cell.scope = 'col';
    cell.textContent = title;
    header.append(cell);
  }
  const body = table.createTBody();
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const more = document.createElement('button');
  more.type = 'button';
  more.textContent = 'Load more';
  more.hidden = true;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' });
  let startingAfter: string | undefined;

  function appendPayment(payment: SellerPayment) {
    const row = body.insertRow();
    const amount = formatAmount(payment.amount, payment.currency);
    const rate = payment.application_fee_rate_bps;
    const feeAmount = payment.application_fee_amount ?? (rate === undefined ? null : '0');
    const fee =
      feeAmount === null
        ? '—'
        : `${formatAmount(feeAmount, payment.currency)}${rate === undefined ? '' : ` (${rate / 100}%)`}`;
    const paymentStatus = payment.status.replace(/_/g, ' ');
    const created = date.format(payment.created * 1000);
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    const fields = document.createElement('dl');
    summary.textContent = payment.description || payment.id;
    for (const [label, value] of [
      ['Payment ID', payment.id],
      ['Amount', amount],
      [feeLabel, fee],
      ['Status', paymentStatus],
      ['Date', created],
    ]) {
      const name = document.createElement('dt');
      const field = document.createElement('dd');
      name.textContent = label;
      field.textContent = value;
      fields.append(name, field);
    }
    details.append(summary, fields);
    row.insertCell().append(details);
    for (const text of [amount, fee, paymentStatus, created]) row.insertCell().textContent = text;
  }

  async function loadPage() {
    more.disabled = true;
    status.textContent = 'Loading payments…';
    try {
      const page = await listPayments({
        connected_account: account,
        ...(startingAfter === undefined ? {} : { starting_after: startingAfter }),
      });
      if (page.data.some((payment) => payment.connected_account !== account)) {
        throw new Error('The payment list does not match the selected seller');
      }
      for (const payment of page.data) appendPayment(payment);
      startingAfter = page.data.at(-1)?.id;
      more.hidden = !page.has_more || startingAfter === undefined;
      more.textContent = 'Load more';
      status.textContent = body.rows.length === 0 ? 'No payments yet.' : '';
    } catch {
      more.hidden = false;
      more.textContent = 'Retry';
      status.textContent = 'Payments could not be loaded.';
    } finally {
      more.disabled = false;
    }
  }

  more.addEventListener('click', () => void loadPage());
  section.append(table, status, more);
  void loadPage();
  return section;
}
