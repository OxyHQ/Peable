import { decideChargeRouting, providerRoutingFor } from './money/chargeRouting';
import { randomUUID } from 'node:crypto';
import type { NetworkType } from '@fairco.in/core';
import type {
  CurrencyCode,
  MerchantEnvironment,
  PaymentIntentCaptureMethod,
  PaymentIntentRail,
  PaymentIntentSetupFutureUsage,
  PaymentMethodType,
  FaircoinQuote,
  Shipping,
} from '@peable.to/shared-types';
import { isBaseUnitString } from '@peable.to/shared-types';
import { PAYMENT_INTENT_MAX_EXPIRES_IN_SECONDS } from '@peable.to/contracts/vocabulary';
import { getDb } from '../db/postgres';
import { findMerchantById } from '../db/merchants/merchantRepository';
import type { MerchantRow } from '../db/merchants/merchantRepository';

import {
  faircoinStatusOf,
  findAccountByPublicId,
  type ConnectedAccountRow,
} from '../db/accounts/connectedAccountRepository';
import {
  findIntentById,
  findIntentByIdempotencyKey,
  insertFaircoinOutputs,
  insertPaymentIntent,
  linkProviderObject,
  type InsertFaircoinOutputParams,
} from '../db/payments/paymentIntentRepository';
import type { PaymentIntentRow } from '../db/payments/paymentIntentRepository';
import type { Database } from '../db/postgres';
import { findLiveCustomerForMerchant, type CustomerRow } from '../db/customers/customerRepository';
import {
  findPaymentMethodForMerchant,
  type PaymentMethodRow,
} from '../db/customers/paymentMethodRepository';
import type { PaymentProvider, ProviderClientAction } from './providers/provider';
import { ensureProviderCustomer } from './customers/providerCustomer';
import { applyProviderPaymentResult } from './intentReconciliation';
import { gateBeforeAuthorization } from './radar/gates';
import { recordIntentCreated } from './intentTransition';
import { selectCardProvider, selectStoredProvider } from './providers/environmentGuard';
import { faircoinRecipientOf, planFaircoinAddress } from './faircoin/recipient';
import { type PlannedAddress, reservePlannedAddresses } from './faircoin/addressPool';
import { newId, clientSecretFor } from '../lib/ids';

const DEFAULT_EXPIRY_SECONDS = 15 * 60;
const MS_PER_SECOND = 1000;

/** Rolls a create back: a concurrent create with the same idempotency key inserted first. */
class IdempotencyRaceLost extends Error {
  constructor() {
    super('a concurrent create won the idempotency key');
    this.name = 'IdempotencyRaceLost';
  }
}

import {
  type CardPaymentMethods,
  ensureProviderConfiguration,
  PaymentMethodsParameterError,
  resolveCardPaymentMethods,
} from './paymentMethods/configuration';
import { findConfigurationById } from '../db/paymentMethods/paymentMethodConfigurationRepository';
import { isPaymentMethodConfiguringProvider, isTerminalProvider } from './providers/provider';
import type { CardRailPaymentMethodType } from '@peable.to/shared-types';

/**
 * Thrown when a caller's `network` doesn't match the merchant's configured
 * network — the data-integrity firewall (F2.0 task 1a) that keeps a
 * `PaymentIntent.network` label truthful about the network its watch-only
 * `address` actually encodes. Routes translate this into a 400.
 */
export class NetworkMismatchError extends Error {
  constructor(
    requested: NetworkType,
    configured: NetworkType,
    whose: 'merchant' | 'connected account' = 'merchant',
  ) {
    super(
      `network '${requested}' does not match the ${whose}'s configured network '${configured}'`,
    );
    this.name = 'NetworkMismatchError';
  }
}

/**
 * Thrown when the rail and the rest of the request do not describe one payment
 * — a FairCoin intent with no network, a card intent claiming one, or either
 * rail with a currency it cannot settle in.
 *
 * A separate error from `NetworkMismatchError` because it is a DIFFERENT
 * mistake: that one is a caller naming the wrong chain, this one is a caller
 * naming a combination that is not a payment at all. Routes translate both into
 * a 400, and the message is what tells the integrator which they made.
 */
export class RailMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RailMismatchError';
  }
}

/**
 * The FairCoin rail settles in FAIR and nothing else.
 *
 * A FAIR-denominated card charge and a EUR-denominated chain payment are both
 * expressible in the type system and neither is a thing this gateway can do:
 * the second would need an FX conversion at settlement time that nothing here
 * performs. `payment_intents_rail_currency_agrees_check` says the same in the
 * database. Widening it later is a migration with a decision behind it.
 */
function assertRailCurrency(rail: PaymentIntentRail, currency: CurrencyCode): void {
  if (rail === 'faircoin' && currency !== 'FAIR') {
    throw new RailMismatchError(`the faircoin rail settles in FAIR, not '${currency}'`);
  }
  if (rail === 'card' && currency === 'FAIR') {
    throw new RailMismatchError('the card rail cannot settle in FAIR; name a fiat currency');
  }
}

/**
 * The `connectedAccount` named no seller of THIS merchant. A 404, worded like
 * one for an account that does not exist at all, so a `ca_…` belonging to
 * another platform is never confirmed.
 */
export class ConnectedAccountNotFoundError extends Error {
  constructor() {
    super('connected account not found');
    this.name = 'ConnectedAccountNotFoundError';
  }
}

/**
 * The seller cannot be paid in FairCoin yet — no FairCoin half, or one whose
 * key the seller has not registered (ADR 0012 D5). A 409 with code
 * `account_not_ready`: the request is right and the account is not, and the
 * platform fixes it by onboarding the seller, not by editing the request.
 */
export class AccountNotReadyError extends Error {
  readonly code = 'account_not_ready';
  constructor(message: string) {
    super(message);
    this.name = 'AccountNotReadyError';
  }
}

