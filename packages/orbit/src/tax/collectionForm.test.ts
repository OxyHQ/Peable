import { describe, expect, it } from 'bun:test';
import { updateTaxSettingsParams } from '@peable.to/contracts';
import { TAX_REFUSE_IN_MAX } from '@peable.to/contracts/vocabulary';
import { createDashboardApi, type DashboardScope } from '../api/dashboard';
import type { HttpMethod, OrbitTransport, RequestOptions } from '../api/transport';
import {
  addRefuseIn,
  buildCollectionSettingsBody,
  type CollectionSettingsForm,
  isSalesRegion,
  removeRefuseIn,
} from './collectionForm';

const FORM: CollectionSettingsForm = {
  legalName: 'Example Company',
  country: 'US',
  state: 'DE',
  postalCode: '19802',
  city: 'Wilmington',
  line1: '123 Example St',
  line2: 'Suite 42',
  defaultTaxCode: 'txcd_10000000',
  taxBehavior: 'inclusive',
  refuseIn: [],
};

describe('collection settings address and price treatment', () => {
  it('preserves the full loaded address when only the legal name changes', () => {
    const body = buildCollectionSettingsBody({ ...FORM, legalName: 'Updated Company' });
    expect(updateTaxSettingsParams.parse(body)).toEqual(body);
    expect(body.head_office).toEqual({
      country: 'US',
      state: 'DE',
      postal_code: '19802',
      city: 'Wilmington',
      line1: '123 Example St',
      line2: 'Suite 42',
    });
    expect(body.default_tax_behavior).toBe('inclusive');
    expect(body).not.toHaveProperty('approved_by');
    expect(body).not.toHaveProperty('status');
  });

  it('allows explicit exclusive pricing and clearing optional address fields', () => {
    const body = buildCollectionSettingsBody({ ...FORM, taxBehavior: 'exclusive', line2: '  ' });
    expect(updateTaxSettingsParams.parse(body)).toEqual(body);
    expect(body.default_tax_behavior).toBe('exclusive');
    expect(body.head_office?.line2).toBeNull();
    expect(body.head_office?.line1).toBe(FORM.line1);
  });
});

describe('where the merchant does not sell unregistered (refuse_in, ADR 0027 D9)', () => {
  it('adds a typed country or the EU once, in the contract’s capitals', () => {
    let list: readonly string[] = [];
    for (const typed of [' de ', 'eu', 'GB', 'DE']) {
      const next = addRefuseIn(list, typed);
      expect(next.error).toBeNull();
      list = next.list;
    }
    expect(list).toEqual(['DE', 'EU', 'GB']);
    expect(isSalesRegion('EU')).toBe(true);
    expect(isSalesRegion('DE')).toBe(false);
  });

  it('refuses what the contract would refuse, and leaves the list as it was', () => {
    for (const typed of ['', 'D', 'DEU', 'D1', 'é']) {
      expect(addRefuseIn(['GB'], typed)).toEqual({ list: ['GB'], error: 'invalid' });
    }
    const full = Array.from({ length: TAX_REFUSE_IN_MAX }, (_, i) =>
      String.fromCharCode(65 + (Math.floor(i / 26) % 26), 65 + (i % 26)),
    );
    expect(addRefuseIn(full, 'ZZ').error).toBe('full');
  });

  it('removes one entry and keeps the others in order', () => {
    expect(removeRefuseIn(['DE', 'EU', 'GB'], 'EU')).toEqual(['DE', 'GB']);
    expect(removeRefuseIn(['DE'], 'FR')).toEqual(['DE']);
  });

  it('is saved in the one settings body, an empty list included', () => {
    const body = buildCollectionSettingsBody({ ...FORM, refuseIn: ['EU', 'GB'] });
    expect(updateTaxSettingsParams.parse(body)).toEqual(body);
    expect(body.unregistered_consumer_sales).toEqual({ refuse_in: ['EU', 'GB'] });
    const cleared = buildCollectionSettingsBody(FORM);
    expect(updateTaxSettingsParams.parse(cleared)).toEqual(cleared);
    expect(cleared.unregistered_consumer_sales).toEqual({ refuse_in: [] });
  });

  it('goes through the settings PATCH every other field uses, and nothing else', async () => {
    const calls: { method: HttpMethod; path: string; options?: RequestOptions }[] = [];
    const transport: OrbitTransport = {
      async request<T>(method: HttpMethod, path: string, options?: RequestOptions) {
        calls.push({ method, path, ...(options ? { options } : {}) });
        return { object: 'tax.settings', status: 'draft' } as T;
      },
    };
    const scope: DashboardScope = { applicationId: 'app_1', environment: 'development' };
    let list = addRefuseIn([], 'eu').list;
    list = addRefuseIn(list, 'gb').list;
    list = removeRefuseIn(list, 'EU');
    await createDashboardApi(transport).tax.updateSettings(
      scope,
      buildCollectionSettingsBody({ ...FORM, refuseIn: list }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('PATCH');
    expect(calls[0]?.path).toBe(
      '/v1/dashboard/applications/app_1/tax/settings?environment=development',
    );
    const body = calls[0]?.options?.body as Record<string, unknown>;
    expect(body.unregistered_consumer_sales).toEqual({ refuse_in: ['GB'] });
    // The same save carries the seller fields: one revision, never a side route.
    expect(body.legal_name).toBe(FORM.legalName);
    expect(body).not.toHaveProperty('status');
  });
});
