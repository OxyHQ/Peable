import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PEABLE_MERCHANT_TERMS_URLS } from '@peable.to/contracts/vocabulary/connect';
import { OXY_CONSUMER_HEALTH_PRIVACY_URL } from '@peable.to/contracts/vocabulary/legal';
import type { CheckoutSessionPublic } from '@peable.to/shared-types';
import { type Translate, useI18n } from '../i18n';
import { type FieldError, fieldErrorOf } from '../lib/apiError';
import { type Appearance, brandingStyle, providerAppearance } from '../lib/branding';
import { formatAmount } from '../lib/money';
import { redirectTo } from '../lib/redirect';
import { useRefetchOnReturn } from '../lib/useRefetchOnReturn';
import {
  confirmCheckoutSession,
  getCheckoutSession,
  updateCheckoutSession,
} from '../lib/sessionClient';
import { BrandHeader } from './BrandHeader';
import { CheckoutView } from './CheckoutView';
import {
  addressParams,
  DetailsForm,
  type DetailsDraft,
  detailsFieldNames,
  draftFromSession,
  paramsFromDraft,
} from './DetailsForm';
import { OrderSummary } from './OrderSummary';
import {
  type PayerMethod,
  PaymentMethodChoice,
  useFaircoinUnavailableText,
} from './PaymentMethodChoice';
import { SetupPayment } from './SetupPayment';

export interface CheckoutPageProps {
  /** The session as first loaded; every change after it is the gateway's answer. */
  initialSession: CheckoutSessionPublic;
  /** The secret that opened it — the session's, or its payment's. */
  clientSecret: string;
  /** The embedded frame: no redirect of its own, the host is told instead. */
  embedded?: boolean;
  /** An integrator's appearance (embedded mode), over the merchant's branding. */
  appearanceOverride?: Appearance | undefined;
  /** Called once the GATEWAY reports the session complete. */
  onComplete?: (session: CheckoutSessionPublic) => void;
  onExpired?: (session: CheckoutSessionPublic) => void;
}

type Step = 'details' | 'payment' | 'complete' | 'expired';

function submitLabel(session: CheckoutSessionPublic, t: Translate, locale: string): string {
  if (session.mode === 'setup') return t('submitSetup');
  const amount = formatAmount(session.amount_total, session.currency, locale);
  // Stripe's `auto`: `pay` in payment mode, `subscribe` in subscription mode.
  const submitType =
    session.submit_type === 'auto' && session.mode === 'subscription'
      ? 'subscribe'
      : session.submit_type;
  switch (submitType) {
    case 'book':
      return t('submitBook');
    case 'donate':
      return t('submitDonate', { amount });
    case 'subscribe':
      return t('submitSubscribe');
    default:
      return t('submitPay', { amount });
  }
}

/**
 * One checkout session, from the order to its end.
 *
 * Steps: `details` (the payer edits quantities, codes and what the session
 * collects) → `payment` (the order is LOCKED — the gateway created its payment
 * or setup on confirm) → `complete` or `expired`. Every step change is the
 * gateway's answer: `complete` is reached only when a re-read of the session
 * says so, never because a provider callback resolved, and only then does the
 * payer leave for the merchant's `success_url`.
 */
