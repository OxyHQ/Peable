/**
 * Catalog review (ADR 0027 D11): on a merchant whose billing settings require
 * it (`billing_settings.catalog_review_required`), a change to what is sold is
 * a PROPOSAL that applies only when a second person approves it. A Peable
 * extension; Stripe has no equivalent.
 *
 * This module is the ONE way a reviewed kind of change is written
 * (`catalogReviewIsTheOnlyPath.test.ts`): every route hands it the change, and
 * it decides — in the change's own transaction — whether it applies now, is
 * proposed or is refused:
 *
 * - **Not reviewed** (the merchant does not require review, or the change moves
 *   nothing reviewed, such as a price's `nickname`): applied at once.
 * - **A person in Orbit** (their own Oxy session): proposed. The request body
 *   is frozen as it came, with the sha256 of the catalog state it was proposed
 *   against, after a DRY RUN of the change under a savepoint (rolled back), so
 *   a change that would be refused is refused now and never sits waiting.
 * - **An API credential**: refused, 403 `catalog_review_required`. A proposal
 *   needs a person to answer for it: a service credential's proposal would be
 *   approvable by any ONE admin, which is exactly the single-person change the
 *   review exists to stop. So apps cannot change prices on such a merchant
 *   (ADR 0027 D11, "API writes from an app scope cannot change prices").
 *
 * A decision locks the proposal; an approval also locks what the change
 * touches, recomputes the digest and applies only when it is unchanged
 * (compare-and-swap) — otherwise the proposal expires and the approval is
 * refused (`catalog_change_stale`): a stale proposal never applies. The
 * approver is never the proposer (here, and the database's own CHECK). The
 * proposal, its decision and the applied change's own events are recorded in
 * the same transaction.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  attachProductFeatureParams,
  createPriceParams,
  updateBillingSettingsParams,
  updateEntitlementFeatureParams,
  updatePriceParams,
  updateProductParams,
} from '@peable.to/contracts';
import {
  CATALOG_CHANGE_TTL_SECONDS,
  type CatalogChangeKind,
  type CatalogChangeProposal,
} from '@peable.to/shared-types';
import {
  findFeatureForMerchant,
  lockFeatureForMerchant,
  productGrants,
} from '../../db/billingEngine/entitlementRepository';
import {
  catalogReviewRequired,
  lockBillingSettings,
} from '../../db/billingEngine/settingsRepository';
import {
  type CatalogChangeProposalRow,
  catalogChangeProposalIsDue,
  decideCatalogChangeProposal,
  expireDueCatalogChangeProposals,
  insertCatalogChangeProposal,
  lockCatalogChangeProposal,
} from '../../db/catalog/catalogChangeProposalRepository';
import {
  findPriceByLookupKey,
  findPriceForMerchant,
  lockPrice,
} from '../../db/catalog/priceRepository';
import {
  findProductForMerchant,
  lockProduct,
  type ProductRow,
} from '../../db/catalog/productRepository';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import { getDb, type Transaction } from '../../db/postgres';
import { newId } from '../../lib/ids';
import { toPriceDTO, toProductDTO } from '../../lib/serializeCatalog';
import { toUnix } from '../../lib/time';
import {
  attachProductFeatureIn,
  detachProductFeatureIn,
  toFeatureDTO,
  updateFeatureFieldsIn,
} from '../billingEngine/entitlements';
import { changeBillingSettingsIn, toBillingSettingsDTO } from '../billingEngine/settingsAndMeters';
import { recordEvent } from '../events';
import { kickWebhookOutbox } from '../webhookOutbox';
import {
  CatalogError,
  createPriceIn,
  notFound,
  updatePriceIn,
  updateProductIn,
} from './catalogService';

/** Who asks for a catalog change. */
export type CatalogActor =
  /** A service credential on `/v1/*`. */
  | { readonly kind: 'api' }
  /** A person in Orbit, by their own Oxy session (`/v1/dashboard/*`). */
  | { readonly kind: 'person'; readonly userId: string };

export function toCatalogChangeProposalDTO(row: CatalogChangeProposalRow): CatalogChangeProposal {
  return {
    id: row.publicId,
    object: 'catalog_change_proposal',
    livemode: row.livemode,
    kind: row.kind,
    target: row.target,
    request: row.request,
    status: row.status,
    proposed_by: row.proposedBy,
    decided_by: row.decidedBy,
    result: row.result,
    created: toUnix(row.createdAt),
    decided_at: row.decidedAt === null ? null : toUnix(row.decidedAt),
    expires_at: toUnix(row.expiresAt),
  };
}

