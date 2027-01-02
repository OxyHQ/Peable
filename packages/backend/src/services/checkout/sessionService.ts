/**
 * Checkout Sessions (Orbit Phase 3) — Stripe Checkout's model, at the root.
 *
 * A session is an ORDER: priced lines, at most one discount, Peable Tax, and
 * what to collect from the payer. Its payment (or, in setup mode, its
 * SetupIntent) is created when the payer CONFIRMS, with the amount the
 * session computed, and linked to it; completing the session is the payment's
 * to decide (`completion.ts`), never a client's.
 *
 * ## Writes are compare-and-swaps
 *
 * The payer's edit is computed from a read (prices, discount, a tax call to
 * the provider — none of it inside a transaction) and written only if the
 * session is still the one that was read (`writeSessionOrder`'s `updated_at`).
 * The confirm creates the payment first and then, in ONE transaction under the
 * discount's row lock, checks the reservation and links the payment — so two
 * payers racing for a code's last redemption cannot both get it.
 */
import { randomUUID } from 'node:crypto';
import { updateCustomerFields } from '../customers/customerService';
import type {
  Address,
  AddressParams,
  CheckoutCustomerDetails,
  CheckoutLocale,
  CheckoutShippingDetails,
  CurrencyCode,
  FaircoinUnavailableReason,
} from '@peable.to/shared-types';
import { config } from '../../config';
import {
  findAccountById,
  findAccountByPublicId,
  findMerchantAccount,
} from '../../db/accounts/connectedAccountRepository';
import {
  ChargeRoutingError,
  decideChargeRouting,
  ThirdPartyLiveGateError,
} from '../money/chargeRouting';
import {
  findCouponById,
  findCouponForMerchant,
  lockCouponById,
} from '../../db/catalog/couponRepository';
import {
  findActivePromotionCodeByCode,
  findPromotionCodeById,
  findPromotionCodeForMerchant,
  lockPromotionCodeById,
} from '../../db/catalog/promotionCodeRepository';
import { findBranding } from '../../db/merchants/brandingRepository';
import {
  findCustomerById,
  findLiveCustomerForMerchant,
  insertCustomer,
  type CustomerRow,
} from '../../db/customers/customerRepository';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import {
  type CheckoutLineItemRow,
  type CheckoutSessionRow,
  countReservedRedemptions,
  expireSessionRow,
  findSessionById,
  findSessionByLinkOperation,
  hasSucceededPayment,
  insertCheckoutSession,
  linkSessionObject,
  recordSessionPayerLocale,
  listLineItems,
  lockSession,
  replaceSessionPayment,
  writeSessionOrder,
} from '../../db/payments/checkoutSessionRepository';
import { findIntentById, type PaymentIntentRow } from '../../db/payments/paymentIntentRepository';
import { listLinkLineItems, type PaymentLinkRow } from '../../db/payments/paymentLinkRepository';
import { getDb, type Transaction } from '../../db/postgres';
import type { StoredCustomField } from '../../db/schema/payments';
import { findSetupIntentById } from '../../db/customers/setupIntentRepository';
import { newId } from '../../lib/ids';
import { fromBaseUnits, toBaseUnits } from '../../lib/money';
import { fromUnix, toUnix } from '../../lib/time';
import { toCheckoutSessionDTO } from '../../lib/serializeCheckout';
import { toCustomerDTO } from '../../lib/serialize';
import { pricingCouponOf, pricingPromotionCodeOf } from '../catalog/pricingRows';
import type { DiscountRefusal } from '../catalog/pricing';
import { cancelCardPaymentAtProvider } from '../cardCancellation';
import {
  AccountNotReadyError,
  assertRailAvailable,
  ConnectedAccountNotFoundError,
  createIntent,
  NetworkMismatchError,
  RailMismatchError,
  RailUnavailableError,
  resolveConnectedAccountForPayment,
  resolveRail,
} from '../createIntent';
import { createSetupIntent, cancelSetupIntent } from '../customers/setupIntentService';
import { recordEvent } from '../events';
import {
  announceIntentChange,
  recordCustomerObjectEvent,
  transitionIntent,
  transitionIntentIn,
} from '../intentTransition';
import {
  FaircoinPriceUnavailableError,
  quoteFaircoin,
  toFaircoinQuoteDTO,
} from '../faircoin/quote';
import { retireIfNoLongerOffered } from '../faircoin/keyBinding';
import {
  assertRecipientWallet,
  FaircoinNetworkClosedError,
  FaircoinWalletMissingError,
} from '../faircoin/recipient';
import { IdentityDocumentUnavailableError } from '../socialReceive';
import { isRetiredReservation } from '../faircoin/retired';
import { FaircoinCapacityError } from '../faircoin/addressPool';
import {
  FaircoinAmountTooSmallError,
  orderFaircoinAvailability,
  orderRecipients,
  splitOrderPayment,
} from '../faircoin/orderRecipients';
import { applyEvent } from '../intentState';
import type { TaxService } from '../tax/taxService';
import { kickWebhookOutbox } from '../webhookOutbox';
import { CheckoutError, invalid } from './errors';
import { checkoutCustomerLocales, completeZeroAmountSession } from './completion';
import {
  type ResolvedLine,
  resolveLinkLines,
  resolveRequestedLines,
  sessionLineOfLink,
  toNewLineItems,
} from './lineItems';
import { assertCouponFitsScope, checkoutScopeOf } from './scopedDiscounts';
import {
  type CreateSessionBody,
  DEFAULT_COLLECTION,
  type PayerUpdate,
  storedCollectionOf,
  storedCustomFieldsOf,
} from './params';
import { subscriptionCheckoutFulfiller } from './subscriptionFulfiller';
import { assertSellsToPayer, checkoutTax, type CheckoutTaxResult, type PayerSignals } from './tax';
import { orderTotals, type TotalsDiscount, type TotalsLine, taxBases } from './totals';

export interface CheckoutDeps {
  /** Peable Tax — required for `automatic_tax`; a session without it never calls it. */
  readonly tax?: TaxService | undefined;
  readonly now?: () => Date;
  /** The payer's connection (the request), when the edge placed it: tax's second kind of evidence. */
  readonly payer?: PayerSignals | undefined;
}

const DAY_SECONDS = 24 * 3600;

const DISCOUNT_MESSAGES: Record<DiscountRefusal, string> = {
  coupon_invalid: 'this discount is no longer valid',
  coupon_currency_mismatch: 'this discount is in another currency',
  coupon_not_applicable: 'this discount does not apply to anything in the order',
  promotion_code_inactive: 'this code is no longer active',
  promotion_code_customer_mismatch: 'this code is for another customer',
  promotion_code_expired: 'this code has expired',
  promotion_code_max_redemptions: 'this code has been used up',
  promotion_code_minimum_amount: 'the order does not reach this code’s minimum amount',
  promotion_code_first_time_only: 'this code is for a first order only',
};

function discountError(reason: DiscountRefusal, param: string): CheckoutError {
  return invalid(reason, DISCOUNT_MESSAGES[reason], param);
}

// ---- Shared helpers ---------------------------------------------------------------

/** The discount a session carries, as pricing needs it. */
async function sessionDiscount(row: {
  couponId: string | null;
  promotionCodeId: string | null;
}): Promise<TotalsDiscount | null> {
  if (row.couponId === null) return null;
  const db = getDb();
  const coupon = await findCouponById(db, row.couponId);
  if (!coupon) return null;
  const code =
    row.promotionCodeId === null ? null : await findPromotionCodeById(db, row.promotionCodeId);
  return {
    coupon: pricingCouponOf(coupon),
    ...(code ? { promotionCode: pricingPromotionCodeOf(code) } : {}),
  };
}

function totalsLinesOf(
  lines: readonly CheckoutLineItemRow[],
  quantities?: ReadonlyMap<string, number>,
): TotalsLine[] {
  return lines.map((line) => ({
    key: line.publicId,
    currency: line.currency,
    price: line.price,
    quantity: quantities?.get(line.publicId) ?? line.quantity,
    productId: line.productId,
  }));
}

function emailOf(session: CheckoutSessionRow): string | null {
  return session.customerEmail ?? session.customerDetails?.email ?? null;
}

async function totalsContext(
  merchant: MerchantRow,
  session: { customerId: string | null; email: string | null },
  now: Date,
) {
  return {
    now,
    ...(session.customerId ? { customerId: session.customerId } : {}),
    firstTimeTransaction: !(await hasSucceededPayment(getDb(), merchant.id, session)),
  };
}

/** An address as the payer typed it → the wire's `Address` (every field present). */
function addressOf(
  input: AddressParams | undefined,
  previous: Address | null | undefined,
): Address | null {
  if (input === undefined) return previous ?? null;
  return {
    line1: input.line1 ?? null,
    line2: input.line2 ?? null,
    city: input.city ?? null,
    state: input.state ?? null,
    postal_code: input.postal_code ?? null,
    country: input.country ?? null,
  };
}

function remainingSeconds(expiresAt: Date | null, now: Date): number {
  const end = expiresAt ?? new Date(now.getTime() + DAY_SECONDS * 1000);
  return Math.floor((end.getTime() - now.getTime()) / 1000);
}

function translateRail(error: unknown, param: string): never {
  if (error instanceof ChargeRoutingError) {
    throw new CheckoutError(error.status, error.code, error.message, error.param);
  }
  if (error instanceof ThirdPartyLiveGateError) {
    throw new CheckoutError(403, 'live_payments_gated', error.message, 'payment_method_type');
  }
  if (error instanceof NetworkMismatchError || error instanceof RailMismatchError) {
    throw invalid('parameter_invalid', error.message, param);
  }
  if (error instanceof RailUnavailableError) {
    throw new CheckoutError(503, 'rail_unavailable', error.message);
  }
  throw error;
}

/** Where a refusal of the platform's fee points: the field that carried it. */
const APPLICATION_FEE_PARAM = 'payment_intent_data[application_fee_amount]';

// ---- Create ---------------------------------------------------------------------

interface SessionPlan {
  readonly lines: readonly ResolvedLine[];
  readonly currency: CurrencyCode;
}

/**
 * Rail, network and seller for an order in `currency` (ADR 0021 D1).
 *
 * `rail` is the rail that settles the currency — `faircoin` for FAIR, `card`
 * for fiat — and FairCoin is offered on every order beside it: a fiat order
 * carries the payee's FairCoin `network` too, so the payer can choose FairCoin
 * and be quoted. A seller (`connected_account`) can be paid by direct card
 * charge or via the seller's FairCoin wallet. Setup mode saves a card without
 * creating a charge.
 */
