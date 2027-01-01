import { loadConnectAndInitialize } from '@stripe/connect-js/pure.js';
import type { AppearanceOptions } from '@stripe/connect-js';
import type { AccountSession, TosAcceptanceParams } from '@peable.to/contracts';
import {
  type AccountSessionComponent,
  PEABLE_APPLICATION_FEE_BPS,
  PEABLE_MERCHANT_TERMS_URLS,
  PEABLE_MERCHANT_TERMS_VERSION,
} from '@peable.to/contracts/vocabulary/connect';
import { type ListSellerPayments, renderSellerPayments } from './sellerPayments';

export { PEABLE_APPLICATION_FEE_BPS, PEABLE_MERCHANT_TERMS_URLS, PEABLE_MERCHANT_TERMS_VERSION };
export type { ListSellerPayments, SellerPayment } from './sellerPayments';

const APPLICATION_FEE_RATE = `${PEABLE_APPLICATION_FEE_BPS / 100}%`;

export interface EmbeddedAccountOptions {
  readonly account: string;
  readonly components: readonly AccountSessionComponent[];
  /**
   * Call your own authenticated server. It must authorize the signed-in user
   * for this seller and create a fresh account session using its service key.
   */
  readonly createSession: (components: AccountSessionComponent[]) => Promise<AccountSession>;
  /** Required with `payments`. Call your server, which authorizes this seller on each page. */
  readonly listPayments?: ListSellerPayments;
  /**
   * What the application fee column of `payments` is called. Default: Peable's
   * own application fee. A platform that sets the fee itself
   * (`application_fee_amount`) names it, for example its commission.
   */
  readonly feeLabel?: string;
  /**
   * The line shown above `payouts` about the fee deducted before payout.
   * Default: Peable's 2% application fee. A platform that sets the fee itself
   * passes its own line, or `null` for none.
   */
  readonly payoutDisclosure?: string | null;
  readonly appearance?: AppearanceOptions;
  readonly locale?: string;
  readonly onOnboardingExit?: () => void;
  readonly onError?: () => void;
}

const elementName = {
  account_onboarding: 'account-onboarding',
  account_management: 'account-management',
  notification_banner: 'notification-banner',
  payouts: 'payouts',
  balances: 'balances',
} as const;

/** Render the selected account components into the platform's dashboard. */
export async function mountEmbeddedAccount(
  container: HTMLElement,
  options: EmbeddedAccountOptions,
): Promise<{ unmount(): void; logout(): Promise<void> }> {
  const components = [...new Set(options.components)];
  if (components.length === 0) throw new Error('Select at least one account component');
  const listPayments = options.listPayments;
  if (components.includes('payments') && !listPayments) {
    throw new Error('Supply listPayments to render seller payments and application fees');
  }
  const createSession = async () => {
    const session = await options.createSession(components);
    if (
      session.account !== options.account ||
      components.some((component) => !session.components.includes(component))
    ) {
      throw new Error('The account session does not match the requested account and components');
    }
    return session;
  };
  let initial: AccountSession | undefined = await createSession();
  const publishableKey = initial.publishable_key;
  const instance = loadConnectAndInitialize({
    publishableKey,
    appearance: options.appearance,
    locale: options.locale,
    fetchClientSecret: async () => {
      const session = initial ?? (await createSession());
      initial = undefined;
      if (session.publishable_key !== publishableKey) {
        throw new Error('The account session changed Stripe mode');
      }
      return session.client_secret;
    },
  });
  const elements = components.map((component) => {
    if (component === 'payments') {
      if (!listPayments) throw new Error('Missing seller payment source');
      return renderSellerPayments(
        container.ownerDocument,
        options.account,
        listPayments,
        options.locale,
        options.feeLabel,
      );
    }
    if (component === 'account_onboarding') {
      const element = instance.create('account-onboarding');
      element.setCollectionOptions({ fields: 'currently_due' });
      element.setOnExit(options.onOnboardingExit);
      element.setOnLoadError(options.onError);
      return element;
    }
    const element = instance.create(elementName[component]);
    element.setOnLoadError(options.onError);
    if (component === 'payouts') {
      const text =
        options.payoutDisclosure === undefined
          ? `The ${APPLICATION_FEE_RATE} Peable application fee is deducted from direct card payments before payout.`
          : options.payoutDisclosure;
      if (text === null) return element;
      const payout = container.ownerDocument.createElement('div');
      const disclosure = container.ownerDocument.createElement('p');
      disclosure.textContent = text;
      payout.append(disclosure, element);
      return payout;
    }
    return element;
  });
  container.append(...elements);
  return {
    unmount: () => {
      for (const element of elements) element.remove();
    },
    logout: () => instance.logout(),
  };
}

export interface MerchantTermsLabels {
  readonly accept: string;
  readonly merchantTerms: string;
  readonly privacyNotice: string;
  readonly connectedAccountAgreement: string;
  readonly feeDisclosure?: (rate: string) => string;
}

/** Add the seller's unticked acceptance checkbox to the platform's store form. */
export function mountMerchantTerms(container: HTMLElement, labels?: MerchantTermsLabels) {
  const document = container.ownerDocument;
  const group = document.createElement('div');
  const disclosure = document.createElement('p');
  disclosure.textContent =
    labels?.feeDisclosure?.(APPLICATION_FEE_RATE) ??
    `Peable charges a ${APPLICATION_FEE_RATE} application fee on direct card payments.`;
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.required = true;
  const label = document.createElement('label');
  label.append(checkbox, labels?.accept ?? 'I agree to the payment terms below.');
  const agreements = document.createElement('ul');
  const links = [
    [
      PEABLE_MERCHANT_TERMS_URLS.merchant_terms,
      labels?.merchantTerms ?? 'Oxy Terms of Service (section 24)',
    ],
    [PEABLE_MERCHANT_TERMS_URLS.privacy_notice, labels?.privacyNotice ?? 'Oxy Privacy Policy'],
    [
      PEABLE_MERCHANT_TERMS_URLS.stripe_connected_account_agreement,
      labels?.connectedAccountAgreement ?? 'Stripe Connected Account Agreement',
    ],
  ] as const;
  for (const [url, title] of links) {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = url;
    link.textContent = title;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    item.append(link);
    agreements.append(item);
  }
  let date: number | undefined;
  checkbox.addEventListener('change', () => {
    date = checkbox.checked ? Math.floor(Date.now() / 1000) : undefined;
  });
  group.append(disclosure, label, agreements);
  container.append(group);
  return {
    acceptance(): TosAcceptanceParams | undefined {
      if (!checkbox.checked || date === undefined) return undefined;
      return { accepted: true, date, terms_version: PEABLE_MERCHANT_TERMS_VERSION };
    },
    unmount: () => group.remove(),
  };
}
