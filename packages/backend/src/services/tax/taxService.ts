import { readInvoiceTaxPolicy } from '../../db/tax/invoicePolicyRepository';
import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lt, ne, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { z } from 'zod';
import {
  type CreateTaxCalculationParams,
  type CreateTaxLocationEvidenceParams,
  createTaxCalculationParams,
  createTaxLocationEvidenceParams,
  createTaxRegistrationParams,
  createTaxReversalParams,
  DEFAULT_TAX_CODE,
  endTaxRegistrationParams,
  isKnownTaxCode,
  NONTAXABLE_TAX_CODE,
  setTaxProductCodeParams,
  type TaxAddress,
  type TaxBehavior,
  type TaxCalculation,
  type TaxCalculationLineItem,
  type TaxLocationEvidence,
  type TaxProductCode,
  type TaxRegistration,
  type TaxReport,
  type TaxReportRow,
  type TaxSettings,
  type TaxTransaction,
  type TaxTransactionReversal,
  taxLocationEvidenceItemsParam,
  taxProductRefParam,
  updateTaxSettingsParams,
} from '@peable.to/contracts';
import type { Database, DatabaseOrTransaction } from '../../db/postgres';
import {
  taxCalculations,
  taxLocationEvidence,
  taxProductCodes,
  taxRegistrations,
  taxSettings,
  taxTransactions,
} from '../../db/schema/tax';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import { keyset, type KeysetPage } from '../../db/keyset';
import { newId } from '../../lib/ids';
import { paramFromPath } from '../../lib/http';
import { fromUnix, toUnix, toUnixOrNull } from '../../lib/time';
import { type EvidenceOptions, evaluateEvidence } from './evidence';
import {
  EU_MEMBER_STATES,
  registrationCovers,
  stripeRegistrationOptions,
  validateRegistration,
} from './jurisdictions';
import { TaxProviderUnavailableError, type TaxProvider } from './provider';
import { TaxCustomerLocationInvalidError } from './stripeTaxProvider';

/** What a merchant must know about why a tax request was refused. */
export type TaxErrorCode =
  | 'not_found'
  | 'invalid_tax_request'
  | 'invalid_tax_code'
  | 'invalid_registration'
  | 'registration_immutable'
  | 'tax_settings_not_active'
  | 'approval_incomplete'
  | 'approval_requires_provider'
  | 'customer_location_insufficient'
  | 'customer_location_conflicting'
  | 'customer_location_invalid'
  | 'customer_location_expired'
  | 'tax_calculation_unavailable'
  | 'tax_provider_registration_mismatch'
  | 'tax_registration_required';

/** 422 is never used (ADR 0014 D1): a well-formed request Peable refuses is a 400. */
const STATUS: Record<TaxErrorCode, number> = {
  not_found: 404,
  invalid_tax_request: 400,
  invalid_tax_code: 400,
  invalid_registration: 400,
  registration_immutable: 409,
  tax_settings_not_active: 409,
  approval_incomplete: 400,
  approval_requires_provider: 409,
  customer_location_insufficient: 400,
  customer_location_conflicting: 400,
  customer_location_invalid: 400,
  customer_location_expired: 409,
  tax_calculation_unavailable: 503,
  tax_provider_registration_mismatch: 503,
  tax_registration_required: 400,
};

/** What each refusal means, for the error's human `message`; the machine
 * reason is the `code` beside it. */
const MESSAGE: Record<TaxErrorCode, string> = {
  not_found: 'No such tax object.',
  invalid_tax_request: 'The tax request is invalid.',
  invalid_tax_code: 'Unknown tax code.',
  invalid_registration: 'The tax registration is invalid.',
  registration_immutable: 'An approved or ended registration cannot be changed this way.',
  tax_settings_not_active: 'Tax settings have not been approved by the owner.',
  approval_incomplete: 'Tax settings are not complete enough to approve.',
  approval_requires_provider: 'Registered sales need a tax provider; this application has none.',
  customer_location_insufficient: 'The customer location evidence is insufficient.',
  customer_location_conflicting: 'The customer location evidence is conflicting.',
  customer_location_invalid: 'The tax provider could not use the customer location.',
  customer_location_expired: 'The customer location evidence has expired.',
  tax_calculation_unavailable: 'Tax could not be calculated right now.',
  tax_provider_registration_mismatch:
    'The tax provider does not collect where Peable is registered; nothing was quoted.',
  tax_registration_required:
    'The merchant does not sell to consumers here until it is registered for tax here.',
};

export class TaxError extends Error {
  readonly status: number;
  constructor(
    readonly code: TaxErrorCode,
    readonly detail?: string,
    /** The offending request field, in bracket notation, when there is one. */
    readonly param?: string,
  ) {
    super(detail ? `${MESSAGE[code]} ${detail}` : MESSAGE[code]);
    this.name = 'TaxError';
    this.status = STATUS[code];
  }
}

/**
 * Validate a tax request with its contract schema (`@peable.to/contracts`), or
 * throw the `invalid_tax_request` every Peable Tax refusal is answered with,
 * naming the first offending field.
 */
export function parseTaxRequest<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new TaxError(
      'invalid_tax_request',
      issue?.message,
      issue ? paramFromPath(issue.path) : undefined,
    );
  }
  return result.data;
}

/** Evidence stays usable for a day: long enough for one checkout, short
 * enough that a renewal brings its own. */
const EVIDENCE_LIFETIME_MS = 24 * 3600_000;
const MAX_CALCULATION_LIFETIME_MS = 24 * 3600_000;

/**
 * ADR 0027 D9: whether the merchant's `unregistered_consumer_sales.refuse_in`
 * names `country` — itself, or `EU` for an EU member state (the set an OSS
 * registration covers, so `EU` and OSS mean the same 27 countries).
 */
export function refusesUnregisteredSaleIn(
  refuseIn: readonly string[] | undefined,
  country: string,
): boolean {
  if (!refuseIn?.length) return false;
  return refuseIn.includes(country) || (refuseIn.includes('EU') && EU_MEMBER_STATES.has(country));
}

/** The evidence item that placed a buyer, for the refusal's `param`. */
export type PlacedBy = 'billing_address' | 'other';

/**
 * Where a buyer is, for the "may we sell here" rule (ADR 0027 D9). The country
 * Peable Tax would tax them in (the checkout's rule: the declared billing
 * country is enough); else, when the evidence is too thin for TAX but still
 * names a place, the billing country, or the one country every item agrees
 * on. A refusal needs a place, not a filing-grade proof: an EU payer whom only
 * the IP address places is still placed in the EU. `null`: nothing places them.
 */
