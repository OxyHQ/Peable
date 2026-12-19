/**
 * `automatic_tax` on a Checkout Session — Peable Tax (ADR 0011), with the
 * address the payer gave as the location evidence.
 *
 * Fails CLOSED: a sale Peable Tax cannot price is `failed`, and a failed
 * session cannot be confirmed — never priced at zero tax. A sale where the
 * merchant is not registered is priced at zero and recorded as such by the
 * calculation (`collection: not_registered`), which is Peable Tax's own rule —
 * unless the merchant refuses such sales where the payer is (ADR 0027 D9), which
 * is a refusal of the order (`tax_registration_required`), not a failed price.
 * Location evidence is the billing address only: never language, currency or
 * timezone (ADR 0011).
 */
import type { CreateTaxLocationEvidenceParams } from '@peable.to/contracts';
import type { Address, CurrencyCode } from '@peable.to/shared-types';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import { TaxError, type TaxService } from '../tax/taxService';
import type { AutomaticTaxStatus } from '../../db/schema/valueSets';
import { CheckoutError } from './errors';
import type { LineTaxes } from './totals';

export interface TaxableLine {
  readonly key: string;
  /** The line's amount after its discount. */
  readonly amount: bigint;
  readonly quantity: number;
  readonly taxCode: string | null;
  readonly taxBehavior: 'inclusive' | 'exclusive' | 'unspecified';
}

/**
 * What the payer's connection says about where they are. Only a country the
 * edge resolved from the connection's address: it is the second kind of
 * evidence an EU or UK sale needs beside the billing address.
 */
export interface PayerSignals {
  readonly ip: string;
  readonly ipCountry: string;
}

export type CheckoutTaxResult =
  | { readonly status: null; readonly taxes: LineTaxes; readonly calculationId: null }
  | {
      readonly status: Exclude<AutomaticTaxStatus, 'complete'>;
      readonly taxes: LineTaxes;
      readonly calculationId: null;
      readonly reason?: string;
    }
  | { readonly status: 'complete'; readonly taxes: LineTaxes; readonly calculationId: string };

const NONE: LineTaxes = new Map();

/** Whether an address locates the payer for Peable Tax at all. */
export function locatesPayer(address: Address | null | undefined): boolean {
  return Boolean(address?.country);
}

/** The field a payer changes to be placed elsewhere: their billing country. */
const COUNTRY_PARAM = 'customer_details[address][country]';

/**
 * The ADR 0027 D9 refusal as the payer receives it: 400
 * `tax_registration_required` on the country field, before any payment exists.
 */
function registrationRequired(country: string | null): CheckoutError {
  return new CheckoutError(
    400,
    'tax_registration_required',
    country
      ? `this merchant does not sell in ${country} until it is registered for tax there`
      : 'this merchant does not sell everywhere, and your location could not be established',
    COUNTRY_PARAM,
  );
}

/**
 * What the checkout knows of where the payer is, as Peable Tax evidence: the
 * billing address they gave, and the country the edge places their
 * connection in.
 */
function payerEvidence(
  address: Address | null | undefined,
  payer: PayerSignals | undefined,
): CreateTaxLocationEvidenceParams['evidence'] {
  const country = address?.country;
  return [
    ...(address && country
      ? [
          {
            type: 'billing_address' as const,
            address: {
              country,
              ...(address.state ? { state: address.state } : {}),
              ...(address.postal_code ? { postal_code: address.postal_code } : {}),
              ...(address.city ? { city: address.city } : {}),
              ...(address.line1 ? { line1: address.line1 } : {}),
              ...(address.line2 ? { line2: address.line2 } : {}),
            },
          },
        ]
      : []),
    ...(payer
      ? [{ type: 'ip_address' as const, ip_address: payer.ip, country: payer.ipCountry }]
      : []),
  ];
}

