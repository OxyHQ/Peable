import { afterAll, beforeAll } from 'bun:test';
import { and, asc, eq, getTableName, is, sql } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { deriveKeyFromSeed, getNetwork, mnemonicToSeed } from '@fairco.in/core';
import type { NetworkType } from '@fairco.in/core';
import type { OxyServiceEnvironment } from '@oxy.so/core/server';
import { uuidv7 } from '@oxy.so/db';
import type { ProviderId } from '../../services/providers/provider';
import {
  PEABLE_API_VERSION,
  type CurrencyCode,
  type FiatCurrencyCode,
  type PaymentIntentRail,
  type SocialPaymentSource,
  type WebhookEnabledEvent,
  type WebhookEvent,
  type WebhookEventObjectType,
  type WebhookEventType,
} from '@peable.to/shared-types';
import {
  insertMerchant,
  syncMerchantAuthority,
  type MerchantRow,
} from '../../db/merchants/merchantRepository';
import {
  insertCheckoutSession,
  type CheckoutSessionRow,
} from '../../db/payments/checkoutSessionRepository';
import {
  insertPaymentIntent,
  type PaymentIntentRow,
} from '../../db/payments/paymentIntentRepository';
import {
  DEFAULT_LINK_OPTIONS,
  insertPaymentLink,
  type PaymentLinkOptions,
  type PaymentLinkRow,
} from '../../db/payments/paymentLinkRepository';
import { insertPrice, type PriceRow } from '../../db/catalog/priceRepository';
import { insertProduct } from '../../db/catalog/productRepository';
import { insertSendAttribution } from '../../db/social/sendAttribution';
import type { SocialSendAttributionRow } from '../../db/social/sendAttribution';
import {
  findDeliveryForMerchant,
  type WebhookDeliveryRow,
} from '../../db/webhooks/webhookDeliveryRepository';
import { enqueueDelivery, recordDeliveryAttempt } from '../../db/webhooks/webhookOutboxRepository';
import {
  insertEndpoint,
  listEndpointsForMerchant,
  type WebhookEndpointRow,
} from '../../db/webhooks/webhookEndpointRepository';
import { findEventById, insertEvent, type EventRow } from '../../db/events/eventRepository';
import { generateWebhookSecret } from '../../services/webhookEndpoints';
import { newId } from '../../lib/ids';
import { flushRequestLogs } from '../../lib/requestLog';
import { toEventDTO, toPaymentIntentDTO } from '../../lib/serialize';
import * as schema from '../../db/schema';
import type { Database } from '../../db/postgres';
import {
  createSuiteDatabase,
  dropSuiteDatabase,
  POSTGRES_TESTS_ENABLED,
  type SuiteDatabase,
} from '../../db/testDatabase';

/**
 * The gateway suites' database, and the seeds they build state with.
 *
 * ## Why this exists
 *
 * Twenty test files need the same per-file create/connect/stop lifecycle.
 * Twenty copies of a setup block is how one of them quietly stops tearing down
 * — or stops getting a fresh database — and nothing fails loudly when it does,
 * so the lifecycle lives here once.
 *
 * ## Why the seed signatures look like `Model.create(...)`
 *
 * Deliberately. Each `seedX({...})` takes one plain object with every required
 * field defaulted, so every suite seeds state the same way. A reviewer scanning
 * them can check "every one of these is the same shape", and a suite that is
 * NOT stands out.
 *
 * This file references no production code path and no route. It is test
 * infrastructure only: nothing in `src/` outside `__tests__` imports it.
 */

/** The canonical all-"abandon" + "art" test mnemonic. */
const TEST_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art';

const xpubCache = new Map<string, string>();

/**
 * A watch-only account xpub for `network`, derived rather than pasted.
 *
 * **An xpub is network-specific and the firewall enforces it.** A testnet xpub
 * handed to a mainnet merchant fails `deriveIntentAddress` with `Version
 * mismatch` — the extended key's version bytes disagree with the network — so
 * `assertWatchOnly` refuses it, correctly. A single hard-coded testnet constant
 * would therefore make every mainnet suite fail inside `seedMerchant`, with an
 * error naming the non-custody firewall rather than the fixture.
 *
 * Measured: that is exactly what happened the first time this harness ran, which
 * is the argument for testing a harness before twenty suites depend on it.
 */
