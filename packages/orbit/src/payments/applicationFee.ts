import type { PaymentIntent } from '@peable.to/shared-types';
import { formatAmount } from '../format/money';

export function paymentApplicationFee(payment: PaymentIntent): string | null {
  const rate = payment.application_fee_rate_bps;
  const amount = payment.application_fee_amount;
  if (rate === undefined) return amount === null ? null : formatAmount(amount, payment.currency);
  return `${formatAmount(amount ?? '0', payment.currency)} (${rate / 100}%)`;
}
