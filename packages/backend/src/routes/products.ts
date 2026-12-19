/**
 * Products (`prod_…`, ADR 0018) — create, retrieve, update, list, delete.
 * Deleting is only for a product nothing names; archive with `active: false`.
 */
import type { Request, Response } from 'express';
import { z } from 'zod';
import {
  APP_SCOPE_PATTERN,
  OXY_MERCHANT_APPLICATION_ID,
} from '@peable.to/contracts/vocabulary';
import {
  createProductParams,
  expandOnlyQuery,
  listProductsQuery,
  updateProductParams,
} from '@peable.to/contracts';
import { getDb } from '../db/postgres';
import type { MerchantRow } from '../db/merchants/merchantRepository';
import {
  findProductForMerchant,
  listProductsForMerchant,
  type ProductRow,
} from '../db/catalog/productRepository';
import { createProduct, deleteProduct, notFound } from '../services/catalog/catalogService';
import {
  type CatalogActor,
  changeRequestOf,
  submitCatalogChange,
  toCatalogChangeProposalDTO,
} from '../services/catalog/catalogReview';
import { expandObjects, parseExpand } from '../lib/expand';
import { sendError, sendValidationError } from '../lib/http';
import { answerList, parseQuery, type QuerySurface, surfaceQuery } from '../lib/list';
import { toProductDTO } from '../lib/serializeCatalog';
import { type AppScope, inScope } from '../lib/appScope';
import type { CatalogRoute } from './catalogRoutes';

// The request schemas are the contract's (`@peable.to/contracts` `productRoutes`).
const listQuery = surfaceQuery(listProductsQuery);
const retrieveQuery = surfaceQuery(expandOnlyQuery);

function idParam(req: Request, res: Response): string | null {
  const { id } = req.params;
  if (!id) {
    sendError(res, 400, 'invalid_request_error', 'id is required');
    return null;
  }
  return id;
}

/** Answer one product, expanded as asked. */
async function answerProduct(
  res: Response,
  merchant: MerchantRow,
  row: ProductRow,
  expand: readonly string[] | undefined,
): Promise<void> {
  const tree = parseExpand(res, 'product', expand, { list: false });
  if (!tree) return;
  const dto = toProductDTO(row);
  await expandObjects([dto], 'product', tree, merchant.id);
  res.status(200).json(dto);
}

/**
 * Orbit's create also names the app scope a product belongs to on the Oxy
 * merchant (ADR 0027 D2) — the dashboard is not a contract. The API never
 * takes it: a first-party app's products are its verified scope's.
 */
const dashboardCreateParams = createProductParams.extend({
  app: z.string().regex(APP_SCOPE_PATTERN).optional(),
});

/** One of the scope's products, by its public id, or the 404 of an unknown one. */
export async function scopedProductOr404(
  merchant: MerchantRow,
  publicId: string,
  scope: AppScope,
): Promise<ProductRow> {
  const product = await findProductForMerchant(getDb(), publicId, merchant.id);
  if (!product || !inScope(product.app, scope)) throw notFound('product');
  return product;
}

async function create(
  req: Request,
  res: Response,
  merchant: MerchantRow,
  surface: QuerySurface,
  _actor: CatalogActor,
  scope: AppScope,
): Promise<void> {
  const parsed =
    surface === 'dashboard'
      ? dashboardCreateParams.safeParse(req.body ?? {})
      : createProductParams.safeParse(req.body ?? {});
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }
  // The API's body is the dashboard's without `app`.
  const body: z.output<typeof dashboardCreateParams> = parsed.data;
  if (!parseExpand(res, 'product', body.expand, { list: false })) return;
  // The scope a product belongs to is the caller's, never the body's; Orbit
  // names one only on the Oxy merchant, the one merchant scopes live on.
  const named = body.app;
  if (named !== undefined && merchant.oxyAppId !== OXY_MERCHANT_APPLICATION_ID) {
    sendError(
      res,
      400,
      'invalid_request_error',
      'app scopes exist only on the Oxy merchant',
      'parameter_invalid',
      'app',
    );
    return;
  }
  const product = await createProduct(merchant, {
    app: scope ?? named ?? null,
    name: body.name,
    active: body.active ?? true,
    description: body.description ?? null,
    images: body.images ?? [],
    metadata: body.metadata ?? {},
    taxCode: body.tax_code ?? null,
    unitLabel: body.unit_label ?? null,
    url: body.url ?? null,
    statementDescriptor: body.statement_descriptor ?? null,
    marketingFeatures: body.marketing_features ?? [],
    defaultPrice: body.default_price_data,
  });
  await answerProduct(res, merchant, product, body.expand);
}