export function testXpubFor(network: NetworkType, account = 0): string {
  // `account` is the BIP44 account — a wallet POCKET. A seller's key must be a
  // different account from any merchant's (ADR 0012 D4: one key, one counter),
  // so seller fixtures take 1, 2, … while every merchant keeps 0.
  const cacheKey = `${network}:${String(account)}`;
  const cached = xpubCache.get(cacheKey);
  if (cached) return cached;

  const config = getNetwork(network);
  const root = deriveKeyFromSeed(mnemonicToSeed(TEST_MNEMONIC), config);
  const node = root.derive(`m/44'/${config.bip44CoinType}'/${String(account)}'`);
  const xpub = node.hdKey.publicExtendedKey;
  xpubCache.set(cacheKey, xpub);
  return xpub;
}

/**
 * A PRIVATE account key for `network` — the thing the non-custody firewall
 * exists to refuse. Built from the same mnemonic rather than pasted, and only
 * ever handed to a writer to prove it is refused.
 */
export function testXprvFor(network: NetworkType, account = 0): string {
  const config = getNetwork(network);
  const root = deriveKeyFromSeed(mnemonicToSeed(TEST_MNEMONIC), config);
  return root.derive(`m/44'/${config.bip44CoinType}'/${String(account)}'`).hdKey.privateExtendedKey;
}

/** The testnet vector, kept as a named export for suites that assert on it directly. */
export const TEST_XPUB = testXpubFor('testnet');

/** Re-exported so a suite can gate itself without importing two modules. */
export { POSTGRES_TESTS_ENABLED };

let suite: SuiteDatabase | undefined;

/**
 * The suite's live handle.
 *
 * A function rather than an exported binding, because the database does not
 * exist until `beforeAll` has run — an exported `db` would be `undefined` at
 * module scope and would capture that value in any helper closing over it.
 */
export function gatewayDb(): Database {
  if (!suite) {
    throw new Error(
      'gatewayDb() called before the database was created — did the suite call useGatewayDatabase() at top level?',
    );
  }
  return suite.db;
}

/**
 * Register the per-suite database lifecycle. Call once, at a test file's top
 * level, and it owns the whole create/connect/stop lifecycle.
 *
 * Registration happens while the file is being evaluated, which is what lets a
 * helper own `beforeAll`/`afterAll` on the caller's behalf.
 */
const SUITE_DATABASE_TIMEOUT_MS = 60_000;

export function useGatewayDatabase(): void {
  // Creating and migrating a database grows with every migration (sixty now),
  // and bun's default 5 s hook timeout is not a budget for that on a loaded
  // machine: the timeout is the suite's, not a claim about the migrations.
  beforeAll(async () => {
    suite = await createSuiteDatabase();
  }, SUITE_DATABASE_TIMEOUT_MS);

  afterAll(async () => {
    await flushRequestLogs();
    await dropSuiteDatabase(suite);
    suite = undefined;
  });
}

/**
 * Every table this application owns, DERIVED from the schema barrel rather than
 * listed.
 *
 * This used to be a hand-written list with a comment saying a new table "has to
 * be added here on purpose". It did not: `disputes` was added and nothing said
 * so. Postgres caught that one only because `disputes` carries a foreign key
 * into `payment_intents`, so truncating the referenced table without it is an
 * error — a new table with NO foreign key into the list would instead have kept
 * its rows across every reset, and the first symptom would have been a suite
 * failing on state a different case left behind.
 *
 * The barrel is the right source because it is the SAME module drizzle-kit
 * generates DDL from, so a table that exists in the database and not here is a
 * table no migration in this repo created.
 */
const OWNED_TABLES: readonly string[] = (Object.values(schema) as unknown[])
  .filter((value): value is PgTable => is(value, PgTable))
  .map((table) => getTableName(table));

/**
 * Empty every table, for a suite that used to call `Model.deleteMany({})`
 * between cases.
 *
 * ONE statement, not one per table: `truncate a, b, c` satisfies the foreign
 * key check by emptying referencing and referenced tables together, which is
 * why no dependency ordering is needed and why `cascade` — which would reach
 * outside the set — is not used.
 */
export async function resetGatewayTables(): Promise<void> {
  // A request the previous case made may still be writing its log row; it
  // would otherwise land after the truncate, against a merchant that is gone.
  await flushRequestLogs();
  if (OWNED_TABLES.length === 0) {
    throw new Error(
      'resetGatewayTables: the schema barrel exported no tables, so a reset would silently empty nothing',
    );
  }
  await gatewayDb().execute(
    sql`truncate ${sql.join(
      OWNED_TABLES.map((name) => sql.identifier(name)),
      sql`, `,
    )} restart identity`,
  );
}

