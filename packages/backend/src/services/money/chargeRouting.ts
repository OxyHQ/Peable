/**
 * Which charge a card payment is, decided ONCE at create (ADR 0015 §2).
 *
 * | Merchant | Charge | Merchant of record | Fee |
 * |---|---|---|---|
 * | Oxy's own sale (first-party, no seller) | platform charge | Oxy (the platform) | none |
 * | has its own onboarded account | destination charge, `on_behalf_of` its account | the merchant | its fee schedule |
 * | a marketplace with no own account | platform charge, separate transfers to sellers | the platform (ADR 0009, open) | none |
 * | a platform naming `transfer_data` / `on_behalf_of` | destination charge to that seller | the seller when `on_behalf_of` | `application_fee_amount` it names |
 *
 * The answer is stored on the intent and replayed from the row whenever the
 * provider object is (re)created, so a retry never sends a different charge.
 *
 * ## The release gate
 *
 * `firstParty` exempts only Oxy's own sale: a platform charge with Oxy as
 * merchant of record and no seller (Mention Plus). It does not exempt a
 * first-party marketplace (Mercaria) moving seller funds. A live destination
 * charge, a live platform charge that will settle to a seller, a live
 * transfer and a live payout to a connected seller are refused unless
 * `ORBIT_THIRD_PARTY_LIVE_PAYMENTS=true` — ADR 0015's legal gate in code —
 * and the seller has an onboarded Connect account. Test mode is never gated.
 */
import type { CurrencyCode } from '@peable.to/shared-types';
import { config } from '../../config';
import {
  findAccountByPublicId,
  findAccountForOnboarding,
  findMerchantAccount,
  findPayableSeller,
  hasCardHalf,
  merchantHasSeller,
  type CardConnectedAccountRow,
} from '../../db/accounts/connectedAccountRepository';
import { findFeeSchedule } from '../../db/money/feeScheduleRepository';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import type { PaymentIntentRow } from '../../db/payments/paymentIntentRepository';
import type { DatabaseOrTransaction } from '../../db/postgres';
import { getDb } from '../../db/postgres';

/** The third-party live gate is closed for this merchant (ADR 0015 release gate). 403. */
export class ThirdPartyLiveGateError extends Error {
  constructor(what: string) {
    super(
      `${what} is not enabled in live mode on this deployment (ADR 0015 release gate); test mode is available`,
    );
    this.name = 'ThirdPartyLiveGateError';
  }
}

/** A destination-charge parameter that cannot be honoured — a 400/409 naming it. */
export class ChargeRoutingError extends Error {
  constructor(
    message: string,
    readonly param: string,
    readonly status: 400 | 409 = 400,
    readonly code:
      | 'parameter_invalid'
      | 'resource_missing'
      | 'account_not_ready' = 'parameter_invalid',
  ) {
    super(message);
    this.name = 'ChargeRoutingError';
  }
}

/**
 * How `firstParty` counts for one check.
 *
 * The default exempts a first-party merchant. That exemption is Oxy's own
 * sale only (its own account, Terminal, a platform charge with no seller).
 * Pass `exemptFirstParty: false` for money that belongs to a marketplace
 * seller: a destination charge, a platform charge that will be transferred
 * on, a transfer, a payout to a connected seller. Mercaria is first-party
 * and is not exempt from those.
 */
export interface LiveMoneyAllowance {
  readonly exemptFirstParty?: boolean;
}

/** Whether live money movement on the new model is open for this merchant. */
export function liveMoneyAllowed(
  merchant: Pick<MerchantRow, 'livemode' | 'firstParty'>,
  options: LiveMoneyAllowance = {},
): boolean {
  if (!merchant.livemode) return true;
  if ((options.exemptFirstParty ?? true) && merchant.firstParty) return true;
  return config.orbit.thirdPartyLivePayments;
}

/**
 * @param options.exemptFirstParty `false` for seller funds. The default
 *   keeps the own-sale exemption.
 * @throws {ThirdPartyLiveGateError}
 */
export function assertLiveMoneyAllowed(
  merchant: Pick<MerchantRow, 'livemode' | 'firstParty'>,
  what: string,
  options: LiveMoneyAllowance = {},
): void {
  if (!liveMoneyAllowed(merchant, options)) throw new ThirdPartyLiveGateError(what);
}