// ---- What each kind of change is -------------------------------------------------------

/**
 * One kind of reviewed change. `target` is the object's public id (`null` for
 * billing settings) and `body` the request parsed with its contract schema.
 *
 * - `reviewed`: whether this change moves anything review covers.
 * - `basis`: the state the change depends on, read under the locks the apply
 *   then takes (product before price, as the catalog does). A missing object
 *   is `null` in it, never a throw, so a deleted target makes a proposal stale
 *   rather than unanswerable.
 * - `apply`: the change, in the caller's transaction.
 * - `result`: the public id of what it created or changed.
 */
interface ChangeKind<Body, Result> {
  readonly schema: z.ZodType<Body>;
  reviewed(
    tx: Transaction,
    merchant: MerchantRow,
    target: string | null,
    body: Body,
  ): Promise<boolean>;
  basis(
    tx: Transaction,
    merchant: MerchantRow,
    target: string | null,
    body: Body,
  ): Promise<unknown>;
  apply(tx: Transaction, merchant: MerchantRow, target: string | null, body: Body): Promise<Result>;
  result(result: Result): string | null;
}

function kind<Body, Result>(spec: ChangeKind<Body, Result>): ChangeKind<Body, Result> {
  return spec;
}

function required(target: string | null): string {
  if (target === null) throw new Error('this kind of catalog change names an object');
  return target;
}

/** The product, LOCKED — or `null` when it is not the merchant's. */
async function lockedProductOf(tx: Transaction, merchant: MerchantRow, publicId: string) {
  const found = await findProductForMerchant(tx, publicId, merchant.id);
  return found ? lockProduct(tx, found.id) : null;
}

/**
 * What of a product a price or a grant depends on: that it is there, sold,
 * and which price is its default. Its name or metadata moving does not make
 * a pending price change stale.
 */
function productBasis(product: ProductRow | null) {
  if (!product) return null;
  const dto = toProductDTO(product);
  return { id: dto.id, active: dto.active, default_price: dto.default_price };
}

async function lookupKeyHolder(
  tx: Transaction,
  merchant: MerchantRow,
  key: string | null | undefined,
) {
  if (!key) return null;
  const holder = await findPriceByLookupKey(tx, merchant.id, key);
  return holder ? toPriceDTO(holder) : null;
}

const detachParams = z.object({ product_feature: z.string().min(1).max(255) }).strict();