/** Values a seed accepts, matching the `Model.create(...)` object it replaces. */
export interface SeedMerchantValues {
  readonly firstParty?: boolean;
  readonly publicId?: string;
  readonly oxyAppId?: string;
  readonly environment?: OxyServiceEnvironment;
  /**
   * The merchant's FairCoin network. It follows the environment (ADR 0021 D5),
   * so `mainnet` seeds a `production` merchant unless one is named.
   */
  readonly network?: NetworkType;
  /**
   * The Oxy account that owns the application — whose Peable wallet receives
   * (ADR 0021 D5). Default: a fresh account with a deterministic identity key
   * (`setup/identityKeys.ts`); `keyless_…` has none; `null` is "not seen yet".
   */
  readonly ownerAccountId?: string | null;
  /**
   * A webhook endpoint to create for the merchant (every event, `*`): its URL,
   * and optionally its secret. The merchant row has no webhook fields; this is
   * shorthand for {@link seedWebhookEndpoint}.
   */
  readonly webhookUrl?: string;
  readonly webhookSecret?: string;
  readonly requiredConfirmations?: number;
  /** An Oxy file id, stored as the real writer stores it (its reference sync queued too). */
  readonly avatarFileId?: string;
}

/**
 * A merchant. Every field is defaulted, so a caller supplies only what its
 * assertions actually depend on.
 *
 * Goes through `insertMerchant`, NOT a raw insert, so the row is exactly what
 * registration writes.
 */
export async function seedMerchant(values: SeedMerchantValues = {}): Promise<MerchantRow> {
  const unique = uuidv7();
  const environment =
    values.environment ?? (values.network === 'mainnet' ? 'production' : 'development');
  const row = await insertMerchant(gatewayDb(), {
    publicId: values.publicId ?? `merch_${unique}`,
    oxyAppId: values.oxyAppId ?? `app_${unique}`,
    environment,
    ...(values.ownerAccountId === null
      ? {}
      : { ownerAccountId: values.ownerAccountId ?? `acct_${unique}` }),
    requiredConfirmations: values.requiredConfirmations,
    avatarFileId: values.avatarFileId,
  });
  if (!row) {
    throw new Error(
      `seedMerchant: a merchant already exists for (${values.oxyAppId ?? '<generated>'}, ${values.environment ?? 'development'})`,
    );
  }
  if (values.webhookUrl !== undefined) {
    await seedWebhookEndpoint(row, { url: values.webhookUrl, secret: values.webhookSecret });
  }
  return syncMerchantAuthority(gatewayDb(), row, { firstParty: values.firstParty });
}

export interface SeedIntentValues {
  readonly publicId?: string;
  readonly rail?: PaymentIntentRail;
  readonly amount?: string;
  readonly currency?: CurrencyCode;
  readonly network?: NetworkType | null;
  readonly address?: string | null;
  readonly provider?: ProviderId | null;
  readonly clientSecret?: string;
  readonly idempotencyKey?: string;
  readonly metadata?: Record<string, string>;
  readonly expiresAt?: Date;
  /** Where it starts (ADR 0019); defaults to the rail's own starting status. */
  readonly status?: 'requires_action' | 'requires_payment_method' | 'requires_confirmation';
}

/** Default intent lifetime, matching `createIntent`'s own 15 minutes. */
const DEFAULT_EXPIRY_MS = 15 * 60 * 1000;