/**
 * Find the seller a request names, scoped to the merchant, and refuse one that
 * cannot take a FairCoin payment. Exported for the routes that resolve a seller
 * BEFORE minting (the checkout session needs the same answer).
 *
 * @throws {ConnectedAccountNotFoundError}
 * @throws {AccountNotReadyError}
 */
export async function resolveConnectedAccountForPayment(
  merchant: MerchantRow,
  publicId: string,
): Promise<ConnectedAccountRow> {
  const account = await findAccountByPublicId(getDb(), merchant.id, publicId);
  if (!account) throw new ConnectedAccountNotFoundError();
  const status = faircoinStatusOf(account);
  if (status === null) {
    throw new AccountNotReadyError('this seller has no FairCoin account');
  }
  if (status === 'pending') {
    throw new AccountNotReadyError(
      'this seller has not registered their FairCoin key yet; send them an onboarding link',
    );
  }
  return account;
}

/** One output of a split FairCoin payment, before its address is reserved. */
export interface FaircoinSplitEntry {
  readonly connectedAccount: string | null;
  /** Base units, positive. */
  readonly amount: string;
}

export interface CreateIntentInput {
  paymentLinkId?: string;
  merchant: MerchantRow;
  /** The seller's public account. Pay its wallet or charge its card account. */
  connectedAccount?: string;
  amount: string;
  /** Defaults to `faircoin` — the rail this gateway shipped with (ADR 0001 D1). */
  rail?: PaymentIntentRail;
  /** Required on the faircoin rail; must be absent on the card rail. */
  network?: NetworkType;
  /** Defaults to `FAIR` on the faircoin rail; required on the card rail. */
  currency?: CurrencyCode;
  metadata?: Record<string, string>;
  expiresInSeconds?: number;
  /**
   * A caller-supplied `Idempotency-Key` enables the fast-path replay lookup
   * and race-path recovery below. Payment links and checkout sessions mint
   * without one (they manage reuse at their own layer) — a synthetic key is
   * generated for them so the required schema field is always satisfied,
   * but no replay lookup is ever done against a key nobody can present again.
   */
  idempotencyKey?: string;
  /** `['faircoin']` on the chain; on the card rail, exactly the methods to offer. */
  paymentMethodTypes?: readonly PaymentMethodType[];
  /** Card only: the `pmc_…` whose methods to offer (default: the merchant's default). */
  paymentMethodConfiguration?: string;
  /** `cus_…` (ADR 0016). */
  customer?: string;
  /** `pm_…`, card only — a saved method of `customer`. */
  paymentMethod?: string;
  /** Card only: confirm in the same call (needs `paymentMethod`). */
  confirm?: boolean;
  /** Card only, with `confirm`: the customer is not present (needs `customer`). */
  offSession?: boolean;
  setupFutureUsage?: PaymentIntentSetupFutureUsage;
  captureMethod?: PaymentIntentCaptureMethod;
  receiptEmail?: string;
  description?: string;
  statementDescriptorSuffix?: string;
  shipping?: Shipping;
  /**
   * The fiat order this FairCoin payment pays, as quoted (ADR 0021 D4) — set
   * only by the order surfaces (checkout, invoices), never by an API caller.
   * `amount` must be its FAIR amount; the payment expires with the quote.
   */
  faircoinQuote?: FaircoinQuote;
  /**
   * FairCoin only, set only by the order surfaces (a Checkout Session whose
   * lines name their sellers, ADR 0021 D6): the outputs of the ONE transaction,
   * in order — each seller's (`connectedAccount`, its PUBLIC `ca_…`) or the
   * merchant owner's (`null`) share, summing to `amount`. Exclusive with
   * `connectedAccount`. One entry is exactly a `connectedAccount` payment.
   */
  faircoinSplit?: readonly FaircoinSplitEntry[];
  returnUrl?: string;
  /**
   * Card only — a platform acting for one of its connected accounts
   * (ADR 0015 §2): the fee it sets on the direct charge for
   * `connectedAccount` (§3). Absent, Peable's default fee.
   */
  applicationFeeAmount?: string;
  /** The field that carried `applicationFeeAmount`, named in its refusal. */
  applicationFeeParam?: string;
  /** Legacy destination-charge parameters: refused, by PUBLIC ids. */
  transferData?: { destination: string; amount?: string };
  onBehalfOf?: string;
}

/**
 * A parameter this rail or this request cannot take — a 400 naming it.
 *
 * Its own error because the answer is about ONE field, and `param` is what tells
 * the integrator which: `payment_method` on a FairCoin payment, `customer` that
 * does not exist, `off_session` without `confirm`.
 */
export class IntentParameterError extends Error {
  constructor(
    message: string,
    readonly param: string,
    readonly code: 'parameter_invalid' | 'resource_missing' = 'parameter_invalid',
  ) {
    super(message);
    this.name = 'IntentParameterError';
  }
}

/** The fields a FairCoin payment refuses, and why: signing stays on the payer's device. */
const CARD_ONLY_PARAMS = [
  ['paymentMethod', 'payment_method'],
  ['confirm', 'confirm'],
  ['offSession', 'off_session'],
  ['setupFutureUsage', 'setup_future_usage'],
  ['statementDescriptorSuffix', 'statement_descriptor_suffix'],
  ['returnUrl', 'return_url'],
] as const;

/**
 * Check the payment-method side of a create, and resolve the customer and
 * method it names — before anything is reserved or written.
 *
 * @throws {IntentParameterError}
 */