function placeBuyer(
  raw: CreateTaxLocationEvidenceParams['evidence'],
): { country: string; state: string | null; placedBy: PlacedBy } | null {
  if (!raw.length) return null;
  const judged = evaluateEvidence(raw, undefined, { declaredCountryIsEnough: true });
  const billing = judged.items.find((item) => item.type === 'billing_address');
  const placedBy = (country: string): PlacedBy =>
    billing?.country === country ? 'billing_address' : 'other';
  if (judged.status === 'sufficient' && judged.country)
    return { country: judged.country, state: judged.state, placedBy: placedBy(judged.country) };
  if (billing)
    return { country: billing.country, state: billing.state, placedBy: 'billing_address' };
  const countries = new Set(judged.items.map((item) => item.country));
  const [only] = countries;
  if (countries.size !== 1 || !only) return null;
  const state = judged.items.find((item) => item.state !== null)?.state ?? null;
  return { country: only, state, placedBy: 'other' };
}

type SettingsRow = typeof taxSettings.$inferSelect;
type RegistrationRow = typeof taxRegistrations.$inferSelect;
type EvidenceRow = typeof taxLocationEvidence.$inferSelect;
type CalculationRow = typeof taxCalculations.$inferSelect;

/** Internal immutable inputs for a conditionally finalized invoice. Preparatory
 * location evidence/calculations are deliberately not part of this policy. */
export interface InvoiceTaxPolicy {
  readonly merchantId: string;
  readonly evaluatedAt: Date;
  readonly settings: SettingsRow | null;
  readonly registrations: readonly RegistrationRow[];
  readonly products: readonly (typeof taxProductCodes.$inferSelect)[];
  readonly provider: { readonly id: string; readonly livemode: boolean } | null;
}

/** Of `rows`, the approved registrations in force at `at` that cover the
 * location — the most specific (a state's) first, as the one cited. */
function coveringOf(
  rows: readonly RegistrationRow[],
  country: string,
  state: string | null,
  at: Date,
): RegistrationRow[] {
  return rows
    .filter(
      (row) =>
        row.approvedAt &&
        (!row.expiresAt || +row.expiresAt > +at) &&
        (!row.activeFrom || +row.activeFrom <= +at),
    )
    .filter((row) => registrationCovers(row, country, state))
    .sort((a, b) => Number(b.state !== null) - Number(a.state !== null));
}

/** Why a sale is refused under ADR 0027 D9: where the buyer was placed, and
 * by what; `null` country when nothing placed them. */
export interface UnregisteredSaleRefusal {
  readonly country: string | null;
  readonly placedBy: PlacedBy | null;
}

/** A report's filing window: `from` inclusive, `to` exclusive, Unix seconds (`taxReportQuery`). */
export interface TaxReportWindow {
  readonly from: number;
  readonly to: number;
}

export interface TaxServiceOptions {
  db: Database;
  /**
   * The platform's provider account, once per mode it holds a key for
   * (ADR 0017). Empty when none is configured; a merchant is only ever
   * calculated by the one whose `livemode` matches its environment.
   */
  providers?: readonly TaxProvider[];
  ipHashSalt?: string;
  now?: () => Date;
}

/**
 * Peable Tax. One instance per process; every method is scoped to the merchant
 * passed in, which the route resolved from its credential or dashboard access.
 */