async function planRail(
  merchant: MerchantRow,
  currency: CurrencyCode,
  body: { payment_method_types?: string[] | undefined; connected_account?: string | undefined },
  options: { readonly pays: boolean } = { pays: true },
) {
  const rail = currency === 'FAIR' ? ('faircoin' as const) : ('card' as const);
  if (body.payment_method_types && options.pays) {
    const named = new Set(body.payment_method_types);
    if (!named.has('faircoin')) {
      throw invalid(
        'payment_method_locked',
        'FairCoin is always offered and cannot be left out of payment_method_types',
        'payment_method_types',
      );
    }
    if (rail === 'faircoin' && named.has('card')) {
      throw invalid(
        'parameter_invalid',
        'a FAIR order is paid in FairCoin only',
        'payment_method_types',
      );
    }
  }
  // The fiat methods are the merchant's to turn off for an order; FairCoin is
  // not (ADR 0021 D1). `['faircoin']` on a fiat order is a FairCoin-only one.
  const cardOffered =
    rail === 'card' && (!body.payment_method_types || body.payment_method_types.includes('card'));
  try {
    const account =
      body.connected_account !== undefined
        ? rail === 'faircoin' || !cardOffered
          ? await resolveConnectedAccountForPayment(merchant, body.connected_account)
          : await findAccountByPublicId(getDb(), merchant.id, body.connected_account)
        : undefined;
    if (body.connected_account !== undefined && !account) {
      throw new ConnectedAccountNotFoundError();
    }
    // A first-party app's seller needs no confirmation, so nothing else stands between it and an order nobody
    // could pay: the seller's Peable wallet must exist now.
    if (account?.app != null && account.faircoinOxyUserId !== null) {
      await assertRecipientWallet(account.faircoinOxyUserId);
    }
    const network = account?.network ?? merchant.network ?? undefined;
    if (rail === 'faircoin') {
      const resolved = resolveRail(
        merchant,
        { rail, currency, ...(network ? { network } : {}) },
        account ?? undefined,
      );
      return {
        ...resolved,
        connectedAccountId: account?.id ?? null,
        lineSellerId: null,
        cardOffered: false,
      };
    }
    // A fiat order: the card rail settles the currency (a merchant's own
    // charge), FairCoin is offered beside it on the payee's network. The payee
    // of a named seller is the seller: a card-only seller has no FairCoin
    // network yet, and the merchant's is not its own (the session's seller and
    // network are one foreign key).
    const payeeNetwork = account ? (account.network ?? undefined) : network;
    const resolved = resolveRail(merchant, { rail, currency });
    if (!options.pays) {
      assertRailAvailable(resolved.rail, merchant.environment);
      return {
        ...resolved,
        network: null,
        connectedAccountId: null,
        lineSellerId: null,
        cardOffered: true,
      };
    }
    // Nothing could pay an order with neither a card rail nor a FairCoin network.
    if (payeeNetwork === undefined && cardOffered) {
      assertRailAvailable(resolved.rail, merchant.environment);
    }
    // A session stores its seller only with the FairCoin network that seller is
    // paid on (`checkout_sessions_connected_account_has_network_check`). A
    // seller with no FairCoin half is recorded on every line instead, which is
    // how a card order's one seller is already read (`cardSeller`).
    const onLines = account !== undefined && account !== null && payeeNetwork === undefined;
    return {
      ...resolved,
      network: payeeNetwork ?? null,
      connectedAccountId: onLines ? null : (account?.id ?? null),
      lineSellerId: onLines ? account.id : null,
      cardOffered,
    };
  } catch (error) {
    if (error instanceof CheckoutError) throw error;
    // A seller that is unknown or not ready: the field is `connected_account`.
    if (error instanceof ConnectedAccountNotFoundError) {
      throw invalid('resource_missing', error.message, 'connected_account');
    }
    if (error instanceof AccountNotReadyError) {
      throw invalid('account_not_ready', error.message, 'connected_account');
    }
    if (error instanceof FaircoinWalletMissingError) {
      throw new CheckoutError(409, 'faircoin_wallet_missing', error.message, 'connected_account');
    }
    if (error instanceof IdentityDocumentUnavailableError) {
      throw new CheckoutError(503, 'rail_unavailable', error.message);
    }
    return translateRail(error, 'currency');
  }
}

/**
 * A card checkout represents one charge. A platform groups a mixed cart by
 * seller before opening sessions, so neither of the merchants receives the
 * other's funds.
 */
async function cardSeller(
  merchantId: string,
  sessionSellerId: string | null,
  lines: readonly { readonly connectedAccountId?: string | null }[],
): Promise<string | undefined> {
  const accountIds = new Set(lines.map((line) => line.connectedAccountId ?? sessionSellerId));
  if (sessionSellerId) accountIds.add(sessionSellerId);
  if (accountIds.size > 1) {
    throw new CheckoutError(
      409,
      'account_not_ready',
      'Card checkout needs one seller per session. Create a separate checkout for each seller.',
      'line_items',
    );
  }
  const accountId = accountIds.values().next().value;
  if (!accountId) return undefined;
  const account = await findAccountById(getDb(), merchantId, accountId);
  if (!account)
    throw invalid('resource_missing', 'The seller no longer exists.', 'connected_account');
  return account.publicId;
}

/**
 * Whether the payer can choose FairCoin on this session now (ADR 0021): it is
 * always offered, and says why when it cannot be paid with.
 */
export async function faircoinAvailabilityOf(
  session: CheckoutSessionRow,
  merchant: MerchantRow,
): Promise<{ available: boolean; unavailable_reason: FaircoinUnavailableReason | null } | null> {
  if (session.mode === 'setup') return null;
  // Every seller of the order (ADR 0021 D6), the session's one seller, or the
  // merchant's owner: each must be payable.
  const db = getDb();
  const recipients = await orderRecipients(db, session, await listLineItems(db, session.id));
  return orderFaircoinAvailability(merchant, session, recipients);
}

/** Refuse a discount the order cannot take, naming the field that carried it. */
async function resolveCreateDiscount(
  merchant: MerchantRow,
  discounts: CreateSessionBody['discounts'],
  scope: string | null,
): Promise<{
  couponId: string | null;
  promotionCodeId: string | null;
  discount: TotalsDiscount | null;
}> {
  const first = discounts?.[0];
  if (!first) return { couponId: null, promotionCodeId: null, discount: null };
  const db = getDb();
  if ('coupon' in first) {
    const coupon = await findCouponForMerchant(db, first.coupon, merchant.id);
    if (!coupon)
      throw invalid(
        'resource_missing',
        `no such coupon: '${first.coupon}'`,
        'discounts[0][coupon]',
      );
    await assertCouponFitsScope(db, scope, coupon, 'discounts[0][coupon]', 'coupon_not_applicable');
    return {
      couponId: coupon.id,
      promotionCodeId: null,
      discount: { coupon: pricingCouponOf(coupon) },
    };
  }
  const code = await findPromotionCodeForMerchant(db, first.promotion_code, merchant.id);
  if (!code) {
    throw invalid(
      'resource_missing',
      `no such promotion code: '${first.promotion_code}'`,
      'discounts[0][promotion_code]',
    );
  }
  const coupon = await findCouponById(db, code.couponId);
  if (!coupon) throw new Error(`promotion code ${code.publicId} names an unreadable coupon`);
  await assertCouponFitsScope(
    db,
    scope,
    coupon,
    'discounts[0][promotion_code]',
    'promotion_code_invalid',
  );
  return {
    couponId: coupon.id,
    promotionCodeId: code.id,
    discount: { coupon: pricingCouponOf(coupon), promotionCode: pricingPromotionCodeOf(code) },
  };
}

/** Price `lines` (no tax yet: there is no address) and refuse a discount that does not apply. */
function priceAtCreate(
  plan: SessionPlan,
  discount: TotalsDiscount | null,
  context: Awaited<ReturnType<typeof totalsContext>>,
  discountParam: string,
) {
  const totalsLines: TotalsLine[] = plan.lines.map((line, index) => ({
    key: String(index),
    currency: line.currency,
    price: line.price,
    quantity: line.quantity,
    productId: line.productId,
  }));
  const priced = orderTotals(totalsLines, discount, context);
  if (!priced.ok) throw discountError(priced.reason, discountParam);
  return priced.totals;
}

async function assertTermsAvailable(merchant: MerchantRow, wanted: boolean, param: string) {
  if (!wanted) return;
  const branding = await findBranding(getDb(), merchant.id);
  if (!branding.termsOfServiceUrl) {
    throw invalid(
      'parameter_invalid',
      'set a terms of service URL in your branding settings before asking payers to accept it',
      param,
    );
  }
}

async function assertTaxActive(
  merchant: MerchantRow,
  deps: CheckoutDeps,
  wanted: boolean,
  param: string,
) {
  if (!wanted) return;
  const settings = deps.tax ? await deps.tax.getSettings(merchant) : null;
  if (settings?.status !== 'active') {
    throw invalid(
      'tax_settings_not_active',
      'automatic tax needs Peable Tax settings approved by the account owner',
      param,
    );
  }
}

