import { describe, expect, test } from 'bun:test';
import { createCheckoutSessionParams, createPaymentIntentParams } from '../index';

const payment = { amount: '5000', rail: 'card', currency: 'EUR', connected_account: 'ca_1' };
const session = {
  success_url: 'https://marketplace.example/order',
  connected_account: 'ca_1',
  line_items: [
    {
      quantity: 1,
      price_data: { currency: 'EUR', unit_amount: '5000', product_data: { name: 'Item' } },
    },
  ],
};

describe('application_fee_amount on a direct card charge (ADR 0015 §3)', () => {
  test('a payment takes a canonical non-negative integer string', () => {
    for (const fee of ['0', '1', '750', '5000']) {
      expect(
        createPaymentIntentParams.safeParse({ ...payment, application_fee_amount: fee }).success,
      ).toBe(true);
    }
    expect(createPaymentIntentParams.safeParse(payment).success).toBe(true);
    for (const fee of ['-1', '1.5', '01', '1e3', '', ' 5', 'abc', 100, null]) {
      expect(
        createPaymentIntentParams.safeParse({ ...payment, application_fee_amount: fee }).success,
      ).toBe(false);
    }
  });

  test('a Checkout Session takes it inside payment_intent_data, and nowhere else', () => {
    expect(
      createCheckoutSessionParams.safeParse({
        ...session,
        payment_intent_data: { application_fee_amount: '600', metadata: { order: 'o_1' } },
      }).success,
    ).toBe(true);
    for (const fee of ['-1', '1.5', '01', 600]) {
      expect(
        createCheckoutSessionParams.safeParse({
          ...session,
          payment_intent_data: { application_fee_amount: fee },
        }).success,
      ).toBe(false);
    }
    expect(
      createCheckoutSessionParams.safeParse({ ...session, application_fee_amount: '600' }).success,
    ).toBe(false);
  });
});