export function createTaxService(options: TaxServiceOptions) {
  const { db } = options;
  const providers = options.providers ?? [];
  const now = options.now ?? (() => new Date());

  async function settingsRow(merchant: MerchantRow, tx: DatabaseOrTransaction = db) {
    const [row] = await tx
      .select()
      .from(taxSettings)
      .where(eq(taxSettings.merchantId, merchant.id));
    return row;
  }
  /** The provider this merchant's registered sales are calculated by, if any. */
  function providerFor(merchant: MerchantRow, row: SettingsRow | undefined) {
    if (row?.calculationAccount !== 'platform') return undefined;
    // Selected by the merchant's mode: a test merchant never reaches the live
    // provider account, and a production one never the test account.
    return providerInModeOf(merchant);
  }
  function providerInModeOf(merchant: MerchantRow) {
    return providers.find((each) => each.livemode === (merchant.environment === 'production'));
  }
  function settingsDto(merchant: MerchantRow, row: SettingsRow | undefined): TaxSettings {
    return {
      object: 'tax.settings',
      merchant_id: merchant.publicId,
      status: row?.status ?? 'draft',
      legal_name: row?.legalName ?? null,
      head_office: row?.headOffice ?? null,
      default_tax_code: row?.defaultTaxCode ?? DEFAULT_TAX_CODE,
      default_tax_behavior: row?.defaultTaxBehavior ?? 'exclusive',
      unregistered_consumer_sales: { refuse_in: row?.unregisteredConsumerSalesRefuseIn ?? [] },
      calculation_account: row?.calculationAccount ?? 'none',
      provider: providerFor(merchant, row)?.id ?? null,
      approved_at: toUnixOrNull(row?.approvedAt),
      approved_by: row?.approvedBy ?? null,
      updated_at: toUnixOrNull(row?.updatedAt),
    };
  }
  function registrationDto(row: RegistrationRow, at = now()): TaxRegistration {
    const status: TaxRegistration['status'] = !row.approvedAt
      ? 'pending_approval'
      : row.expiresAt && +row.expiresAt <= +at
        ? 'expired'
        : row.activeFrom && +row.activeFrom > +at
          ? 'scheduled'
          : 'active';
    return {
      object: 'tax.registration',
      id: row.publicId,
      country: row.country,
      state: row.state,
      scheme: row.scheme,
      registration_number: row.registrationNumber,
      active_from: toUnix(row.activeFrom ?? row.createdAt),
      expires_at: toUnixOrNull(row.expiresAt),
      status,
      approved_at: toUnixOrNull(row.approvedAt),
      provider_registration_ref: row.providerRef,
      created: toUnix(row.createdAt),
    };
  }
  function evidenceDto(merchant: MerchantRow, row: EvidenceRow): TaxLocationEvidence {
    return {
      object: 'tax.location_evidence',
      id: row.publicId,
      customer_ref: row.customerRef,
      status: row.status,
      rule: row.rule,
      country: row.country,
      state: row.state,
      items: row.items.map((item) => ({
        type: item.type as TaxLocationEvidence['items'][number]['type'],
        country: item.country,
        state: item.state,
      })),
      observed_at: toUnix(row.observedAt),
      expires_at: toUnix(row.expiresAt),
      livemode: merchant.livemode,
    };
  }
  /** Approved registrations in force at `at` that cover the location. */
  async function coveringRegistrations(
    merchant: MerchantRow,
    country: string,
    state: string | null,
    at: Date,
  ) {
    const rows = await db
      .select()
      .from(taxRegistrations)
      .where(
        and(
          eq(taxRegistrations.merchantId, merchant.id),
          isNotNull(taxRegistrations.approvedAt),
          or(isNull(taxRegistrations.expiresAt), gt(taxRegistrations.expiresAt, at)),
        ),
      );
    return coveringOf(rows, country, state, at);
  }

  const service = {
    async captureInvoicePolicy(
      merchant: MerchantRow,
      references: readonly string[],
      view: DatabaseOrTransaction,
    ): Promise<InvoiceTaxPolicy> {
      const { settings, registrations, products } = await readInvoiceTaxPolicy(
        view,
        merchant.id,
        references,
      );
      const provider = providerFor(merchant, settings ?? undefined);
      return {
        merchantId: merchant.id,
        evaluatedAt: now(),
        settings,
        registrations,
        products,
        provider: provider ? { id: provider.id, livemode: provider.livemode } : null,
      };
    },
    async getSettings(merchant: MerchantRow): Promise<TaxSettings> {
      return settingsDto(merchant, await settingsRow(merchant));
    },
    /** Any change returns the settings to draft: an approval covers what was approved. */
    async updateSettings(merchant: MerchantRow, raw: unknown): Promise<TaxSettings> {
      const input = parseTaxRequest(updateTaxSettingsParams, raw);
      if (input.default_tax_code !== undefined && !isKnownTaxCode(input.default_tax_code))
        throw new TaxError('invalid_tax_code', input.default_tax_code);
      const values = {
        ...(input.legal_name !== undefined ? { legalName: input.legal_name } : {}),
        ...(input.head_office !== undefined
          ? { headOffice: input.head_office as TaxAddress | null }
          : {}),
        ...(input.default_tax_code !== undefined ? { defaultTaxCode: input.default_tax_code } : {}),
        ...(input.default_tax_behavior !== undefined
          ? { defaultTaxBehavior: input.default_tax_behavior }
          : {}),
        // A refusal list is a settings edit like any other: back to draft
        // until the owner approves again (ADR 0011). Kept once per entry.
        ...(input.unregistered_consumer_sales !== undefined
          ? {
              unregisteredConsumerSalesRefuseIn: [
                ...new Set(input.unregistered_consumer_sales.refuse_in),
              ],
            }
          : {}),
      };
      const [row] = await db
        .insert(taxSettings)
        .values({ merchantId: merchant.id, ...values })
        .onConflictDoUpdate({
          target: taxSettings.merchantId,
          set: { ...values, status: 'draft', updatedAt: now() },
        })
        .returning();
      return settingsDto(merchant, row);
    },
    async listRegistrations(merchant: MerchantRow): Promise<TaxRegistration[]> {
      const rows = await db
        .select()
        .from(taxRegistrations)
        .where(eq(taxRegistrations.merchantId, merchant.id))
        .orderBy(asc(taxRegistrations.createdAt));
      return rows.map((row) => registrationDto(row));
    },
    async createRegistration(merchant: MerchantRow, raw: unknown): Promise<TaxRegistration> {
      const input = parseTaxRequest(createTaxRegistrationParams, raw);
      const state = input.state ?? null;
      const problem = validateRegistration(input.country, state, input.scheme);
      if (problem) throw new TaxError('invalid_registration', problem);
      const activeFrom = input.active_from !== undefined ? fromUnix(input.active_from) : null;
      const expiresAt =
        input.expires_at !== undefined && input.expires_at !== null
          ? fromUnix(input.expires_at)
          : null;
      if (expiresAt && +expiresAt <= +(activeFrom ?? now()))
        throw new TaxError('invalid_registration', 'expires_at must follow active_from');
      const [row] = await db
        .insert(taxRegistrations)
        .values({
          publicId: newId('taxreg'),
          merchantId: merchant.id,
          country: input.country,
          state,
          scheme: input.scheme,
          registrationNumber: input.registration_number ?? null,
          activeFrom,
          expiresAt,
        })
        .returning();
      if (!row) throw new Error('registration insert returned nothing');
      return registrationDto(row);
    },
    /** A pending registration is deleted; an approved one can only be ended. */
    async deleteRegistration(merchant: MerchantRow, publicId: string): Promise<void> {
      const deleted = await db
        .delete(taxRegistrations)
        .where(
          and(
            eq(taxRegistrations.merchantId, merchant.id),
            eq(taxRegistrations.publicId, publicId),
            isNull(taxRegistrations.approvedAt),
          ),
        )
        .returning({ id: taxRegistrations.id });
      if (!deleted.length) {
        const [exists] = await db
          .select({ id: taxRegistrations.id })
          .from(taxRegistrations)
          .where(
            and(
              eq(taxRegistrations.merchantId, merchant.id),
              eq(taxRegistrations.publicId, publicId),
            ),
          );
        throw new TaxError(exists ? 'registration_immutable' : 'not_found');
      }
    },
    /** End a registration at `expiresAt`. The provider mirror is ended too,
     * unless another merchant on the same provider account still relies on it. */
    async endRegistration(
      merchant: MerchantRow,
      publicId: string,
      raw: unknown,
    ): Promise<TaxRegistration> {
      const input = parseTaxRequest(endTaxRegistrationParams, raw);
      const expiresAt = fromUnix(input.expires_at);
      const [row] = await db
        .select()
        .from(taxRegistrations)
        .where(
          and(
            eq(taxRegistrations.merchantId, merchant.id),
            eq(taxRegistrations.publicId, publicId),
          ),
        );
      if (!row) throw new TaxError('not_found');
      if (row.expiresAt && +row.expiresAt <= +now()) throw new TaxError('registration_immutable');
      if (+expiresAt < +now() - 60_000 || (row.activeFrom && +expiresAt <= +row.activeFrom))
        throw new TaxError('invalid_registration', 'expires_at cannot be in the past');
      const settings = await settingsRow(merchant);
      const calculating = providerFor(merchant, settings);
      if (row.providerRef && calculating?.endRegistration) {
        const [shared] = await db
          .select({ id: taxRegistrations.id })
          .from(taxRegistrations)
          .where(
            and(
              eq(taxRegistrations.providerRef, row.providerRef),
              ne(taxRegistrations.id, row.id),
              isNotNull(taxRegistrations.approvedAt),
              or(isNull(taxRegistrations.expiresAt), gt(taxRegistrations.expiresAt, expiresAt)),
            ),
          )
          .limit(1);
        if (!shared) {
          try {
            await calculating.endRegistration(row.providerRef, expiresAt);
          } catch (error) {
            throw new TaxError(
              'tax_calculation_unavailable',
              error instanceof TaxProviderUnavailableError ? error.reason : 'provider_failed',
            );
          }
        }
      }
      const [updated] = await db
        .update(taxRegistrations)
        .set({ expiresAt, updatedAt: now() })
        .where(eq(taxRegistrations.id, row.id))
        .returning();
      if (!updated) throw new TaxError('not_found');
      return registrationDto(updated);
    },
    async listProductCodes(merchant: MerchantRow): Promise<TaxProductCode[]> {
      const rows = await db
        .select()
        .from(taxProductCodes)
        .where(eq(taxProductCodes.merchantId, merchant.id))
        .orderBy(asc(taxProductCodes.productRef));
      return rows.map(productCodeDto);
    },
    async setProductCode(
      merchant: MerchantRow,
      ref: string,
      raw: unknown,
    ): Promise<TaxProductCode> {
      const reference = parseTaxRequest(taxProductRefParam, ref);
      const { tax_code: taxCode } = parseTaxRequest(setTaxProductCodeParams, raw);
      if (!isKnownTaxCode(taxCode)) throw new TaxError('invalid_tax_code', taxCode);
      const [row] = await db
        .insert(taxProductCodes)
        .values({ merchantId: merchant.id, productRef: reference, taxCode })
        .onConflictDoUpdate({
          target: [taxProductCodes.merchantId, taxProductCodes.productRef],
          set: { taxCode, updatedAt: now() },
        })
        .returning();
      if (!row) throw new Error('product code upsert returned nothing');
      return productCodeDto(row);
    },
    /**
     * The owner's approval: activates the settings and every pending
     * registration, in one act. For an official Oxy application the platform's
     * provider account calculates; its head office and each registration are
     * mirrored there first, so approval either takes effect everywhere or
     * nowhere.
     */
    async approve(
      merchant: MerchantRow,
      approval: { userId: string; officialApplication: boolean },
    ): Promise<{ settings: TaxSettings; registrations: TaxRegistration[] }> {
      const current = await settingsRow(merchant);
      if (!current?.legalName || !current.headOffice)
        throw new TaxError('approval_incomplete', 'legal name and head office are required');
      const pending = await db
        .select()
        .from(taxRegistrations)
        .where(
          and(eq(taxRegistrations.merchantId, merchant.id), isNull(taxRegistrations.approvedAt)),
        );
      const live = await db
        .select({ id: taxRegistrations.id })
        .from(taxRegistrations)
        .where(
          and(
            eq(taxRegistrations.merchantId, merchant.id),
            isNotNull(taxRegistrations.approvedAt),
            or(isNull(taxRegistrations.expiresAt), gt(taxRegistrations.expiresAt, now())),
          ),
        );
      const account =
        approval.officialApplication && providerInModeOf(merchant) ? 'platform' : 'none';
      const calculating = providerFor(merchant, { ...current, calculationAccount: account });
      if ((pending.length || live.length) && !calculating)
        throw new TaxError('approval_requires_provider');
      const mirrored = new Map<string, string>();
      if (calculating) {
        for (const row of pending)
          if (!stripeRegistrationOptions(row))
            throw new TaxError(
              'invalid_registration',
              `${row.country} ${row.scheme} is not supported`,
            );
        try {
          await calculating.ensureHeadOffice?.(current.headOffice);
          for (const row of pending) {
            if (!calculating.syncRegistration) break;
            const { providerRef } = await calculating.syncRegistration({
              country: row.country,
              state: row.state,
              scheme: row.scheme,
              activeFrom: row.activeFrom ?? now(),
              expiresAt: row.expiresAt,
            });
            mirrored.set(row.id, providerRef);
          }
        } catch (error) {
          throw new TaxError(
            'tax_calculation_unavailable',
            error instanceof TaxProviderUnavailableError ? error.reason : 'provider_failed',
          );
        }
      }
      const at = now();
      await db.transaction(async (tx) => {
        await tx
          .update(taxSettings)
          .set({
            status: 'active',
            approvedAt: at,
            approvedBy: approval.userId,
            calculationAccount: account,
            updatedAt: at,
          })
          .where(
            and(
              eq(taxSettings.merchantId, merchant.id),
              eq(taxSettings.updatedAt, current.updatedAt),
            ),
          );
        const [check] = await tx
          .select()
          .from(taxSettings)
          .where(eq(taxSettings.merchantId, merchant.id));
        // Settings edited while this approval ran: approve what is there, again.
        if (check?.approvedAt?.getTime() !== at.getTime())
          throw new TaxError('approval_incomplete', 'settings changed during approval');
        for (const row of pending)
          await tx
            .update(taxRegistrations)
            .set({
              approvedAt: at,
              approvedBy: approval.userId,
              activeFrom: row.activeFrom ?? at,
              providerRef: mirrored.get(row.id) ?? null,
              updatedAt: at,
            })
            .where(and(eq(taxRegistrations.id, row.id), isNull(taxRegistrations.approvedAt)));
      });
      return {
        settings: await service.getSettings(merchant),
        registrations: await service.listRegistrations(merchant),
      };
    },
    async recordEvidence(
      merchant: MerchantRow,
      raw: unknown,
      /** Internal callers only (the checkout); a route's body never carries these. */
      evidenceOptions?: EvidenceOptions,
    ): Promise<TaxLocationEvidence> {
      const input = parseTaxRequest(createTaxLocationEvidenceParams, raw);
      const judged = evaluateEvidence(input.evidence, options.ipHashSalt, evidenceOptions);
      const observedAt = now();
      const [row] = await db
        .insert(taxLocationEvidence)
        .values({
          publicId: newId('taxloc'),
          merchantId: merchant.id,
          customerRef: input.customer_ref,
          status: judged.status,
          rule: judged.rule,
          country: judged.country,
          state: judged.state,
          items: judged.items,
          observedAt,
          expiresAt: new Date(+observedAt + EVIDENCE_LIFETIME_MS),
        })
        .returning();
      if (!row) throw new Error('evidence insert returned nothing');
      return evidenceDto(merchant, row);
    },
    async retrieveEvidence(merchant: MerchantRow, publicId: string): Promise<TaxLocationEvidence> {
      const [row] = await db
        .select()
        .from(taxLocationEvidence)
        .where(
          and(
            eq(taxLocationEvidence.merchantId, merchant.id),
            eq(taxLocationEvidence.publicId, publicId),
          ),
        );
      if (!row) throw new TaxError('not_found');
      return evidenceDto(merchant, row);
    },
    /**
     * ADR 0027 D9, "may we sell here": the refusal when the merchant's
     * `unregistered_consumer_sales.refuse_in` names where the buyer is and no
     * approved registration of the merchant covers them — else `null`.
     *
     * It is a selling rule, not a pricing one, so it holds with automatic tax
     * off too, from the same evidence Peable Tax reads (the checkout's billing
     * address and connection country; the billing engine's customer address and
     * card country). A sale of only nontaxable lines needs no registration and
     * is never refused. A merchant that refuses somewhere and cannot place the
     * buyer at all refuses (fail closed): an unplaced buyer may be anywhere.
     * With automatic tax on, {@link calculate} refuses the same sales.
     *
     * Reads the stored list whatever the settings' status: an edit returns
     * the settings to `draft` like any other, but a refusal narrows what can
     * be sold, so it never waits for an approval to take effect.
     */
    async unregisteredSaleRefusal(
      merchant: MerchantRow,
      input: {
        /** Raw evidence items; any that do not parse place nobody. */
        readonly evidence: readonly unknown[];
        /** Each sold line's tax code; `null` is the merchant's default. */
        readonly taxCodes: readonly (string | null)[];
        readonly invoicePolicy?: InvoiceTaxPolicy;
      },
    ): Promise<UnregisteredSaleRefusal | null> {
      const snapshot = input.invoicePolicy;
      if (snapshot && snapshot.merchantId !== merchant.id)
        throw new TaxError('invalid_tax_request');
      const settings = snapshot ? (snapshot.settings ?? undefined) : await settingsRow(merchant);
      const refuseIn = settings?.unregisteredConsumerSalesRefuseIn ?? [];
      if (!refuseIn.length) return null;
      const taxable = input.taxCodes.some(
        (code) => (code ?? settings?.defaultTaxCode ?? DEFAULT_TAX_CODE) !== NONTAXABLE_TAX_CODE,
      );
      if (!taxable) return null;
      const parsed = taxLocationEvidenceItemsParam.safeParse(input.evidence);
      const place = parsed.success ? placeBuyer(parsed.data) : null;
      if (!place) return { country: null, placedBy: null };
      if (!refusesUnregisteredSaleIn(refuseIn, place.country)) return null;
      const at = snapshot?.evaluatedAt ?? now();
      const covering = snapshot
        ? coveringOf(snapshot.registrations, place.country, place.state, at)
        : await coveringRegistrations(merchant, place.country, place.state, at);
      if (covering.length) return null;
      return { country: place.country, placedBy: place.placedBy };
    },
    /**
     * Calculate and freeze. `requireActive` is the checkout gate: a merchant
     * whose owner has not approved its tax settings cannot price a sale. The
     * dashboard's preview passes false.
     */
    async calculate(
      merchant: MerchantRow,
      /** Typed for internal callers; a route's body is parsed the same either way. */
      raw: CreateTaxCalculationParams,
      opts: { requireActive: boolean; invoicePolicy?: InvoiceTaxPolicy },
    ): Promise<TaxCalculation> {
      const input = parseTaxRequest(createTaxCalculationParams, raw);
      const currency = input.currency.toUpperCase();
      const snapshot = opts.invoicePolicy;
      if (snapshot && snapshot.merchantId !== merchant.id)
        throw new TaxError('invalid_tax_request');
      const settings = snapshot ? (snapshot.settings ?? undefined) : await settingsRow(merchant);
      if (opts.requireActive && settings?.status !== 'active')
        throw new TaxError('tax_settings_not_active');
      const [evidence] = await db
        .select()
        .from(taxLocationEvidence)
        .where(
          and(
            eq(taxLocationEvidence.merchantId, merchant.id),
            eq(taxLocationEvidence.publicId, input.customer_location_evidence_id),
          ),
        );
      if (!evidence) throw new TaxError('not_found');
      if (evidence.status === 'insufficient') throw new TaxError('customer_location_insufficient');
      if (evidence.status === 'conflicting') throw new TaxError('customer_location_conflicting');
      const at = snapshot?.evaluatedAt ?? now();
      if (+evidence.expiresAt <= +at || !evidence.country)
        throw new TaxError('customer_location_expired');
      const country = evidence.country;
      const products = snapshot
        ? snapshot.products
        : await db
            .select()
            .from(taxProductCodes)
            .where(
              and(
                eq(taxProductCodes.merchantId, merchant.id),
                inArray(
                  taxProductCodes.productRef,
                  input.line_items.map((line) => line.reference),
                ),
              ),
            );
      const lines = input.line_items.map((line) => {
        const taxCode =
          line.tax_code ??
          products.find((product) => product.productRef === line.reference)?.taxCode ??
          settings?.defaultTaxCode ??
          DEFAULT_TAX_CODE;
        if (!isKnownTaxCode(taxCode)) throw new TaxError('invalid_tax_code', taxCode);
        return {
          reference: line.reference,
          amount: BigInt(line.amount),
          quantity: line.quantity ?? 1,
          taxCode,
          taxBehavior: (line.tax_behavior ??
            settings?.defaultTaxBehavior ??
            'exclusive') as TaxBehavior,
        };
      });
      const publicId = newId('taxcalc');
      const taxable = lines.filter((line) => line.taxCode !== NONTAXABLE_TAX_CODE);
      const [registration] = taxable.length
        ? snapshot
          ? coveringOf(snapshot.registrations, country, evidence.state, at)
          : await coveringRegistrations(merchant, country, evidence.state, at)
        : [];
      let collection: TaxCalculation['collection'];
      let providerId: string | null = null;
      let providerRef: string | null = null;
      let providerExpiry: Date | null = null;
      let computed: TaxCalculationLineItem[];
      /** The wire line for an internal one, before its tax is known. */
      const wireLine = (line: (typeof lines)[number]) => ({
        reference: line.reference,
        quantity: line.quantity,
        tax_code: line.taxCode,
        tax_behavior: line.taxBehavior,
        amount: line.amount.toString(),
      });
      const untaxed = (line: (typeof lines)[number], reason: string): TaxCalculationLineItem => ({
        ...wireLine(line),
        amount_tax: '0',
        amount_net: line.amount.toString(),
        breakdown: [
          {
            country,
            state: evidence.state,
            level: null,
            display_name: null,
            tax_type: null,
            rate_percentage: null,
            taxable_amount: '0',
            amount: '0',
            inclusive: line.taxBehavior === 'inclusive',
            taxability_reason: reason,
          },
        ],
      });
      if (!taxable.length) {
        collection = 'nontaxable';
        computed = lines.map((line) => untaxed(line, 'product_nontaxable'));
      } else if (!registration) {
        // Not registered where the merchant refuses to sell unregistered
        // (ADR 0027 D9): no sale, so no price either.
        if (refusesUnregisteredSaleIn(settings?.unregisteredConsumerSalesRefuseIn, country))
          throw new TaxError('tax_registration_required', country);
        // Deterministic: not registered where the customer is, so no tax is
        // collected — and the calculation records exactly that.
        collection = 'not_registered';
        computed = lines.map((line) =>
          untaxed(
            line,
            line.taxCode === NONTAXABLE_TAX_CODE ? 'product_nontaxable' : 'not_registered',
          ),
        );
      } else {
        collection = 'collect';
        const calculating = providerFor(merchant, settings);
        if (
          snapshot &&
          (snapshot.provider?.id !== calculating?.id ||
            snapshot.provider?.livemode !== calculating?.livemode)
        )
          throw new TaxError('tax_calculation_unavailable', 'provider_changed');
        if (!calculating) throw new TaxError('tax_calculation_unavailable', 'no_provider');
        const billing = evidence.items.find(
          (item) => item.type === 'billing_address' && item.country === country,
        );
        let answer: Awaited<ReturnType<TaxProvider['calculate']>>;
        try {
          answer = await calculating.calculate({
            currency,
            customer: {
              country,
              state: evidence.state,
              postal_code: billing?.postalCode ?? null,
              city: billing?.city ?? null,
              line1: billing?.line1 ?? null,
              line2: billing?.line2 ?? null,
            },
            shipFrom: null,
            lineItems: lines,
            idempotencyKey: `peable-tax:${publicId}`,
          });
        } catch (error) {
          if (error instanceof TaxCustomerLocationInvalidError)
            throw new TaxError('customer_location_invalid');
          throw new TaxError(
            'tax_calculation_unavailable',
            error instanceof TaxProviderUnavailableError ? error.reason : 'provider_failed',
          );
        }
        if (answer.livemode !== calculating.livemode)
          throw new TaxError('tax_calculation_unavailable', 'mode_mismatch');
        computed = lines.map((line) => {
          const got = answer.lineItems.find((candidate) => candidate.reference === line.reference);
          if (
            !got ||
            got.amount !== line.amount ||
            got.taxBehavior !== line.taxBehavior ||
            got.amountTax < 0n ||
            (line.taxBehavior === 'inclusive' && got.amountTax > line.amount)
          )
            throw new TaxError('tax_calculation_unavailable', 'inconsistent_answer');
          const net = line.taxBehavior === 'inclusive' ? line.amount - got.amountTax : line.amount;
          return {
            ...wireLine(line),
            amount_tax: got.amountTax.toString(),
            amount_net: net.toString(),
            breakdown: got.breakdown,
          };
        });
        const reasons = computed
          .filter((line) => line.tax_code !== NONTAXABLE_TAX_CODE)
          .flatMap((line) => line.breakdown.map((entry) => entry.taxability_reason));
        // Registered here per Peable, unregistered per the provider: collecting
        // nothing would under-collect silently, so nothing is quoted.
        if (!reasons.length || reasons.every((reason) => reason === 'not_collecting'))
          throw new TaxError('tax_provider_registration_mismatch', registration.publicId);
        if (reasons.includes('not_supported'))
          throw new TaxError('tax_calculation_unavailable', 'jurisdiction_not_supported');
        providerId = calculating.id;
        providerRef = answer.providerRef;
        providerExpiry = answer.expiresAt;
      }
      const taxAmountExclusive = sumOf(
        computed.filter((line) => line.tax_behavior === 'exclusive'),
        (line) => line.amount_tax,
      );
      const taxAmountInclusive = sumOf(
        computed.filter((line) => line.tax_behavior === 'inclusive'),
        (line) => line.amount_tax,
      );
      const amountNet = sumOf(computed, (line) => line.amount_net);
      const amountTotal = sumOf(computed, (line) => line.amount) + taxAmountExclusive;
      const expiresAt = new Date(
        Math.min(
          +evidence.expiresAt,
          +at + MAX_CALCULATION_LIFETIME_MS,
          providerExpiry ? +providerExpiry : Number.POSITIVE_INFINITY,
        ),
      );
      const result: TaxCalculation = {
        object: 'tax.calculation',
        id: publicId,
        currency,
        collection,
        registration_id: registration?.publicId ?? null,
        provider: providerId,
        provider_calculation_ref: providerRef,
        customer_location_evidence_id: evidence.publicId,
        country,
        state: evidence.state,
        amount_total: amountTotal.toString(),
        amount_net: amountNet.toString(),
        tax_amount_exclusive: taxAmountExclusive.toString(),
        tax_amount_inclusive: taxAmountInclusive.toString(),
        line_items: computed,
        tax_date: toUnix(at),
        created: toUnix(at),
        expires_at: toUnix(expiresAt),
        livemode: merchant.livemode,
      };
      await db.insert(taxCalculations).values({
        publicId,
        merchantId: merchant.id,
        evidenceId: evidence.id,
        registrationId: collection === 'collect' ? (registration?.id ?? null) : null,
        collection,
        currency,
        country,
        state: evidence.state,
        provider: providerId,
        providerRef,
        result,
        expiresAt,
      });
      return result;
    },
    async retrieveCalculation(merchant: MerchantRow, publicId: string): Promise<TaxCalculation> {
      const [row] = await db
        .select()
        .from(taxCalculations)
        .where(
          and(eq(taxCalculations.merchantId, merchant.id), eq(taxCalculations.publicId, publicId)),
        );
      if (!row) throw new TaxError('not_found');
      return row.result;
    },
    /** A `taxtxn_…` cursor's primary key, inside the merchant's scope; `null` when it names nothing there. */
    async findTransactionKey(merchant: MerchantRow, publicId: string): Promise<string | null> {
      const [row] = await db
        .select({ id: taxTransactions.id })
        .from(taxTransactions)
        .where(
          and(eq(taxTransactions.merchantId, merchant.id), eq(taxTransactions.publicId, publicId)),
        );
      return row?.id ?? null;
    },
    /**
     * One page of `GET /v1/tax/transactions`, newest first like every list
     * (`db/keyset.ts`). `created[...]` filters `committed_at` — the tax date a
     * filing period is judged by, which is what a caller narrowing by date
     * means here.
     */
    async listTransactions(
      merchant: MerchantRow,
      page: KeysetPage,
    ): Promise<{ data: TaxTransaction[]; hasMore: boolean }> {
      const walk = keyset(taxTransactions.id, taxTransactions.committedAt, page);
      const original = alias(taxTransactions, 'original');
      const rows = await db
        .select({
          transaction: taxTransactions,
          calculation: taxCalculations,
          originalPublicId: original.publicId,
        })
        .from(taxTransactions)
        .innerJoin(taxCalculations, eq(taxCalculations.id, taxTransactions.calculationId))
        .leftJoin(original, eq(original.id, taxTransactions.reversalOfId))
        .where(and(eq(taxTransactions.merchantId, merchant.id), walk.where))
        .orderBy(walk.orderBy)
        .limit(walk.limit);
      return walk.finish(rows.map(transactionDto));
    },
    /**
     * Record a refund the rail cannot report itself: a FairCoin payment is
     * refunded from the seller's own wallet, so the merchant says so here.
     * `amount` is the gross refunded; omitted, whatever is not yet reversed.
     * A repeated `reference` answers the reversal it already made. Card
     * refunds and credit notes are observed from the provider and never
     * entered by hand, so the two cannot double-count one refund.
     */
    async createReversal(
      merchant: MerchantRow,
      originalPublicId: string,
      raw: unknown,
    ): Promise<TaxTransaction> {
      const input = parseTaxRequest(createTaxReversalParams, raw);
      const [original] = await db
        .select()
        .from(taxTransactions)
        .where(
          and(
            eq(taxTransactions.merchantId, merchant.id),
            eq(taxTransactions.publicId, originalPublicId),
            isNull(taxTransactions.reversalOfId),
          ),
        );
      if (!original) throw new TaxError('not_found');
      if (original.rail === 'stripe')
        throw new TaxError(
          'invalid_tax_request',
          'card refunds and credit notes are reversed from the provider',
        );
      // An Orbit invoice (ADR 0018) is reversed by its own credit notes and
      // proration credits; a hand-entered reversal would count one twice.
      if (original.rail === 'orbit')
        throw new TaxError(
          'invalid_tax_request',
          'an Orbit invoice is reversed by its credit notes; issue one instead',
        );
      const row = await reverseTaxTransaction(db, {
        originalId: original.id,
        reference: input.reference,
        reversedAt: now(),
        target: (reversed, total) =>
          input.amount === undefined ? total : reversed + BigInt(input.amount),
      });
      if (!row) throw new TaxError('invalid_tax_request', 'nothing left to reverse');
      return row;
    },
    /** Totals per jurisdiction, registration, tax type and rate — the lines a
     * return (an OSS return, a state filing) is prepared from. */
    async report(merchant: MerchantRow, input: TaxReportWindow): Promise<TaxReport> {
      const schemes = new Map(
        (
          await db
            .select({ publicId: taxRegistrations.publicId, scheme: taxRegistrations.scheme })
            .from(taxRegistrations)
            .where(eq(taxRegistrations.merchantId, merchant.id))
        ).map((row) => [row.publicId, row.scheme]),
      );
      // Each row's amounts are summed exactly and spelled once, at the end.
      const rows = new Map<
        string,
        {
          row: Omit<TaxReportRow, 'taxable_amount' | 'tax_amount'>;
          taxable: bigint;
          tax: bigint;
        }
      >();
      let cursor: string | undefined;
      for (;;) {
        const page = await transactionsBetween(
          db,
          merchant.id,
          { ...input, starting_after: cursor },
          1000,
        );
        for (const row of page) {
          const calculation = row.calculation.result;
          // A reversal nets into its original's rows with its own signed lines.
          const reversal = row.transaction.reversal;
          const lineItems = reversal ? reversal.line_items : calculation.line_items;
          for (const line of lineItems)
            for (const entry of line.breakdown) {
              const key = JSON.stringify([
                entry.country,
                entry.state,
                calculation.registration_id,
                calculation.collection,
                entry.tax_type,
                entry.rate_percentage,
                calculation.currency,
              ]);
              const existing = rows.get(key) ?? {
                row: {
                  country: entry.country,
                  state: entry.state,
                  registration_id: calculation.registration_id,
                  scheme: calculation.registration_id
                    ? (schemes.get(calculation.registration_id) ?? null)
                    : null,
                  collection: calculation.collection,
                  tax_type: entry.tax_type,
                  rate_percentage: entry.rate_percentage,
                  currency: calculation.currency,
                  transactions: 0,
                  reversals: 0,
                },
                taxable: 0n,
                tax: 0n,
              };
              existing.taxable += BigInt(entry.taxable_amount);
              existing.tax += BigInt(entry.amount);
              rows.set(key, existing);
            }
          // Count each transaction once per row it contributes to.
          const keys = new Set(
            lineItems.flatMap((line) =>
              line.breakdown.map((entry) =>
                JSON.stringify([
                  entry.country,
                  entry.state,
                  calculation.registration_id,
                  calculation.collection,
                  entry.tax_type,
                  entry.rate_percentage,
                  calculation.currency,
                ]),
              ),
            ),
          );
          for (const key of keys) {
            const existing = rows.get(key)?.row;
            if (existing && reversal) existing.reversals += 1;
            else if (existing) existing.transactions += 1;
          }
        }
        if (page.length < 1000) break;
        cursor = page.at(-1)?.transaction.publicId;
      }
      return {
        object: 'tax.report',
        from: input.from,
        to: input.to,
        rows: [...rows.values()]
          .map(
            ({ row, taxable, tax }): TaxReportRow => ({
              ...row,
              taxable_amount: taxable.toString(),
              tax_amount: tax.toString(),
            }),
          )
          .sort(
            (a, b) =>
              a.country.localeCompare(b.country) ||
              (a.state ?? '').localeCompare(b.state ?? '') ||
              (a.rate_percentage ?? '').localeCompare(b.rate_percentage ?? ''),
          ),
      };
    },
  };
  return service;
}
export type TaxService = ReturnType<typeof createTaxService>;

