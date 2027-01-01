import { describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { mountMerchantTerms } from '../connect';
import { renderSellerPayments, type SellerPayment } from '../sellerPayments';

describe('merchant terms', () => {
  test('links the three agreements and emits evidence only while the seller has opted in', () => {
    const window = new Window();
    const host = window.document.createElement('div');
    window.document.body.append(host);
    const terms = mountMerchantTerms(host as unknown as HTMLElement);
    const checkbox = host.querySelector('input');
    expect(host.querySelector('div')?.firstElementChild?.textContent).toBe(
      'Peable charges a 2% application fee on direct card payments.',
    );
    expect(checkbox?.checked).toBe(false);
    expect(terms.acceptance()).toBeUndefined();
    expect([...host.querySelectorAll('a')].map((link) => link.href)).toEqual([
      'https://oxy.so/transparency/legal/terms/#section-25',
      'https://oxy.so/transparency/legal/privacy/#section-12',
      'https://stripe.com/connect-account/legal/full',
    ]);

    checkbox?.click();
    expect(terms.acceptance()).toEqual({
      accepted: true,
      date: expect.any(Number),
      terms_version: '2026-12-02.1',
    });
    checkbox?.click();
    expect(terms.acceptance()).toBeUndefined();
    terms.unmount();
    expect(host.children).toHaveLength(0);
  });
});

describe('seller payments', () => {
  const payment: SellerPayment = {
    id: 'pi_first',
    connected_account: 'ca_seller',
    amount: '10000',
    currency: 'EUR',
    status: 'succeeded',
    description: 'Order 42',
    created: 1796170000,
    application_fee_amount: '200',
    application_fee_rate_bps: 200,
  };

  test('shows the fee and rate in the row and its detail, including when it rounds to zero', async () => {
    const window = new Window();
    const requests: unknown[] = [];
    const view = renderSellerPayments(
      window.document as unknown as Document,
      'ca_seller',
      async (query) => {
        requests.push(query);
        if (query.starting_after === payment.id) {
          return {
            data: [{ ...payment, id: 'pi_small', amount: '24', application_fee_amount: null }],
            has_more: false,
          };
        }
        return { data: [payment], has_more: true };
      },
    );
    await Promise.resolve();
    expect(view.querySelector('tbody tr td:nth-child(3)')?.textContent).toBe('2.00 EUR (2%)');
    expect(view.querySelector('details dl')?.textContent).toContain(
      'Peable application fee2.00 EUR (2%)',
    );
    view.querySelector('button')?.click();
    await Promise.resolve();
    expect(view.querySelector('tbody tr:nth-child(2) td:nth-child(3)')?.textContent).toBe(
      '0.00 EUR (2%)',
    );
    expect(requests).toEqual([
      { connected_account: 'ca_seller' },
      { connected_account: 'ca_seller', starting_after: 'pi_first' },
    ]);
  });

  test('a platform that sets its own fee names the column and shows the amount without Peable’s rate', async () => {
    const window = new Window();
    const view = renderSellerPayments(
      window.document as unknown as Document,
      'ca_seller',
      async () => {
        const { application_fee_rate_bps: _rate, ...own } = payment;
        return { data: [{ ...own, application_fee_amount: '1500' }], has_more: false };
      },
      undefined,
      'Mercaria commission',
    );
    await Promise.resolve();
    expect(view.querySelector('thead')?.textContent).toContain('Mercaria commission');
    expect(view.querySelector('tbody tr td:nth-child(3)')?.textContent).toBe('15.00 EUR');
    expect(view.querySelector('details dl')?.textContent).toContain('Mercaria commission15.00 EUR');
    expect(view.textContent).not.toContain('Peable application fee');
  });

  test('never renders a page containing another seller’s payment', async () => {
    const window = new Window();
    const view = renderSellerPayments(
      window.document as unknown as Document,
      'ca_seller',
      async () => ({
        data: [payment, { ...payment, connected_account: 'ca_other' }],
        has_more: false,
      }),
    );
    await Promise.resolve();
    expect(view.querySelector('tbody')?.children).toHaveLength(0);
    expect(view.querySelector('[role=status]')?.textContent).toBe('Payments could not be loaded.');
  });
});