export async function seedIntent(
  merchant: MerchantRow,
  values: SeedIntentValues = {},
): Promise<PaymentIntentRow> {
  const unique = uuidv7();
  // The rail decides whether the chain fields mean anything, so it is resolved
  // FIRST and the two chain defaults follow from it. Defaulting them
  // independently would seed a card intent carrying an address, which
  // `payment_intents_card_has_no_chain_fields_check` refuses — a fixture that
  // fails on a constraint instead of on its subject.
  const rail = values.rail ?? 'faircoin';
  const row = await insertPaymentIntent(gatewayDb(), {
    publicId: values.publicId ?? `pi_${unique}`,
    merchantId: merchant.id,
    rail,
    amount: values.amount ?? '100000000',
    currency: values.currency ?? (rail === 'faircoin' ? 'FAIR' : 'EUR'),
    // Defaults to the MERCHANT's network, never a literal: the composite
    // reference refuses a mismatch, so a hard-coded default here would make
    // every mainnet-merchant suite fail on a foreign key instead of its subject.
    network:
      values.network !== undefined ? values.network : rail === 'faircoin' ? merchant.network : null,
    address:
      values.address !== undefined ? values.address : rail === 'faircoin' ? `T${unique}` : null,
    // Follows the rail for the same reason the chain fields do:
    // `payment_intents_card_requires_provider_check` refuses a card intent with
    // no provider, and `..._faircoin_has_no_provider_check` refuses a chain one
    // that has one.
    provider: values.provider !== undefined ? values.provider : rail === 'card' ? 'stripe' : null,
    status: values.status ?? (rail === 'faircoin' ? 'requires_action' : 'requires_payment_method'),
    // What the writer always sets on a card payment: what it offers.
    paymentMethodTypes: rail === 'card' ? ['card'] : null,
    clientSecret: values.clientSecret ?? `pi_${unique}_secret_${unique.slice(0, 8)}`,
    idempotencyKey: values.idempotencyKey ?? unique,
    metadata: values.metadata ?? {},
    expiresAt: values.expiresAt ?? new Date(Date.now() + DEFAULT_EXPIRY_MS),
  });
  if (!row) {
    throw new Error(`seedIntent: idempotency key ${values.idempotencyKey ?? unique} already used`);
  }
  return row;
}

export interface SeedPriceValues {
  readonly currency?: CurrencyCode;
  readonly unitAmount?: string;
  readonly name?: string;
  readonly active?: boolean;
  readonly taxCode?: string | null;
  /** A recurring price (`interval`), for the subscription-mode refusals. */
  readonly recurring?: 'day' | 'week' | 'month' | 'year';
  readonly tiers?: {
    up_to: number | null;
    unit_amount: string | null;
    flat_amount: string | null;
  }[];
  readonly tiersMode?: 'graduated' | 'volume';
  /** Stripe's `currency_options` (ADR 0027 D10): `{ EUR: '459' }`. */
  readonly currencyOptions?: Partial<Record<FiatCurrencyCode, string>>;
  /** The product's app scope on the Oxy merchant (ADR 0027 D2). */
  readonly app?: string;
}

/** A product and one price of it, through the catalog's own repositories. */
export async function seedPrice(
  merchant: MerchantRow,
  values: SeedPriceValues = {},
): Promise<PriceRow> {
  return gatewayDb().transaction(async (tx) => {
    const product = await insertProduct(tx, {
      publicId: newId('prod'),
      merchantId: merchant.id,
      active: true,
      name: values.name ?? 'Widget',
      description: null,
      images: [],
      metadata: {},
      taxCode: values.taxCode ?? null,
      unitLabel: null,
      url: null,
      statementDescriptor: null,
      marketingFeatures: [],
      app: values.app ?? null,
    });
    const tiered = values.tiers !== undefined;
    const written = await insertPrice(tx, {
      publicId: newId('price'),
      merchantId: merchant.id,
      productId: product.id,
      shape: {
        currency: values.currency ?? (merchant.network ? 'FAIR' : 'EUR'),
        unitAmount: tiered ? null : (values.unitAmount ?? '1000'),
        billingScheme: tiered ? 'tiered' : 'per_unit',
        tiers: values.tiers ?? null,
        tiersMode: tiered ? (values.tiersMode ?? 'volume') : null,
        transformQuantity: null,
        recurring: values.recurring
          ? { interval: values.recurring, intervalCount: 1, usageType: 'licensed' }
          : null,
        taxBehavior: 'unspecified',
        ...(values.currencyOptions
          ? {
              currencyOptions: Object.entries(values.currencyOptions).map(
                ([currency, unitAmount]) => ({
                  currency: currency as FiatCurrencyCode,
                  unitAmount: unitAmount as string,
                  taxBehavior: 'unspecified' as const,
                }),
              ),
            }
          : {}),
      },
      active: values.active ?? true,
      lookupKey: null,
      transferLookupKey: false,
      nickname: null,
      metadata: {},
    });
    if (written === 'lookup_key_taken') throw new Error('seedPrice: unreachable lookup key clash');
    return written.row;
  });
}

export interface SeedLinkValues {
  readonly publicId?: string;
  readonly rail?: PaymentIntentRail;
  /** The one price's per-unit amount. */
  readonly amount?: string;
  readonly currency?: CurrencyCode;
  readonly metadata?: Record<string, string>;
  readonly options?: Partial<PaymentLinkOptions>;
}