async function transactionsBetween(
  db: Database,
  merchantId: string,
  input: { from: number; to: number; starting_after?: string },
  limit: number,
) {
  let after: Date | undefined;
  let afterId: string | undefined;
  if (input.starting_after) {
    const [anchor] = await db
      .select({ committedAt: taxTransactions.committedAt, id: taxTransactions.id })
      .from(taxTransactions)
      .where(
        and(
          eq(taxTransactions.merchantId, merchantId),
          eq(taxTransactions.publicId, input.starting_after),
        ),
      );
    if (!anchor) throw new TaxError('not_found');
    after = anchor.committedAt;
    afterId = anchor.id;
  }
  const original = alias(taxTransactions, 'original');
  return db
    .select({
      transaction: taxTransactions,
      calculation: taxCalculations,
      originalPublicId: original.publicId,
    })
    .from(taxTransactions)
    .innerJoin(taxCalculations, eq(taxCalculations.id, taxTransactions.calculationId))
    .leftJoin(original, eq(original.id, taxTransactions.reversalOfId))
    .where(
      and(
        eq(taxTransactions.merchantId, merchantId),
        gte(taxTransactions.committedAt, fromUnix(input.from)),
        lt(taxTransactions.committedAt, fromUnix(input.to)),
        after && afterId
          ? or(
              gt(taxTransactions.committedAt, after),
              and(eq(taxTransactions.committedAt, after), gt(taxTransactions.id, afterId)),
            )
          : undefined,
      ),
    )
    .orderBy(asc(taxTransactions.committedAt), asc(taxTransactions.id))
    .limit(limit);
}

