import { describe, expect, it } from 'bun:test';
import type { CatalogChangeProposal } from '@peable.to/shared-types';
import { setLocale } from '../i18n';
import { approvalBlock, describeProposal, isProposal } from './proposals';

const PROPOSAL: CatalogChangeProposal = {
  id: 'ccp_1',
  object: 'catalog_change_proposal',
  livemode: true,
  kind: 'create_price',
  target: 'prod_plus',
  request: {
    product: 'prod_plus',
    currency: 'EUR',
    unit_amount: '499',
    recurring: { interval: 'month' },
    lookup_key: 'plus_monthly',
    transfer_lookup_key: true,
  },
  status: 'pending',
  proposed_by: 'user_alice',
  decided_by: null,
  result: null,
  created: 1_800_000_000,
  decided_at: null,
  expires_at: 1_801_209_600,
};

describe('a catalog write answer', () => {
  it('is a proposal only when the gateway says so', () => {
    expect(isProposal(PROPOSAL)).toBe(true);
    expect(isProposal({ object: 'price', id: 'price_1' })).toBe(false);
    expect(isProposal(null)).toBe(false);
    expect(isProposal('catalog_change_proposal')).toBe(false);
  });
});

describe('who may approve', () => {
  it('is never the proposer, and needs billing:manage', () => {
    expect(approvalBlock(PROPOSAL, 'user_bob', true)).toBeNull();
    expect(approvalBlock(PROPOSAL, 'user_alice', true)).toBe('own');
    expect(approvalBlock(PROPOSAL, 'user_bob', false)).toBe('permission');
    // Without the permission that is the reason, even for the proposer.
    expect(approvalBlock(PROPOSAL, 'user_alice', false)).toBe('permission');
    // Not knowing who is signed in leaves the gateway to refuse.
    expect(approvalBlock(PROPOSAL, null, true)).toBeNull();
  });
});

describe('what a proposal says it does', () => {
  setLocale('en');

  it('a new price taking over a lookup key', () => {
    expect(describeProposal(PROPOSAL)).toBe(
      'New price 4.99 EUR / month for prod_plus · takes over lookup key plus_monthly',
    );
  });

  it('a price change, field by field', () => {
    expect(
      describeProposal({
        kind: 'update_price',
        target: 'price_1',
        request: { active: false, lookup_key: '', tax_behavior: 'inclusive' },
      }),
    ).toBe('Price price_1: archive, lookup key removed, tax included');
  });

  it("a product's sale and default price", () => {
    expect(
      describeProposal({
        kind: 'update_product',
        target: 'prod_1',
        request: { active: false, default_price: 'price_9' },
      }),
    ).toBe('Product prod_1: archive, default price price_9');
    expect(
      describeProposal({
        kind: 'update_product',
        target: 'prod_1',
        request: { default_price: '' },
      }),
    ).toBe('Product prod_1: no default price');
  });

  it('what a product grants, a feature and the setting itself', () => {
    expect(
      describeProposal({
        kind: 'attach_feature',
        target: 'prod_plus',
        request: { entitlement_feature: 'feat_plus' },
      }),
    ).toBe('Grant feature feat_plus with prod_plus');
    expect(
      describeProposal({
        kind: 'attach_feature',
        target: 'prod_pass',
        request: {
          entitlement_feature: 'feat_seats',
          value: '5',
          duration: { interval: 'day', interval_count: 30 },
        },
      }),
    ).toBe('Grant feature feat_seats with prod_pass (value 5 · 30 days per purchase)');
    expect(
      describeProposal({
        kind: 'detach_feature',
        target: 'prod_plus',
        request: { product_feature: 'prodft_1' },
      }),
    ).toBe('Stop granting prodft_1 with prod_plus');
    expect(
      describeProposal({ kind: 'update_feature', target: 'feat_plus', request: { active: false } }),
    ).toBe('Archive feature feat_plus (withdraws it from every product)');
    expect(
      describeProposal({
        kind: 'update_billing_settings',
        target: null,
        request: { catalog_review: { required: false } },
      }),
    ).toBe('Turn off second-person approval of catalog changes');
  });

  it('in Spanish too', () => {
    setLocale('es');
    expect(describeProposal({ kind: 'update_feature', target: 'feat_x', request: {} })).toBe(
      'Desarchivar la función feat_x',
    );
    setLocale('en');
  });
});
