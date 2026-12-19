import { z } from 'zod';
import { deletedOf, listOf } from '../../common/envelopes';
import { defineComponent, defineObject, type Expand } from '../../common/objects';
import {
  expandOnlyQuery,
  idParam,
  listQuery,
  metadataCreateParam,
  metadataUpdateParam,
} from '../../common/params';
import { livemode, metadata, unixSeconds } from '../../common/primitives';
import { defineRoute } from '../../route';
import {
  ENTITLEMENT_FEATURE_COMBINATIONS,
  ENTITLEMENT_FEATURE_VALUE_TYPES,
  ENTITLEMENT_VALUE_MAX_DIGITS,
  RECURRING_INTERVALS,
} from '../../vocabulary/catalog';
import { oxyAccountParam } from '../billingEngine/params';
import { countParam, queryFlag } from './shared';

/**
 * Entitlements (ADR 0018 §8, ADR 0027 D5): features (`feat_…`) a product
 * grants, and what a customer may access NOW. `lookup_key` is what an app
 * checks access by. A `quantity` feature also carries a whole-number `value`
 * (a storage limit, seats), combined across the customer's sources by its
 * `combination`; a one-time price's product may grant a feature for a fixed
 * `duration` from the paid time. Only the paying customer benefits: nothing is
 * inherited from another account.
 */

/** A quantity value on the wire: a non-negative integer string, never a float. */
const entitlementValue = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .describe('A non-negative whole number, as an integer string.');

const valueType = z
  .enum(ENTITLEMENT_FEATURE_VALUE_TYPES)
  .describe(
    '`boolean`: held or not (`value` is `null`). `quantity`: carries a whole-number `value`. Fixed at creation.',
  );

const combination = z
  .enum(ENTITLEMENT_FEATURE_COMBINATIONS)
  .describe(
    "How a `quantity` feature's values combine across the products that grant it: `max` takes the largest (a storage limit), `sum` adds them, each multiplied by its subscription item's or line's quantity (seats). Fixed at creation.",
  );

const durationSchema = z
  .object({
    interval: z.enum(RECURRING_INTERVALS),
    interval_count: z.number().int().positive(),
  })
  .strict();

/** A feature (`feat_…`) a product grants — `lookup_key` is what an app checks. */
export const entitlementFeatureSchema = defineObject(
  'entitlements.feature',
  'EntitlementFeature',
  z
    .object({
      id: z.string(),
      object: z.literal('entitlements.feature'),
      livemode,
      lookup_key: z.string().describe('What an app checks access by; unique per merchant.'),
      name: z.string(),
      active: z
        .boolean()
        .describe('`false`: archived, and withdrawn from every customer that held it.'),
      value_type: valueType,
      combination: combination
        .nullable()
        .describe("A `quantity` feature's combination (`max` or `sum`); `null` for `boolean`."),
      metadata,
      created: unixSeconds,
    })
    .strict(),
  {
    examples: [
      {
        id: 'feat_0193b8f2c1a87d3e9f4f',
        object: 'entitlements.feature',
        livemode: false,
        lookup_key: 'mention_plus',
        name: 'Mention Plus',
        active: true,
        value_type: 'boolean',
        combination: null,
        metadata: {},
        created: 1793750400,
      },
    ],
  },
);
export type EntitlementFeature = Expand<z.output<typeof entitlementFeatureSchema>>;

/** A feature attached to a product (`prodft_…`). */
export const productFeatureSchema = defineObject(
  'product_feature',
  'ProductFeature',
  z
    .object({
      id: z.string(),
      object: z.literal('product_feature'),
      livemode,
      product: z.string().describe('The product (`prod_…`) that grants it.'),
      entitlement_feature: entitlementFeatureSchema,
      value: entitlementValue
        .nullable()
        .describe(
          'What this product grants of a `quantity` feature, per unit bought; `null` for a `boolean` feature.',
        ),
      duration: durationSchema
        .nullable()
        .describe(
          "How long a ONE-TIME purchase of this product grants the feature, from the paid time (a 30-day pass is `{interval: 'day', interval_count: 30}`). `null`: only while a subscription to the product is active. A subscription grants while it is `trialing`, `active` or `past_due` either way.",
        ),
    })
    .strict(),
  {
    examples: [
      {
        id: 'prodft_0193b8f2c1a87d3e9f50',
        object: 'product_feature',
        livemode: false,
        product: 'prod_0193b8f2c1a87d3e9f4a',
        entitlement_feature: {
          id: 'feat_0193b8f2c1a87d3e9f4f',
          object: 'entitlements.feature',
          livemode: false,
          lookup_key: 'mention_plus',
          name: 'Mention Plus',
          active: true,
          value_type: 'boolean',
          combination: null,
          metadata: {},
          created: 1793750400,
        },
        value: null,
        duration: null,
      },
    ],
  },
);
export type ProductFeature = Expand<z.output<typeof productFeatureSchema>>;