/** A payment link over one freshly seeded price. */
export async function seedLink(
  merchant: MerchantRow,
  values: SeedLinkValues = {},
): Promise<PaymentLinkRow> {
  const unique = uuidv7();
  const rail = values.rail ?? (merchant.network ? 'faircoin' : 'card');
  const currency = values.currency ?? (rail === 'faircoin' ? 'FAIR' : 'EUR');
  const price = await seedPrice(merchant, {
    currency,
    unitAmount: values.amount ?? (currency === 'FAIR' ? '100000000' : '1000'),
  });
  return gatewayDb().transaction((tx) =>
    insertPaymentLink(tx, {
      publicId: values.publicId ?? `link_${unique}`,
      merchantId: merchant.id,
      // The identity triple comes from the merchant, never from a literal — the
      // composite reference refuses any other combination.
      oxyAppId: merchant.oxyAppId,
      environment: merchant.environment,
      rail,
      currency,
      network: rail === 'faircoin' ? merchant.network : null,
      metadata: values.metadata ?? {},
      options: { ...DEFAULT_LINK_OPTIONS, ...values.options },
      lineItems: [{ priceId: price.id, quantity: 1, adjustable: null }],
    }),
  );
}

export interface SeedSessionValues {
  readonly publicId?: string;
  readonly amount?: string;
  readonly metadata?: Record<string, string>;
  readonly successUrl?: string;
  readonly cancelUrl?: string;
}

export async function seedSession(
  merchant: MerchantRow,
  intent: PaymentIntentRow,
  values: SeedSessionValues = {},
): Promise<CheckoutSessionRow> {
  const unique = uuidv7();
  const row = await insertCheckoutSession(gatewayDb(), {
    publicId: values.publicId ?? `cs_${unique}`,
    merchantId: merchant.id,
    oxyAppId: merchant.oxyAppId,
    environment: merchant.environment,
    paymentIntentId: intent.id,
    amount: values.amount ?? intent.amount,
    // Denormalized from the WRAPPED INTENT, never chosen here: a session whose
    // rail disagreed with its intent's would render a card form over a FairCoin
    // payment, and no constraint spans the two tables to catch it.
    currency: intent.currency,
    rail: intent.rail,
    network: intent.network,
    connectedAccountId: intent.connectedAccountId ?? null,
    metadata: values.metadata ?? {},
    successUrl: values.successUrl,
    cancelUrl: values.cancelUrl,
  });
  if (!row) {
    throw new Error(`seedSession: intent ${intent.publicId} is already wrapped by a session`);
  }
  return row;
}

/**
 * The event types that carry a PaymentIntent — DERIVED from the contract's own
 * `WEBHOOK_EVENT_OBJECTS` (`WebhookEventObjectType`), not listed.
 *
 * `seedDelivery` takes an intent, so it can only seed an event that carries
 * one. Before `WebhookEventPayload` existed this parameter was the whole
 * `WebhookEventType`, and seeding `charge.dispute.created` here would have
 * built an envelope whose `data.object` was a settlement — a fixture that
 * disagrees with production while looking exactly like it.
 */
type IntentWebhookEventType = {
  [K in WebhookEventType]: WebhookEventObjectType<K> extends 'payment_intent' ? K : never;
}[WebhookEventType];

export interface SeedDeliveryValues {
  readonly eventType?: IntentWebhookEventType;
  /** The endpoint it goes to. Default: the merchant's first, or a new one. */
  readonly endpoint?: WebhookEndpointRow;
  /**
   * Leave a seeded delivery `pending` instead of settling it.
   *
   * The default is a DELIVERED row, because most suites want a delivery that
   * already happened and must not have the outbox dispatcher pick their fixture
   * up mid-test. A suite exercising the queue asks for `pending: true`.
   */
  readonly pending?: boolean;
}

export interface SeedWebhookEndpointValues {
  readonly url?: string;
  /** Default: a generated `whsec_…`. */
  readonly secret?: string;
  readonly enabledEvents?: readonly WebhookEnabledEvent[];
}

/**
 * A webhook endpoint, through the real writer. Returns the row and the secret
 * it signs with — the one thing a suite verifying a signature needs and the row
 * never carries.
 */
export async function seedWebhookEndpoint(
  merchant: Pick<MerchantRow, 'id'>,
  values: SeedWebhookEndpointValues = {},
): Promise<{ endpoint: WebhookEndpointRow; secret: string }> {
  const secret = values.secret ?? generateWebhookSecret();
  const endpoint = await insertEndpoint(gatewayDb(), {
    publicId: newId('we'),
    merchantId: merchant.id,
    url: values.url ?? 'https://merchant.example/hook',
    enabledEvents: values.enabledEvents ?? ['*'],
    metadata: {},
    apiVersion: PEABLE_API_VERSION,
    secret,
  });
  if (endpoint === 'limit_reached') throw new Error('seedWebhookEndpoint: endpoint limit reached');
  return { endpoint, secret };
}

