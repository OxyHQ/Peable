import { afterEach, beforeEach, expect, test } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { installCheckoutMocks, mocks, resetMocks } from '../../__tests__/checkoutMocks';
import { intentFixture } from '../../__tests__/intentFixture';
import { lineItemFixture, refusal, sessionFixture } from '../../__tests__/sessionFixture';

installCheckoutMocks();
const { CheckoutPage } = await import('../CheckoutPage');
const { I18nProvider } = await import('../../i18n');
const { QUANTITY_DEBOUNCE_MS } = await import('../OrderSummary');

const SECRET = 'cs_0123456789abcdef01234567_secret_00112233445566778899aabbccddeeff';

beforeEach(() => {
  resetMocks();
});
afterEach(() => {
  cleanup();
});

test("the pay button follows submit_type; auto subscribes in subscription mode (Stripe's rule)", () => {
  const label = (overrides: Parameters<typeof sessionFixture>[0]) => {
    render(<CheckoutPage initialSession={sessionFixture(overrides)} clientSecret={SECRET} />);
    const name = screen.getAllByRole('button').map((button) => button.textContent ?? '');
    cleanup();
    return name;
  };
  expect(label({ mode: 'subscription', submit_type: 'auto' })).toContain('Subscribe');
  expect(label({ mode: 'payment', submit_type: 'subscribe' })).toContain('Subscribe');
  expect(label({ mode: 'payment', submit_type: 'auto' })).not.toContain('Subscribe');
});

test('renders the order with the gateway totals, discount and tax lines', () => {
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        amount_subtotal: '2000',
        amount_total: '1980',
        total_details: { amount_discount: '200', amount_tax: '180', amount_shipping: '0' },
        discount: {
          promotion_code: 'SPRING',
          coupon_name: null,
          amount_off: null,
          percent_off: 10,
        },
        automatic_tax: { enabled: true, status: 'complete' },
      })}
      clientSecret={SECRET}
    />,
  );
  expect(screen.getByText('Notebook')).toBeTruthy();
  expect(screen.getByText('€10.00 each')).toBeTruthy();
  expect(screen.getByText('Discount (SPRING)')).toBeTruthy();
  expect(screen.getByText('−€2.00')).toBeTruthy();
  expect(screen.getByText('€1.80')).toBeTruthy();
  expect(screen.getByTestId('amount-total').textContent).toBe('€19.80');
  expect(screen.getByRole('button', { name: 'Pay €19.80' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Terms' }).getAttribute('href')).toBe(
    'https://oxy.so/transparency/legal/terms/#section-25',
  );
  expect(screen.getByRole('link', { name: 'Privacy' }).getAttribute('href')).toBe(
    'https://oxy.so/transparency/legal/privacy/#section-12',
  );
  expect(
    screen.getByRole('link', { name: 'Consumer Health Data Privacy' }).getAttribute('href'),
  ).toBe('https://oxy.so/transparency/legal/health-privacy/');
});

test('an adjustable quantity is sent once the payer stops, and the answer replaces the totals', async () => {
  const line = lineItemFixture({
    quantity: 1,
    amount_subtotal: '1000',
    adjustable_quantity: { enabled: true, minimum: 1, maximum: 3 },
  });
  mocks.updateCheckoutSession.mockImplementation(async () =>
    sessionFixture({
      line_items: [{ ...line, quantity: 3, amount_subtotal: '3000' }],
      amount_subtotal: '3000',
      amount_total: '3000',
    }),
  );
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        line_items: [line],
        amount_subtotal: '1000',
        amount_total: '1000',
      })}
      clientSecret={SECRET}
    />,
  );
  const increase = screen.getByRole('button', { name: 'Increase quantity of Notebook' });
  fireEvent.click(increase);
  fireEvent.click(increase);
  // At the maximum: the stepper refuses to go further.
  expect((increase as HTMLButtonElement).disabled).toBe(true);
  expect(mocks.updateCheckoutSession).not.toHaveBeenCalled();

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, QUANTITY_DEBOUNCE_MS + 50));
  });
  expect(mocks.updateCheckoutSession).toHaveBeenCalledTimes(1);
  expect(mocks.updateCheckoutSession.mock.calls[0]?.[2]).toEqual({
    line_items: [{ id: line.id, quantity: 3 }],
  });
  await waitFor(() => {
    expect(screen.getByTestId('amount-total').textContent).toBe('€30.00');
  });
});