/** `POST /v1/checkout_sessions`. */
export async function createCheckoutSession(
  merchant: MerchantRow,
  body: CreateSessionBody,
  deps: CheckoutDeps = {},
): Promise<CheckoutSessionRow> {
  const now = deps.now?.() ?? new Date();
  const db = getDb();
  const mode = body.mode ?? 'payment';

  let expiresAt = new Date(now.getTime() + DAY_SECONDS * 1000);
  if (body.expires_at !== undefined) {
    const seconds = body.expires_at - Math.floor(now.getTime() / 1000);
    if (seconds < 30 * 60 || seconds > DAY_SECONDS) {
      throw invalid(
        'parameter_invalid',
        'expires_at must be between 30 minutes and 24 hours from now',
        'expires_at',
      );
    }
    expiresAt = fromUnix(body.expires_at);
  }

  let customer: CustomerRow | null = null;
  if (body.customer !== undefined) {
    customer = await findLiveCustomerForMerchant(db, body.customer, merchant.id);
    if (!customer)
      throw invalid('resource_missing', `no such customer: '${body.customer}'`, 'customer');
  }
  const email = body.customer_email ?? customer?.email ?? null;

  await assertTermsAvailable(
    merchant,
    body.consent_collection?.terms_of_service === 'required',
    'consent_collection[terms_of_service]',
  );
  await assertTaxActive(
    merchant,
    deps,
    body.automatic_tax?.enabled === true,
    'automatic_tax[enabled]',
  );

  const collection = storedCollectionOf(body);
  const customFields = storedCustomFieldsOf(body.custom_fields);
  const common = {
    publicId: newId('cs'),
    merchantId: merchant.id,
    oxyAppId: merchant.oxyAppId,
    environment: merchant.environment,
    metadata: body.metadata ?? {},
    mode,
    uiMode: body.ui_mode ?? 'hosted',
    locale: body.locale ?? null,
    submitType: body.submit_type ?? 'auto',
    customerId: customer?.id ?? null,
    customerEmail: email,
    customerCreation: body.customer_creation ?? 'if_required',
    collection,
    customFields,
    clientReferenceId: body.client_reference_id ?? null,
    paymentIntentMetadata: body.payment_intent_data?.metadata ?? null,
    paymentIntentApplicationFeeAmount: body.payment_intent_data?.application_fee_amount ?? null,
    successUrl: body.success_url,
    cancelUrl: body.cancel_url,
    expiresAt,
  } as const;

  if (mode === 'setup') {
    const currency = body.currency ?? 'EUR';
    if (currency === 'FAIR') {
      throw invalid(
        'parameter_invalid',
        'FairCoin has no saved payment methods: the payer signs every payment on their device',
        'currency',
      );
    }
    const rail = await planRail(merchant, currency, body, { pays: false });
    const row = await insertCheckoutSession(db, {
      ...common,
      amount: '0',
      currency: rail.currency,
      rail: rail.rail,
      network: rail.network,
    });
    if (!row) throw new Error('a fresh session id collided');
    return row;
  }

  // ADR 0027 D10: the order charges in the currency asked for, else the
  // customer's (when every catalog price carries it), else the lines' own.
  if (
    body.currency !== undefined &&
    customer?.currency != null &&
    customer.currency !== body.currency
  ) {
    throw invalid(
      'customer_currency_mismatch',
      `this customer bills in ${customer.currency}`,
      'currency',
    );
  }
  const requestedCurrency =
    body.currency !== undefined
      ? { code: body.currency, strict: true }
      : customer?.currency != null
        ? { code: customer.currency, strict: false }
        : undefined;
  const preferred = await resolveRequestedLines(
    db,
    merchant.id,
    body.line_items ?? [],
    requestedCurrency,
  ).catch((error: unknown) => {
    // The customer's currency is a preference, never a refusal: an order whose
    // prices do not all carry it is priced in its own currency, as before.
    if (requestedCurrency && !requestedCurrency.strict) return null;
    throw error;
  });
  const resolvedLines =
    preferred ?? (await resolveRequestedLines(db, merchant.id, body.line_items ?? []));
  const currency = resolvedLines[0]?.currency;
  if (!currency) throw invalid('parameter_missing', 'line_items is required', 'line_items');
  resolvedLines.forEach((line, index) => {
    if (mode === 'payment' && line.recurring) {
      throw invalid(
        'parameter_invalid',
        'a recurring price needs mode: subscription',
        `line_items[${index}][price]`,
      );
    }
    if (mode === 'subscription' && !line.recurring) {
      throw invalid(
        'parameter_invalid',
        'a subscription session takes recurring prices',
        `line_items[${index}][price]`,
      );
    }
  });
  const rail = await planRail(merchant, currency, body);
  const lines = rail.lineSellerId
    ? resolvedLines.map((line) => ({
        ...line,
        connectedAccountId: line.connectedAccountId ?? rail.lineSellerId,
      }))
    : resolvedLines;
  const plan = { lines, currency };
  const { couponId, promotionCodeId, discount } = await resolveCreateDiscount(
    merchant,
    body.discounts,
    await checkoutScopeOf(
      db,
      lines.map((line) => line.productId),
    ),
  );
  const context = await totalsContext(merchant, { customerId: customer?.id ?? null, email }, now);
  const totals = priceAtCreate(
    plan,
    discount,
    context,
    body.discounts?.[0] && 'coupon' in body.discounts[0]
      ? 'discounts[0][coupon]'
      : 'discounts[0][promotion_code]',
  );

  const applicationFee = body.payment_intent_data?.application_fee_amount;
  if (applicationFee !== undefined && (!rail.cardOffered || mode !== 'payment')) {
    throw invalid(
      'parameter_invalid',
      'application_fee_amount is the fee on a direct card charge: it needs a one-time order the payer can pay by card.',
      APPLICATION_FEE_PARAM,
    );
  }
  if (applicationFee !== undefined && totals.amountTotal === 0n && applicationFee !== '0') {
    throw invalid(
      'parameter_invalid',
      'application_fee_amount cannot be more than the amount of the payment.',
      APPLICATION_FEE_PARAM,
    );
  }
  if (rail.cardOffered && totals.amountTotal > 0n) {
    const seller = await cardSeller(merchant.id, rail.connectedAccountId, lines);
    try {
      const routing = await decideChargeRouting(merchant, {
        amount: fromBaseUnits(totals.amountTotal),
        ...(seller ? { connectedAccount: seller } : {}),
        ...(applicationFee !== undefined
          ? {
              applicationFeeAmount: applicationFee,
              applicationFeeParam: APPLICATION_FEE_PARAM,
            }
          : {}),
      });
      if (routing && mode === 'subscription') {
        throw invalid(
          'mode_unavailable',
          'Direct card checkout supports one-time payments.',
          'mode',
        );
      }
    } catch (error) {
      translateRail(error, 'connected_account');
    }
  }

  if (mode === 'subscription') {
    const fulfiller = subscriptionCheckoutFulfiller();
    if (!fulfiller) {
      throw invalid(
        'mode_unavailable',
        'subscription checkout is not available yet: create the subscription through billing',
        'mode',
      );
    }
    await fulfiller.validate(
      merchant,
      toNewLineItems(lines, new Map(totals.lines.map((l) => [l.key, l]))),
    );
  }

  const row = await insertCheckoutSession(db, {
    ...common,
    amount: fromBaseUnits(totals.amountTotal),
    totals: {
      amountSubtotal: fromBaseUnits(totals.amountSubtotal),
      amountDiscount: fromBaseUnits(totals.amountDiscount),
      amountTax: '0',
      amountShipping: '0',
      amountTotal: fromBaseUnits(totals.amountTotal),
    },
    currency: rail.currency,
    rail: rail.rail,
    network: rail.network,
    connectedAccountId: rail.connectedAccountId,
    cardOffered: rail.cardOffered,
    allowPromotionCodes: body.allow_promotion_codes ?? false,
    couponId,
    promotionCodeId,
    automaticTax: body.automatic_tax?.enabled === true,
    automaticTaxStatus: body.automatic_tax?.enabled === true ? 'requires_location_inputs' : null,
    lineItems: toNewLineItems(lines, new Map(totals.lines.map((l) => [l.key, l]))),
  });
  if (!row) throw new Error('a fresh session id collided');
  return row;
}

/**
 * A payer starting checkout from a payment link (Stripe's semantics: a visit
 * creates a session). Everything comes from the STORED link; the payer may
 * only choose a free contribution's amount. `operationKey` makes the start
 * idempotent: the same key returns the session it created.
 */
export async function createSessionFromLink(
  link: PaymentLinkRow,
  merchant: MerchantRow,
  input: { readonly amount?: string | undefined; readonly operationKey?: string | undefined },
  deps: CheckoutDeps = {},
): Promise<CheckoutSessionRow> {
  const db = getDb();
  if (input.operationKey) {
    const existing = await findSessionByLinkOperation(db, link.id, input.operationKey);
    if (existing) {
      if (
        link.contribution &&
        input.amount !== undefined &&
        existing.amountSubtotal !== input.amount
      ) {
        throw new CheckoutError(
          409,
          'idempotency_error',
          'This operation key belongs to a different contribution',
        );
      }
      return existing;
    }
  }
  if (!link.active) throw invalid('payment_link_inactive', 'this payment link is no longer active');
  const now = deps.now?.() ?? new Date();

  let lines: ResolvedLine[];
  if (link.contribution) {
    const contribution = link.contribution;
    if (contribution.expiresAt && Date.parse(contribution.expiresAt) <= now.getTime()) {
      throw invalid('payment_link_inactive', 'this contribution link has expired');
    }
    let amount = link.amount ?? '0';
    if (contribution.amountMode === 'free') {
      if (!input.amount || input.amount === '0') {
        throw invalid('parameter_missing', 'Choose a contribution amount', 'amount');
      }
      amount = input.amount;
    } else if (input.amount !== undefined && input.amount !== link.amount) {
      throw invalid('parameter_invalid', 'This contribution has a fixed amount', 'amount');
    }
    lines = [
      {
        priceId: null,
        productId: null,
        description: contribution.purpose,
        images: [],
        taxCode: null,
        taxBehavior: 'unspecified',
        currency: link.currency,
        price: {
          billingScheme: 'per_unit',
          unitAmount: amount,
          tiers: null,
          tiersMode: null,
          transformQuantity: null,
          recurring: null,
        },
        recurring: false,
        quantity: 1,
        adjustable: null,
      },
    ];
  } else {
    if (input.amount !== undefined) {
      throw invalid('parameter_invalid', 'this link’s amounts are its prices', 'amount');
    }
    const entries = await resolveLinkLines(db, merchant.id, await listLinkLineItems(db, link.id));
    for (const entry of entries) {
      if (!entry.price.active || !entry.product.active) {
        throw invalid('payment_link_inactive', 'something on this link is no longer sold');
      }
    }
    lines = entries.map(sessionLineOfLink);
  }

  const rail = await planRail(merchant, link.currency, {});
  const context = await totalsContext(merchant, { customerId: null, email: null }, now);
  const totals = priceAtCreate({ lines, currency: link.currency }, null, context, 'line_items');
  const row = await insertCheckoutSession(db, {
    publicId: newId('cs'),
    merchantId: merchant.id,
    oxyAppId: merchant.oxyAppId,
    environment: merchant.environment,
    metadata: {},
    mode: 'payment',
    uiMode: 'hosted',
    locale: link.locale,
    submitType: link.contribution ? 'donate' : link.submitType,
    customerCreation: link.customerCreation,
    collection: link.collection ?? DEFAULT_COLLECTION,
    customFields: link.customFields,
    allowPromotionCodes: link.allowPromotionCodes,
    automaticTax: link.automaticTax,
    automaticTaxStatus: link.automaticTax ? 'requires_location_inputs' : null,
    paymentLinkId: link.id,
    successUrl:
      link.afterCompletionType === 'redirect' ? (link.afterCompletionUrl ?? undefined) : undefined,
    confirmationMessage:
      link.afterCompletionType === 'hosted_confirmation' ? link.afterCompletionMessage : null,
    linkOperationKey: input.operationKey ?? null,
    expiresAt: new Date(now.getTime() + DAY_SECONDS * 1000),
    amount: fromBaseUnits(totals.amountTotal),
    totals: {
      amountSubtotal: fromBaseUnits(totals.amountSubtotal),
      amountDiscount: '0',
      amountTax: '0',
      amountShipping: '0',
      amountTotal: fromBaseUnits(totals.amountTotal),
    },
    currency: rail.currency,
    rail: rail.rail,
    network: rail.network,
    lineItems: toNewLineItems(lines, new Map(totals.lines.map((l) => [l.key, l]))),
  });
  if (row) return row;
  // A concurrent start under the same operation key won the unique index.
  if (input.operationKey) {
    const winner = await findSessionByLinkOperation(db, link.id, input.operationKey);
    if (winner) return winner;
  }
  throw new Error('a fresh session id collided');
}