/** Seller funds and every destination charge: `firstParty` is not an exemption. */
const NO_FIRST_PARTY_EXEMPTION: LiveMoneyAllowance = { exemptFirstParty: false };

/**
 * A live platform charge that will settle to sellers. Test mode is not gated.
 * With the release gate open, the merchant still needs one onboarded Connect
 * account to settle to. A platform charge with no seller on the books is the
 * merchant's own charge and does not come here.
 *
 * @throws {ThirdPartyLiveGateError} the release gate is closed.
 * @throws {ChargeRoutingError} the gate is open and no seller is onboarded.
 */
async function assertMarketplacePlatformCharge(merchant: MerchantRow): Promise<void> {
  if (!merchant.livemode) return;
  assertLiveMoneyAllowed(merchant, 'a platform charge', NO_FIRST_PARTY_EXEMPTION);
  const seller = await findPayableSeller(getDb(), merchant.id);
  if (seller) return;
  throw new ChargeRoutingError(
    'a live platform charge that settles to a seller needs an onboarded connected account ' +
      '(transfers active and payouts enabled)',
    'rail',
    409,
    'account_not_ready',
  );
}

/**
 * Orbit's fee for one card payment: the merchant's schedule for the currency,
 * else the deployment default. `percent` rounds HALF UP in base units, plus the
 * fixed part, never more than the payment itself.
 */
export async function computeApplicationFee(
  db: DatabaseOrTransaction,
  merchantId: string,
  currency: CurrencyCode,
  amount: string,
): Promise<string> {
  const schedule = await findFeeSchedule(db, merchantId, 'card', currency);
  const bps = BigInt(schedule?.percentBps ?? config.orbit.defaultFeePercentBps);
  const fixed = BigInt(schedule?.fixedAmount ?? config.orbit.defaultFeeFixed[currency] ?? '0');
  const gross = BigInt(amount);
  const fee = (gross * bps + 5000n) / 10000n + fixed;
  return (fee > gross ? gross : fee).toString();
}

/** What a create asked for, already parsed (public ids). */
export interface ChargeRoutingRequest {
  readonly amount: string;
  readonly currency: CurrencyCode;
  readonly applicationFeeAmount?: string;
  readonly transferData?: { readonly destination: string; readonly amount?: string };
  readonly onBehalfOf?: string;
}

/** The decision, as the intent stores it (INTERNAL account ids). `null` is a platform charge. */
export interface ChargeRouting {
  readonly transferDestinationId: string;
  readonly transferAmount: string | null;
  readonly onBehalfOfId: string | null;
  readonly applicationFeeAmount: string | null;
}

async function requireSellerWithCard(
  merchant: MerchantRow,
  publicId: string,
  param: string,
): Promise<CardConnectedAccountRow> {
  const account = await findAccountByPublicId(getDb(), merchant.id, publicId);
  if (!account) {
    throw new ChargeRoutingError(
      `${param} does not name a connected account of this merchant`,
      param,
      400,
      'resource_missing',
    );
  }
  if (!hasCardHalf(account)) {
    throw new ChargeRoutingError(
      'this connected account has no card account; open one first',
      param,
      409,
      'account_not_ready',
    );
  }
  return account;
}

function assertWithin(amount: string, of: string, param: string): void {
  if (BigInt(amount) > BigInt(of)) {
    throw new ChargeRoutingError(`${param} cannot exceed the payment's amount`, param);
  }
}

/**
 * Decide the charge for a new card payment.
 *
 * @throws {ChargeRoutingError} for a parameter that names nothing this merchant
 *   holds, an account that cannot take the charge yet, or a live marketplace
 *   charge with no onboarded seller.
 * @throws {ThirdPartyLiveGateError} for live seller funds behind the gate.
 */