test('a refused promotion code is shown at the code field', async () => {
  mocks.updateCheckoutSession.mockImplementation(async () => {
    throw refusal('This code has expired.', 'promotion_code');
  });
  render(
    <CheckoutPage
      initialSession={sessionFixture({ allow_promotion_codes: true })}
      clientSecret={SECRET}
    />,
  );
  fireEvent.change(screen.getByLabelText('Promotion code'), { target: { value: 'OLD' } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('This code has expired.');
  expect(screen.getByLabelText('Promotion code').getAttribute('aria-invalid')).toBe('true');
  expect(mocks.updateCheckoutSession.mock.calls[0]?.[2]).toEqual({ promotion_code: 'OLD' });
});

test('an applied code can be removed', async () => {
  mocks.updateCheckoutSession.mockImplementation(async () =>
    sessionFixture({ allow_promotion_codes: true }),
  );
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        allow_promotion_codes: true,
        discount: {
          promotion_code: 'SPRING',
          coupon_name: null,
          amount_off: null,
          percent_off: 10,
        },
      })}
      clientSecret={SECRET}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  await waitFor(() => {
    expect(screen.getByLabelText('Promotion code')).toBeTruthy();
  });
  expect(mocks.updateCheckoutSession.mock.calls[0]?.[2]).toEqual({ promotion_code: '' });
});

test('a required field the gateway names is shown at that field (bracket param)', async () => {
  mocks.confirmCheckoutSession.mockImplementation(async () => {
    throw refusal('Enter your email.', 'customer_details[email]');
  });
  render(<CheckoutPage initialSession={sessionFixture()} clientSecret={SECRET} />);
  fireEvent.click(screen.getByRole('button', { name: 'Pay €20.00' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('Enter your email.');
  expect(screen.getByLabelText('Email').getAttribute('aria-invalid')).toBe('true');
  // Nothing filled in, so nothing was sent before the confirm.
  expect(mocks.updateCheckoutSession).not.toHaveBeenCalled();
});

test('collected fields are sent with the order, and a custom field refused by index is shown at its key', async () => {
  const session = sessionFixture({
    billing_address_collection: 'required',
    phone_number_collection: { enabled: true },
    consent_collection: { terms_of_service: 'required', immediate_performance: null },
    terms_of_service_url: 'https://merchant.example/terms',
    custom_fields: [
      {
        key: 'size',
        label: { type: 'custom', custom: 'T-shirt size' },
        type: 'dropdown',
        optional: false,
        dropdown: {
          options: [
            { label: 'Small', value: 's' },
            { label: 'Large', value: 'l' },
          ],
          value: null,
        },
        text: null,
        numeric: null,
      },
    ],
  });
  mocks.updateCheckoutSession.mockImplementation(async () => {
    throw refusal('This option is not available.', 'custom_fields[0][value]');
  });
  render(<CheckoutPage initialSession={session} clientSecret={SECRET} />);
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ana@example.com' } });
  fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '+34600000000' } });
  fireEvent.change(screen.getByLabelText('Country (2-letter code)'), { target: { value: 'es' } });
  fireEvent.change(screen.getByLabelText('Address line 1'), { target: { value: 'Calle 1' } });
  fireEvent.change(screen.getByLabelText('T-shirt size'), { target: { value: 'l' } });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Pay €20.00' }));

  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('This option is not available.');
  expect(screen.getByLabelText('T-shirt size').getAttribute('aria-invalid')).toBe('true');
  expect(mocks.updateCheckoutSession.mock.calls[0]?.[2]).toEqual({
    customer_details: {
      email: 'ana@example.com',
      phone: '+34600000000',
      address: { country: 'ES', line1: 'Calle 1' },
    },
    custom_fields: [{ key: 'size', value: 'l' }],
    consent: { terms_of_service: 'accepted' },
  });
  expect(mocks.confirmCheckoutSession).not.toHaveBeenCalled();
  expect(screen.getByRole('link', { name: 'terms of service' }).getAttribute('href')).toBe(
    'https://merchant.example/terms',
  );
});

