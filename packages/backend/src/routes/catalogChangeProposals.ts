/**
 * Catalog change proposals (`ccp_…`, ADR 0027 D11) — Orbit's surface only.
 * A proposal is made by the catalog write it stands for (a price write by a
 * person on a merchant whose catalog changes are reviewed answers 202 with
 * it); here Orbit lists them and a second person approves or rejects one.
 *
 * Dashboard routes are not contracts (ADR 0014 D5), and there is no API
 * route: a proposal needs a person on both sides. Reading is `read`; a
 * decision is `money` (`billing:manage`, ADR 0027 D11's "owner or admin"),
 * and an approval is never the proposer's (`services/catalog/catalogReview.ts`).
 */
import type { RequestHandler, Router } from 'express';
import { z } from 'zod';
import { listQuery } from '@peable.to/contracts';
import { CATALOG_CHANGE_STATUSES } from '@peable.to/shared-types';
import {
  findCatalogChangeProposal,
  listCatalogChangeProposals,
} from '../db/catalog/catalogChangeProposalRepository';
import { getDb } from '../db/postgres';
import { requestContextMiddleware } from '../lib/requestContext';
import { answerList, dashboardQuery, parseQuery } from '../lib/list';
import {
  decideCatalogChange,
  expireDueCatalogChanges,
  toCatalogChangeProposalDTO,
} from '../services/catalog/catalogReview';
import { sendCatalogError } from './catalogRoutes';
import type { DashboardGate } from './dashboardAccess';

const listProposalsQuery = dashboardQuery(
  listQuery({
    status: z.enum(CATALOG_CHANGE_STATUSES).optional(),
    target: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe('Only changes to this object (`prod_…`, `price_…`, `feat_…`).'),
  }),
);

export function mountCatalogChangeProposalDashboardRoutes(
  router: Router,
  deps: {
    readonly base: string;
    readonly requireOxyUser: RequestHandler;
    readonly gate: DashboardGate;
  },
): void {
  const { base, requireOxyUser, gate } = deps;
  const path = `${base}/catalog_change_proposals`;

  router.get(
    path,
    requireOxyUser,
    gate('read', async (req, res, merchant) => {
      const query = parseQuery(req, res, listProposalsQuery);
      if (!query) return;
      // A proposal whose time ran out is shown expired, never as still decidable.
      await expireDueCatalogChanges(merchant);
      const db = getDb();
      await answerList(req, res, {
        query,
        type: 'catalog_change_proposal',
        merchantId: merchant.id,
        cursor: async (publicId) =>
          (await findCatalogChangeProposal(db, publicId, merchant.id))?.id ?? null,
        fetch: (page) =>
          listCatalogChangeProposals(db, {
            merchantId: merchant.id,
            page,
            status: query.status,
            target: query.target,
          }),
        serialize: toCatalogChangeProposalDTO,
      });
    }),
  );

  for (const decision of ['approve', 'reject'] as const) {
    router.post(
      `${path}/:id/${decision}`,
      requireOxyUser,
      requestContextMiddleware,
      gate('money', async (req, res, merchant, granted) => {
        const { id } = req.params;
        if (!id) return;
        try {
          const row = await decideCatalogChange(merchant, granted.userId, id, decision);
          res.status(200).json(toCatalogChangeProposalDTO(row));
        } catch (error) {
          sendCatalogError(res, error);
        }
      }),
    );
  }
}