export async function resolvePaymentParties(
  merchant: MerchantRow,
  rail: PaymentIntentRail,
  input: Pick<
    CreateIntentInput,
    | 'customer'
    | 'paymentMethod'
    | 'confirm'
    | 'offSession'
    | 'setupFutureUsage'
    | 'captureMethod'
    | 'statementDescriptorSuffix'
    | 'returnUrl'
    | 'paymentMethodTypes'
  >,
): Promise<{ customer: CustomerRow | null; paymentMethod: PaymentMethodRow | null }> {
  if (rail === 'faircoin' && input.paymentMethodTypes !== undefined) {
    const types = [...new Set(input.paymentMethodTypes)];
    if (types.length !== 1 || types[0] !== 'faircoin') {
      throw new IntentParameterError(
        "the faircoin rail takes payment_method_types ['faircoin']",
        'payment_method_types',
      );
    }
  }
  if (rail === 'card' && input.paymentMethodTypes?.includes('faircoin')) {
    throw new IntentParameterError(
      'faircoin is the chain rail: a card payment cannot offer it',
      'payment_method_types',
    );
  }
  if (rail === 'faircoin') {
    for (const [field, param] of CARD_ONLY_PARAMS) {
      const value = input[field];
      if (value !== undefined && value !== false) {
        throw new IntentParameterError(
          `${param} is card only: a FairCoin payment is confirmed by the payer's own wallet broadcasting a transaction`,
          param,
        );
      }
    }
    if (input.captureMethod === 'manual') {
      throw new IntentParameterError(
        'capture_method manual is card only: a FairCoin payment cannot be held and captured',
        'capture_method',
      );
    }
  }
  if (input.offSession === true && input.confirm !== true) {
    throw new IntentParameterError('off_session needs confirm: true', 'off_session');
  }
  if (input.confirm === true && input.paymentMethod === undefined) {
    throw new IntentParameterError('confirm needs a payment_method', 'payment_method');
  }

  const db = getDb();
  const customer =
    input.customer === undefined
      ? null
      : await findLiveCustomerForMerchant(db, input.customer, merchant.id);
  if (input.customer !== undefined && customer === null) {
    throw new IntentParameterError(
      `no such customer: '${input.customer}'`,
      'customer',
      'resource_missing',
    );
  }
  if ((input.offSession === true || input.setupFutureUsage !== undefined) && customer === null) {
    throw new IntentParameterError(
      `${input.offSession === true ? 'off_session' : 'setup_future_usage'} needs a customer to save the card to`,
      'customer',
    );
  }

  const paymentMethod =
    input.paymentMethod === undefined
      ? null
      : await findPaymentMethodForMerchant(db, input.paymentMethod, merchant.id);
  if (input.paymentMethod !== undefined) {
    if (paymentMethod === null) {
      throw new IntentParameterError(
        `no such payment method: '${input.paymentMethod}'`,
        'payment_method',
        'resource_missing',
      );
    }
    assertUsablePaymentMethod(paymentMethod, customer);
  }
  return { customer, paymentMethod };
}

/**
 * A saved method is usable only while attached, and only for the customer it is
 * attached to — the provider charges it through that customer.
 *
 * @throws {IntentParameterError}
 */
export function assertUsablePaymentMethod(
  paymentMethod: PaymentMethodRow,
  customer: { readonly id: string } | null,
): void {
  if (paymentMethod.customerId === null) {
    throw new IntentParameterError(
      'this payment method is detached and can no longer be used',
      'payment_method',
    );
  }
  if (customer === null || customer.id !== paymentMethod.customerId) {
    throw new IntentParameterError(
      'this payment method belongs to a customer; pass that customer',
      'customer',
    );
  }
}

export interface CreateIntentResult {
  intent: PaymentIntentRow;
  reused: boolean;
  /**
   * What the PAYER's client has to do next, on a rail that needs it.
   *
   * `undefined` on the FairCoin rail, where the next step is "send coins to
   * `address`" and the intent already says so. On the card rail this carries
   * the provider's own client secret, which Stripe.js needs to confirm the
   * payment in the browser.
   *
   * Deliberately NOT a column and NOT on the DTO. It is a fact about this
   * response, not about the payment: re-reading an intent tomorrow must not
   * hand out a confirmation credential, and a merchant listing their intents
   * must not receive one per row.
   */
  clientAction?: ProviderClientAction;
}

/**
 * The card rail is configured off, or half-configured, on this deployment.
 *
 * Separate from `RailMismatchError` because it is not the caller's fault and
 * they cannot fix it by sending different fields — it is a 503, not a 400. A
 * merchant seeing "the card rail requires an explicit currency" for a
 * deployment that simply has no Stripe key would spend the afternoon editing
 * their request.
 */
export class RailUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RailUnavailableError';
  }
}

/**
 * Mint (or, for a replayed `Idempotency-Key`, return the existing) intent.
 * The single code path every intent-creating route — `POST /v1/payment_intents`,
 * payment links, checkout sessions — must go through, so the idempotency and
 * derivation logic can never fork between them.
 */
/** What a caller asked for, once the rail's defaults and rules have been applied. */
export interface ResolvedRail {
  readonly rail: PaymentIntentRail;
  readonly currency: CurrencyCode;
  /** The merchant's network on the faircoin rail; `null` on the card rail. */
  readonly network: NetworkType | null;
}

/**
 * Turn a caller's partial rail description into a coherent one, or refuse it.
 *
 * ONE owner, THREE callers: `createIntent` below, and the payment-link and
 * checkout-session routes, which have to apply the identical defaults to the
 * values they persist. A link that stored a rail its minted intents would then
 * be refused for is a price a payer can see and can never pay — and the two
 * rows are in different tables, so no constraint can catch the disagreement.
 *
 * @throws {RailMismatchError} when the combination is not a payment.
 * @throws {NetworkMismatchError} when a faircoin caller named the wrong chain.
 */