/** What `DELETE /v1/products/{id}/features/{feature}` answers. */
export const deletedProductFeatureSchema = defineComponent(
  'DeletedProductFeature',
  deletedOf('product_feature'),
);
export type DeletedProductFeature = z.output<typeof deletedProductFeatureSchema>;

/**
 * One feature a customer is entitled to right now: some product granting it is
 * on a `trialing`, `active` or `past_due` subscription of theirs, or a one-time
 * purchase of such a product granted it for a duration that has not run out
 * (and was not refunded). Several sources granting the same feature give ONE
 * entitlement — Mention Plus through the Plus product or through Oxy One is
 * the same access — and a `quantity` feature's `value` is their combination.
 */
export const activeEntitlementSchema = defineObject(
  'entitlements.active_entitlement',
  'ActiveEntitlement',
  z
    .object({
      id: z.string().describe('Stable per customer and feature.'),
      object: z.literal('entitlements.active_entitlement'),
      livemode,
      feature: z.string().describe('The feature (`feat_…`).'),
      lookup_key: z.string(),
      value: entitlementValue
        .nullable()
        .describe(
          "A `quantity` feature's combined value across the customer's sources (`max` or `sum`, by the feature's `combination`); `null` for a `boolean` feature.",
        ),
    })
    .strict(),
  {
    examples: [
      {
        id: 'ent_5f1c0a9e2b7d4c3a8e6f1b2d',
        object: 'entitlements.active_entitlement',
        livemode: false,
        feature: 'feat_0193b8f2c1a87d3e9f4f',
        lookup_key: 'mention_plus',
        value: null,
      },
    ],
  },
);
export type ActiveEntitlement = Expand<z.output<typeof activeEntitlementSchema>>;

/** What `entitlements.active_entitlement_summary.updated` carries: a customer's complete set. */
export const activeEntitlementSummarySchema = defineObject(
  'entitlements.active_entitlement_summary',
  'ActiveEntitlementSummary',
  z
    .object({
      object: z.literal('entitlements.active_entitlement_summary'),
      livemode,
      customer: z.string().describe('The customer (`cus_…`).'),
      entitlements: z
        .object({
          object: z.literal('list'),
          data: z.array(activeEntitlementSchema),
          has_more: z.literal(false),
          url: z.string(),
        })
        .strict()
        .describe('The complete set: never paged.'),
    })
    .strict(),
);
export type ActiveEntitlementSummary = Expand<z.output<typeof activeEntitlementSummarySchema>>;

declare module '../../common/objects' {
  interface ObjectMap {
    'entitlements.feature': EntitlementFeature;
    product_feature: ProductFeature;
    'entitlements.active_entitlement': ActiveEntitlement;
    'entitlements.active_entitlement_summary': ActiveEntitlementSummary;
  }
}

const name = z.string().min(1).max(80);

export const createEntitlementFeatureParams = z
  .object({
    lookup_key: z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/),
    name,
    value_type: valueType.optional().describe('Default `boolean`. Fixed at creation.'),
    combination: combination
      .optional()
      .describe('Required with `value_type: quantity`, refused otherwise. Fixed at creation.'),
    metadata: metadataCreateParam.optional(),
  })
  .strict();
export type CreateEntitlementFeatureParams = z.input<typeof createEntitlementFeatureParams>;

/**
 * `value_type` and `combination` are not here, on purpose: changing either
 * would silently change every customer's access, so they are fixed at
 * creation (a request naming them is refused as an unknown parameter).
 */
export const updateEntitlementFeatureParams = z
  .object({
    name: name.optional(),
    active: z
      .boolean()
      .optional()
      .describe('`false` archives it and withdraws it from every customer that held it.'),
    metadata: metadataUpdateParam.optional(),
  })
  .strict();
export type UpdateEntitlementFeatureParams = z.input<typeof updateEntitlementFeatureParams>;

export const listEntitlementFeaturesQuery = listQuery({
  lookup_key: z.string().min(1).max(80).optional(),
  archived: queryFlag.optional(),
});
export type EntitlementFeatureListParams = z.input<typeof listEntitlementFeaturesQuery>;

/** A quantity value in a request: a non-negative integer string of at most 18 digits. */
const entitlementValueParam = z
  .string()
  .regex(new RegExp(`^(0|[1-9][0-9]{0,${ENTITLEMENT_VALUE_MAX_DIGITS - 1}})$`))
  .describe('A non-negative whole number as an integer string (at most 18 digits), never a float.');

export const attachProductFeatureParams = z
  .object({
    entitlement_feature: idParam.describe('The feature (`feat_…`) to grant.'),
    value: entitlementValueParam
      .optional()
      .describe(
        'Required for a `quantity` feature, refused for a `boolean` one: what this product grants per unit bought.',
      ),
    duration: z
      .object({
        interval: z.enum(RECURRING_INTERVALS),
        interval_count: countParam.optional().describe('Default 1. At most three years.'),
      })
      .strict()
      .optional()
      .describe(
        'Grant the feature for this long from the paid time when a ONE-TIME price of the product is bought (a 30-day pass). Absent: only while a subscription to the product is active.',
      ),
  })
  .strict();