test('immediate performance is an unticked checkbox, sent only once the payer ticks it (ADR 0027 D9)', async () => {
  const session = sessionFixture({
    mode: 'subscription',
    consent_collection: {
      terms_of_service: 'none',
      immediate_performance: { terms_version: 'v3' },
    },
  });
  mocks.updateCheckoutSession.mockImplementation(async () => session);
  mocks.confirmCheckoutSession.mockImplementation(async () => {
    throw refusal(
      'ask for the immediate start and acknowledge the right of withdrawal',
      'consent[immediate_performance]',
    );
  });
  render(<CheckoutPage initialSession={session} clientSecret={SECRET} />);
  const box = screen.getByRole('checkbox', {
    name: /if I withdraw within 14 days I pay for the time already used/,
  }) as HTMLInputElement;
  expect(box.checked).toBe(false);
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ana@example.com' } });
  fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));
  // Unticked, nothing is claimed for the payer: the gateway refuses at the box.
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(box.getAttribute('aria-invalid')).toBe('true');
  expect(mocks.updateCheckoutSession.mock.calls[0]?.[2]).toEqual({
    customer_details: { email: 'ana@example.com' },
  });

  fireEvent.click(box);
  fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));
  await waitFor(() => expect(mocks.updateCheckoutSession).toHaveBeenCalledTimes(2));
  expect(mocks.updateCheckoutSession.mock.calls[1]?.[2]).toEqual({
    customer_details: { email: 'ana@example.com' },
    consent: { immediate_performance: 'accepted' },
  });
});

test('a one-time purchase words immediate performance as losing the right of withdrawal', () => {
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        consent_collection: {
          terms_of_service: 'none',
          immediate_performance: { terms_version: 'v3' },
        },
      })}
      clientSecret={SECRET}
    />,
  );
  expect(
    screen.getByRole('checkbox', { name: /I lose my right of withdrawal once it starts/ }),
  ).toBeTruthy();
});

test('a locked email is shown read-only and never sent', async () => {
  mocks.confirmCheckoutSession.mockImplementation(async () =>
    sessionFixture({
      payment_intent: intentFixture({ rail: 'card', client_secret: 'pi_live123_secret_x' }),
    }),
  );
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        customer_email_locked: true,
        customer_details: {
          email: 'locked@example.com',
          name: null,
          phone: null,
          address: null,
          tax_ids: [],
        },
      })}
      clientSecret={SECRET}
    />,
  );
  const email = screen.getByLabelText('Email') as HTMLInputElement;
  expect(email.value).toBe('locked@example.com');
  expect(email.readOnly).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Pay €20.00' }));
  await screen.findByRole('heading', { name: 'Payment' });
  expect(mocks.updateCheckoutSession).not.toHaveBeenCalled();
});

test('the confirm carries the language the payer reads the page in', async () => {
  mocks.confirmCheckoutSession.mockImplementation(async () =>
    sessionFixture({
      payment_intent: intentFixture({ rail: 'card', client_secret: 'pi_live123_secret_x' }),
    }),
  );
  render(
    <I18nProvider locale="fr">
      <CheckoutPage
        initialSession={sessionFixture({
          customer_email_locked: true,
          customer_details: {
            email: 'payeur@example.com',
            name: null,
            phone: null,
            address: null,
            tax_ids: [],
          },
        })}
        clientSecret={SECRET}
      />
    </I18nProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: /^Payer/ }));
  await waitFor(() => {
    expect(mocks.confirmCheckoutSession.mock.calls[0]?.[2]).toMatchObject({ locale: 'fr' });
  });
});