function productCodeDto(row: typeof taxProductCodes.$inferSelect): TaxProductCode {
  return {
    object: 'tax.product',
    product_ref: row.productRef,
    tax_code: row.taxCode,
    updated_at: toUnix(row.updatedAt),
  };
}

function transactionDto(row: {
  transaction: typeof taxTransactions.$inferSelect;
  calculation: CalculationRow;
  originalPublicId?: string | null;
}): TaxTransaction {
  return {
    object: 'tax.transaction',
    id: row.transaction.publicId,
    type: row.transaction.reversal ? 'reversal' : 'transaction',
    calculation_id: row.calculation.publicId,
    reference: row.transaction.reference,
    rail: row.transaction.rail,
    committed_at: toUnix(row.transaction.committedAt),
    reversal_of: row.originalPublicId ?? null,
    reversal: row.transaction.reversal ?? null,
    calculation: row.calculation.result,
  };
}

/**
 * Record that a calculation priced an accepted payment — on the caller's
 * transaction, so the payment's acceptance and its tax record commit
 * together. Idempotent: a calculation or a rail reference commits once.
 */
export async function commitTaxTransaction(
  tx: DatabaseOrTransaction,
  input: {
    calculationPublicId: string;
    reference: string;
    rail: string;
    committedAt: Date;
    /** The rail's payment object (a card `pi_…`), so a refund finds the sale. */
    providerPaymentRef?: string;
  },
): Promise<void> {
  const [calculation] = await tx
    .select({ id: taxCalculations.id, merchantId: taxCalculations.merchantId })
    .from(taxCalculations)
    .where(eq(taxCalculations.publicId, input.calculationPublicId));
  // A quote that predates Peable Tax names no calculation: nothing to commit.
  if (!calculation) return;
  await tx
    .insert(taxTransactions)
    .values({
      publicId: newId('taxtxn'),
      merchantId: calculation.merchantId,
      calculationId: calculation.id,
      reference: input.reference,
      rail: input.rail,
      committedAt: input.committedAt,
      providerPaymentRef: input.providerPaymentRef ?? null,
    })
    .onConflictDoNothing();
}