export type AttachProductFeatureParams = z.input<typeof attachProductFeatureParams>;

export const listProductFeaturesQuery = listQuery({});
export type ProductFeatureListParams = z.input<typeof listProductFeaturesQuery>;

export const listActiveEntitlementsQuery = listQuery({
  customer: idParam
    .optional()
    .describe('The customer (`cus_…`). Exactly one of `customer` and `oxy_account`.'),
  oxy_account: oxyAccountParam.optional(),
  lookup_key: z
    .string()
    .min(1)
    .max(80)
    .optional()
    .describe(
      "Only this feature's entitlement (by its `lookup_key`): an empty list when not held.",
    ),
});
export type ActiveEntitlementListParams = z.input<typeof listActiveEntitlementsQuery>;

const featureId = { id: 'The feature (`feat_…`).' };

export const entitlementRoutes = [
  defineRoute({
    operationId: 'createEntitlementFeature',
    method: 'post',
    path: '/v1/entitlements/features',
    tag: 'Entitlements',
    summary: 'Create a feature',
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    body: createEntitlementFeatureParams,
    response: entitlementFeatureSchema,
    sdk: 'entitlements.features.create',
  }),
  defineRoute({
    operationId: 'listEntitlementFeatures',
    method: 'get',
    path: '/v1/entitlements/features',
    tag: 'Entitlements',
    summary: 'List features',
    auth: 'service',
    scope: 'payments:read',
    query: listEntitlementFeaturesQuery,
    response: listOf(entitlementFeatureSchema),
    sdk: 'entitlements.features.list',
    expandable: 'entitlements.feature',
  }),
  defineRoute({
    operationId: 'retrieveEntitlementFeature',
    method: 'get',
    path: '/v1/entitlements/features/{id}',
    tag: 'Entitlements',
    summary: 'Retrieve a feature',
    auth: 'service',
    scope: 'payments:read',
    params: featureId,
    query: expandOnlyQuery,
    response: entitlementFeatureSchema,
    sdk: 'entitlements.features.retrieve',
  }),
  defineRoute({
    operationId: 'updateEntitlementFeature',
    method: 'post',
    path: '/v1/entitlements/features/{id}',
    tag: 'Entitlements',
    summary: 'Update a feature',
    description: '`active: false` archives it and withdraws it from every customer that held it.',
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    params: featureId,
    body: updateEntitlementFeatureParams,
    response: entitlementFeatureSchema,
    sdk: 'entitlements.features.update',
  }),
  defineRoute({
    operationId: 'attachProductFeature',
    method: 'post',
    path: '/v1/products/{id}/features',
    tag: 'Entitlements',
    summary: 'Attach a feature to a product',
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    params: { id: 'The product (`prod_…`).' },
    body: attachProductFeatureParams,
    response: productFeatureSchema,
    sdk: 'entitlements.productFeatures.attach',
  }),
  defineRoute({
    operationId: 'listProductFeatures',
    method: 'get',
    path: '/v1/products/{id}/features',
    tag: 'Entitlements',
    summary: "List a product's features",
    auth: 'service',
    scope: 'payments:read',
    params: { id: 'The product (`prod_…`).' },
    query: listProductFeaturesQuery,
    response: listOf(productFeatureSchema),
    sdk: 'entitlements.productFeatures.list',
    expandable: 'product_feature',
  }),
  defineRoute({
    operationId: 'detachProductFeature',
    method: 'delete',
    path: '/v1/products/{id}/features/{feature}',
    tag: 'Entitlements',
    summary: 'Detach a feature from a product',
    auth: 'service',
    scope: 'payments:write',
    params: {
      id: 'The product (`prod_…`).',
      feature: 'The attachment (`prodft_…`).',
    },
    response: deletedProductFeatureSchema,
    sdk: 'entitlements.productFeatures.detach',
  }),
  defineRoute({
    operationId: 'listActiveEntitlements',
    method: 'get',
    path: '/v1/entitlements/active_entitlements',
    tag: 'Entitlements',
    summary: "List a customer's active entitlements",
    description:
      "What the customer may access NOW, on the customer's clock: one entitlement per feature, however many subscriptions or time-boxed one-time purchases grant it, with a `quantity` feature's combined `value`. By `customer` or `oxy_account`; an account with no customer of this merchant holds nothing (an empty list). A complete set, never paged (`has_more` is always `false`).",
    auth: 'service',
    scope: 'payments:read',
    query: listActiveEntitlementsQuery,
    response: listOf(activeEntitlementSchema),
    sdk: 'entitlements.activeEntitlements.list',
  }),
] as const;