test('a FairCoin order, once confirmed, is locked and shows the wallet payment', async () => {
  const intent = intentFixture({ amount: '100000000' });
  mocks.confirmCheckoutSession.mockImplementation(async () =>
    sessionFixture({
      currency: 'FAIR',
      rail: 'faircoin',
      network: 'testnet',
      line_items: [
        lineItemFixture({
          currency: 'FAIR',
          unit_amount: '50000000',
          amount_subtotal: '100000000',
        }),
      ],
      amount_subtotal: '100000000',
      amount_total: '100000000',
      payment_intent: intent,
    }),
  );
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        currency: 'FAIR',
        rail: 'faircoin',
        network: 'testnet',
        line_items: [
          lineItemFixture({
            currency: 'FAIR',
            unit_amount: '50000000',
            amount_subtotal: '100000000',
            adjustable_quantity: { enabled: true, minimum: 1, maximum: 5 },
          }),
        ],
        amount_subtotal: '100000000',
        amount_total: '100000000',
      })}
      clientSecret={SECRET}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Pay 1 FAIR' }));
  await screen.findByRole('heading', { name: 'Payment' });
  expect(document.activeElement?.textContent).toBe('Payment');
  expect(screen.getByText('Scan with the Peable app')).toBeTruthy();
  // Locked: no stepper any more.
  expect(screen.queryByRole('button', { name: /Increase quantity/ })).toBeNull();
  expect(screen.getByText('Qty 2')).toBeTruthy();
});

test('redirects only once the GATEWAY reports the session complete, never on the provider callback', async () => {
  const intent = intentFixture({ rail: 'card', status: 'requires_payment_method' });
  const paying = sessionFixture({
    payment_intent: intent,
    success_url: 'https://merchant.example/thanks?session=cs_0123456789abcdef01234567',
  });
  // The re-read after the provider accepted: still open.
  mocks.getCheckoutSession.mockImplementation(async () => paying);
  render(<CheckoutPage initialSession={paying} clientSecret={SECRET} />);

  const pay = await screen.findByRole('button', { name: 'Pay €20.00' });
  await waitFor(() => {
    expect((pay as HTMLButtonElement).disabled).toBe(false);
  });
  await act(async () => {
    pay.click();
  });
  expect(mocks.confirmPayment).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Confirming…' })).toBeTruthy();
  expect(mocks.redirectTo).not.toHaveBeenCalled();

  // The gateway moves the payment; the page re-reads the session — still open.
  await act(async () => {
    mocks.intentListener?.({ ...intent, status: 'processing' });
  });
  await waitFor(() => {
    expect(mocks.getCheckoutSession).toHaveBeenCalled();
  });
  expect(mocks.redirectTo).not.toHaveBeenCalled();

  // …and only when the session itself is complete does the payer leave.
  mocks.getCheckoutSession.mockImplementation(async () => ({
    ...paying,
    status: 'complete',
    payment_status: 'paid',
  }));
  await act(async () => {
    mocks.intentListener?.({ ...intent, status: 'succeeded' });
  });
  await waitFor(() => {
    expect(mocks.redirectTo).toHaveBeenCalledWith(
      'https://merchant.example/thanks?session=cs_0123456789abcdef01234567',
    );
  });
  expect(mocks.redirectTo).toHaveBeenCalledTimes(1);
});

test('a complete session without success_url shows the confirmation and the merchant message', () => {
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        status: 'complete',
        payment_status: 'paid',
        confirmation_message: 'See you at the workshop!',
      })}
      clientSecret={SECRET}
    />,
  );
  expect(screen.getByRole('heading', { name: 'Thank you' })).toBeTruthy();
  expect(screen.getByText('Your payment was received.')).toBeTruthy();
  expect(screen.getByText('See you at the workshop!')).toBeTruthy();
  expect(mocks.redirectTo).not.toHaveBeenCalled();
});

