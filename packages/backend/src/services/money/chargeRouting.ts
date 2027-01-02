/** Decide and persist the account that owns a new card charge (ADR 0015). */
import { config } from '../../config';
import {
  findAccountByPublicId,
  findAccountForOnboarding,
  findMerchantAccount,
  hasCardHalf,
  merchantHasCardSeller,
  type CardConnectedAccountRow,
} from '../../db/accounts/connectedAccountRepository';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import type { PaymentIntentRow } from '../../db/payments/paymentIntentRepository';
import { getDb } from '../../db/postgres';
import { isBaseUnitString } from '@peable.to/shared-types';
import { OXY_MERCHANT_APPLICATION_ID } from '@peable.to/contracts/vocabulary';
import { defaultApplicationFee } from './defaultApplicationFee';
import { directChargeBlocker, storedDirectChargeFacts } from './directChargeReadiness';
import { isAccountHoldingProvider } from '../providers/provider';
import { selectStoredProvider } from '../providers/environmentGuard';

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

/** A card payment is either an Oxy own sale or a direct charge on one account. */
export interface ChargeRouting {
  readonly account: CardConnectedAccountRow;
  readonly applicationFeeAmount: string | null;
}

type ChargeRoutingRequest = {
  readonly amount: string;
  readonly connectedAccount?: string;
  /**
   * The application fee the authenticated platform sets for its own seller
   * (ADR 0015 §3). Absent: Peable's default fee.
   */
  readonly applicationFeeAmount?: string;
  /** The request field that carried `applicationFeeAmount`, for the error's `param`. */
  readonly applicationFeeParam?: string;
  readonly transferData?: { readonly destination: string; readonly amount?: string };
  readonly onBehalfOf?: string;
};

/**
 * Check the account the provider will charge, in the account's own mode, against
 * a FRESH provider read. The rule is {@link directChargeBlocker}, the same one
 * the accounts' public `direct_charges_ready` reports from the last read.
 */
export async function assertDirectChargeReady(
  account: CardConnectedAccountRow,
  param: string,
): Promise<void> {
  const provider = selectStoredProvider(account.provider, account.livemode);
  const holder = provider && isAccountHoldingProvider(provider) ? provider : undefined;
  const facts = {
    ...storedDirectChargeFacts(account),
    providerAvailable: holder !== undefined,
  };
  // Decided before the read when it can be: nothing to ask the provider.
  const early = directChargeBlocker({
    ...facts,
    // The live read decides these three; assume them met to reach the others.
    directChargesConfigured: true,
    cardPaymentsCapability: 'active',
    chargesEnabled: true,
  });
  if (early === 'provider_unavailable') {
    throw new ChargeRoutingError(
      'Card payments are unavailable for this account',
      param,
      409,
      'account_not_ready',
    );
  }
  if (early === 'terms_not_accepted') {
    throw new ChargeRoutingError(
      'The account holder needs to accept the current payment terms',
      param,
      409,
      'account_not_ready',
    );
  }
  if (!holder) return;
  const snapshot = await holder.getAccount(account.providerAccountId);
  const blocker = directChargeBlocker({
    ...facts,
    directChargesConfigured: snapshot.directChargesConfigured === true,
    cardPaymentsCapability: snapshot.cardPaymentsCapability,
    chargesEnabled: snapshot.chargesEnabled,
  });
  if (blocker !== null) {
    throw new ChargeRoutingError(
      'This account cannot accept direct card payments yet. Check the embedded onboarding requirements.',
      param,
      409,
      'account_not_ready',
    );
  }
}

/**
 * The fee a platform sets on a direct charge for its own seller (ADR 0015 §3).
 *
 * A canonical non-negative base-unit integer no greater than the gross amount.
 * `0` is a platform that takes no fee, and is stored as no fee. An Oxy
 * first-party platform sets any such amount; another platform's fee is at
 * least Peable's default, so the fee Peable earns cannot be bargained away by
 * a request.
 */