// ---- The payer's edit --------------------------------------------------------------

function assertEditable(session: CheckoutSessionRow, now: Date): void {
  if (session.status !== 'open') {
    throw invalid('checkout_session_not_open', `this checkout session is ${session.status}`);
  }
  if (session.expiresAt && session.expiresAt.getTime() <= now.getTime()) {
    throw invalid('checkout_session_expired', 'this checkout session has expired');
  }
  if (session.paymentIntentId !== null || session.setupIntentId !== null) {
    throw invalid(
      'checkout_session_locked',
      'this order is confirmed and can no longer be changed',
    );
  }
}

function customFieldsAfter(
  fields: readonly StoredCustomField[],
  updates: PayerUpdate['custom_fields'],
): StoredCustomField[] {
  if (!updates) return [...fields];
  const next = fields.map((field) => ({ ...field }));
  updates.forEach((update, index) => {
    const field = next.find((candidate) => candidate.key === update.key);
    const param = `custom_fields[${index}][value]`;
    if (!field)
      throw invalid(
        'parameter_invalid',
        `no custom field '${update.key}'`,
        `custom_fields[${index}][key]`,
      );
    const value = update.value.trim();
    if (value === '') {
      field.value = null;
      return;
    }
    if (field.type === 'dropdown') {
      if (!(field.options ?? []).some((option) => option.value === value)) {
        throw invalid('parameter_invalid', 'choose one of the options', param);
      }
    } else {
      if (field.type === 'numeric' && !/^[0-9]+$/.test(value)) {
        throw invalid('parameter_invalid', 'enter digits only', param);
      }
      if (field.minimumLength !== null && value.length < field.minimumLength) {
        throw invalid(
          'parameter_invalid',
          `enter at least ${field.minimumLength} characters`,
          param,
        );
      }
      if (field.maximumLength !== null && value.length > field.maximumLength) {
        throw invalid(
          'parameter_invalid',
          `enter at most ${field.maximumLength} characters`,
          param,
        );
      }
    }
    field.value = value;
  });
  return next;
}

function taxLinesOf(
  lines: readonly CheckoutLineItemRow[],
  totalsLines: readonly TotalsLine[],
  bases: ReadonlyMap<string, bigint>,
) {
  return lines.map((line, index) => ({
    key: line.publicId,
    amount: bases.get(line.publicId) ?? 0n,
    quantity: totalsLines[index]?.quantity ?? line.quantity,
    taxCode: line.taxCode,
    taxBehavior: line.taxBehavior,
  }));
}

/** The order priced as it stands with these quantities, this discount and this address. */
async function priceOrder(
  merchant: MerchantRow,
  session: CheckoutSessionRow,
  lines: readonly CheckoutLineItemRow[],
  quantities: ReadonlyMap<string, number>,
  discount: TotalsDiscount | null,
  details: { customerId: string | null; email: string | null; address: Address | null },
  deps: CheckoutDeps,
  discountParam: string,
): Promise<{
  totals: Extract<ReturnType<typeof orderTotals>, { ok: true }>['totals'];
  tax: CheckoutTaxResult;
}> {
  const now = deps.now?.() ?? new Date();
  const totalsLines = totalsLinesOf(lines, quantities);
  const context = await totalsContext(merchant, details, now);
  const bases = taxBases(totalsLines, discount, context);
  if (!bases.ok) throw discountError(bases.reason, discountParam);
  const taxLines = taxLinesOf(lines, totalsLines, bases.bases);
  if (session.mode !== 'setup') {
    await assertSellsToPayer(deps.tax, merchant, {
      automaticTax: session.automaticTax,
      address: details.address,
      payer: deps.payer,
      lines: taxLines,
    });
  }
  const tax = await checkoutTax(deps.tax, merchant, {
    enabled: session.automaticTax,
    sessionPublicId: session.publicId,
    currency: session.currency,
    address: details.address,
    lines: taxLines,
    payer: deps.payer,
  });
  const priced = orderTotals(totalsLines, discount, context, tax.taxes);
  if (!priced.ok) throw discountError(priced.reason, discountParam);
  return { totals: priced.totals, tax };
}

/** `POST /v1/checkout_sessions/:id/public` — the payer's edit of an open, unconfirmed order. */
export async function updateSessionAsPayer(
  session: CheckoutSessionRow,
  merchant: MerchantRow,
  body: PayerUpdate,
  deps: CheckoutDeps = {},
): Promise<CheckoutSessionRow> {
  const now = deps.now?.() ?? new Date();
  assertEditable(session, now);
  const db = getDb();
  const lines = await listLineItems(db, session.id);
  const collection = session.collection ?? DEFAULT_COLLECTION;

  // Quantities, within each line's bounds.
  const quantities = new Map(lines.map((line) => [line.publicId, line.quantity]));
  body.line_items?.forEach((update, index) => {
    const line = lines.find((candidate) => candidate.publicId === update.id);
    const param = `line_items[${index}][quantity]`;
    if (!line)
      throw invalid('parameter_invalid', `no line '${update.id}'`, `line_items[${index}][id]`);
    if (!line.adjustableEnabled) {
      if (update.quantity !== line.quantity) {
        throw invalid('parameter_invalid', 'this line’s quantity cannot be changed', param);
      }
      return;
    }
    const min = line.adjustableMinimum ?? 0;
    const max = line.adjustableMaximum ?? 99;
    if (update.quantity < min || update.quantity > max) {
      throw invalid('parameter_invalid', `choose a quantity between ${min} and ${max}`, param);
    }
    quantities.set(line.publicId, update.quantity);
  });
  if ([...quantities.values()].every((quantity) => quantity === 0)) {
    throw invalid('parameter_invalid', 'the order needs at least one item', 'line_items');
  }

  // Details.
  const previous = session.customerDetails;
  const input = body.customer_details;
  if (input?.email !== undefined && session.customerEmail !== null) {
    if (input.email.toLowerCase() !== session.customerEmail.toLowerCase()) {
      throw invalid(
        'parameter_invalid',
        'the email is set by the merchant',
        'customer_details[email]',
      );
    }
  }
  if (input?.phone !== undefined && !collection.phoneNumber) {
    throw invalid(
      'parameter_unknown',
      'this checkout does not collect a phone number',
      'customer_details[phone]',
    );
  }
  if (input?.tax_ids !== undefined && !collection.taxId) {
    throw invalid(
      'parameter_unknown',
      'this checkout does not collect a tax id',
      'customer_details[tax_ids]',
    );
  }
  const details: CheckoutCustomerDetails = {
    email: session.customerEmail ?? input?.email ?? previous?.email ?? null,
    name: input?.name ?? previous?.name ?? null,
    phone: input?.phone ?? previous?.phone ?? null,
    address: addressOf(input?.address, previous?.address),
    tax_ids: input?.tax_ids ?? previous?.tax_ids ?? [],
  };
  let shipping: CheckoutShippingDetails | null | undefined;
  if (body.shipping_details !== undefined) {
    if (!collection.shippingCountries) {
      throw invalid(
        'parameter_unknown',
        'this checkout does not collect a shipping address',
        'shipping_details',
      );
    }
    if (body.shipping_details === null) shipping = null;
    else {
      const address = addressOf(body.shipping_details.address, null);
      if (!address?.country || !collection.shippingCountries.includes(address.country)) {
        throw invalid(
          'parameter_invalid',
          'this merchant does not ship to that country',
          'shipping_details[address][country]',
        );
      }
      shipping = { name: body.shipping_details.name, address };
    }
  }
  const customFields = customFieldsAfter(session.customFields, body.custom_fields);
  let consent = session.consent;
  if (body.consent?.terms_of_service !== undefined) {
    if (!collection.termsOfService) {
      throw invalid(
        'parameter_unknown',
        'this checkout asks for no terms acceptance',
        'consent[terms_of_service]',
      );
    }
    consent = { ...consent, terms_of_service: 'accepted' };
  }
  if (body.consent?.immediate_performance !== undefined) {
    const asked = collection.immediatePerformance;
    if (!asked) {
      throw invalid(
        'parameter_unknown',
        'this checkout asks for no immediate performance',
        'consent[immediate_performance]',
      );
    }
    // The payer's express request, recorded when they gave it, under the terms
    // the merchant named (ADR 0027 D9). Given again, it keeps its first time.
    consent = {
      terms_of_service: consent?.terms_of_service ?? null,
      immediate_performance: consent?.immediate_performance ?? {
        terms_version: asked.termsVersion,
        accepted_at: toUnix(now),
      },
    };
  }

  // The discount: a code the payer typed (or removed), else what the session has.
  let couponId = session.couponId;
  let promotionCodeId = session.promotionCodeId;
  let discount: TotalsDiscount | null;
  let discountParam = 'line_items';
  if (body.promotion_code !== undefined) {
    discountParam = 'promotion_code';
    if (!session.allowPromotionCodes) {
      throw invalid(
        'parameter_unknown',
        'this checkout does not take promotion codes',
        'promotion_code',
      );
    }
    if (body.promotion_code === '') {
      couponId = null;
      promotionCodeId = null;
      discount = null;
    } else {
      const code = await findActivePromotionCodeByCode(db, merchant.id, body.promotion_code);
      if (!code)
        throw invalid('promotion_code_invalid', 'this code is not valid', 'promotion_code');
      const coupon = await findCouponById(db, code.couponId);
      if (!coupon)
        throw invalid('promotion_code_invalid', 'this code is not valid', 'promotion_code');
      await assertCouponFitsScope(
        db,
        await checkoutScopeOf(
          db,
          lines.map((line) => line.productId),
        ),
        coupon,
        'promotion_code',
        'promotion_code_invalid',
      );
      couponId = coupon.id;
      promotionCodeId = code.id;
      discount = { coupon: pricingCouponOf(coupon), promotionCode: pricingPromotionCodeOf(code) };
    }
  } else {
    discount = await sessionDiscount(session);
  }

  const { totals, tax } = await priceOrder(
    merchant,
    session,
    lines,
    quantities,
    discount,
    { customerId: session.customerId, email: details.email, address: details.address },
    deps,
    discountParam,
  );
  // The platform's fee is a fixed amount it set for the order as created: an
  // edit that leaves the order below it is refused here, not at the payer's
  // confirm, so the order the payer sees is always one that can be charged.
  if (
    session.paymentIntentApplicationFeeAmount !== null &&
    BigInt(session.paymentIntentApplicationFeeAmount) > totals.amountTotal
  ) {
    throw invalid(
      'parameter_invalid',
      'this change would bring the order below the application fee the seller’s platform set',
      discountParam,
    );
  }
  const priced = new Map(totals.lines.map((line) => [line.key, line]));
  const written = await db.transaction(async (tx) => {
    const current = await lockSession(tx, session.id);
    if (!current || current.updatedAt.getTime() !== session.updatedAt.getTime()) return false;
    return writeSessionOrder(tx, session.id, {
      totals: {
        amountSubtotal: fromBaseUnits(totals.amountSubtotal),
        amountDiscount: fromBaseUnits(totals.amountDiscount),
        amountTax: fromBaseUnits(totals.amountTax),
        amountShipping: fromBaseUnits(totals.amountShipping),
        amountTotal: fromBaseUnits(totals.amountTotal),
      },
      lines: lines.map((line) => {
        const amounts = priced.get(line.publicId);
        return {
          id: line.id,
          quantity: quantities.get(line.publicId) ?? line.quantity,
          amountSubtotal: fromBaseUnits(amounts?.amountSubtotal ?? 0n),
          amountDiscount: fromBaseUnits(amounts?.amountDiscount ?? 0n),
          amountTax: fromBaseUnits(amounts?.amountTax ?? 0n),
          amountTotal: fromBaseUnits(amounts?.amountTotal ?? 0n),
        };
      }),
      customerDetails: details,
      ...(shipping !== undefined ? { shippingDetails: shipping } : {}),
      customFields,
      consent,
      couponId,
      promotionCodeId,
      automaticTaxStatus: tax.status,
      taxCalculationId: tax.calculationId,
    });
  });
  if (!written) {
    throw new CheckoutError(
      409,
      'checkout_session_changed',
      'this checkout changed while you were editing it; reload and try again',
    );
  }
  const row = await findSessionById(db, session.id);
  if (!row) throw new Error(`session ${session.publicId} vanished`);
  return row;
}