test('an expired session shows the expired state with the way back', () => {
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        status: 'expired',
        cancel_url: 'https://merchant.example/cart',
      })}
      clientSecret={SECRET}
    />,
  );
  expect(screen.getByRole('heading', { name: 'This checkout has expired' })).toBeTruthy();
  expect(screen.getByRole('link', { name: /Back to Test Merchant/ }).getAttribute('href')).toBe(
    'https://merchant.example/cart',
  );
  expect(screen.queryByRole('button', { name: /Pay/ })).toBeNull();
});

test('a session past its expires_at is expired even before the gateway says so', () => {
  render(
    <CheckoutPage
      initialSession={sessionFixture({ expires_at: Math.floor(Date.now() / 1000) - 5 })}
      clientSecret={SECRET}
    />,
  );
  expect(screen.getByRole('heading', { name: 'This checkout has expired' })).toBeTruthy();
});

test('the cancel link is offered before payment and gone once the order is locked', () => {
  const { unmount } = render(
    <CheckoutPage
      initialSession={sessionFixture({ cancel_url: 'https://merchant.example/cart' })}
      clientSecret={SECRET}
    />,
  );
  expect(screen.getByRole('link', { name: /Back to Test Merchant/ })).toBeTruthy();
  unmount();
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        cancel_url: 'https://merchant.example/cart',
        payment_intent: intentFixture({ rail: 'card' }),
      })}
      clientSecret={SECRET}
    />,
  );
  expect(screen.queryByRole('link', { name: /Back to Test Merchant/ })).toBeNull();
});

/** An address the payer gave, which the provider then could not put a tax on. */
const givenAddress = {
  email: null,
  name: null,
  phone: null,
  address: {
    country: 'US',
    line1: '1 Main St',
    line2: null,
    city: 'New York',
    state: 'NY',
    postal_code: '10001',
  },
  tax_ids: [],
};

test('an address that is not finished is asked for, never reported as an address that cannot be taxed', () => {
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        automatic_tax: { enabled: true, status: 'failed' },
        customer_details: {
          ...givenAddress,
          address: {
            ...givenAddress.address,
            line1: null,
            city: null,
            state: null,
            postal_code: null,
          },
        },
      })}
      clientSecret={SECRET}
    />,
  );
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText('Enter your billing address to calculate tax.')).toBeTruthy();
  // The price is still not promised, and there is nothing to pay yet.
  expect(screen.getByTestId('amount-total').textContent).toBe('—');
});

test('tax that cannot be calculated fails closed: no payment, and the payer can try again', async () => {
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        automatic_tax: { enabled: true, status: 'failed' },
        customer_details: givenAddress,
      })}
      clientSecret={SECRET}
    />,
  );
  expect(screen.getByRole('alert').textContent).toContain('Tax cannot be calculated');
  // No price is promised before the tax is known, and the button cannot be pressed.
  expect(screen.getByTestId('amount-total').textContent).toBe('—');
  expect(
    (screen.getByRole('button', { name: 'Calculating tax…' }) as HTMLButtonElement).disabled,
  ).toBe(true);
  mocks.updateCheckoutSession.mockImplementation(async () =>
    sessionFixture({
      automatic_tax: { enabled: true, status: 'complete' },
      customer_details: {
        email: null,
        name: null,
        phone: null,
        address: {
          country: 'ES',
          line1: null,
          line2: null,
          city: null,
          state: null,
          postal_code: null,
        },
        tax_ids: [],
      },
    }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Pay €20.00' })).toBeTruthy());
  expect(screen.getByTestId('amount-total').textContent).toBe('€20.00');
});