export function resolveRail(
  merchant: MerchantRow,
  input: { rail?: PaymentIntentRail; currency?: CurrencyCode; network?: NetworkType },
  /**
   * The seller an on-behalf payment pays (ADR 0012 D5), already resolved and
   * ready. Its network — not the merchant's — is the one the address encodes,
   * so it is the one the request must name. The merchant needs no FairCoin
   * account of its own for this.
   */
  account?: ConnectedAccountRow,
): ResolvedRail {
  const rail = input.rail ?? 'faircoin';
  if (account !== undefined) {
    // On-behalf CARD charges are ADR 0009's open merchant-of-record decision.
    // Refused by name rather than by the CHECK one layer down, which would
    // answer a 500.
    if (rail !== 'faircoin') {
      throw new RailMismatchError('a connectedAccount payment is FairCoin only');
    }
    const currency = input.currency ?? 'FAIR';
    assertRailCurrency(rail, currency);
    if (input.network === undefined) {
      throw new RailMismatchError('the faircoin rail requires a network');
    }
    if (account.network === null) {
      throw new AccountNotReadyError('this seller has no FairCoin account');
    }
    if (input.network !== account.network) {
      throw new NetworkMismatchError(input.network, account.network, 'connected account');
    }
    return { rail, currency, network: input.network };
  }
  const currency = input.currency ?? (rail === 'faircoin' ? 'FAIR' : undefined);

  if (currency === undefined) {
    throw new RailMismatchError('the card rail requires an explicit currency');
  }
  assertRailCurrency(rail, currency);

  if (rail === 'faircoin') {
    // The network firewall, unchanged. A `network` label that disagrees with the
    // network the `address` actually encodes sends a payer's funds to an address
    // nobody is watching.
    if (input.network === undefined) {
      throw new RailMismatchError('the faircoin rail requires a network');
    }
    if (input.network !== merchant.network) {
      throw new NetworkMismatchError(input.network, merchant.network);
    }
    return { rail, currency, network: input.network };
  }

  if (input.network !== undefined) {
    // Not pedantry: a card intent carrying a network makes the composite
    // reference to `merchants (id, network)` BIND, tying a card charge to a
    // chain — and `payment_intents_card_has_no_chain_fields_check` refuses it
    // one layer down anyway, as a 500 instead of this 400.
    throw new RailMismatchError('the card rail has no network');
  }
  return { rail, currency, network: null };
}

/**
 * A card payment's methods as the provider takes them, read from the ROW — so
 * the resume path (`clientActionFor`) offers exactly what the create decided:
 * the configuration's provider binding (pushed first if behind), or the named
 * types. A saved card names its own type in the adapter.
 */
async function offeredMethodsFor(
  intent: PaymentIntentRow,
  provider: PaymentProvider,
  savedPaymentMethodObjectId: string | undefined,
): Promise<{
  paymentMethodTypes?: CardRailPaymentMethodType[];
  paymentMethodConfigurationObjectId?: string;
}> {
  if (savedPaymentMethodObjectId !== undefined || intent.rail !== 'card') return {};
  // A provider with no configuration object is handed the methods the
  // configuration resolved to, which the row already holds.
  if (
    intent.paymentMethodConfigurationId !== null &&
    isPaymentMethodConfiguringProvider(provider)
  ) {
    const configuration = await findConfigurationById(getDb(), intent.paymentMethodConfigurationId);
    if (configuration !== null) {
      return {
        paymentMethodConfigurationObjectId: await ensureProviderConfiguration(
          configuration,
          provider,
        ),
      };
    }
  }
  return intent.paymentMethodTypes !== null
    ? { paymentMethodTypes: intent.paymentMethodTypes }
    : {};
}

/** `resolveCardPaymentMethods`, its refusal spoken as the intent's own parameter error. */
async function resolveCardMethodsOrRefuse(
  merchant: MerchantRow,
  currency: CurrencyCode,
  input: Pick<CreateIntentInput, 'paymentMethodTypes' | 'paymentMethodConfiguration'>,
  savedPaymentMethod: boolean,
): Promise<CardPaymentMethods> {
  try {
    return await resolveCardPaymentMethods(merchant, currency, {
      paymentMethodTypes: input.paymentMethodTypes,
      paymentMethodConfiguration: input.paymentMethodConfiguration,
      savedPaymentMethod,
    });
  } catch (error) {
    if (error instanceof PaymentMethodsParameterError) {
      throw new IntentParameterError(error.message, error.param, error.code);
    }
    throw error;
  }
}

/**
 * First-party allowlist: only these two keys may flow from the gateway's
 * payment intent metadata into a Stripe PaymentIntent for a verified
 * first-party merchant.  All other merchant metadata stays dropped.
 */
const FIRST_PARTY_METADATA_KEYS = ['oxy_product_id', 'oxy_offer_id'] as const;

/**
 * Forward only the first-party allowlist keys from `intent.metadata` when the
 * merchant is a verified first-party merchant.  Empty or missing values are
 * omitted.  Non-first-party merchants get an empty object.
 *
 * The helper is exported so tests can cover it in isolation.
 */
export function filterFirstPartyMetadata(
  intentMetadata: Record<string, string> | undefined,
  merchantFirstParty: boolean,
): Record<string, string> {
  if (!merchantFirstParty) return {};
  const out: Record<string, string> = {};
  for (const key of FIRST_PARTY_METADATA_KEYS) {
    const value = intentMetadata?.[key];
    if (value !== undefined && value !== '') out[key] = value;
  }
  return out;
}

/**
 * Create the payment at the provider and link it to the row we already wrote.
 *
 * The idempotency key is derived from the intent's PUBLIC id and nothing else,
 * which is what makes recovery safe: a retry after a timeout, a crash, or a
 * redeployment presents the same key and Stripe returns the object it already
 * made instead of charging the payer twice. A random key here would turn every
 * lost response into a second charge.
 */