function platformApplicationFee(
  merchant: Pick<MerchantRow, 'firstParty'>,
  requested: string,
  gross: bigint,
  param: string,
): string | null {
  if (!isBaseUnitString(requested)) {
    throw new ChargeRoutingError(
      'application_fee_amount must be a non-negative integer string in the payment currency’s base units.',
      param,
    );
  }
  const fee = BigInt(requested);
  if (fee > gross) {
    throw new ChargeRoutingError(
      'application_fee_amount cannot be more than the amount of the payment.',
      param,
    );
  }
  const floor = defaultApplicationFee(gross);
  if (!merchant.firstParty && fee < BigInt(floor ?? 0)) {
    throw new ChargeRoutingError(
      `application_fee_amount cannot be less than Peable's default application fee for this payment (${floor}).`,
      param,
    );
  }
  return fee === 0n ? null : fee.toString();
}

export async function decideChargeRouting(
  merchant: MerchantRow,
  request: ChargeRoutingRequest,
): Promise<ChargeRouting | null> {
  const db = getDb();
  // The Oxy merchant sells its own products (Oxy One, Mention Plus) and also hosts sellers (an app
  // scope's FairCoin wallets, a seller named from Orbit). A charge that names no seller is its own
  // sale, whatever sellers it hosts: holding one must never turn every Oxy sale into "select the
  // seller" (it took every Oxy One checkout down on 2027-01-02, answered 503 by Oxy). Any other
  // first-party merchant that collects for sellers (Mercaria) is a marketplace, and must name one.
  const marketplace =
    merchant.oxyAppId !== OXY_MERCHANT_APPLICATION_ID &&
    (await merchantHasCardSeller(db, merchant.id));
  if (!merchant.firstParty || marketplace || request.connectedAccount) {
    assertLiveMoneyAllowed(merchant, 'a direct card charge', { exemptFirstParty: false });
  }
  for (const [param, value] of [
    ['transfer_data', request.transferData],
    ['on_behalf_of', request.onBehalfOf],
  ] as const) {
    if (value !== undefined) {
      throw new ChargeRoutingError(
        'Card charges use connected_account for the seller. Peable computes the charge routing.',
        param,
      );
    }
  }
  const feeParam = request.applicationFeeParam ?? 'application_fee_amount';
  if (request.applicationFeeAmount !== undefined && !request.connectedAccount) {
    throw new ChargeRoutingError(
      'application_fee_amount is the fee a platform sets on a sale by one of its sellers: name the seller with connected_account.',
      feeParam,
    );
  }
  if (!request.connectedAccount && !marketplace && merchant.firstParty) return null;
  if (!request.connectedAccount && marketplace) {
    // Which merchant was refused, so a marketplace guard that fires on a merchant nobody meant to be
    // one (it did on Oxy's own, 2027-01-02) is a line in the logs and not an investigation.
    console.warn(
      JSON.stringify({
        msg: 'Card charge names no seller on a merchant that collects for card sellers',
        merchant: merchant.publicId,
        oxyAppId: merchant.oxyAppId,
        firstParty: merchant.firstParty,
      }),
    );
    throw new ChargeRoutingError(
      'Select the seller that owns this payment with connected_account.',
      'connected_account',
      409,
      'account_not_ready',
    );
  }
  const param = request.connectedAccount ? 'connected_account' : 'rail';
  const account = request.connectedAccount
    ? await findAccountByPublicId(db, merchant.id, request.connectedAccount)
    : await findMerchantAccount(db, merchant.id);
  if (!account && request.connectedAccount) {
    throw new ChargeRoutingError(
      'This connected account does not belong to this platform.',
      param,
      400,
      'resource_missing',
    );
  }
  if (!account || !hasCardHalf(account)) {
    throw new ChargeRoutingError(
      request.connectedAccount
        ? 'This seller needs a card account.'
        : 'This merchant needs a card account.',
      param,
      409,
      'account_not_ready',
    );
  }
  const gross = BigInt(request.amount);
  const applicationFeeAmount =
    request.applicationFeeAmount === undefined
      ? defaultApplicationFee(gross)
      : platformApplicationFee(merchant, request.applicationFeeAmount, gross, feeParam);
  await assertDirectChargeReady(account, param);
  return { account, applicationFeeAmount };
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
  if (intent.chargeAccountId) {
    return intent.applicationFeeAmount ? { applicationFeeAmount: intent.applicationFeeAmount } : {};
  }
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