test('the price and the button wait for a country, then follow it', async () => {
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        automatic_tax: { enabled: true, status: 'requires_location_inputs' },
      })}
      clientSecret={SECRET}
    />,
  );
  expect(screen.getByTestId('amount-total').textContent).toBe('—');
  expect(
    (screen.getByRole('button', { name: 'Calculating tax…' }) as HTMLButtonElement).disabled,
  ).toBe(true);
  // automatic_tax on → full billing form: name, line1, city are required.
  expect(screen.getByLabelText('Full name')).toBeTruthy();
  expect(screen.getByLabelText('Address line 1')).toBeTruthy();
  mocks.updateCheckoutSession.mockImplementation(async () =>
    sessionFixture({
      automatic_tax: { enabled: true, status: 'complete' },
      total_details: { amount_discount: '0', amount_tax: '347', amount_shipping: '0' },
      customer_details: {
        email: null,
        name: 'Payer',
        phone: null,
        address: {
          country: 'ES',
          line1: 'Calle 1',
          line2: null,
          city: 'Madrid',
          state: null,
          postal_code: '28001',
        },
        tax_ids: [],
      },
    }),
  );
  fireEvent.change(screen.getByLabelText('Full name'), { target: { value: 'Payer' } });
  fireEvent.change(screen.getByLabelText('Country (2-letter code)'), { target: { value: 'ES' } });
  fireEvent.change(screen.getByLabelText('Address line 1'), { target: { value: 'Calle 1' } });
  fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Madrid' } });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Pay €20.00' })).toBeTruthy());
  expect(mocks.updateCheckoutSession.mock.calls[0]?.[2]).toMatchObject({
    customer_details: { address: { country: 'ES', line1: 'Calle 1', city: 'Madrid' } },
  });
  expect(screen.getByTestId('amount-total').textContent).toBe('€20.00');
});

test('a double click on pay confirms once', async () => {
  let release: (() => void) | undefined;
  mocks.updateCheckoutSession.mockImplementation(async () => sessionFixture());
  mocks.confirmCheckoutSession.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = () =>
          resolve(sessionFixture({ payment_intent: intentFixture({ rail: 'card' }) }));
      }),
  );
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        customer_details: {
          email: 'p@example.com',
          name: null,
          phone: null,
          address: null,
          tax_ids: [],
        },
      })}
      clientSecret={SECRET}
    />,
  );
  const pay = screen.getByRole('button', { name: 'Pay €20.00' });
  fireEvent.click(pay);
  fireEvent.click(pay);
  fireEvent.submit(pay.closest('form') as HTMLFormElement);
  await waitFor(() => expect(mocks.confirmCheckoutSession).toHaveBeenCalledTimes(1));
  release?.();
  await waitFor(() => expect(screen.getByRole('heading', { name: 'Payment' })).toBeTruthy());
  expect(mocks.confirmCheckoutSession).toHaveBeenCalledTimes(1);
});

test("the merchant's branding becomes the page's CSS variables and the provider's appearance", async () => {
  const branding = {
    icon_url: 'https://cdn.example/icon.png',
    logo_url: null,
    primary_color: '#aa3300',
    accent_color: '#003344',
    font: 'serif' as const,
    border_style: 'pill' as const,
  };
  const { container } = render(
    <CheckoutPage
      initialSession={sessionFixture({ branding, payment_intent: intentFixture({ rail: 'card' }) })}
      clientSecret={SECRET}
    />,
  );
  const shell = container.querySelector('.checkout-shell') as HTMLElement;
  expect(shell.style.getPropertyValue('--peable-color-primary')).toBe('#aa3300');
  expect(shell.style.getPropertyValue('--peable-border-radius')).toBe('999px');
  expect(shell.style.getPropertyValue('--peable-font-family')).toContain('Georgia');
  expect(shell.style.getPropertyValue('--peable-color-accent')).toBe('#003344');
  expect(container.querySelector('.brand-header__icon')?.getAttribute('src')).toBe(
    'https://cdn.example/icon.png',
  );
  await waitFor(() => {
    expect(mocks.elementsOptions).toHaveLength(1);
  });
  const appearance = mocks.elementsOptions[0]?.appearance as {
    variables: Record<string, string>;
  };
  expect(appearance.variables.colorPrimary).toBe('#aa3300');
  expect(appearance.variables.borderRadius).toBe('999px');
});

