/**
 * Billing credits (ADR 0027 D6): credit types, credit grants and a customer's
 * balance. Stripe's Billing Credits with the unit made the merchant's own — a
 * credit type is an app unit (`gemies_credit`), never a currency.
 *
 * NOT MONEY. Credits cannot be redeemed for money, refunded as cash or spent
 * outside the merchant's apps. Nothing here creates a payment, a charge, a
 * transfer, a balance transaction of the money ledger or a FairCoin address,
 * and nothing here is read by the money code (non-custody is untouched).
 *
 * The balance of one credit type is
 *
 *   available = Σ amount over LIVE grants − what was settled from them − what is held on them
 *
 * where a grant is live at `now` (the customer's clock, `engineNow`) when
 * `effective_at <= now`, `expires_at` is null or after now, and it is not
 * voided. Priorities order spending, never the sum. Reservations
 * (`creditReservations.ts`) record what they hold and settle against specific
 * grants, so a grant that lapses takes only its unspent remainder with it.
 *
 * Every grant write records `billing.credit_grant.created|updated` in its own
 * transaction. Credit types record no event (Stripe has none for them, as for
 * entitlement features).
 */
import type {
  CreditBalanceSummary,
  CreditGrant,
  CreditGrantCategory,
  CreditType,
} from '@peable.to/shared-types';
import {
  type CreditGrantRow,
  type CreditTypeRow,
  findCreditGrantForMerchant,
  findCreditTypeByRefForMerchant,
  findCreditTypeForMerchant,
  insertCreditGrant,
  insertCreditType,
  liveCreditBalances,
  updateCreditGrant,
  updateCreditType,
} from '../../db/billingEngine/creditRepository';
import {
  findCustomerById,
  findLiveCustomerForMerchant,
} from '../../db/customers/customerRepository';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import type { MetadataPatch } from '../../db/metadata';
import { type DatabaseOrTransaction, getDb, type Transaction } from '../../db/postgres';
import { CREDIT_GRANT_PRIORITY } from '../../db/schema/valueSets';
import { newId } from '../../lib/ids';
import { type AppScope, inScope } from '../../lib/appScope';
import { fromUnix, toUnix, toUnixOrNull } from '../../lib/time';
import { previousAttributes } from '../catalog/catalogService';
import { recordEvent } from '../events';
import { kickWebhookOutbox } from '../webhookOutbox';
import { customerNamedBy } from './creditReservations';
import { BillingEngineError, invalid, missing } from './errors';
import { engineNow } from './runtime';

// ---- Wire --------------------------------------------------------------------------------

export function toCreditTypeDTO(row: CreditTypeRow): CreditType {
  return {
    id: row.publicId,
    object: 'billing.credit_type',
    livemode: row.livemode,
    lookup_key: row.lookupKey,
    name: row.name,
    metadata: row.metadata,
    app: row.app,
    created: toUnix(row.createdAt),
  };
}

export function toCreditGrantDTO(row: CreditGrantRow): CreditGrant {
  return {
    id: row.publicId,
    object: 'billing.credit_grant',
    livemode: row.livemode,
    customer: row.customerPublicId,
    credit_type: row.creditTypePublicId,
    amount: row.amount,
    category: row.category,
    effective_at: toUnix(row.effectiveAt),
    expires_at: toUnixOrNull(row.expiresAt),
    priority: row.priority,
    name: row.name,
    source: {
      type: row.sourceType,
      invoice: row.sourceInvoicePublicId,
      invoice_line_item: row.sourceInvoiceLineItemPublicId,
      checkout_session: row.sourceCheckoutSessionPublicId,
      checkout_session_line_item: row.sourceCheckoutSessionLineItemPublicId,
    },
    metadata: row.metadata,
    voided_at: toUnixOrNull(row.voidedAt),
    amount_voided: row.amountVoided,
    created: toUnix(row.createdAt),
    updated: toUnix(row.updatedAt),
  };
}

// ---- Credit types -------------------------------------------------------------------------

export async function createCreditType(
  merchant: MerchantRow,
  input: {
    lookupKey: string;
    name: string;
    metadata: Record<string, string>;
    /** The creating caller's app scope (ADR 0027 D2), or Orbit's choice; `null`: the merchant's own. */
    app: string | null;
  },
): Promise<CreditTypeRow> {
  const row = await insertCreditType(getDb(), {
    publicId: newId('crtyp'),
    merchantId: merchant.id,
    ...input,
  });
  if (row === 'lookup_key_taken') {
    throw new BillingEngineError(
      'credit_type_lookup_key_taken',
      'a credit type with this lookup_key exists; lookup keys are never reused',
      'lookup_key',
    );
  }
  return row;
}