async function attachProviderPayment(
  db: Database,
  intent: PaymentIntentRow,
  provider: PaymentProvider,
  extras: {
    readonly customerObjectId?: string;
    readonly paymentMethodObjectId?: string;
    readonly confirm?: boolean;
    readonly offSession?: boolean;
    readonly returnUrl?: string;
  } = {},
): Promise<ProviderClientAction | undefined> {
  const offered = await offeredMethodsFor(intent, provider, extras.paymentMethodObjectId);
  // The merchant's own metadata is deliberately NOT forwarded: it is the
  // merchant's, it can contain anything, and a provider's metadata is
  // readable by everyone with dashboard access.  The adapter adds the one
  // correlation key that has to survive — `peable_intent_id`.  The same goes
  // for `description`, `receipt_email` and `shipping`: Orbit's, not the
  // provider's (a provider receipt would be the provider's brand).
  //
  // Exception: verified first-party merchants (ADR 0049) may carry two
  // internal-use tags through to the provider — `oxy_product_id` and
  // `oxy_offer_id` — so Finn's revenue tracker can attribute Stripe charges
  // to the correct Oxy product and offer.  A non-first-party merchant
  // (third-party Connect) still receives an empty object.
  const merchant = await findMerchantById(db, intent.merchantId);
  const metadata = filterFirstPartyMetadata(intent.metadata, merchant?.firstParty ?? false);
  const result = await provider.createPayment({
    intentId: intent.publicId,
    amount: { amount: intent.amount, currency: intent.currency },
    idempotencyKey: `pay:${intent.publicId}`,
    metadata,
    captureMethod: intent.captureMethod,
    ...(intent.setupFutureUsage !== null ? { setupFutureUsage: intent.setupFutureUsage } : {}),
    ...(intent.statementDescriptorSuffix !== null
      ? { statementDescriptorSuffix: intent.statementDescriptorSuffix }
      : {}),
    ...offered,
    // The row supplies the recorded fee and any historical destination details
    // when an interrupted create is resumed.
    ...(await providerRoutingFor(intent)),
    ...extras,
  });

  await linkProviderObject(db, intent.id, provider.id, result.providerObjectId);
  if (extras.confirm === true) {
    // Confirmed in the same call: the provider's answer is a transition, and it
    // goes through the one path every provider answer takes.
    await applyProviderPaymentResult(
      { ...intent, providerObjectId: result.providerObjectId },
      result,
    );
  }
  return result.clientAction;
}

/**
 * The client action for an intent we are RETURNING rather than creating — the
 * idempotent replay paths.
 *
 * Read from the provider rather than remembered, because a client secret is a
 * confirmation credential and storing one would put it in every backup and
 * every support query.
 *
 * ## It RESUMES an interrupted create, and that is the point
 *
 * This used to answer `undefined` for an intent with a provider and no object,
 * with a comment calling that honest. It was honest and it was a dead end: the
 * two-step create writes the row FIRST precisely so a crash between the two
 * leaves something recovery can finish, and nothing finished it. The retry
 * found the row, got no client action, and the payer was handed a payment they
 * could not pay — permanently, because every subsequent retry took the same
 * branch. The comment said the caller "reports honestly instead of pretending
 * the payer can proceed"; what the caller actually reported was a 200 with no
 * way forward.
 *
 * Resuming is safe for exactly the reason the row is written first: the
 * provider idempotency key is derived from the intent's own public id, so the
 * call either creates the payment or returns the one it already made. It is
 * never a second charge.
 *
 * `undefined` still means what it always meant for the rails that have no
 * client action at all — FairCoin, and a deployment whose card rail is off.
 */
async function clientActionFor(
  intent: PaymentIntentRow,
): Promise<ProviderClientAction | undefined> {
  if (!intent.provider) return undefined;
  // The stored payment's own mode, never the caller's: the key that created the
  // object is the only one that can read it.
  const provider = selectStoredProvider(
    intent.provider,
    intent.livemode,
    intent.chargeProviderAccountId,
  );
  if (!provider) return undefined;

  if (!intent.providerObjectId) {
    if (!intent.platformOwnSale && !intent.chargeAccountId) return undefined;
    return attachProviderPayment(getDb(), intent, provider);
  }

  const result = await provider.getStatus(intent.providerObjectId);
  return result.clientAction;
}

/**
 * Why a replayed key does not describe the same operation — or `null` when it
 * does.
 *
 * An `Idempotency-Key` addresses ONE operation. A second request presenting it
 * with a different amount, currency or rail is a different operation, and
 * answering 200 with the stored intent tells the caller their new payment was
 * created when nothing happened — the caller then waits for money that will
 * never arrive, against an intent for an amount they did not ask for.
 *
 * `metadata` and `expiresInSeconds` are deliberately NOT compared: neither
 * moves money, and a merchant whose retry carries a slightly different note
 * should get their payment rather than a conflict.
 */
function replayConflict(
  existing: PaymentIntentRow,
  requested: {
    amount: string;
    rail: PaymentIntentRail;
    currency: CurrencyCode;
    /** The seller's INTERNAL id, or `null` for a payment to the merchant. */
    connectedAccountId: string | null;
    /** The account that owns a new direct charge. */
    chargeAccountId: string | null;
    /** The fee of a direct charge; `null` when none. */
    applicationFeeAmount: string | null;
  },
): string | null {
  if ((existing.chargeAccountId ?? null) !== requested.chargeAccountId) {
    return 'this Idempotency-Key already names a payment on a different charge account';
  }
  if (
    requested.chargeAccountId !== null &&
    (existing.applicationFeeAmount ?? null) !== requested.applicationFeeAmount
  ) {
    return 'this Idempotency-Key already names a payment with a different application fee';
  }
  // WHO is paid is part of the operation (ADR 0012 D5). Answering a replay that
  // names another seller with the stored intent would hand the platform an
  // address on the wrong seller's key.
  if ((existing.connectedAccountId ?? null) !== requested.connectedAccountId) {
    return existing.connectedAccountPublicId
      ? `this Idempotency-Key already names a payment on behalf of ${existing.connectedAccountPublicId}`
      : 'this Idempotency-Key already names a payment to the merchant itself';
  }
  if (existing.amount !== requested.amount) {
    return `this Idempotency-Key already names a payment of ${existing.amount}`;
  }
  if (existing.currency !== requested.currency) {
    return `this Idempotency-Key already names a payment in ${existing.currency}`;
  }
  if (existing.rail !== requested.rail) {
    return `this Idempotency-Key already names a payment on the ${existing.rail} rail`;
  }
  return null;
}