test('setup mode saves the card and completes only when the gateway says so', async () => {
  const setup = sessionFixture({
    mode: 'setup',
    payment_status: 'no_payment_required',
    line_items: [],
    amount_subtotal: '0',
    amount_total: '0',
    setup_intent: {
      id: 'seti_0123456789abcdef01234567',
      client_secret: 'seti_0123456789abcdef01234567_secret_aa',
      status: 'requires_payment_method',
    },
  });
  mocks.getCheckoutSession.mockImplementation(async () => ({ ...setup, status: 'complete' }));
  render(<CheckoutPage initialSession={setup} clientSecret={SECRET} />);
  const save = await screen.findByRole('button', { name: 'Save payment details' });
  await waitFor(() => {
    expect((save as HTMLButtonElement).disabled).toBe(false);
  });
  expect(mocks.getSetupClientAction).toHaveBeenCalledWith(
    'seti_0123456789abcdef01234567',
    'seti_0123456789abcdef01234567_secret_aa',
  );
  await act(async () => {
    save.click();
  });
  expect(mocks.confirmSetup).toHaveBeenCalledTimes(1);
  expect(await screen.findByText('Your payment details were saved.')).toBeTruthy();
});

test('FairCoin is always offered beside the card, and the payer’s choice is what confirms (ADR 0021)', async () => {
  const quoted = intentFixture({ amount: '5000000000' }, {});
  const fair = {
    ...quoted,
    faircoin: {
      ...(quoted.faircoin as NonNullable<typeof quoted.faircoin>),
      quote: {
        currency: 'EUR' as const,
        amount: '2000',
        rate: '0.4',
        price: { source: 'wfair-base' as const, usd_per_fair: '0.5', observed_at: 1_790_000_000 },
        reference_rates: {
          source: 'ecb' as const,
          usd_per_eur: '1.25',
          currency_per_eur: '1',
          observed_at: 1_790_000_000,
        },
        quoted_at: 1_790_000_000,
        expires_at: 1_790_000_600,
      },
    },
  };
  mocks.confirmCheckoutSession.mockImplementation(async () =>
    sessionFixture({ payment_intent: fair }),
  );
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        customer_email_locked: true,
        customer_details: {
          email: 'payer@example.com',
          name: null,
          phone: null,
          address: null,
          tax_ids: [],
        },
      })}
      clientSecret={SECRET}
    />,
  );
  expect((screen.getByLabelText('Card') as HTMLInputElement).checked).toBe(true);
  fireEvent.click(screen.getByLabelText('FairCoin'));
  fireEvent.click(screen.getByRole('button', { name: 'Pay €20.00' }));
  await screen.findByRole('heading', { name: 'Payment' });
  // The page's language travels with the confirm (English: no provider above it).
  expect(mocks.confirmCheckoutSession.mock.calls[0]?.[2]).toEqual({
    payment_method_type: 'faircoin',
    locale: 'en',
  });
  expect(screen.getByText('50 FAIR')).toBeTruthy();
  expect(screen.getByText(/Priced at €20.00 · 1 FAIR = 0.4 EUR/)).toBeTruthy();
  // The payer may still go back to the card: the gateway replaces the unpaid payment.
  mocks.confirmCheckoutSession.mockImplementation(async () =>
    sessionFixture({ payment_intent: intentFixture({ rail: 'card' }) }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Pay by card instead' }));
  await waitFor(() => {
    expect(mocks.confirmCheckoutSession.mock.calls[1]?.[2]).toEqual({
      payment_method_type: 'card',
      locale: 'en',
    });
  });
});

test('FairCoin that cannot be priced is shown disabled with its reason, never hidden', () => {
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        faircoin: { available: false, unavailable_reason: 'price_unavailable' },
      })}
      clientSecret={SECRET}
    />,
  );
  expect((screen.getByLabelText('FairCoin') as HTMLInputElement).disabled).toBe(true);
  expect(screen.getByText(/FairCoin cannot be priced right now/)).toBeTruthy();
});