// ---- Confirm --------------------------------------------------------------------

/** US / CA state / province codes recognised as valid billing regions. */
const BILLING_REGIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  US: new Set([
    'AL',
    'AK',
    'AS',
    'AZ',
    'AR',
    'CA',
    'CO',
    'CT',
    'DE',
    'DC',
    'FL',
    'GA',
    'GU',
    'HI',
    'ID',
    'IL',
    'IN',
    'IA',
    'KS',
    'KY',
    'LA',
    'ME',
    'MD',
    'MA',
    'MI',
    'MN',
    'MS',
    'MO',
    'MT',
    'NE',
    'NV',
    'NH',
    'NJ',
    'NM',
    'NY',
    'NC',
    'ND',
    'OH',
    'OK',
    'OR',
    'PA',
    'PR',
    'RI',
    'SC',
    'SD',
    'TN',
    'TX',
    'UT',
    'VT',
    'VA',
    'WA',
    'WV',
    'WI',
    'WY',
    'AE',
    'AP',
    'AA',
    'FM',
    'MH',
    'MP',
    'PW',
    'VI', // Armed Forces, freely associated states, US territories
  ]),
  CA: new Set(['AB', 'BC', 'MB', 'NB', 'NL', 'NT', 'NS', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT']),
};

/** Whether the country needs a state / province and whether it is valid. */
function needsValidState(address: { country: string | null; state: string | null }): boolean {
  const country = address.country?.toUpperCase();
  if (!country || !BILLING_REGIONS[country]) return false;
  return BILLING_REGIONS[country].has((address.state ?? '').toUpperCase());
}

/** What the order still needs before it can be paid, by the field that needs it. */
function missingField(
  session: CheckoutSessionRow,
  lines: readonly CheckoutLineItemRow[],
): CheckoutError | null {
  const collection = session.collection ?? DEFAULT_COLLECTION;
  const details = session.customerDetails;
  const email = emailOf(session);
  if (!email && collection.contactCollection !== 'merchant_account') {
    return invalid('parameter_missing', 'enter your email', 'customer_details[email]');
  }
  const addressNeeded = collection.billingAddressCollection === 'required' || session.automaticTax;
  if (addressNeeded) {
    const address = details?.address;
    if (!address?.country) {
      return invalid(
        'parameter_missing',
        'enter your billing address',
        'customer_details[address]',
      );
    }
    // automaticTax requires a complete billing address (name, line1, city, and
    // for US/CA also postal_code and a valid state/province) so Peable Tax has
    // location evidence to file with OSS.
    if (session.automaticTax) {
      if (!details?.name) {
        return invalid('parameter_missing', 'enter your name', 'customer_details[name]');
      }
      if (!address.line1) {
        return invalid(
          'parameter_missing',
          'enter your billing address',
          'customer_details[address]',
        );
      }
      if (!address.city) {
        return invalid(
          'parameter_missing',
          'enter your billing address',
          'customer_details[address]',
        );
      }
      // postal_code is only required for US and CA; other countries vary.
      const isUsOrCa =
        address.country.toUpperCase() === 'US' || address.country.toUpperCase() === 'CA';
      if (isUsOrCa && !address.postal_code) {
        return invalid(
          'parameter_missing',
          'enter your billing address',
          'customer_details[address]',
        );
      }
      if (isUsOrCa && !address.state) {
        return invalid(
          'parameter_missing',
          'enter your billing address',
          'customer_details[address]',
        );
      }
      if (isUsOrCa && !needsValidState(address)) {
        return invalid(
          'parameter_invalid',
          'enter a valid state or province',
          'customer_details[address]',
        );
      }
    }
    if (collection.billingAddressCollection === 'required' && !details?.name) {
      return invalid('parameter_missing', 'enter your name', 'customer_details[name]');
    }
  }
  if (collection.phoneNumber && !details?.phone) {
    return invalid('parameter_missing', 'enter your phone number', 'customer_details[phone]');
  }
  if (collection.shippingCountries && !session.shippingDetails) {
    return invalid('parameter_missing', 'enter your shipping address', 'shipping_details');
  }
  const missing = session.customFields.find((field) => !field.optional && field.value === null);
  if (missing) {
    return invalid(
      'parameter_missing',
      `fill in ${missing.label}`,
      `custom_fields[${missing.key}]`,
    );
  }
  if (collection.termsOfService && session.consent?.terms_of_service !== 'accepted') {
    return invalid('parameter_missing', 'accept the terms of service', 'consent[terms_of_service]');
  }
  if (collection.immediatePerformance && !session.consent?.immediate_performance) {
    return invalid(
      'parameter_missing',
      'ask for the immediate start and acknowledge the right of withdrawal',
      'consent[immediate_performance]',
    );
  }
  if (session.mode !== 'setup' && lines.every((line) => line.quantity === 0)) {
    return invalid('parameter_invalid', 'the order needs at least one item', 'line_items');
  }
  return null;
}

/** A customer for a session that needs one (setup mode; `customer_creation: always` at completion). */
async function customerFor(
  merchant: MerchantRow,
  session: CheckoutSessionRow,
): Promise<CustomerRow> {
  if (session.customerId) {
    const existing = await findCustomerById(getDb(), session.customerId);
    if (existing) {
      if (existing.merchantId !== merchant.id || existing.deletedAt !== null) {
        throw invalid(
          'resource_missing',
          'the checkout customer is no longer available',
          'customer',
        );
      }
      // Subscription invoices and renewals read the customer's billing location.
      // Keep the address the payer just reviewed, without changing identity or email.
      const address = session.customerDetails?.address;
      if (
        session.mode === 'subscription' &&
        session.automaticTax &&
        address &&
        (['country', 'state', 'postal_code', 'city', 'line1', 'line2'] as const).some(
          (field) => (existing.address?.[field] ?? null) !== (address[field] ?? null),
        )
      ) {
        const updated = await updateCustomerFields(merchant, existing, { address });
        if (typeof updated === 'string') {
          throw invalid(
            'resource_missing',
            'the checkout customer is no longer available',
            'customer',
          );
        }
        return updated;
      }
      return existing;
    }
  }
  const details = session.customerDetails;
  const created = await getDb().transaction(async (tx) => {
    const row = await insertCustomer(tx, {
      publicId: newId('cus'),
      merchantId: merchant.id,
      metadata: {},
      email: emailOf(session),
      name: details?.name ?? null,
      phone: details?.phone ?? null,
      address: details?.address ?? null,
      preferredLocales: checkoutCustomerLocales(session),
    });
    await recordCustomerObjectEvent(tx, merchant.id, 'customer.created', toCustomerDTO(row));
    return row;
  });
  kickWebhookOutbox();
  return created;
}

/** Hold the discount's redemption for this session, or refuse it — under the code's row lock. */
async function reserveDiscount(
  tx: Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0],
  session: CheckoutSessionRow,
): Promise<DiscountRefusal | null> {
  if (session.promotionCodeId !== null) {
    const code = await lockPromotionCodeById(tx, session.promotionCodeId);
    if (!code) return 'promotion_code_inactive';
    if (code.maxRedemptions !== null) {
      const held = await countReservedRedemptions(tx, { promotionCodeId: code.id }, session.id);
      if (code.timesRedeemed + held >= code.maxRedemptions) return 'promotion_code_max_redemptions';
    }
  }
  if (session.couponId !== null) {
    const coupon = await lockCouponById(tx, session.couponId);
    if (!coupon || coupon.deletedAt !== null) return 'coupon_invalid';
    if (coupon.maxRedemptions !== null) {
      const held = await countReservedRedemptions(tx, { couponId: coupon.id }, session.id);
      if (coupon.timesRedeemed + held >= coupon.maxRedemptions) return 'coupon_invalid';
    }
  }
  return null;
}

function describeOrder(lines: readonly CheckoutLineItemRow[]): string | undefined {
  const sold = lines.filter((line) => line.quantity > 0);
  const first = sold[0];
  if (!first) return undefined;
  const text =
    sold.length === 1 ? first.description : `${first.description} and ${sold.length - 1} more`;
  return text.slice(0, 1000);
}

/** How the payer pays (ADR 0021 D3): one of the session's methods, default the currency's rail. */
export type PayerChoice = {
  readonly paymentMethodType?: 'card' | 'faircoin' | undefined;
  /** The language the payer is confirming in (`…/public/confirm`'s `locale`). */
  readonly locale?: CheckoutLocale | undefined;
};

/**
 * Record the payer's language on the session before anything the confirm
 * creates reads it (a customer it makes, the emails it owes). A payer write
 * like any other: it loses to a session that moved since the payer's read.
 */