const KINDS = {
  create_price: kind({
    schema: createPriceParams,
    reviewed: async () => true,
    basis: async (tx, merchant, target, body) => {
      const product = await lockedProductOf(tx, merchant, required(target));
      return {
        product: productBasis(product),
        lookup_key_holder: await lookupKeyHolder(tx, merchant, body.lookup_key),
      };
    },
    apply: (tx, merchant, _target, body) =>
      createPriceIn(tx, merchant, {
        product: body.product,
        shape: body.shape,
        creditGrant: body.creditGrant,
        active: body.active ?? true,
        lookupKey: body.lookup_key ?? null,
        transferLookupKey: body.transfer_lookup_key ?? false,
        nickname: body.nickname ?? null,
        metadata: body.metadata ?? {},
      }),
    result: (price) => price.publicId,
  }),
  update_price: kind({
    schema: updatePriceParams,
    reviewed: async (tx, merchant, target, body) => {
      const price = await findPriceForMerchant(tx, required(target), merchant.id);
      // A price that is not there: the apply answers its 404.
      if (!price) return false;
      return (
        (body.active !== undefined && body.active !== price.active) ||
        (body.lookup_key !== undefined && body.lookup_key !== price.lookupKey) ||
        (body.tax_behavior !== undefined && body.tax_behavior !== price.taxBehavior)
      );
    },
    basis: async (tx, merchant, target, body) => {
      const found = await findPriceForMerchant(tx, required(target), merchant.id);
      const product = found ? await lockProduct(tx, found.productId) : null;
      const price = found && product ? await lockPrice(tx, found.id) : null;
      return {
        product: productBasis(product),
        price: price ? toPriceDTO(price) : null,
        lookup_key_holder: await lookupKeyHolder(tx, merchant, body.lookup_key),
      };
    },
    apply: (tx, merchant, target, body) =>
      updatePriceIn(tx, merchant, required(target), {
        active: body.active,
        nickname: body.nickname,
        metadata: body.metadata,
        lookupKey: body.lookup_key,
        transferLookupKey: body.transfer_lookup_key,
        taxBehavior: body.tax_behavior,
      }),
    result: (price) => price.publicId,
  }),
  /**
   * A product's `active` and `default_price` change what people can buy and at
   * what price (owner, 2026-12-19): reviewed like a price. Its name,
   * description, images, metadata and the rest apply at once.
   */
  update_product: kind({
    schema: updateProductParams,
    reviewed: async (tx, merchant, target, body) => {
      const product = await findProductForMerchant(tx, required(target), merchant.id);
      // A product that is not there: the apply answers its 404.
      if (!product) return false;
      const current = toProductDTO(product);
      return (
        (body.active !== undefined && body.active !== current.active) ||
        (body.default_price !== undefined && body.default_price !== current.default_price)
      );
    },
    basis: async (tx, merchant, target) => {
      const product = await lockedProductOf(tx, merchant, required(target));
      return { product: productBasis(product) };
    },
    apply: (tx, merchant, target, body) =>
      updateProductIn(tx, merchant, required(target), {
        name: body.name,
        active: body.active,
        description: body.description,
        images: body.images,
        metadata: body.metadata,
        taxCode: body.tax_code,
        defaultPrice: body.default_price,
        unitLabel: body.unit_label,
        url: body.url,
        statementDescriptor: body.statement_descriptor,
        marketingFeatures: body.marketing_features,
      }),
    result: (product) => product.publicId,
  }),
  attach_feature: kind({
    schema: attachProductFeatureParams,
    reviewed: async () => true,
    basis: async (tx, merchant, target, body) => {
      const product = await lockedProductOf(tx, merchant, required(target));
      const feature = await findFeatureForMerchant(tx, body.entitlement_feature, merchant.id);
      return {
        product: productBasis(product),
        grants: product ? await productGrants(tx, product.id) : null,
        feature: feature ? toFeatureDTO(feature) : null,
      };
    },
    apply: (tx, merchant, target, body) =>
      attachProductFeatureIn(tx, merchant, required(target), body.entitlement_feature, {
        value: body.value,
        duration: body.duration && {
          interval: body.duration.interval,
          intervalCount: body.duration.interval_count,
        },
      }),
    result: ({ attachment }) => attachment.publicId,
  }),
  detach_feature: kind({
    schema: detachParams,
    reviewed: async () => true,
    basis: async (tx, merchant, target) => {
      const product = await lockedProductOf(tx, merchant, required(target));
      return {
        product: productBasis(product),
        grants: product ? await productGrants(tx, product.id) : null,
      };
    },
    apply: (tx, merchant, target, body) =>
      detachProductFeatureIn(tx, merchant, required(target), body.product_feature),
    result: (attachment) => attachment.publicId,
  }),
  update_feature: kind({
    schema: updateEntitlementFeatureParams,
    reviewed: async (tx, merchant, target, body) => {
      const feature = await findFeatureForMerchant(tx, required(target), merchant.id);
      return feature !== null && body.active !== undefined && body.active !== feature.active;
    },
    basis: async (tx, merchant, target) => {
      const feature = await lockFeatureForMerchant(tx, required(target), merchant.id);
      return { feature: feature ? toFeatureDTO(feature) : null };
    },
    apply: (tx, merchant, target, body) =>
      updateFeatureFieldsIn(tx, merchant, required(target), {
        ...(body.name ? { name: body.name } : {}),
        ...(body.active !== undefined ? { active: body.active } : {}),
        ...(body.metadata ? { metadata: body.metadata } : {}),
      }),
    result: (feature) => feature.publicId,
  }),
  update_billing_settings: kind({
    schema: updateBillingSettingsParams,
    // Turning review ON applies at once; only turning it off is reviewed.
    reviewed: async (tx, merchant, _target, body) =>
      body.catalog_review?.required === false && (await catalogReviewRequired(tx, merchant.id)),
    basis: async (tx, merchant) => {
      // `next_invoice_sequence` moves with every invoice and says nothing about the change.
      const { next_invoice_sequence: _moves, ...settings } = toBillingSettingsDTO(
        await lockBillingSettings(tx, merchant.id),
        merchant.livemode,
      );
      return { settings };
    },
    apply: (tx, merchant, _target, body) =>
      changeBillingSettingsIn(tx, merchant, {
        invoicePrefix: body.invoice_prefix,
        defaultDaysUntilDue: body.default_days_until_due,
        retryScheduleDays: body.dunning?.retry_schedule_days,
        finalAction: body.dunning?.final_action,
        invoiceAction: body.dunning?.invoice_action,
        emailInvoiceFinalized: body.emails?.invoice_finalized,
        emailPaymentFailed: body.emails?.payment_failed,
        catalogReviewRequired: body.catalog_review?.required,
      }),
    result: () => null,
  }),
} as const satisfies Record<CatalogChangeKind, unknown>;