test('a refusal is shown in the payer’s language by its code, never the server’s English text', async () => {
  mocks.updateCheckoutSession.mockImplementation(async () => sessionFixture());
  mocks.confirmCheckoutSession.mockImplementation(async () => {
    throw Object.assign(new Error('provider said: acct_123 is restricted'), {
      statusCode: 500,
      code: 'internal_error',
    });
  });
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        customer_details: {
          email: 'p@example.com',
          name: null,
          phone: null,
          address: null,
          tax_ids: [],
        },
      })}
      clientSecret={SECRET}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Pay €20.00' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('This payment could not be confirmed.');
});

test('a confirm refused because the order moved re-reads the session', async () => {
  mocks.updateCheckoutSession.mockImplementation(async () => sessionFixture());
  mocks.getCheckoutSession.mockImplementation(async () => sessionFixture());
  mocks.confirmCheckoutSession.mockImplementation(async () => {
    throw Object.assign(new Error('this checkout changed; reload and try again'), {
      statusCode: 409,
      code: 'checkout_session_changed',
    });
  });
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        customer_details: {
          email: 'p@example.com',
          name: null,
          phone: null,
          address: null,
          tax_ids: [],
        },
      })}
      clientSecret={SECRET}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Pay €20.00' }));
  await waitFor(() => expect(mocks.getCheckoutSession).toHaveBeenCalled());
  expect((await screen.findByRole('alert')).textContent).toBe(
    'This checkout changed. Reload the page and try again.',
  );
});

// ---- no polling: the page reads the session on a push or the payer's return, never on a clock ----

const locked = () =>
  sessionFixture({
    payment_intent: intentFixture({ rail: 'card', client_secret: 'pi_live123_secret_x' }),
  });
const comeBack = async () => {
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
};

test('a locked session starts no interval and reads nothing however long it stays open', async () => {
  const intervals: unknown[] = [];
  const native = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    if (Number(args[1]) >= 1000) intervals.push(args[1]);
    return native(...args);
  }) as typeof setInterval;
  try {
    mocks.getCheckoutSession.mockImplementation(async () => locked());
    render(<CheckoutPage initialSession={locked()} clientSecret={SECRET} />);
    await screen.findByRole('heading', { name: 'Payment' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(intervals).toEqual([]);
    expect(mocks.getCheckoutSession).not.toHaveBeenCalled();
  } finally {
    globalThis.setInterval = native;
  }
});

test('the payer coming back reads the session once, and twice in a row is the same visit', async () => {
  mocks.getCheckoutSession.mockImplementation(async () => locked());
  render(<CheckoutPage initialSession={locked()} clientSecret={SECRET} />);
  await screen.findByRole('heading', { name: 'Payment' });
  await comeBack();
  await waitFor(() => {
    expect(mocks.getCheckoutSession).toHaveBeenCalledTimes(1);
  });
  await comeBack();
  expect(mocks.getCheckoutSession).toHaveBeenCalledTimes(1);
});

test('an expired session reads nothing on return', async () => {
  render(
    <CheckoutPage initialSession={sessionFixture({ status: 'expired' })} clientSecret={SECRET} />,
  );
  await comeBack();
  expect(mocks.getCheckoutSession).not.toHaveBeenCalled();
});

test("a rate-limited confirm is shown in the page's own words", async () => {
  mocks.confirmCheckoutSession.mockImplementation(async () => {
    throw Object.assign(new Error('Peable request failed with status 429'), { statusCode: 429 });
  });
  render(
    <CheckoutPage
      initialSession={sessionFixture({
        customer_email_locked: true,
        customer_details: {
          email: 'locked@example.com',
          name: null,
          phone: null,
          address: null,
          tax_ids: [],
        },
      })}
      clientSecret={SECRET}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Pay €20.00' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('Too many requests. Wait a moment and try again.');
  expect(document.body.textContent).not.toContain('Peable request failed');
});