async function recordPayerLocale(
  session: CheckoutSessionRow,
  locale: CheckoutLocale | undefined,
): Promise<CheckoutSessionRow> {
  if (!locale || session.payerLocale === locale) return session;
  const recorded = await recordSessionPayerLocale(getDb(), session, locale);
  if (!recorded) {
    throw new CheckoutError(
      409,
      'checkout_session_changed',
      'this checkout changed; reload and try again',
    );
  }
  return recorded;
}

/**
 * The method a payer's confirm pays with: the one named, else the order's
 * default — FairCoin on a FairCoin-only fiat order, otherwise the currency's
 * rail. Unvalidated (the confirm refuses what the order does not offer); the
 * payer route reads it to bound FairCoin confirms (ADR 0021 D9).
 */
export function payerMethodOf(
  session: CheckoutSessionRow,
  paymentMethodType: 'card' | 'faircoin' | undefined,
): 'card' | 'faircoin' {
  return (
    paymentMethodType ??
    (session.rail === 'card' && !session.cardOffered && session.mode !== 'setup'
      ? 'faircoin'
      : session.rail)
  );
}

function chosenMethod(session: CheckoutSessionRow, choice: PayerChoice): 'card' | 'faircoin' {
  const method = payerMethodOf(session, choice.paymentMethodType);
  if (method === 'card' && session.mode !== 'setup' && !session.cardOffered) {
    throw invalid(
      'parameter_invalid',
      'this order is paid in FairCoin only; the merchant turned its card methods off for it',
      'payment_method_type',
    );
  }
  if (session.mode === 'setup' && method !== 'card') {
    throw invalid(
      'parameter_invalid',
      'a setup session saves a card; FairCoin has nothing to save',
      'payment_method_type',
    );
  }
  if (method === 'card' && session.rail !== 'card') {
    throw invalid('parameter_invalid', 'a FAIR order is paid in FairCoin', 'payment_method_type');
  }
  return method;
}

/** The order amount a payment pays: the quote's fiat amount for a quoted FairCoin payment. */
export function orderAmountOf(intent: PaymentIntentRow): string {
  return intent.faircoinQuote?.amount ?? intent.amount;
}

/** Statuses in which no money has started to move, so a payment can still be replaced. */
const REPLACEABLE: ReadonlySet<PaymentIntentRow['status']> = new Set([
  'requires_payment_method',
  'requires_confirmation',
  'requires_action',
]);

/**
 * How many recipient-key retirements a FAIR order's payment key walks past
 * before giving up — far more rotations than one checkout can see.
 */
const MAX_KEY_RETIRED_REPLAYS = 16;

/** A quote lapsing within this long is not handed to a payer: they would not have time to pay it. */
const QUOTE_MIN_REMAINING_MS = 60_000;

/**
 * Whether the payment a session links already answers this choice: the same
 * rail, and — for a quoted FairCoin payment still waiting for the payer — a
 * quote with time left on it. A payment that is moving money always answers.
 */
function linkedAnswers(intent: PaymentIntentRow, method: 'card' | 'faircoin', now: Date): boolean {
  if (!REPLACEABLE.has(intent.status) || intent.txid !== null) return true;
  if (intent.rail !== method) return false;
  const quote = intent.faircoinQuote;
  return quote === null || quote.expires_at * 1000 - now.getTime() > QUOTE_MIN_REMAINING_MS;
}

/**
 * The session as a payer may be shown it (ADR 0002, amended 2026-11-06): an
 * open session whose FairCoin payment is still waiting for the payer under a
 * recipient key that was replaced has that payment retired first — the session
 * forgets it in the same transaction and stays open for a fresh reservation —
 * so no payer surface ever offers its address again.
 */
export async function sessionForPayer(session: CheckoutSessionRow): Promise<CheckoutSessionRow> {
  if (session.status !== 'open' || session.paymentIntentId === null) return session;
  const db = getDb();
  const linked = await findIntentById(db, session.paymentIntentId);
  if (linked?.rail !== 'faircoin' || linked.status !== 'requires_action') return session;
  const after = await retireIfNoLongerOffered(linked);
  if (after.status !== 'canceled') return session;
  return (await findSessionById(db, session.id)) ?? session;
}

/** A committed calculation is trusted only while this much of its life is left. */
const CALCULATION_MIN_REMAINING_MS = 120_000;

/**
 * Whether the order already carries a tax calculation that is complete and has
 * time left, so confirm can commit the price the payer saw as it stands.
 */
async function committedTaxStands(
  session: CheckoutSessionRow,
  merchant: MerchantRow,
  deps: CheckoutDeps,
  now: Date,
): Promise<boolean> {
  if (!session.automaticTax) return false;
  if (session.automaticTaxStatus !== 'complete' || session.taxCalculationId === null) return false;
  if (!deps.tax) return false;
  try {
    const calculation = await deps.tax.retrieveCalculation(merchant, session.taxCalculationId);
    return calculation.expires_at * 1000 - now.getTime() > CALCULATION_MIN_REMAINING_MS;
  } catch {
    return false;
  }
}

/**
 * The tax of an open order, priced BEFORE the payer is shown a price and a
 * button — on load, and again whenever the country changes (the payer's edit
 * re-prices through {@link updateSessionAsPayer}). An order that is not yet
 * complete is priced with the country the payer already gave or, for a payer
 * who gave none, the one their connection is in (what Stripe Checkout
 * pre-selects); the payer can change it. Best effort: the order is shown as
 * it stands when this cannot be done, and the payer's own edit retries it.
 */
export async function primeSessionTax(
  session: CheckoutSessionRow,
  merchant: MerchantRow,
  deps: CheckoutDeps = {},
): Promise<CheckoutSessionRow> {
  const now = deps.now?.() ?? new Date();
  if (session.status !== 'open' || session.mode === 'setup' || !session.automaticTax) {
    return session;
  }
  if (session.paymentIntentId !== null || session.setupIntentId !== null) return session;
  if (session.automaticTaxStatus === 'complete') return session;
  // A refusal is retried at most every few seconds: a provider outage is not hammered.
  if (
    session.automaticTaxStatus === 'failed' &&
    now.getTime() - session.updatedAt.getTime() < PRIME_RETRY_MS
  ) {
    return session;
  }
  const known = session.customerDetails?.address?.country ?? null;
  const country = known ?? deps.payer?.ipCountry ?? null;
  if (!country) return session;
  try {
    return await updateSessionAsPayer(
      session,
      merchant,
      known ? {} : { customer_details: { address: { country } } },
      deps,
    );
  } catch {
    return session;
  }
}

/** How long a failed order's tax waits before a load tries it again. */
const PRIME_RETRY_MS = 5_000;

/**
 * `POST /v1/checkout_sessions/:id/public/confirm` — lock the order and create
 * its payment (or setup), in the method the payer chose (ADR 0021 D3).
 * Idempotent: a session whose payment already answers the choice answers as
 * it is; a different choice replaces a payment that has not moved money.
 */
