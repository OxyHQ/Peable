import { z } from 'zod';
import { defineObject, type Expand } from '../../common/objects';
import { livemode, unixSeconds } from '../../common/primitives';
import { CATALOG_CHANGE_KINDS, CATALOG_CHANGE_STATUSES } from '../../vocabulary/catalog';

/**
 * A catalog change proposal (`ccp_…`, ADR 0027 D11) — a Peable extension;
 * Stripe has no equivalent. On a merchant whose billing settings require
 * catalog review, a change to what is sold is not applied when it is asked
 * for: it is frozen here, with a digest of the catalog it was proposed
 * against, and applies only when a second owner or admin approves it in
 * Orbit. Approval re-reads the catalog and refuses (`catalog_change_stale`,
 * the proposal `expired`) when it moved, so a stale proposal never applies.
 *
 * Proposed, approved, rejected and expired are each a
 * `catalog_change_proposal.*` event; an approval's applied change records its
 * own events (`price.created`, …) in the same transaction. Proposals are made
 * and decided in Orbit only; there is no API route for them.
 */
export const catalogChangeProposalSchema = defineObject(
  'catalog_change_proposal',
  'CatalogChangeProposal',
  z
    .object({
      id: z.string(),
      object: z.literal('catalog_change_proposal'),
      livemode,
      kind: z.enum(CATALOG_CHANGE_KINDS).describe('What the change does.'),
      target: z
        .string()
        .nullable()
        .describe(
          'The object it changes: the product (`prod_…`) of a new price or a feature attachment, the price (`price_…`), the feature (`feat_…`); `null` for billing settings.',
        ),
      request: z
        .record(z.string(), z.unknown())
        .describe('The request body, frozen as it was proposed; the approval applies exactly it.'),
      status: z.enum(CATALOG_CHANGE_STATUSES),
      proposed_by: z.string().describe('The Oxy user who proposed it.'),
      decided_by: z
        .string()
        .nullable()
        .describe(
          'The Oxy user who approved or rejected it — never the proposer for an approval; `null` while pending or once expired.',
        ),
      result: z
        .string()
        .nullable()
        .describe(
          'Once approved: the object the change created or changed (`price_…`, `prodft_…`, `feat_…`); `null` otherwise.',
        ),
      created: unixSeconds,
      decided_at: unixSeconds.nullable().describe('When it left `pending`.'),
      expires_at: unixSeconds.describe('Still pending then, it expires.'),
    })
    .strict(),
  {
    examples: [
      {
        id: 'ccp_0193b8f2c1a87d3e9f51',
        object: 'catalog_change_proposal',
        livemode: true,
        kind: 'create_price',
        target: 'prod_0193b8f2c1a87d3e9f4a',
        request: {
          product: 'prod_0193b8f2c1a87d3e9f4a',
          currency: 'EUR',
          unit_amount: '499',
          recurring: { interval: 'month' },
          lookup_key: 'plus_monthly',
          transfer_lookup_key: true,
        },
        status: 'pending',
        proposed_by: 'user_0193b8f2c1a8',
        decided_by: null,
        result: null,
        created: 1793750400,
        decided_at: null,
        expires_at: 1794960000,
      },
    ],
  },
);
export type CatalogChangeProposal = Expand<z.output<typeof catalogChangeProposalSchema>>;

declare module '../../common/objects' {
  interface ObjectMap {
    catalog_change_proposal: CatalogChangeProposal;
  }
}