/**
 * A replayed `Idempotency-Key` presented with different content.
 *
 * Its own error type so routes can answer 409 — the key IS in use, which is
 * neither a bad request nor a success.
 */
export class IdempotencyConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdempotencyConflictError';
  }
}

/**
 * Refuse a rail this deployment cannot serve, before anything is STORED.
 *
 * `createIntent` makes this check itself, so a mint is covered. This export is
 * for the surfaces that persist a rail WITHOUT minting — a payment link is the
 * one that matters: it is a URL a merchant sends to customers, and one created
 * for a rail with no provider is a price a payer can see and can never pay,
 * discovered by them rather than by the merchant.
 *
 * @throws {RailUnavailableError}
 */
export function assertRailAvailable(
  rail: PaymentIntentRail,
  environment: MerchantEnvironment,
): void {
  if (rail === 'card' && !selectCardProvider(environment)) {
    throw new RailUnavailableError(cardRailUnavailable(environment));
  }
}

/** The 503's text: which mode is off, since the other one may well be on. */
function cardRailUnavailable(environment: MerchantEnvironment): string {
  return `the card rail is not configured for ${environment === 'production' ? 'live' : 'test'} mode on this deployment`;
}

/**
 * A split's sellers, resolved and ready, in order. `[]` when the payment is not
 * split. A one-entry split is a `connectedAccount` payment (or the merchant's
 * own); several entries must sum to `amount`, with no account named twice.
 */
async function resolveFaircoinSplit(
  merchant: MerchantRow,
  input: CreateIntentInput,
): Promise<readonly { account: ConnectedAccountRow | null; amount: string }[]> {
  const split = input.faircoinSplit;
  if (split === undefined || split.length === 0) return [];
  if (input.connectedAccount !== undefined) {
    throw new Error('a split payment names its sellers per output, not as connectedAccount');
  }
  if ((input.rail ?? 'faircoin') !== 'faircoin') {
    throw new RailMismatchError('a split payment is FairCoin only');
  }
  let sum = 0n;
  const seen = new Set<string | null>();
  const resolved: { account: ConnectedAccountRow | null; amount: string }[] = [];
  for (const entry of split) {
    if (!isBaseUnitString(entry.amount) || BigInt(entry.amount) <= 0n) {
      throw new Error(`a split output must be a positive base-unit amount, not '${entry.amount}'`);
    }
    if (seen.has(entry.connectedAccount)) {
      throw new Error('a split payment names each recipient once');
    }
    seen.add(entry.connectedAccount);
    sum += BigInt(entry.amount);
    resolved.push({
      account:
        entry.connectedAccount === null
          ? null
          : await resolveConnectedAccountForPayment(merchant, entry.connectedAccount),
      amount: entry.amount,
    });
  }
  if (sum !== BigInt(input.amount)) {
    throw new Error(`a split payment's outputs sum to ${sum}, not its amount ${input.amount}`);
  }
  return resolved;
}