export async function confirmSessionAsPayer(
  given: CheckoutSessionRow,
  merchant: MerchantRow,
  deps: CheckoutDeps = {},
  choice: PayerChoice = {},
): Promise<CheckoutSessionRow> {
  const now = deps.now?.() ?? new Date();
  if (given.status !== 'open') return given;
  if (given.setupIntentId !== null) return given;
  const method = chosenMethod(given, choice);
  const session = await recordPayerLocale(given, choice.locale);
  if (session.paymentIntentId !== null)
    return replaceSessionPaymentAsPayer(session, merchant, method, now);
  if (session.expiresAt && session.expiresAt.getTime() <= now.getTime()) {
    throw invalid('checkout_session_expired', 'this checkout session has expired');
  }
  const db = getDb();
  let lines = await listLineItems(db, session.id);
  const missing = missingField(session, lines);
  if (missing) throw missing;

  // Re-price with a FRESH tax calculation when the one the payer last saw has
  // expired: the amount the payment is created for is the one committed. A
  // calculation still in force IS the committed price, and confirm then needs
  // no tax provider at all — a confirm never fails on tax the payer already saw.
  let current = session;
  const taxStands =
    session.mode !== 'setup' && (await committedTaxStands(session, merchant, deps, now));
  // A price the payer already saw is kept, but whether the merchant sells
  // where they are is judged now, before any payment exists (ADR 0027 D9).
  if (taxStands) {
    await assertSellsToPayer(deps.tax, merchant, {
      automaticTax: session.automaticTax,
      address: session.customerDetails?.address ?? null,
      payer: deps.payer,
      lines,
    });
  }
  if (session.mode !== 'setup' && !taxStands) {
    const discount = await sessionDiscount(session);
    const { totals, tax } = await priceOrder(
      merchant,
      session,
      lines,
      new Map(lines.map((line) => [line.publicId, line.quantity])),
      discount,
      {
        customerId: session.customerId,
        email: emailOf(session),
        address: session.customerDetails?.address ?? null,
      },
      deps,
      session.promotionCodeId !== null ? 'promotion_code' : 'discounts',
    );
    if (session.automaticTax && tax.status !== 'complete') {
      throw invalid(
        'tax_calculation_failed',
        tax.status === 'requires_location_inputs'
          ? 'enter your billing address so tax can be calculated'
          : 'tax could not be calculated for this address, so this order cannot be paid',
        tax.status === 'requires_location_inputs' ? 'customer_details[address]' : 'automatic_tax',
      );
    }
    const priced = new Map(totals.lines.map((line) => [line.key, line]));
    const written = await db.transaction(async (tx) => {
      const locked = await lockSession(tx, session.id);
      if (!locked || locked.updatedAt.getTime() !== session.updatedAt.getTime()) return false;
      return writeSessionOrder(tx, session.id, {
        totals: {
          amountSubtotal: fromBaseUnits(totals.amountSubtotal),
          amountDiscount: fromBaseUnits(totals.amountDiscount),
          amountTax: fromBaseUnits(totals.amountTax),
          amountShipping: fromBaseUnits(totals.amountShipping),
          amountTotal: fromBaseUnits(totals.amountTotal),
        },
        lines: lines.map((line) => {
          const amounts = priced.get(line.publicId);
          return {
            id: line.id,
            quantity: line.quantity,
            amountSubtotal: fromBaseUnits(amounts?.amountSubtotal ?? 0n),
            amountDiscount: fromBaseUnits(amounts?.amountDiscount ?? 0n),
            amountTax: fromBaseUnits(amounts?.amountTax ?? 0n),
            amountTotal: fromBaseUnits(amounts?.amountTotal ?? 0n),
          };
        }),
        automaticTaxStatus: tax.status,
        taxCalculationId: tax.calculationId,
      });
    });
    if (!written) {
      throw new CheckoutError(
        409,
        'checkout_session_changed',
        'this checkout changed; reload and try again',
      );
    }
    const reread = await findSessionById(db, session.id);
    if (!reread) throw new Error(`session ${session.publicId} vanished`);
    current = reread;
    lines = await listLineItems(db, session.id);
  }

  if (current.mode === 'setup') {
    const customer = await customerFor(merchant, current);
    const { row: setup } = await createSetupIntent(merchant, customer, {
      usage: 'off_session',
      description: null,
      metadata: {},
    });
    const linked = await db.transaction((tx) =>
      linkSessionObject(tx, current.id, { setupIntentId: setup.id }, { customerId: customer.id }),
    );
    if (!linked)
      throw invalid('checkout_session_not_open', 'this checkout session is no longer open');
    return linked;
  }

  if (current.mode === 'subscription') {
    // The billing engine makes the subscription and the payment its first
    // invoice needs; the session wraps that payment exactly like a one-time one.
    const fulfiller = subscriptionCheckoutFulfiller();
    if (!fulfiller)
      throw invalid('mode_unavailable', 'subscription checkout is not available yet', 'mode');
    const customer = await customerFor(merchant, current);
    const { paymentIntentId } = await fulfiller.start({
      merchant,
      session: current,
      lines,
      customer,
      paymentMethodType: method,
    });
    const linked = await db.transaction(async (tx) => {
      const locked = await lockSession(tx, current.id);
      if (locked?.status !== 'open') return null;
      if ((await reserveDiscount(tx, locked)) !== null) return 'refused' as const;
      return linkSessionObject(tx, locked.id, { paymentIntentId }, { customerId: customer.id });
    });
    if (linked === 'refused') {
      throw discountError('promotion_code_max_redemptions', 'promotion_code');
    }
    if (!linked)
      throw invalid('checkout_session_not_open', 'this checkout session is no longer open');
    return linked;
  }

  // A discount that took the order to zero: nothing to pay, and nothing to
  // create — completion is immediate, and its redemption is counted under the
  // same lock the reservation would have taken.
  if (toBaseUnits(current.amount) === 0n) {
    const completed = await completeZeroAmountSession(current, reserveDiscount);
    if (completed === 'refused') {
      throw discountError(
        current.promotionCodeId !== null ? 'promotion_code_max_redemptions' : 'coupon_invalid',
        current.promotionCodeId !== null ? 'promotion_code' : 'discounts',
      );
    }
    return completed;
  }

  const intent = await createSessionPayment(merchant, current, lines, method, now);

  const outcome = await db.transaction(async (tx) => {
    const locked = await lockSession(tx, current.id);
    // The session moved under the confirm: the payment just created is nobody's.
    // A FairCoin one is cancelled HERE, in the transaction that saw it orphaned,
    // so its address is not left payable on an order that will never link it
    // (ADR 0021 D9); a card one is cancelled at the
    // provider first, after this commits.
    const moved = async () => {
      if (locked?.paymentIntentId === intent.id) return { kind: 'moved' as const, orphan: null };
      if (intent.rail !== 'faircoin') return { kind: 'moved' as const, orphan: intent };
      return { kind: 'moved' as const, orphan: null, canceled: await cancelOrphanIn(tx, intent) };
    };
    if (locked?.status !== 'open') return moved();
    if (locked.paymentIntentId === intent.id) return { kind: 'linked' as const, row: locked };
    if (locked.paymentIntentId !== null || locked.amount !== orderAmountOf(intent)) {
      return moved();
    }
    const refusal = await reserveDiscount(tx, locked);
    if (refusal) return { kind: 'refused' as const, refusal };
    const linked = await linkSessionObject(tx, locked.id, { paymentIntentId: intent.id });
    return linked ? { kind: 'linked' as const, row: linked } : moved();
  });
  if (outcome.kind === 'refused') {
    // The payment was created and will never be linked: cancel it, so no payer
    // can pay a price the order no longer has.
    await cancelOrphanIntent(intent);
    throw discountError(
      outcome.refusal,
      current.promotionCodeId !== null ? 'promotion_code' : 'discounts',
    );
  }
  if (outcome.kind === 'moved') {
    if (outcome.orphan) await cancelOrphanIntent(outcome.orphan);
    if ('canceled' in outcome && outcome.canceled) {
      announceIntentChange(outcome.canceled);
      kickWebhookOutbox();
    }
    throw new CheckoutError(
      409,
      'checkout_session_changed',
      'this checkout changed; reload and try again',
    );
  }
  return outcome.row;
}

/**
 * Cancel, on the caller's transaction, a FairCoin payment a confirm created and
 * could not link — only while nothing has been sent to it (no broadcast
 * reported); a payment already moving money is left to the chain.
 */
async function cancelOrphanIn(
  tx: Transaction,
  intent: PaymentIntentRow,
): Promise<PaymentIntentRow | null> {
  if (!REPLACEABLE.has(intent.status) || intent.txid !== null) return null;
  const canceled = await transitionIntentIn(tx, intent.id, {
    from: intent.status,
    status: applyEvent(intent.status, 'cancel', intent.rail),
    cancellationReason: 'abandoned',
  });
  return canceled.kind === 'updated' ? canceled.row : null;
}

/**
 * The payment for a session's order in the chosen method — created, not yet
 * linked. A card (or a FAIR order) is created for the order's amount, keyed by
 * session and amount; FairCoin on a FIAT order is quoted first (ADR 0021 D4)
 * and created for the quoted FAIR amount, carrying the quote and expiring with
 * it — keyed per quote, since each quote is a different price.
 */
async function createSessionPayment(
  merchant: MerchantRow,
  current: CheckoutSessionRow,
  lines: readonly CheckoutLineItemRow[],
  method: 'card' | 'faircoin',
  now: Date,
): Promise<PaymentIntentRow> {
  const email = emailOf(current);
  const shipping = current.shippingDetails;
  const remaining = Math.max(60, remainingSeconds(current.expiresAt, now));
  const common = {
    merchant,
    ...(current.customerPublicId ? { customer: current.customerPublicId } : {}),
    ...(email ? { receiptEmail: email } : {}),
    ...(describeOrder(lines) ? { description: describeOrder(lines) } : {}),
    ...(shipping
      ? {
          shipping: {
            name: shipping.name,
            phone: current.customerDetails?.phone ?? null,
            address: shipping.address,
            carrier: null,
            tracking_number: null,
          },
        }
      : {}),
    ...(current.paymentLinkId ? { paymentLinkId: current.paymentLinkId } : {}),
    // The merchant's own identifiers, on every payment of the session (ADR 0021 D8).
    metadata: current.paymentIntentMetadata ?? {},
  };
  // Whom a FairCoin payment pays (ADR 0021 D6): every seller its share, in ONE
  // transaction; one recipient is the one-output case.
  const faircoinPayees = async (total: bigint) => {
    if (current.network === null) throw new FaircoinWalletMissingError();
    const recipients = await orderRecipients(getDb(), current, lines);
    const split = splitOrderPayment(total, recipients, current.network);
    return split.length > 1
      ? { faircoinSplit: split }
      : split[0]?.connectedAccount
        ? { connectedAccount: split[0].connectedAccount }
        : {};
  };
  try {
    if (current.currency === 'FAIR') {
      const payees = await faircoinPayees(BigInt(current.amount));
      // The session and its amount name the payment, so a retried confirm finds
      // it. A payment retired because its recipient's key was replaced (ADR
      // 0002, amended 2026-11-06) is not an answer: the next one is named after
      // it, which keeps a retried confirm on the SAME fresh payment.
      let key = `checkout:${current.publicId}:${current.amount}`;
      for (let attempt = 0; ; attempt += 1) {
        const { intent, reused } = await createIntent({
          ...common,
          amount: current.amount,
          rail: current.rail,
          currency: current.currency,
          ...(current.network ? { network: current.network } : {}),
          ...payees,
          expiresInSeconds: remaining,
          idempotencyKey: key,
        });
        if (!reused || !isRetiredReservation(intent.cancellationReason)) return intent;
        if (attempt >= MAX_KEY_RETIRED_REPLAYS) {
          throw new Error(`session ${current.publicId} replays only retired payments`);
        }
        key = `checkout:${current.publicId}:${current.amount}:after:${intent.publicId}`;
      }
    }
    if (method === 'card') {
      const seller = await cardSeller(merchant.id, current.connectedAccountId, lines);
      // The session and its amount name the payment: a retried confirm finds
      // the payment the first one created, and a re-priced order a new one. A
      // payment that was cancelled (the payer paid in FairCoin instead and came
      // back, a refused discount) is not an answer: the next is named after it,
      // so the order is never stuck on a dead payment.
      let key = `checkout:${current.publicId}:${current.amount}`;
      for (let attempt = 0; ; attempt += 1) {
        const { intent, reused } = await createIntent({
          ...common,
          amount: current.amount,
          rail: current.rail,
          currency: current.currency,
          ...(seller ? { connectedAccount: seller } : {}),
          // The platform's fee, judged again against the total the payer pays.
          ...(current.paymentIntentApplicationFeeAmount !== null
            ? {
                applicationFeeAmount: current.paymentIntentApplicationFeeAmount,
                applicationFeeParam: APPLICATION_FEE_PARAM,
              }
            : {}),
          expiresInSeconds: remaining,
          idempotencyKey: key,
        });
        if (!reused || intent.status !== 'canceled') return intent;
        if (attempt >= MAX_KEY_RETIRED_REPLAYS) {
          throw new Error(`session ${current.publicId} replays only cancelled payments`);
        }
        key = `checkout:${current.publicId}:${current.amount}:after:${intent.publicId}`;
      }
    }
    if (current.network === null) throw new FaircoinWalletMissingError();
    const quote = await quoteFaircoin(current.currency, current.amount, { now });
    const quoteSeconds = Math.floor((quote.expiresAt.getTime() - now.getTime()) / 1000);
    return (
      await createIntent({
        ...common,
        amount: quote.faircoinAmount,
        rail: 'faircoin',
        currency: 'FAIR',
        network: current.network,
        ...(await faircoinPayees(BigInt(quote.faircoinAmount))),
        faircoinQuote: toFaircoinQuoteDTO(quote),
        expiresInSeconds: Math.max(60, Math.min(remaining, quoteSeconds)),
        idempotencyKey: `checkout:${current.publicId}:${current.amount}:faircoin:${randomUUID()}`,
      })
    ).intent;
  } catch (error) {
    if (error instanceof CheckoutError) throw error;
    if (error instanceof FaircoinPriceUnavailableError) {
      throw new CheckoutError(
        503,
        'faircoin_price_unavailable',
        'FairCoin cannot be priced right now; pay another way or try FairCoin again shortly',
        'payment_method_type',
      );
    }
    if (error instanceof AccountNotReadyError) {
      throw invalid('account_not_ready', error.message, 'connected_account');
    }
    // The recipient's Peable wallet is not set up, or the network is not open
    // (ADR 0021 D5): FairCoin cannot be paid now — the payer can use a card.
    if (error instanceof FaircoinWalletMissingError) {
      throw new CheckoutError(409, 'faircoin_wallet_missing', error.message, 'payment_method_type');
    }
    if (error instanceof FaircoinNetworkClosedError) {
      throw new CheckoutError(409, 'faircoin_network_closed', error.message, 'payment_method_type');
    }
    // Too many of the recipient's addresses of the last day went unpaid (ADR
    // 0021 D9): FairCoin waits; the card does not.
    if (error instanceof FaircoinCapacityError) {
      throw new CheckoutError(
        503,
        'faircoin_capacity_reached',
        error.message,
        'payment_method_type',
      );
    }
    if (error instanceof FaircoinAmountTooSmallError) {
      throw new CheckoutError(
        409,
        'faircoin_amount_too_small',
        error.message,
        'payment_method_type',
      );
    }
    return translateRail(error, 'payment_method_type');
  }
}