export async function retrieveCreditType(
  merchant: MerchantRow,
  publicId: string,
): Promise<CreditTypeRow> {
  const row = await findCreditTypeForMerchant(getDb(), publicId, merchant.id);
  if (!row) throw missing('credit type');
  return row;
}

export async function changeCreditType(
  merchant: MerchantRow,
  publicId: string,
  patch: { name?: string; metadata?: MetadataPatch },
): Promise<CreditTypeRow> {
  const db = getDb();
  const row = await findCreditTypeForMerchant(db, publicId, merchant.id);
  if (!row) throw missing('credit type');
  const updated = await updateCreditType(db, row.id, patch);
  if (updated === 'limit_exceeded') throw invalid('metadata limit exceeded', 'metadata');
  return updated;
}

// ---- Credit grants ------------------------------------------------------------------------

async function committed<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
  const result = await getDb().transaction(work);
  kickWebhookOutbox();
  return result;
}

/** "Now" in the grant's customer's world: its test clock, or the wall clock. */
async function customerNow(db: DatabaseOrTransaction, customerId: string): Promise<Date> {
  const customer = await findCustomerById(db, customerId);
  if (!customer) throw new Error('credit grant customer vanished');
  return engineNow(db, customer.testClockId);
}

function hasLapsed(grant: CreditGrantRow, now: Date): boolean {
  return grant.expiresAt !== null && grant.expiresAt.getTime() <= now.getTime();
}

function refuseUnlessOpen(grant: CreditGrantRow, now: Date, doing: string): void {
  if (grant.voidedAt !== null) {
    throw new BillingEngineError(
      'credit_grant_unexpected_state',
      `this credit grant is voided; ${doing}`,
    );
  }
  if (hasLapsed(grant, now)) {
    throw new BillingEngineError(
      'credit_grant_unexpected_state',
      `this credit grant has lapsed; ${doing}`,
    );
  }
}

/** A new expiry must be in the customer's future and after the grant starts. */
function checkExpiry(expiresAt: Date, effectiveAt: Date, now: Date): void {
  if (expiresAt.getTime() <= now.getTime() || expiresAt.getTime() <= effectiveAt.getTime()) {
    throw invalid('expires_at must be in the future and after effective_at', 'expires_at');
  }
}

export async function createCreditGrant(
  merchant: MerchantRow,
  input: {
    customer: string;
    creditType: string;
    amount: string;
    category: CreditGrantCategory;
    effectiveAt?: number | undefined;
    expiresAt?: number | undefined;
    priority?: number | undefined;
    name?: string | undefined;
    metadata: Record<string, string>;
  },
): Promise<CreditGrantRow> {
  return committed(async (tx) => {
    const customer = await findLiveCustomerForMerchant(tx, input.customer, merchant.id);
    if (!customer) throw missing('customer', 'customer');
    const creditType = await findCreditTypeForMerchant(tx, input.creditType, merchant.id);
    if (!creditType) throw missing('credit type', 'credit_type');
    const now = await engineNow(tx, customer.testClockId);
    const effectiveAt = input.effectiveAt !== undefined ? fromUnix(input.effectiveAt) : now;
    const expiresAt = input.expiresAt !== undefined ? fromUnix(input.expiresAt) : null;
    if (expiresAt) checkExpiry(expiresAt, effectiveAt, now);
    const row = await insertCreditGrant(tx, {
      publicId: newId('credgr'),
      merchantId: merchant.id,
      customerId: customer.id,
      creditTypeId: creditType.id,
      amount: input.amount,
      category: input.category,
      effectiveAt,
      expiresAt,
      priority: input.priority ?? CREDIT_GRANT_PRIORITY.default,
      name: input.name ?? null,
      sourceType: 'api',
      metadata: input.metadata,
    });
    await recordEvent(tx, {
      merchantId: merchant.id,
      type: 'billing.credit_grant.created',
      object: toCreditGrantDTO(row),
    });
    return row;
  });
}

export async function retrieveCreditGrant(
  merchant: MerchantRow,
  publicId: string,
): Promise<CreditGrantRow> {
  const row = await findCreditGrantForMerchant(getDb(), publicId, merchant.id);
  if (!row) throw missing('credit grant');
  return row;
}

/**
 * Change a grant's expiry, void or metadata under its row lock, recording
 * `billing.credit_grant.updated` with what moved — or nothing, when nothing did.
 */