export async function decideChargeRouting(
  merchant: MerchantRow,
  request: ChargeRoutingRequest,
): Promise<ChargeRouting | null> {
  const explicit =
    request.applicationFeeAmount !== undefined ||
    request.transferData !== undefined ||
    request.onBehalfOf !== undefined;

  if (explicit) {
    // A platform acting for one of its connected accounts.
    if (request.applicationFeeAmount !== undefined && request.transferData === undefined) {
      throw new ChargeRoutingError(
        'application_fee_amount needs transfer_data.destination',
        'application_fee_amount',
      );
    }
    if (request.transferData === undefined) {
      throw new ChargeRoutingError(
        'on_behalf_of needs transfer_data.destination: the funds go to the merchant of record',
        'transfer_data',
      );
    }
    if (request.applicationFeeAmount !== undefined && request.transferData.amount !== undefined) {
      throw new ChargeRoutingError(
        'use application_fee_amount or transfer_data.amount, not both',
        'transfer_data[amount]',
      );
    }
    const destination = await requireSellerWithCard(
      merchant,
      request.transferData.destination,
      'transfer_data[destination]',
    );
    const onBehalfOf =
      request.onBehalfOf === undefined
        ? null
        : request.onBehalfOf === request.transferData.destination
          ? destination
          : await requireSellerWithCard(merchant, request.onBehalfOf, 'on_behalf_of');
    if (request.applicationFeeAmount !== undefined) {
      assertWithin(request.applicationFeeAmount, request.amount, 'application_fee_amount');
    }
    if (request.transferData.amount !== undefined) {
      assertWithin(request.transferData.amount, request.amount, 'transfer_data[amount]');
    }
    // A named seller is third-party funds. firstParty does not exempt it.
    assertLiveMoneyAllowed(merchant, 'a destination charge', NO_FIRST_PARTY_EXEMPTION);
    return {
      transferDestinationId: destination.id,
      transferAmount: request.transferData.amount ?? null,
      onBehalfOfId: onBehalfOf?.id ?? null,
      applicationFeeAmount: request.applicationFeeAmount ?? null,
    };
  }

  // A seller on the books means this merchant collects for someone else.
  // Mention Plus has none; Mercaria does. The own-sale exemption is the
  // first, and only the first.
  const sellsForSellers = await merchantHasSeller(getDb(), merchant.id);
  if (merchant.firstParty && !sellsForSellers) return null;

  const own = await findMerchantAccount(getDb(), merchant.id);
  // No account of its own: the platform charge it always was (ADR 0009's open
  // merchant-of-record decision). With no seller on the books that charge is
  // the merchant's own, in test and in live mode. A seller on the books means
  // the charge will settle to someone else, so live mode takes the gate.
  if (!own) {
    if (!sellsForSellers) return null;
    await assertMarketplacePlatformCharge(merchant);
    return null;
  }
  if (!hasCardHalf(own) || !own.chargesEnabled) {
    // Falling back to a platform charge would make the platform the merchant of
    // record for a merchant that chose to be its own (ADR 0015) — refused.
    throw new ChargeRoutingError(
      "the merchant's account cannot take payments yet; finish onboarding (POST /v1/account_links)",
      'rail',
      409,
      'account_not_ready',
    );
  }
  assertLiveMoneyAllowed(merchant, 'a destination charge', NO_FIRST_PARTY_EXEMPTION);
  const fee = await computeApplicationFee(getDb(), merchant.id, request.currency, request.amount);
  return {
    transferDestinationId: own.id,
    transferAmount: null,
    onBehalfOfId: own.id,
    // A zero fee is no fee instructed — not a `0` the provider would record.
    applicationFeeAmount: fee === '0' ? null : fee,
  };
}

/**
 * The provider-side routing of a stored intent: its accounts' PROVIDER ids, read
 * from the rows the intent references. What every (re)create of the provider
 * object sends, so a resumed create sends the charge the intent recorded.
 */
export async function providerRoutingFor(intent: PaymentIntentRow): Promise<{
  readonly transferDestination?: string;
  readonly transferAmount?: string;
  readonly onBehalfOf?: string;
  readonly applicationFeeAmount?: string;
}> {
  if (!intent.transferDestinationId) return {};
  const db = getDb();
  const destination = await findAccountForOnboarding(db, intent.transferDestinationId);
  if (!destination?.providerAccountId) {
    throw new Error(`payment ${intent.publicId} names a destination with no provider account`);
  }
  const onBehalfOf = intent.onBehalfOfId
    ? intent.onBehalfOfId === intent.transferDestinationId
      ? destination
      : await findAccountForOnboarding(db, intent.onBehalfOfId)
    : null;
  return {
    transferDestination: destination.providerAccountId,
    ...(intent.transferAmount ? { transferAmount: intent.transferAmount } : {}),
    ...(onBehalfOf?.providerAccountId ? { onBehalfOf: onBehalfOf.providerAccountId } : {}),
    ...(intent.applicationFeeAmount ? { applicationFeeAmount: intent.applicationFeeAmount } : {}),
  };
}