/**
 * A confirmed session confirmed again (ADR 0021 D3). Answers the session as it
 * is when its payment already answers the choice; otherwise creates the payment
 * for the new choice and, in ONE transaction, links it and cancels the old one
 * — linking first, so the old payment's cancellation no longer finds (and
 * expires) the session. A card is cancelled at the provider BEFORE that
 * transaction: a card that might still be charged stays the order's payment.
 */
async function replaceSessionPaymentAsPayer(
  session: CheckoutSessionRow,
  merchant: MerchantRow,
  method: 'card' | 'faircoin',
  now: Date,
): Promise<CheckoutSessionRow> {
  const db = getDb();
  const linkedId = session.paymentIntentId;
  if (linkedId === null) return session;
  const linked = await findIntentById(db, linkedId);
  if (!linked) throw new Error(`session ${session.publicId} wraps an unreadable intent`);
  if (linkedAnswers(linked, method, now)) return session;
  if (session.mode === 'subscription') {
    // The subscription's first invoice holds the payment; it is replaced there.
    const fulfiller = subscriptionCheckoutFulfiller();
    if (!fulfiller)
      throw invalid('mode_unavailable', 'subscription checkout is not available yet', 'mode');
    const { paymentIntentId } = await fulfiller.repay({
      merchant,
      session,
      paymentMethodType: method,
    });
    const row = await findSessionById(db, session.id);
    if (!row || row.paymentIntentId !== paymentIntentId) {
      throw new CheckoutError(
        409,
        'checkout_session_changed',
        'this checkout changed; reload and try again',
      );
    }
    return row;
  }
  const lines = await listLineItems(db, session.id);
  const fresh = await createSessionPayment(merchant, session, lines, method, now);
  if (linked.rail === 'card') {
    const cancellation = await cancelCardPaymentAtProvider(
      linked,
      `cancel:${linked.publicId}`,
      'requested_by_customer',
    );
    if (cancellation.kind !== 'canceled' && cancellation.kind !== 'nothing_to_cancel') {
      await cancelOrphanIntent(fresh);
      throw new CheckoutError(
        409,
        'payment_intent_unexpected_state',
        'this order is already being paid by card; wait for it to finish',
      );
    }
  }
  let replaced: { row: CheckoutSessionRow; old: PaymentIntentRow } | null = null;
  try {
    replaced = await db.transaction(async (tx) => {
      const locked = await lockSession(tx, session.id);
      if (locked?.status !== 'open' || locked.paymentIntentId !== linked.id) return null;
      if (locked.amount !== orderAmountOf(fresh)) return null;
      const row = await replaceSessionPayment(tx, locked.id, linked.id, fresh.id);
      if (!row) return null;
      const moved = await transitionIntentIn(tx, linked.id, {
        from: linked.status,
        status: applyEvent(linked.status, 'cancel', linked.rail),
        cancellationReason: 'requested_by_customer',
      });
      // The payer reported a broadcast meanwhile: the old payment is moving money.
      if (moved.kind !== 'updated') throw new PaymentMovedError();
      return { row, old: moved.row };
    });
  } catch (error) {
    if (!(error instanceof PaymentMovedError)) throw error;
  }
  if (!replaced) {
    await cancelOrphanIntent(fresh);
    throw new CheckoutError(
      409,
      'checkout_session_changed',
      'this checkout changed; reload and try again',
    );
  }
  announceIntentChange(replaced.old);
  kickWebhookOutbox();
  return replaced.row;
}

/** Rolls the replacement back: the payment it would have cancelled started moving money. */
class PaymentMovedError extends Error {
  constructor() {
    super('the linked payment moved');
    this.name = 'PaymentMovedError';
  }
}

/** Cancel a payment a confirm created and could not link. Best effort: its own expiry covers a failure. */
async function cancelOrphanIntent(intent: PaymentIntentRow): Promise<void> {
  try {
    await cancelSessionPayment(intent);
  } catch (error) {
    process.emitWarning(
      `checkout: could not cancel unlinked payment ${intent.publicId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// ---- Expire ----------------------------------------------------------------------

type CancelOutcome = 'canceled' | 'already' | 'in_flight' | 'settled' | 'unknown';

/** Cancel a session's payment — at the provider first, then the transition (`cardCancellation.ts`). */
async function cancelSessionPayment(intent: PaymentIntentRow): Promise<CancelOutcome> {
  if (intent.status === 'canceled') return 'already';
  let next: ReturnType<typeof applyEvent>;
  try {
    next = applyEvent(intent.status, 'cancel', intent.rail);
  } catch {
    return intent.status === 'succeeded' ? 'settled' : 'in_flight';
  }
  const cancellation = await cancelCardPaymentAtProvider(
    intent,
    `cancel:${intent.publicId}`,
    'abandoned',
  );
  if (cancellation.kind === 'settled') return 'settled';
  if (cancellation.kind === 'in_flight') return 'in_flight';
  if (cancellation.kind === 'unknown') return 'unknown';
  const moved = await transitionIntent(intent.id, {
    from: intent.status,
    status: next,
    cancellationReason: 'abandoned',
  });
  if (moved.kind !== 'updated') return 'in_flight';
  announceIntentChange(moved.row);
  return 'canceled';
}

/**
 * `POST /v1/checkout_sessions/:id/expire` — only an OPEN session. Its payment,
 * if the payer confirmed, is cancelled first (at the provider, then here), and
 * the session expires WITH it in that transition (`completion.ts`); a payment
 * already in flight cannot be called off, and says so.
 */
export async function expireSessionForMerchant(
  session: CheckoutSessionRow,
): Promise<CheckoutSessionRow> {
  if (session.status !== 'open') {
    throw invalid(
      'checkout_session_not_open',
      `only an open checkout session can be expired; this one is ${session.status}`,
    );
  }
  const db = getDb();
  if (session.paymentIntentId !== null) {
    const intent = await findIntentById(db, session.paymentIntentId);
    if (!intent) throw new Error(`session ${session.publicId} wraps an unreadable intent`);
    const outcome = await cancelSessionPayment(intent);
    if (outcome === 'settled' || outcome === 'in_flight') {
      throw invalid(
        'checkout_session_not_open',
        'the payer is already paying this session; it cannot be expired',
      );
    }
    if (outcome === 'unknown') {
      throw new CheckoutError(
        502,
        'payment_cancellation_failed',
        'the payment could not be canceled at the provider; try again',
      );
    }
  }
  if (session.setupIntentId !== null) {
    const setup = await findSetupIntentById(db, session.setupIntentId);
    if (setup && setup.status !== 'succeeded' && setup.status !== 'canceled') {
      await cancelSetupIntent(setup, 'abandoned');
    }
  }
  const expired = await db.transaction(async (tx) => {
    const row = await expireSessionRow(tx, session.id);
    if (row) {
      await recordEvent(tx, {
        merchantId: row.merchantId,
        type: 'checkout.session.expired',
        object: toCheckoutSessionDTO(row),
        previousAttributes: { status: 'open' },
        account: row.connectedAccountPublicId,
      });
    }
    return row;
  });
  kickWebhookOutbox();
  const current = expired ?? (await findSessionById(db, session.id));
  if (!current) throw new Error(`session ${session.publicId} vanished`);
  if (current.status === 'complete') {
    throw invalid(
      'checkout_session_not_open',
      'this checkout session completed before it could be expired',
    );
  }
  return current;
}

/** An open session expired NOW (its deadline passed) — the test helper's clock; `null` when not open. */
export async function expireSessionNow(
  session: CheckoutSessionRow,
): Promise<CheckoutSessionRow | null> {
  const row = await getDb().transaction(async (tx) => {
    const expired = await expireSessionRow(tx, session.id);
    if (expired) {
      await recordEvent(tx, {
        merchantId: expired.merchantId,
        type: 'checkout.session.expired',
        object: toCheckoutSessionDTO(expired),
        previousAttributes: { status: 'open' },
        account: expired.connectedAccountPublicId,
      });
    }
    return expired;
  });
  kickWebhookOutbox();
  return row;
}

/** The card provider's public key for a session's mode, so its fields can mount before the payment exists. */
/**
 * Public account context for a payer mounting deferred card fields. Once
 * minted, the intent's stored account always wins.
 */
export async function providerAccountForCheckout(
  session: CheckoutSessionRow,
  merchant: MerchantRow,
  lines: readonly CheckoutLineItemRow[],
  intent: PaymentIntentRow | null,
): Promise<string | null> {
  if (intent?.rail === 'card') return intent.chargeProviderAccountId ?? null;
  if (!session.cardOffered || session.mode === 'setup') return null;
  try {
    const sellerId = await cardSeller(merchant.id, session.connectedAccountId, lines);
    const account = sellerId
      ? await findAccountByPublicId(getDb(), merchant.id, sellerId)
      : merchant.firstParty
        ? null
        : await findMerchantAccount(getDb(), merchant.id);
    return account?.providerAccountId ?? null;
  } catch (error) {
    // Older checkout sessions can name several sellers. They can still be
    // rendered, but the card confirmation correctly refuses the mixed order.
    if (error instanceof CheckoutError) return null;
    throw error;
  }
}

export function publishableKeyFor(session: CheckoutSessionRow): string | null {
  if (session.rail !== 'card' || (!session.cardOffered && session.mode !== 'setup')) return null;
  return config.stripe[session.livemode ? 'live' : 'test']?.publishableKey ?? null;
}

export { setupClientSecretOf };

/** A setup session's SetupIntent as the payer needs it. */
async function setupClientSecretOf(session: CheckoutSessionRow) {
  if (session.setupIntentId === null) return null;
  const setup = await findSetupIntentById(getDb(), session.setupIntentId);
  return setup
    ? { id: setup.publicId, client_secret: setup.clientSecret, status: setup.status }
    : null;
}