async function changeGrant(
  merchant: MerchantRow,
  publicId: string,
  decide: (
    grant: CreditGrantRow,
    now: Date,
  ) => {
    expiresAt?: Date | null;
    voidedAt?: Date;
    metadata?: MetadataPatch;
  },
): Promise<CreditGrantRow> {
  return committed(async (tx) => {
    const grant = await findCreditGrantForMerchant(tx, publicId, merchant.id, {
      forUpdate: true,
    });
    if (!grant) throw missing('credit grant');
    const now = await customerNow(tx, grant.customerId);
    const updated = await updateCreditGrant(tx, grant.id, decide(grant, now));
    if (updated === 'limit_exceeded') throw invalid('metadata limit exceeded', 'metadata');
    const before = toCreditGrantDTO(grant);
    const after = toCreditGrantDTO(updated);
    const previous = previousAttributes(before, after);
    if (previous) {
      await recordEvent(tx, {
        merchantId: merchant.id,
        type: 'billing.credit_grant.updated',
        object: after,
        previousAttributes: previous,
      });
    }
    return updated;
  });
}

/** `POST /v1/billing/credit_grants/:id`: `expires_at` (`null` clears it) and `metadata`. */
export async function changeCreditGrant(
  merchant: MerchantRow,
  publicId: string,
  patch: { expiresAt?: number | null | undefined; metadata?: MetadataPatch | undefined },
): Promise<CreditGrantRow> {
  return changeGrant(merchant, publicId, (grant, now) => {
    if (patch.expiresAt === undefined) return patch.metadata ? { metadata: patch.metadata } : {};
    // Moving the expiry of a voided or lapsed grant would bring spent-out
    // credits back: refused.
    refuseUnlessOpen(grant, now, 'its expiry cannot change');
    const expiresAt = patch.expiresAt === null ? null : fromUnix(patch.expiresAt);
    if (expiresAt) checkExpiry(expiresAt, grant.effectiveAt, now);
    return { expiresAt, ...(patch.metadata ? { metadata: patch.metadata } : {}) };
  });
}

/** `POST …/:id/expire`: `expires_at` becomes now, so its unspent credits lapse. */
export async function expireCreditGrant(
  merchant: MerchantRow,
  publicId: string,
): Promise<CreditGrantRow> {
  return changeGrant(merchant, publicId, (grant, now) => {
    refuseUnlessOpen(grant, now, 'it cannot be expired');
    return { expiresAt: now };
  });
}

/** `POST …/:id/void`: the grant no longer counts, ever. */
export async function voidCreditGrant(
  merchant: MerchantRow,
  publicId: string,
): Promise<CreditGrantRow> {
  return changeGrant(merchant, publicId, (grant, now) => {
    if (grant.voidedAt !== null) {
      throw new BillingEngineError(
        'credit_grant_unexpected_state',
        'this credit grant is already voided',
      );
    }
    return { voidedAt: now };
  });
}

// ---- The balance --------------------------------------------------------------------------

/**
 * `GET /v1/billing/credit_balance_summary`: the customer's balance per credit
 * type, on the customer's clock. `available_balance` is what can be reserved
 * now; `ledger_balance` does not subtract holds (Stripe's meaning). By
 * `customer` or `oxy_account`; an account with no customer of this merchant
 * has zero balances. `credit_type` is an id or a `lookup_key`.
 */
export async function creditBalanceSummary(
  merchant: MerchantRow,
  input: {
    customer?: string | undefined;
    oxyAccount?: string | undefined;
    creditType?: string | undefined;
    /** The app scope the caller is confined to (ADR 0027 D2): only its credit types. */
    appScope?: AppScope | undefined;
  },
): Promise<CreditBalanceSummary> {
  const db = getDb();
  const customer = await customerNamedBy(db, merchant, input);
  let creditType: CreditTypeRow | undefined;
  if (input.creditType !== undefined) {
    const found = await findCreditTypeByRefForMerchant(db, input.creditType, merchant.id);
    if (!found || !inScope(found.app, input.appScope ?? null)) {
      throw missing('credit type', 'credit_type');
    }
    creditType = found;
  }
  if (!customer) {
    return {
      object: 'billing.credit_balance_summary',
      livemode: merchant.livemode,
      customer: null,
      balances: creditType
        ? [{ credit_type: creditType.publicId, available_balance: '0', ledger_balance: '0' }]
        : [],
    };
  }
  const now = await engineNow(db, customer.testClockId);
  const balances = await liveCreditBalances(db, {
    merchantId: merchant.id,
    customerId: customer.id,
    creditTypeId: creditType?.id,
    now,
    appScope: input.appScope,
  });
  return {
    object: 'billing.credit_balance_summary',
    livemode: merchant.livemode,
    customer: customer.publicId,
    balances: balances.map((balance) => ({
      credit_type: balance.creditTypePublicId,
      available_balance: balance.available,
      ledger_balance: balance.ledger,
    })),
  };
}