/** The exact sum of the base-unit strings `amount` picks out of `items`. */
function sumOf<T>(items: readonly T[], amount: (item: T) => string): bigint {
  return items.reduce((total, item) => total + BigInt(amount(item)), 0n);
}

/** Round `value × numerator / denominator` half away from zero; `numerator`
 * and `denominator` are non-negative. */
function scaled(value: bigint, numerator: bigint, denominator: bigint): bigint {
  const sign = value < 0n ? -1n : 1n;
  const magnitude = sign * value * numerator;
  return sign * ((2n * magnitude + denominator) / (2n * denominator));
}

/** What a cumulative reversal of `reversed` out of `total` gives back, line by
 * line. Always cumulative, so the parts of several partial reversals add up to
 * exactly the original once everything is reversed. */
function cumulativeLines(calculation: TaxCalculation, reversed: bigint) {
  const total = BigInt(calculation.amount_total);
  return calculation.line_items.map((line) => {
    const breakdown = line.breakdown.map((entry) => ({
      taxable: scaled(BigInt(entry.taxable_amount), reversed, total),
      tax: scaled(BigInt(entry.amount), reversed, total),
    }));
    const amountTax = breakdown.reduce((sum, entry) => sum + entry.tax, 0n);
    const gross = scaled(
      BigInt(line.amount) + (line.tax_behavior === 'exclusive' ? BigInt(line.amount_tax) : 0n),
      reversed,
      total,
    );
    return { line, breakdown, amountTax, gross };
  });
}