/**
 * Seed a delivery: an event about `intent`, and its delivery to one endpoint.
 *
 * Through the real writers: `insertEvent` (not `recordEvent`, so the fixture
 * does not fan out to every endpoint the suite seeded) and `enqueueDelivery`,
 * then `recordDeliveryAttempt` for a settled one — the only way a row reaches a
 * terminal status.
 */
export async function seedDelivery(
  merchant: MerchantRow,
  intent: PaymentIntentRow,
  values: SeedDeliveryValues = {},
): Promise<WebhookDeliveryRow> {
  const endpoint =
    values.endpoint ??
    (await listEndpointsForMerchant(gatewayDb(), { merchantId: merchant.id, page: { limit: 1 } }))
      .data[0] ??
    (await seedWebhookEndpoint(merchant)).endpoint;
  const event = await insertEvent(gatewayDb(), {
    publicId: newId('evt'),
    merchantId: merchant.id,
    type: values.eventType ?? 'payment_intent.succeeded',
    apiVersion: PEABLE_API_VERSION,
    dataObject: toPaymentIntentDTO(intent) as unknown as Record<string, unknown>,
    paymentIntentId: intent.id,
    requestId: null,
    idempotencyKey: null,
  });
  const id = await enqueueDelivery(gatewayDb(), {
    merchantId: merchant.id,
    eventId: event.id,
    endpointId: endpoint.id,
    url: endpoint.url,
  });

  if (values.pending !== true) {
    await recordDeliveryAttempt(gatewayDb(), {
      id,
      outcome: { kind: 'delivered' },
      url: endpoint.url,
      nextAttemptAt: null,
    });
  }

  const row = await findDeliveryForMerchant(gatewayDb(), id, merchant.id);
  if (!row) throw new Error(`seedDelivery: delivery ${id} vanished after enqueue`);
  return row;
}

/**
 * The stored events matching every given field, oldest first, each with its
 * rendering — the exact object its deliveries carry and `/v1/events` returns.
 */
export async function storedEvents(
  filter: {
    readonly merchantId?: string;
    readonly paymentIntentId?: string;
    readonly type?: WebhookEventType;
  } = {},
): Promise<{ row: EventRow; event: WebhookEvent }[]> {
  const conditions = [
    filter.merchantId === undefined ? undefined : eq(schema.events.merchantId, filter.merchantId),
    filter.paymentIntentId === undefined
      ? undefined
      : eq(schema.events.paymentIntentId, filter.paymentIntentId),
    filter.type === undefined ? undefined : eq(schema.events.type, filter.type),
  ];
  const ids = await gatewayDb()
    .select({ id: schema.events.id })
    .from(schema.events)
    .where(and(...conditions))
    .orderBy(asc(schema.events.id));
  const out: { row: EventRow; event: WebhookEvent }[] = [];
  for (const { id } of ids) {
    const row = await findEventById(gatewayDb(), id);
    if (row) out.push({ row, event: toEventDTO(row) });
  }
  return out;
}

export interface SeedAttributionValues {
  readonly address?: string;
  readonly network?: NetworkType;
  readonly senderUserId?: string;
  readonly recipientUserId?: string;
  readonly derivationIndex?: number;
  /**
   * What the paying app said the payment was for. Undefined by default, which
   * is the ordinary case — a plain person-to-person payment names nothing, and
   * a seeded default would make every suite look like a tip.
   */
  readonly source?: SocialPaymentSource;
}

export async function seedAttribution(
  values: SeedAttributionValues = {},
): Promise<SocialSendAttributionRow> {
  const unique = uuidv7();
  const row = await insertSendAttribution(gatewayDb(), {
    address: values.address ?? `T${unique}`,
    network: values.network ?? 'testnet',
    senderUserId: values.senderUserId ?? `user_${unique}`,
    recipientUserId: values.recipientUserId ?? `user_r_${unique}`,
    // 1, never 0: index 0 is the recipient's on-device default address and the
    // CHECK refuses it, so a zero default would make every seed fail.
    derivationIndex: values.derivationIndex ?? 1,
    source: values.source,
  });
  if (!row) {
    throw new Error(`seedAttribution: address ${values.address ?? unique} is already attributed`);
  }
  return row;
}