/**
 * ADR 0027 D9: refuse the order when the merchant does not sell, unregistered,
 * where the payer is. With automatic tax the payer is placed by the billing
 * country they declare (Peable Tax asks for it, and confirm refuses without
 * it), so nothing is judged before they give one; without it, by the billing
 * address when the checkout collects one, else by their connection.
 *
 * @throws {CheckoutError} 400 `tax_registration_required`.
 */
export async function assertSellsToPayer(
  tax: TaxService | undefined,
  merchant: MerchantRow,
  input: {
    readonly automaticTax: boolean;
    readonly address: Address | null | undefined;
    readonly payer?: PayerSignals | undefined;
    readonly lines: readonly { readonly taxCode: string | null; readonly quantity: number }[];
  },
): Promise<void> {
  if (!tax) return;
  if (input.automaticTax && !locatesPayer(input.address)) return;
  const sold = input.lines.filter((line) => line.quantity > 0);
  if (sold.length === 0) return;
  const refusal = await tax.unregisteredSaleRefusal(merchant, {
    evidence: payerEvidence(input.address, input.payer),
    taxCodes: sold.map((line) => line.taxCode),
  });
  if (refusal) throw registrationRequired(refusal.country);
}

/**
 * Price the order's tax. `enabled: false` is no tax at all; no address is
 * `requires_location_inputs`; anything Peable Tax refuses is `failed`.
 */
export async function checkoutTax(
  tax: TaxService | undefined,
  merchant: MerchantRow,
  input: {
    readonly enabled: boolean;
    readonly sessionPublicId: string;
    readonly currency: CurrencyCode;
    readonly address: Address | null | undefined;
    readonly lines: readonly TaxableLine[];
    /** The payer's connection, when the edge could place it. */
    readonly payer?: PayerSignals | undefined;
  },
): Promise<CheckoutTaxResult> {
  if (!input.enabled) return { status: null, taxes: NONE, calculationId: null };
  const address = input.address;
  if (!address || !locatesPayer(address)) {
    return { status: 'requires_location_inputs', taxes: NONE, calculationId: null };
  }
  if (!tax) return { status: 'failed', taxes: NONE, calculationId: null, reason: 'no_tax_service' };
  const priced = input.lines.filter((line) => line.quantity > 0);
  if (priced.length === 0) return { status: null, taxes: NONE, calculationId: null };
  try {
    const evidence = await tax.recordEvidence(
      merchant,
      { customer_ref: input.sessionPublicId, evidence: payerEvidence(address, input.payer) },
      { declaredCountryIsEnough: true },
    );
    const calculation = await tax.calculate(
      merchant,
      {
        currency: input.currency,
        customer_location_evidence_id: evidence.id,
        line_items: priced.map((line) => ({
          reference: line.key,
          amount: line.amount.toString(),
          quantity: line.quantity,
          ...(line.taxCode ? { tax_code: line.taxCode } : {}),
          ...(line.taxBehavior !== 'unspecified' ? { tax_behavior: line.taxBehavior } : {}),
        })),
      },
      { requireActive: true },
    );
    const taxes = new Map(
      calculation.line_items.map((line) => [
        line.reference,
        { amountTax: BigInt(line.amount_tax), inclusive: line.tax_behavior === 'inclusive' },
      ]),
    );
    return { status: 'complete', taxes, calculationId: calculation.id };
  } catch (error) {
    // Not a failure to price: the merchant does not sell here (ADR 0027 D9).
    if (error instanceof TaxError && error.code === 'tax_registration_required')
      throw registrationRequired(error.detail ?? null);
    if (error instanceof TaxError) {
      // Never silent: the reason is what an operator needs to see, and it is
      // not secret (a code and, for a provider refusal, its short cause).
      console.warn(
        `checkout tax failed for ${input.sessionPublicId}: ${error.code}${error.detail ? ` (${error.detail})` : ''}`,
      );
      return { status: 'failed', taxes: NONE, calculationId: null, reason: error.code };
    }
    throw error;
  }
}