/**
 * Reverse (part of) a committed transaction. `target` names the CUMULATIVE
 * gross that should stand reversed once this call is done, given what is
 * reversed already and the original's total; the row written is the
 * difference, so an observer that re-reads the provider's cumulative refunds
 * converges no matter how often it runs, and a target below what is reversed
 * reinstates the difference (a refund that failed after it succeeded).
 *
 * Serialized on the original row. Answers the reversal made under `reference`
 * if there already is one, and null when there is nothing to write.
 */
export async function reverseTaxTransaction(
  db: DatabaseOrTransaction,
  input: {
    originalId: string;
    /** The reversal's own reference, or one minted from its sequence number. */
    reference: string | ((sequence: number) => string);
    reversedAt: Date;
    target: (reversed: bigint, total: bigint) => bigint;
  },
): Promise<TaxTransaction | null> {
  return db.transaction(async (tx) => {
    const [original] = await tx
      .select()
      .from(taxTransactions)
      .where(and(eq(taxTransactions.id, input.originalId), isNull(taxTransactions.reversalOfId)))
      .for('update');
    if (!original) throw new TaxError('not_found');
    const [calculation] = await tx
      .select()
      .from(taxCalculations)
      .where(eq(taxCalculations.id, original.calculationId));
    if (!calculation) throw new TaxError('not_found');
    const existing = await tx
      .select()
      .from(taxTransactions)
      .where(eq(taxTransactions.reversalOfId, original.id));
    const reference =
      typeof input.reference === 'string' ? input.reference : input.reference(existing.length + 1);
    const same = existing.find((row) => row.reference === reference);
    if (same)
      return transactionDto({
        transaction: same,
        calculation,
        originalPublicId: original.publicId,
      });
    const total = BigInt(calculation.result.amount_total);
    const reversed = -existing.reduce(
      (sum, row) => sum + BigInt(row.reversal?.amount_total ?? '0'),
      0n,
    );
    const target = input.target(reversed, total);
    if (target < 0n || target > total)
      throw new TaxError('invalid_tax_request', 'a reversal cannot exceed the original');
    if (target === reversed || total === 0n) return null;
    const before = cumulativeLines(calculation.result, reversed);
    const after = cumulativeLines(calculation.result, target);
    // Negative: what this reversal gives back (positive when it reinstates).
    const lineItems: TaxCalculationLineItem[] = after.map((now, index) => {
      const was = before[index];
      if (!was) throw new Error('reversal lines diverged');
      const amountTax = was.amountTax - now.amountTax;
      const gross = was.gross - now.gross;
      return {
        ...now.line,
        amount: (gross - (now.line.tax_behavior === 'exclusive' ? amountTax : 0n)).toString(),
        amount_tax: amountTax.toString(),
        amount_net: (gross - amountTax).toString(),
        breakdown: now.line.breakdown.map((entry, at) => {
          const prior = was.breakdown[at];
          const current = now.breakdown[at];
          if (!prior || !current) throw new Error('reversal breakdown diverged');
          return {
            ...entry,
            taxable_amount: (prior.taxable - current.taxable).toString(),
            amount: (prior.tax - current.tax).toString(),
          };
        }),
      };
    });
    const taxAmount = sumOf(lineItems, (line) => line.amount_tax);
    const amountNet = sumOf(lineItems, (line) => line.amount_net);
    const reversal: TaxTransactionReversal = {
      amount_total: (amountNet + taxAmount).toString(),
      amount_net: amountNet.toString(),
      tax_amount: taxAmount.toString(),
      line_items: lineItems,
    };
    const [row] = await tx
      .insert(taxTransactions)
      .values({
        publicId: newId('taxtxn'),
        merchantId: original.merchantId,
        calculationId: original.calculationId,
        reference,
        rail: original.rail,
        committedAt: input.reversedAt,
        reversalOfId: original.id,
        reversal,
      })
      .returning();
    if (!row) throw new Error('reversal insert returned nothing');
    return transactionDto({ transaction: row, calculation, originalPublicId: original.publicId });
  });
}