export function CheckoutPage({
  initialSession,
  clientSecret,
  embedded = false,
  appearanceOverride,
  onComplete,
  onExpired,
}: CheckoutPageProps) {
  const { t, locale } = useI18n();
  const [session, setSession] = useState(initialSession);
  const [draft, setDraft] = useState<DetailsDraft>(() => draftFromSession(initialSession));
  const [fieldError, setFieldError] = useState<FieldError | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now);
  // How the payer pays (ADR 0021): the order's card methods or FairCoin, which
  // is always offered. Kept across a lapsed quote, so the payer re-quotes.
  const methods = initialSession.payment_method_types as readonly PayerMethod[];
  const [method, setMethod] = useState<PayerMethod>(
    initialSession.payment_intent?.rail ?? (methods.includes('card') ? 'card' : 'faircoin'),
  );
  const faircoinUnavailable = useFaircoinUnavailableText(session.faircoin);
  // In-flight locks. A ref, not state: two clicks in the same tick both see the
  // state as false, and only a ref is read synchronously.
  const submitting = useRef(false);
  const [pricing, setPricing] = useState(false);
  const pricingRequest = useRef(0);
  const lastPriced = useRef('');

  useEffect(() => {
    setSession(initialSession);
    setDraft(draftFromSession(initialSession));
    setFieldError(null);
  }, [initialSession]);

  const locked = session.payment_intent !== null || session.setup_intent !== null;
  const step: Step =
    session.status === 'complete'
      ? 'complete'
      : session.status === 'expired' || session.expires_at * 1000 <= now
        ? 'expired'
        : locked
          ? 'payment'
          : 'details';

  const refresh = useCallback(async () => {
    try {
      setSession(await getCheckoutSession(session.id, clientSecret));
    } catch {
      // A failed re-read changes nothing; the payer's next return or the next push reads again.
    }
  }, [session.id, clientSecret]);

  // Expiry: wake at `expires_at` so the page says so. The clock decides the wording; no request.
  useEffect(() => {
    if (session.status !== 'open') return;
    const delay = session.expires_at * 1000 - Date.now();
    if (delay <= 0) return;
    const timer = setTimeout(
      () => {
        setNow(Date.now());
      },
      Math.min(delay + 250, 2_147_483_647),
    );
    return () => clearTimeout(timer);
  }, [session.status, session.expires_at]);

  // How the SESSION stands is never asked on a clock: the payment's realtime push
  // (`CheckoutView`) and a confirmed setup read it once, and so does the payer coming back.
  useRefetchOnReturn(step === 'payment', refresh);

  // The end, once — and only as the gateway reported it.
  const ended = useRef<Step | null>(null);
  const [redirecting, setRedirecting] = useState(false);
  useEffect(() => {
    if (step !== 'complete' && step !== 'expired') return;
    if (ended.current === step) return;
    ended.current = step;
    if (step === 'expired') {
      onExpired?.(session);
      return;
    }
    if (embedded) {
      onComplete?.(session);
      return;
    }
    onComplete?.(session);
    if (session.success_url) {
      setRedirecting(true);
      redirectTo(session.success_url);
    }
  }, [step, session, embedded, onComplete, onExpired]);

  // Focus follows the step, so a keyboard or screen-reader payer is told.
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const previousStep = useRef(step);
  useEffect(() => {
    if (previousStep.current === step) return;
    previousStep.current = step;
    headingRef.current?.focus();
  }, [step]);

  // The price follows the country: tax is computed as soon as the payer picks
  // (or changes) it, before they are shown a total and a button to pay.
  const taxOn = session.automatic_tax.enabled && session.mode !== 'setup';
  const draftCountry = draft.address.country.trim().toUpperCase();
  const draftPostal = draft.address.postal_code.trim();
  const draftState = draft.address.state.trim();
  const priced = session.customer_details.address;
  useEffect(() => {
    if (!taxOn || step !== 'details' || !/^[A-Z]{2}$/.test(draftCountry)) return;
    const signature = `${draftCountry}|${draftPostal}|${draftState}`;
    const known = `${priced?.country ?? ''}|${priced?.postal_code ?? ''}|${priced?.state ?? ''}`;
    if (signature === lastPriced.current || signature === known) return;
    const request = ++pricingRequest.current;
    const timer = setTimeout(() => {
      lastPriced.current = signature;
      setPricing(true);
      updateCheckoutSession(session.id, clientSecret, {
        customer_details: { address: addressParams(draft.address) ?? {} },
      })
        .then((next) => {
          if (request === pricingRequest.current) {
            setSession(next);
            setFieldError(null);
          }
        })
        .catch((error: unknown) => {
          if (request !== pricingRequest.current) return;
          lastPriced.current = '';
          setFieldError(fieldErrorOf(error, t('loadFailed'), t));
        })
        .finally(() => {
          if (request === pricingRequest.current) setPricing(false);
        });
    }, 350);
    return () => clearTimeout(timer);
  }, [
    taxOn,
    step,
    draftCountry,
    draftPostal,
    draftState,
    draft.address,
    priced,
    session.id,
    clientSecret,
    t,
  ]);

  const knownFields = useMemo(() => new Set(detailsFieldNames(session)), [session]);
  const errorFor = (param: string): string | null =>
    fieldError?.param === param ? fieldError.message : null;
  const generalError =
    fieldError &&
    (fieldError.param === null ||
      (!knownFields.has(fieldError.param) &&
        fieldError.param !== 'promotion_code' &&
        !fieldError.param.startsWith('line:')))
      ? fieldError.message
      : null;

  async function changeQuantity(lineId: string, quantity: number) {
    try {
      setSession(
        await updateCheckoutSession(session.id, clientSecret, {
          line_items: [{ id: lineId, quantity }],
        }),
      );
      setFieldError(null);
    } catch (error) {
      const refused = fieldErrorOf(error, t('loadFailed'), t);
      setFieldError({ param: `line:${lineId}`, message: refused.message });
    }
  }

  async function applyPromotionCode(code: string) {
    try {
      setSession(await updateCheckoutSession(session.id, clientSecret, { promotion_code: code }));
      setFieldError(null);
    } catch (error) {
      const refused = fieldErrorOf(error, t('loadFailed'), t);
      setFieldError({
        param: refused.param?.startsWith('promotion_code') ? 'promotion_code' : refused.param,
        message: refused.message,
      });
    }
  }

  async function submit() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFieldError(null);
    const { params, customKeys } = paramsFromDraft(draft, session);
    try {
      if (Object.keys(params).length > 0) {
        setSession(await updateCheckoutSession(session.id, clientSecret, params));
      }
      setSession(
        // The language the payer reads this page in: a customer checkout
        // creates keeps it, and the order's emails are written in it.
        await confirmCheckoutSession(session.id, clientSecret, {
          ...(methods.length > 1 ? { payment_method_type: method } : {}),
          locale,
        }),
      );
    } catch (error) {
      // The order moved under the payer (a double submit, another tab): show it as it is now.
      if ((error as { code?: unknown } | null)?.code === 'checkout_session_changed') void refresh();
      const refused = fieldErrorOf(error, t('confirmFailed'), t);
      // A custom field refused by its position in the request is shown at its key.
      const indexed = refused.param ? /^custom_fields\.(\d+)/.exec(refused.param) : null;
      const key = indexed?.[1] !== undefined ? customKeys[Number(indexed[1])] : undefined;
      setFieldError(key ? { param: `custom_fields.${key}`, message: refused.message } : refused);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  /** Price the order again — what the payer does after a tax failure that was not theirs. */
  async function retryTax() {
    if (submitting.current) return;
    submitting.current = true;
    setPricing(true);
    try {
      setSession(
        await updateCheckoutSession(session.id, clientSecret, {
          customer_details: { address: addressParams(draft.address) ?? {} },
        }),
      );
      setFieldError(null);
    } catch (error) {
      setFieldError(fieldErrorOf(error, t('loadFailed'), t));
    } finally {
      submitting.current = false;
      setPricing(false);
    }
  }

  /** The payer chose the other method after confirming: the gateway replaces the unpaid payment. */
  async function switchMethod(next: PayerMethod) {
    setBusy(true);
    setFieldError(null);
    try {
      setSession(
        await confirmCheckoutSession(session.id, clientSecret, {
          payment_method_type: next,
          locale,
        }),
      );
      setMethod(next);
    } catch (error) {
      setFieldError(fieldErrorOf(error, t('confirmFailed'), t));
    } finally {
      setBusy(false);
    }
  }

  const paying = session.payment_intent;
  const otherMethod: PayerMethod | null =
    paying && paying.status !== 'processing' && paying.status !== 'succeeded' && methods.length > 1
      ? paying.rail === 'card'
        ? 'faircoin'
        : 'card'
      : null;
  const label = submitLabel(session, t, locale);
  const appearance = providerAppearance(session.branding, appearanceOverride);
  // A failed calculation is the payer's to fix only once they have given an address to fail on.
  // Priced on the country alone (most countries need a postcode too), the provider answers
  // `failed` for an address that is simply not finished; that is a request for the rest of it,
  // never an error about an address nobody has entered.
  const addressGiven = Boolean(priced?.postal_code || priced?.line1);
  const taxFailed = taxOn && session.automatic_tax.status === 'failed' && addressGiven;
  const taxNeedsAddress =
    taxOn &&
    (session.automatic_tax.status === 'requires_location_inputs' ||
      (session.automatic_tax.status === 'failed' && !addressGiven));
  // The price and the button wait for the tax: never shown before it is known.
  const taxReady = !taxOn || (session.automatic_tax.status === 'complete' && !pricing);
  const cancelLink = session.cancel_url ? (
    <a className="back-link" href={session.cancel_url} target={embedded ? '_top' : undefined}>
      ← {t('backTo', { merchant: session.merchant.name })}
    </a>
  ) : null;

  return (
    <div
      className={`checkout-shell${embedded ? ' checkout-shell--embedded' : ''}`}
      style={brandingStyle(session.branding, appearanceOverride)}
      data-font={session.branding.font}
      data-border-style={session.branding.border_style}
    >
      {!embedded && (step === 'details' || step === 'expired') && cancelLink}
      <BrandHeader
        merchant={session.merchant}
        branding={session.branding}
        livemode={session.livemode}
      />

      {step === 'complete' ? (
        <section className="checkout-result" aria-live="polite">
          <h1 ref={headingRef} tabIndex={-1} className="checkout-result__title">
            {redirecting ? t('redirecting') : t('sessionCompleteTitle')}
          </h1>
          {!redirecting && (
            <>
              <p>
                {session.mode === 'setup'
                  ? t('sessionCompleteSetup')
                  : session.payment_status === 'unpaid'
                    ? t('sessionCompleteUnpaid')
                    : t('sessionCompletePaid')}
              </p>
              {session.confirmation_message && (
                <p className="checkout-result__message">{session.confirmation_message}</p>
              )}
            </>
          )}
        </section>
      ) : step === 'expired' ? (
        <section className="checkout-result" role="status">
          <h1 ref={headingRef} tabIndex={-1} className="checkout-result__title">
            {t('sessionExpiredTitle')}
          </h1>
          <p>{t('sessionExpiredBody')}</p>
          {embedded && cancelLink}
        </section>
      ) : (
        <div className="checkout-columns">
          <div className="checkout-columns__summary">
            <OrderSummary
              session={session}
              editable={step === 'details' && !busy}
              taxReady={taxReady}
              errors={
                fieldError?.param
                  ? { [fieldError.param]: fieldError.message }
                  : ({} as Record<string, string>)
              }
              onQuantity={(lineId, quantity) => {
                void changeQuantity(lineId, quantity);
              }}
              onPromotionCode={applyPromotionCode}
            />
          </div>
          <div className="checkout-columns__main">
            {step === 'details' ? (
              <form
                className="checkout-form"
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  if (taxReady) void submit();
                }}
              >
                <DetailsForm
                  session={session}
                  draft={draft}
                  onChange={setDraft}
                  errorFor={errorFor}
                  disabled={busy}
                />
                {session.mode !== 'setup' && (
                  <PaymentMethodChoice
                    methods={methods}
                    value={method}
                    faircoin={session.faircoin}
                    disabled={busy}
                    onChange={setMethod}
                  />
                )}
                {taxNeedsAddress && <p className="checkout-hint">{t('taxNeedsAddress')}</p>}
                {taxFailed && (
                  <p className="checkout-error" role="alert">
                    {t('taxFailed')}
                  </p>
                )}
                {generalError && (
                  <p className="checkout-error" role="alert">
                    {generalError}
                  </p>
                )}
                {taxFailed && (
                  <button
                    type="button"
                    className="checkout-link-button"
                    disabled={pricing || busy}
                    onClick={() => {
                      void retryTax();
                    }}
                  >
                    {t('taxRetry')}
                  </button>
                )}
                <button type="submit" className="checkout-button" disabled={busy || !taxReady}>
                  {busy ? t('submitting') : taxReady ? label : t('taxCalculating')}
                </button>
              </form>
            ) : (
              <section className="checkout-payment" aria-labelledby="payment-heading">
                <h2 id="payment-heading" ref={headingRef} tabIndex={-1} className="section-heading">
                  {t('paymentHeading')}
                </h2>
                {session.setup_intent ? (
                  <SetupPayment
                    setupIntent={session.setup_intent}
                    providerAppearance={appearance}
                    submitLabel={label}
                    onAccepted={() => {
                      void refresh();
                    }}
                  />
                ) : session.payment_intent ? (
                  <>
                    <CheckoutView
                      key={session.payment_intent.id}
                      intent={session.payment_intent}
                      providerAppearance={appearance}
                      submitLabel={label}
                      onIntentChange={() => {
                        void refresh();
                      }}
                    />
                    {otherMethod && !(otherMethod === 'faircoin' && faircoinUnavailable) ? (
                      <button
                        type="button"
                        className="checkout-link-button"
                        disabled={busy}
                        onClick={() => {
                          void switchMethod(otherMethod);
                        }}
                      >
                        {otherMethod === 'faircoin'
                          ? t('payWithFaircoinInstead')
                          : t('payByCardInstead')}
                      </button>
                    ) : null}
                    {generalError && (
                      <p className="checkout-error" role="alert">
                        {generalError}
                      </p>
                    )}
                  </>
                ) : null}
              </section>
            )}
          </div>
        </div>
      )}
      <footer className="checkout-footer">
        <span>{t('poweredBy')}</span>
        <a
          href={PEABLE_MERCHANT_TERMS_URLS.merchant_terms}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t('terms')}
        </a>
        <a
          href={PEABLE_MERCHANT_TERMS_URLS.privacy_notice}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t('privacy')}
        </a>
        <a href={OXY_CONSUMER_HEALTH_PRIVACY_URL} target="_blank" rel="noopener noreferrer">
          {t('healthPrivacy')}
        </a>
      </footer>
    </div>
  );
}