export async function createIntent(input: CreateIntentInput): Promise<CreateIntentResult> {
  const { merchant, amount, metadata, expiresInSeconds, idempotencyKey } = input;
  // The sellers first: an unknown or unready one is refused before anything —
  // a reservation, a row, a provider call — happens.
  const split = await resolveFaircoinSplit(merchant, input);
  const account =
    split.length === 1
      ? (split[0]?.account ?? undefined)
      : input.rail !== 'card' && input.connectedAccount !== undefined
        ? await resolveConnectedAccountForPayment(merchant, input.connectedAccount)
        : undefined;
  const { rail, currency, network } = resolveRail(merchant, input, account);
  if (input.faircoinQuote !== undefined && rail !== 'faircoin') {
    throw new Error('a FairCoin quote prices a FairCoin payment only');
  }
  const connectedAccountId = account?.id ?? null;
  const { customer, paymentMethod } = await resolvePaymentParties(merchant, rail, input);
  // A card collected by a Terminal reader (ADR 0024) is confirmed by the
  // reader and nothing else: no saved card, no confirm here, nothing saved.
  const cardPresent =
    rail === 'card' && input.paymentMethodTypes?.includes('card_present') === true;
  if (cardPresent) {
    for (const [field, param] of [
      ['setupFutureUsage', 'setup_future_usage'],
      ['offSession', 'off_session'],
      ['returnUrl', 'return_url'],
    ] as const) {
      const value = input[field];
      if (value !== undefined && value !== false) {
        throw new IntentParameterError(
          `${param} does not apply to a card_present payment: a reader collects it (POST /v1/terminal/readers/:id/process_payment_intent)`,
          param,
        );
      }
    }
  }
  // A FairCoin payment is payable — and its unpaid address counts against the
  // recipient's daily bound (ADR 0021 D9) — for at most a day: the contract
  // caps `expires_in_seconds`, and so does every internal caller.
  if (
    rail === 'faircoin' &&
    expiresInSeconds !== undefined &&
    expiresInSeconds > PAYMENT_INTENT_MAX_EXPIRES_IN_SECONDS
  ) {
    throw new IntentParameterError(
      `expires_in_seconds is at most ${PAYMENT_INTENT_MAX_EXPIRES_IN_SECONDS} (24 hours) for a FairCoin payment`,
      'expires_in_seconds',
    );
  }

  const platformCardProvider =
    rail === 'card' ? selectCardProvider(merchant.environment) : undefined;
  if (rail === 'card' && !platformCardProvider) {
    throw new RailUnavailableError(cardRailUnavailable(merchant.environment));
  }

  // The charge owner is decided once and stored on the payment.
  if (rail !== 'card') {
    for (const [field, param] of [
      ['applicationFeeAmount', 'application_fee_amount'],
      ['transferData', 'transfer_data'],
      ['onBehalfOf', 'on_behalf_of'],
    ] as const) {
      if (input[field] !== undefined) {
        throw new IntentParameterError(
          `${param} is card only: a FairCoin payment goes straight to the payee's own key`,
          param,
        );
      }
    }
  }
  const routing =
    rail === 'card'
      ? await decideChargeRouting(merchant, {
          amount,
          ...(input.connectedAccount !== undefined
            ? { connectedAccount: input.connectedAccount }
            : {}),
          ...(input.applicationFeeAmount !== undefined
            ? {
                applicationFeeAmount: input.applicationFeeAmount,
                ...(input.applicationFeeParam !== undefined
                  ? { applicationFeeParam: input.applicationFeeParam }
                  : {}),
              }
            : {}),
          ...(input.transferData !== undefined ? { transferData: input.transferData } : {}),
          ...(input.onBehalfOf !== undefined ? { onBehalfOf: input.onBehalfOf } : {}),
        })
      : null;

  if (routing) {
    for (const [param, used] of [
      ['payment_method', paymentMethod !== null],
      ['setup_future_usage', input.setupFutureUsage !== undefined],
      ['off_session', input.offSession === true],
      ['payment_method_configuration', input.paymentMethodConfiguration !== undefined],
      ['payment_method_types', cardPresent],
      ['capture_method', input.captureMethod === 'manual'],
    ] as const) {
      if (used)
        throw new IntentParameterError(`${param} is unavailable for direct card charges`, param);
    }
  }

  // Merchant-level payment method configurations belong to the platform's
  // Stripe account. A direct charge uses the connected account's configuration.
  const methods =
    rail === 'card' && (!routing || input.paymentMethodTypes !== undefined)
      ? await resolveCardMethodsOrRefuse(merchant, currency, input, paymentMethod !== null)
      : null;

  // Which provider will move this money, SELECTED by the credential's
  // environment (ADR 0017: production ⟺ live) and decided ONCE. Resolved
  // before the idempotency lookup and before the insert: the replay path calls
  // the provider too, and `payment_intents_card_requires_provider_check`
  // refuses a card intent without one — a mode that is off must fail here,
  // where nothing has been written, rather than after a row exists that no
  // adapter can ever act on.
  const cardProvider = routing
    ? selectStoredProvider(
        routing.account.provider,
        routing.account.livemode,
        routing.account.providerAccountId,
      )
    : platformCardProvider;
  if (rail === 'card' && !cardProvider) {
    throw new RailUnavailableError(cardRailUnavailable(merchant.environment));
  }
  if (cardPresent && cardProvider && !isTerminalProvider(cardProvider)) {
    throw new RailUnavailableError('card readers are not available on this deployment');
  }

  const db = getDb();

  // Idempotency (fast path): a prior intent for this key wins as-is. Only
  // meaningful when the caller supplied a key.
  if (idempotencyKey) {
    const existing = await findIntentByIdempotencyKey(db, merchant.id, idempotencyKey);
    if (existing) {
      const conflict = replayConflict(existing, {
        amount,
        rail,
        currency,
        connectedAccountId,
        chargeAccountId: routing?.account.id ?? null,
        applicationFeeAmount: routing?.applicationFeeAmount ?? null,
      });
      if (conflict) throw new IdempotencyConflictError(conflict);
      return { intent: existing, reused: true, clientAction: await clientActionFor(existing) };
    }
  }

  // A card payment reserves NO address. A FairCoin one reserves the next
  // address of the RECIPIENT's Peable wallet (ADR 0021 D5): the merchant
  // owner's, or — on behalf of a seller — the seller's own, on that account's
  // one cursor, derived from its public identity key (ADR 0002). The coins go
  // straight to their wallet.
  //
  // A split payment (ADR 0021 D6) reserves ONE address per output, each on its
  // own recipient's cursor — every seller's address is in the seller's own tree.
  //
  // Each output's address is PLANNED here — the gates, the recipient's key —
  // and RESERVED inside the intent's transaction below (a fresh index, never a
  // reused address, ADR 0021 D9), so a payment that is never written holds no
  // address and the recipient's unpaid bound is one decision with the row.
  const planned: { plan: PlannedAddress; connectedAccountId: string | null; amount: string }[] = [];
  if (rail === 'faircoin' && network !== null) {
    if (split.length > 1) {
      for (const entry of split) {
        const accountNetwork = entry.account?.network;
        if (entry.account && accountNetwork !== network) {
          if (!accountNetwork)
            throw new AccountNotReadyError('this seller has no FairCoin account');
          throw new NetworkMismatchError(network, accountNetwork, 'connected account');
        }
      }
    }
    const entries = split.length > 1 ? split : [{ account: account ?? null, amount }];
    for (const entry of entries) {
      planned.push({
        plan: await planFaircoinAddress(faircoinRecipientOf(merchant, entry.account), network),
        connectedAccountId: entry.account?.id ?? null,
        amount: entry.amount,
      });
    }
  }
  const publicId = newId('pi');
  const clientSecret = clientSecretFor(publicId);
  const expiresAt = new Date(
    Date.now() + (expiresInSeconds ?? DEFAULT_EXPIRY_SECONDS) * MS_PER_SECOND,
  );
  const key = idempotencyKey ?? randomUUID();

  // Where it starts (ADR 0019): the chain waits on the payer's broadcast; a
  // card waits on a payment method, or on confirmation once it has one.
  const status =
    rail === 'faircoin'
      ? ('requires_action' as const)
      : paymentMethod !== null
        ? ('requires_confirmation' as const)
        : ('requires_payment_method' as const);

  // The provider customer, before the row: a card saved for later, or charged
  // off-session, is charged through it, and creating it is idempotent per
  // customer — a failure here leaves nothing behind.
  const customerObjectId =
    cardProvider && customer !== null && (paymentMethod !== null || input.setupFutureUsage)
      ? await ensureProviderCustomer(customer, cardProvider)
      : undefined;

  // Explicit field whitelist — never spread a caller body (mass-assignment
  // would be an IDOR). The row and its `payment_intent.created` commit
  // together (ADR 0001 D7).
  const intent = await db
    .transaction(async (tx) => {
      const reservations = await reservePlannedAddresses(
        tx,
        planned.map((entry) => entry.plan),
      );
      const outputs: InsertFaircoinOutputParams[] = planned.map((entry, position) => {
        const reservation = reservations[position];
        if (!reservation) throw new Error('a planned FairCoin output was not reserved');
        return {
          connectedAccountId: entry.connectedAccountId,
          recipientAccountId: reservation.recipientAccountId,
          address: reservation.address,
          identityPublicKey: reservation.identityPublicKey,
          derivationIndex: reservation.derivationIndex,
          amount: entry.amount,
        };
      });
      const reserved = outputs[0] ?? null;
      const address = reserved?.address ?? null;
      const inserted = await insertPaymentIntent(tx, {
        publicId,
        paymentLinkId: input.paymentLinkId,
        merchantId: merchant.id,
        connectedAccountId,
        chargeAccountId: routing?.account.id ?? null,
        applicationFeeAmount: routing?.applicationFeeAmount ?? null,
        platformOwnSale: rail === 'card' && routing === null,
        rail,
        amount,
        currency,
        network,
        address,
        provider: cardProvider?.id ?? null,
        status,
        customerId: customer?.id ?? null,
        paymentMethodId: paymentMethod?.id ?? null,
        paymentMethodTypes: methods?.types ?? null,
        paymentMethodConfigurationId: methods?.configuration?.id ?? null,
        captureMethod: input.captureMethod ?? 'automatic',
        setupFutureUsage: input.setupFutureUsage ?? null,
        description: input.description ?? null,
        receiptEmail: input.receiptEmail ?? null,
        statementDescriptorSuffix: input.statementDescriptorSuffix ?? null,
        shipping: input.shipping ?? null,
        faircoinQuote: input.faircoinQuote ?? null,
        faircoinRecipientAccountId: reserved?.recipientAccountId ?? null,
        faircoinIdentityPublicKey: reserved?.identityPublicKey ?? null,
        clientSecret,
        idempotencyKey: key,
        metadata: metadata ?? {},
        expiresAt,
      });
      // A concurrent create won the idempotency key: roll back, so the addresses
      // reserved above are not spent on a payment that does not exist.
      if (!inserted) throw new IdempotencyRaceLost();
      // The outputs in the intent's transaction; the row is read again so the
      // event's snapshot (and the answer) carry them.
      await insertFaircoinOutputs(tx, inserted, outputs);
      const created =
        outputs.length > 0 ? ((await findIntentById(tx, inserted.id)) ?? inserted) : inserted;
      await recordIntentCreated(tx, created);
      return created;
    })
    .catch((error: unknown) => {
      if (error instanceof IdempotencyRaceLost) return null;
      throw error;
    });

  if (intent) {
    // The row exists; now make the payment exist at the provider. This ORDER is
    // the decision (see `payment_intents.provider_object_id`): a crash between
    // the two leaves a row with no object, which recovery can finish by
    // re-calling with the same idempotency key. The reverse leaves a real
    // charge with no row, which nothing can find.
    if (cardProvider) {
      // A confirm in the create is judged by the merchant's risk rules BEFORE
      // the provider is asked (ADR 0022 D3). A block declines the attempt on
      // the row and the payment is created unconfirmed and without the card,
      // so the provider's object agrees: it still needs a payment method.
      const blocked =
        input.confirm === true &&
        paymentMethod !== null &&
        (
          await gateBeforeAuthorization(
            intent,
            { card: paymentMethod.card },
            // No provider payment exists yet: the row is declined, and the
            // provider's payment is created without the card.
            { record: true, point: 'server_confirm', providerUnattached: true },
          )
        ).kind !== 'proceed';
      const clientAction = await attachProviderPayment(db, intent, cardProvider, {
        ...(customerObjectId !== undefined ? { customerObjectId } : {}),
        ...(paymentMethod !== null && !blocked
          ? { paymentMethodObjectId: paymentMethod.providerObjectId }
          : {}),
        ...(input.confirm === true && !blocked ? { confirm: true } : {}),
        ...(input.offSession === true && !blocked ? { offSession: true } : {}),
        ...(input.returnUrl !== undefined && !blocked ? { returnUrl: input.returnUrl } : {}),
      });
      // A confirmation moved the row; answer with where it stands now.
      const current =
        input.confirm === true ? ((await findIntentById(db, intent.id)) ?? intent) : intent;
      // A blocked attempt hands out no credential: the payer cannot confirm
      // around the merchant's rule at the provider.
      return { intent: current, reused: false, ...(blocked ? {} : { clientAction }) };
    }
    return { intent, reused: false };
  }

  // Idempotency (race path): a concurrent create with the same key lost the
  // unique-index bet — return the winner rather than erroring. `insertPaymentIntent`
  // converges on `(merchant_id, idempotency_key)` and answers `null` rather
  // than raising, so this is a branch and no longer a caught duplicate-key
  // error. Only reachable when the caller supplied a key to race on: without
  // one the key is a fresh uuid nothing else can collide with.
  if (idempotencyKey) {
    const winner = await findIntentByIdempotencyKey(db, merchant.id, idempotencyKey);
    if (winner) {
      const conflict = replayConflict(winner, {
        amount,
        rail,
        currency,
        connectedAccountId,
        chargeAccountId: routing?.account.id ?? null,
        applicationFeeAmount: routing?.applicationFeeAmount ?? null,
      });
      if (conflict) throw new IdempotencyConflictError(conflict);
      return { intent: winner, reused: true, clientAction: await clientActionFor(winner) };
    }
  }

  throw new Error(`payment intent insert converged on no row for merchant ${merchant.id}`);
}