type Kinds = typeof KINDS;
/** What applying a change of kind `K` answers. */
export type CatalogChangeResult<K extends CatalogChangeKind> =
  Kinds[K] extends ChangeKind<infer _Body, infer R> ? R : never;

// The table is indexed by a kind chosen at run time; each entry is typed by
// its own schema, so the generic view erases the body and result types.
const kindOf = (name: CatalogChangeKind) => KINDS[name] as unknown as ChangeKind<unknown, unknown>;

// ---- The digest ----------------------------------------------------------------------

/** JSON with every object's keys sorted, so one state has one spelling. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function basisDigest(basis: unknown): string {
  return createHash('sha256').update(canonicalJson(basis)).digest('hex');
}

// ---- Asking for a change -----------------------------------------------------------------

/** Thrown inside the dry run's savepoint so it rolls back; never escapes this module. */
class DryRunRollback extends Error {}

export type SubmittedCatalogChange<K extends CatalogChangeKind> =
  { readonly applied: CatalogChangeResult<K> } | { readonly proposed: CatalogChangeProposalRow };

export interface CatalogChangeRequest<K extends CatalogChangeKind> {
  readonly kind: K;
  /** The object it changes (`null` for billing settings). */
  readonly target: string | null;
  /** The request body, wire shape, as the caller sent it (without `expand`). */
  readonly request: Record<string, unknown>;
}

/** The request body without `expand`, which shapes an answer and is not part of a change. */
export function changeRequestOf(body: unknown): Record<string, unknown> {
  const { expand: _answerShape, ...rest } = (body ?? {}) as Record<string, unknown>;
  return rest;
}

/**
 * Apply, propose or refuse one catalog change (see the module header). The
 * caller has already validated `request` against the kind's contract schema
 * (to answer its 400s); it is parsed again here from the same bytes.
 */
export async function submitCatalogChange<K extends CatalogChangeKind>(
  merchant: MerchantRow,
  actor: CatalogActor,
  change: CatalogChangeRequest<K>,
): Promise<SubmittedCatalogChange<K>> {
  const spec = kindOf(change.kind);
  const body = spec.schema.parse(change.request);
  const outcome = await getDb().transaction(async (tx) => {
    const reviewed =
      (await catalogReviewRequired(tx, merchant.id)) &&
      (await spec.reviewed(tx, merchant, change.target, body));
    if (!reviewed) {
      return { applied: await spec.apply(tx, merchant, change.target, body) };
    }
    if (actor.kind !== 'person') {
      throw new CatalogError(
        'catalog_review_required',
        "this merchant's catalog changes need a second person's approval (billing_settings.catalog_review): propose it in Orbit; an API credential cannot make it",
        undefined,
        403,
      );
    }
    const basis = await spec.basis(tx, merchant, change.target, body);
    try {
      await tx.transaction(async (dryRun) => {
        await spec.apply(dryRun, merchant, change.target, body);
        throw new DryRunRollback();
      });
    } catch (error) {
      if (!(error instanceof DryRunRollback)) throw error;
    }
    const row = await insertCatalogChangeProposal(tx, {
      publicId: newId('ccp'),
      merchantId: merchant.id,
      kind: change.kind,
      target: change.target,
      request: change.request,
      basisDigest: basisDigest(basis),
      proposedBy: actor.userId,
      ttlSeconds: CATALOG_CHANGE_TTL_SECONDS,
    });
    await recordEvent(tx, {
      merchantId: merchant.id,
      type: 'catalog_change_proposal.created',
      object: toCatalogChangeProposalDTO(row),
    });
    return { proposed: row };
  });
  kickWebhookOutbox();
  return outcome as SubmittedCatalogChange<K>;
}

// ---- Deciding a proposal -----------------------------------------------------------------

function stale(why: string): CatalogError {
  return new CatalogError('catalog_change_stale', why, undefined, 409);
}