async function retrieve(
  req: Request,
  res: Response,
  merchant: MerchantRow,
  surface: QuerySurface,
  _actor: CatalogActor,
  scope: AppScope,
): Promise<void> {
  const id = idParam(req, res);
  if (!id) return;
  const query = parseQuery(req, res, retrieveQuery[surface]);
  if (!query) return;
  if (!parseExpand(res, 'product', query.expand, { list: false })) return;
  const product = await scopedProductOr404(merchant, id, scope);
  await answerProduct(res, merchant, product, query.expand);
}

/**
 * A product's `active` and `default_price` are reviewed on a merchant that
 * requires review (ADR 0027 D11): such a change answers 202 with the
 * proposal; everything else applies at once.
 */
async function update(
  req: Request,
  res: Response,
  merchant: MerchantRow,
  _surface: QuerySurface,
  actor: CatalogActor,
  scope: AppScope,
): Promise<void> {
  const id = idParam(req, res);
  if (!id) return;
  const parsed = updateProductParams.safeParse(req.body ?? {});
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }
  const body = parsed.data;
  if (!parseExpand(res, 'product', body.expand, { list: false })) return;
  // `app` never changes, so checking it before the write cannot go stale.
  await scopedProductOr404(merchant, id, scope);
  const submitted = await submitCatalogChange(merchant, actor, {
    kind: 'update_product',
    target: id,
    request: changeRequestOf(req.body),
  });
  if ('proposed' in submitted) {
    res.status(202).json(toCatalogChangeProposalDTO(submitted.proposed));
    return;
  }
  await answerProduct(res, merchant, submitted.applied, body.expand);
}

async function list(
  req: Request,
  res: Response,
  merchant: MerchantRow,
  surface: QuerySurface,
  _actor: CatalogActor,
  scope: AppScope,
): Promise<void> {
  const query = parseQuery(req, res, listQuery[surface]);
  if (!query) return;
  const db = getDb();
  await answerList(req, res, {
    query,
    type: 'product',
    merchantId: merchant.id,
    cursor: async (publicId) =>
      (await findProductForMerchant(db, publicId, merchant.id))?.id ?? null,
    fetch: (page) =>
      listProductsForMerchant(db, {
        merchantId: merchant.id,
        page,
        active: query.active,
        ids: query.ids,
        appScope: scope,
      }),
    serialize: toProductDTO,
  });
}

async function remove(
  req: Request,
  res: Response,
  merchant: MerchantRow,
  _surface: QuerySurface,
  _actor: CatalogActor,
  scope: AppScope,
): Promise<void> {
  const id = idParam(req, res);
  if (!id) return;
  await scopedProductOr404(merchant, id, scope);
  const deleted = await deleteProduct(merchant, id);
  res.status(200).json({ id: deleted.publicId, object: 'product', deleted: true });
}

export const PRODUCT_ROUTES: readonly CatalogRoute[] = [
  // A first-party app manages its own products (ADR 0027 D2): created in its
  // scope, and nothing outside it found.
  { method: 'post', path: '/products', core: create, appScope: 'confined' },
  { method: 'get', path: '/products', core: list, appScope: 'confined' },
  { method: 'get', path: '/products/:id', core: retrieve, appScope: 'confined' },
  { method: 'post', path: '/products/:id', core: update, appScope: 'confined' },
  { method: 'delete', path: '/products/:id', core: remove, appScope: 'confined' },
];