async function expireLocked(
  tx: Transaction,
  merchant: MerchantRow,
  proposal: CatalogChangeProposalRow,
): Promise<void> {
  const expired = await decideCatalogChangeProposal(tx, proposal.id, { status: 'expired' });
  if (!expired) throw new Error('a locked pending proposal moved');
  await recordEvent(tx, {
    merchantId: merchant.id,
    type: 'catalog_change_proposal.expired',
    object: toCatalogChangeProposalDTO(expired),
  });
}

/**
 * Approve or reject a pending proposal, as the signed-in person `userId`.
 *
 * - Approving needs someone other than the proposer
 *   (`catalog_change_self_approval`); rejecting does not (a proposer may
 *   withdraw their own).
 * - A proposal past its time, or whose catalog moved since it was proposed,
 *   EXPIRES (recorded) and the approval is refused `catalog_change_stale`.
 * - An approval applies the frozen request exactly, with the change's own
 *   events, in the transaction that marks it approved.
 */
export async function decideCatalogChange(
  merchant: MerchantRow,
  userId: string,
  publicId: string,
  decision: 'approve' | 'reject',
): Promise<CatalogChangeProposalRow> {
  const outcome = await getDb().transaction(
    async (tx): Promise<{ row: CatalogChangeProposalRow } | { refused: CatalogError }> => {
      const proposal = await lockCatalogChangeProposal(tx, publicId, merchant.id);
      if (!proposal) throw notFound('catalog change proposal');
      if (proposal.status !== 'pending') {
        throw new CatalogError(
          'resource_conflict',
          `this change is already ${proposal.status}`,
          undefined,
          409,
        );
      }
      if (await catalogChangeProposalIsDue(tx, proposal.id)) {
        await expireLocked(tx, merchant, proposal);
        return { refused: stale('this change waited too long for a decision and expired') };
      }
      if (decision === 'reject') {
        const rejected = await decideCatalogChangeProposal(tx, proposal.id, {
          status: 'rejected',
          decidedBy: userId,
        });
        if (!rejected) throw new Error('a locked pending proposal moved');
        await recordEvent(tx, {
          merchantId: merchant.id,
          type: 'catalog_change_proposal.rejected',
          object: toCatalogChangeProposalDTO(rejected),
        });
        return { row: rejected };
      }
      if (proposal.proposedBy === userId) {
        throw new CatalogError(
          'catalog_change_self_approval',
          'you proposed this change; a second owner or admin approves it',
          undefined,
          403,
        );
      }
      const spec = kindOf(proposal.kind);
      const body = spec.schema.safeParse(proposal.request);
      if (!body.success) {
        // The contract it was frozen under no longer reads it: it cannot apply as proposed.
        await expireLocked(tx, merchant, proposal);
        return { refused: stale('this change no longer reads as a valid request and expired') };
      }
      const basis = await spec.basis(tx, merchant, proposal.target, body.data);
      if (basisDigest(basis) !== proposal.basisDigest) {
        await expireLocked(tx, merchant, proposal);
        return {
          refused: stale(
            'the catalog changed since this was proposed, so it expired without applying; propose it again',
          ),
        };
      }
      const result = await spec.apply(tx, merchant, proposal.target, body.data);
      const approved = await decideCatalogChangeProposal(tx, proposal.id, {
        status: 'approved',
        decidedBy: userId,
        result: spec.result(result),
      });
      if (!approved) throw new Error('a locked pending proposal moved');
      await recordEvent(tx, {
        merchantId: merchant.id,
        type: 'catalog_change_proposal.approved',
        object: toCatalogChangeProposalDTO(approved),
      });
      return { row: approved };
    },
  );
  kickWebhookOutbox();
  if ('refused' in outcome) throw outcome.refused;
  return outcome.row;
}

/**
 * Expire the merchant's proposals whose time ran out, with their events —
 * run before a list is read, so what Orbit shows as pending is still
 * decidable. (A decision checks the clock itself.)
 */
export async function expireDueCatalogChanges(merchant: MerchantRow): Promise<void> {
  const expired = await getDb().transaction(async (tx) => {
    const rows = await expireDueCatalogChangeProposals(tx, merchant.id);
    for (const row of rows) {
      await recordEvent(tx, {
        merchantId: merchant.id,
        type: 'catalog_change_proposal.expired',
        object: toCatalogChangeProposalDTO(row),
      });
    }
    return rows.length;
  });
  if (expired > 0) kickWebhookOutbox();
}
