// The card provider's secure fields for one card payment or setup, and the line to the checkout page around them
// (`WebContent` in components/card-fields/CardFields.bloom). What `@peable.to/sdk/checkout`'s `loadProviderSdk` and
// `mountCardElements` did inside the Vite checkout, as a page of its own.
//
// ## The line
//
// Only the checkout's own page talks to this one: a message counts only from the parent window, at this page's own origin
// (the checkout's), and every reply goes to that origin only. Messages are JSON both ways (text on Android's port).
//
//   checkout -> page  {type:'mount', publishable_key, client_secret, provider_account?, mode:'payment'|'setup', locale,
//                      appearance?, wallets, divider, return_url}
//                     {type:'confirm'}  {type:'appearance', appearance}
//   page -> checkout  {type:'hello'} (listening: mount me)  {type:'ready'} (the fields are drawn)
//                     {type:'resize', height}  {type:'wallets', wallets:[...]}
//                     {type:'outcome', kind:'accepted'|'declined', message?}  {type:'redirect', url}
//                     {type:'returned', outcome:'returned'|'failed'}  {type:'error', code, message?}
//
// ## What this page never does
//
// It never sees a card number, an IBAN or a bank login: every field is the provider's own iframe, served from its origin.
// It never decides that a payment succeeded: `accepted` means the provider accepted the confirmation, not that money
// moved; the checkout follows the gateway's status. It never keeps the provider's client secret beyond this page's life.
(() => {
  /** The provider's script, pinned to the versioned URL they publish (the same pin as the SDK's loader). */
  const PROVIDER_SDK_URL = 'https://js.stripe.com/endive/stripe.js';
  /** How tall the frame must be while the provider shows a 3-D Secure challenge (the largest issuer size, 500x600). */
  const CHALLENGE_HEIGHT = 640;
  /** The provider's `redirect_status` parameters, on a return to this page from a bank. */
  const REDIRECT_PARAMS = [
    'payment_intent',
    'payment_intent_client_secret',
    'setup_intent',
    'setup_intent_client_secret',
    'redirect_status',
  ];
  /** The checkout's language -> the provider's (`providerLocale` of the original checkout). */
  const PROVIDER_LOCALES = {
    ar: 'ar',
    bn: 'auto',
    ca: 'auto',
    de: 'de',
    en: 'en',
    es: 'es',
    fr: 'fr',
    hi: 'auto',
    id: 'id',
    it: 'it',
    ja: 'ja',
    pt: 'pt-BR',
    ru: 'ru',
    tr: 'tr',
    zh: 'zh',
  };
  /** Apple Pay and Google Pay, and nothing else (`EXPRESS_CHECKOUT_OPTIONS`): Peable's offer, not a processor's brand. */
  const EXPRESS_CHECKOUT_OPTIONS = {
    paymentMethods: {
      applePay: 'auto',
      googlePay: 'auto',
      link: 'never',
      paypal: 'never',
      amazonPay: 'never',
      klarna: 'never',
    },
  };

  const checkoutOrigin = window.location.origin;
  const root = document.getElementById('fields');
  const walletsBox = document.getElementById('wallets');
  const walletSlot = document.getElementById('wallet-slot');
  const divider = document.getElementById('divider');
  const paymentSlot = document.getElementById('payment-slot');

  /** How a reply leaves: to the parent at the checkout's origin, or through the port the checkout handed over. */
  let reply = (message) => {
    window.parent.postMessage(JSON.stringify(message), checkoutOrigin);
  };
  /** The mounted fields: `{ sdk, elements, mode, returnUrl, handsOff }`, once; `mounting` from the first `mount` on. */
  let mounted = null;
  let mounting = false;
  /** Whether a bank's page can be handed to the checkout (the Navigation API); else it comes back into this frame. */
  const handsOffRedirects = Boolean(
    window.navigation && typeof window.navigation.addEventListener === 'function',
  );
  let confirming = false;
  let challenge = false;
  let lastHeight = -1;

  function readMessage(data) {
    if (typeof data === 'string') {
      try {
        const parsed = JSON.parse(data);
        return parsed !== null && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    }
    return data !== null && typeof data === 'object' ? data : null;
  }

  function errorMessage(cause) {
    return cause instanceof Error ? cause.message : '';
  }

  // ---- Size ---------------------------------------------------------------------

  /** The frame's height: the content's, or room for the provider's challenge while it shows one. */
  function reportHeight() {
    const content = Math.ceil(root.getBoundingClientRect().height);
    const height = challenge ? Math.max(content, CHALLENGE_HEIGHT) : content;
    if (height === lastHeight) return;
    lastHeight = height;
    reply({ type: 'resize', height });
  }

  /**
   * Whether the provider is showing something over the page (its 3-D Secure lightbox, appended to the body around a
   * frame of its own). Its hidden controller frames are there too, but take no room.
   */
  function providerOverlayShown() {
    for (const child of document.body.children) {
      if (child === root || child.tagName === 'SCRIPT') continue;
      if (!child.querySelector('iframe')) continue;
      const box = child.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) return true;
    }
    return false;
  }

  function followChallenge() {
    const shown = confirming && providerOverlayShown();
    if (shown === challenge) return;
    challenge = shown;
    reportHeight();
  }

  new ResizeObserver(() => reportHeight()).observe(root);
  new MutationObserver(() => followChallenge()).observe(document.body, { childList: true });

  // ---- The provider ---------------------------------------------------------------

  let loading = null;

  /** The provider's factory, loaded once; a failure is reported, never a form without fields. */
  function loadProvider() {
    if (typeof window.Stripe === 'function') return Promise.resolve(window.Stripe);
    if (loading) return loading;
    loading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = PROVIDER_SDK_URL;
      script.async = true;
      const timeout = setTimeout(() => {
        loading = null;
        script.remove();
        reject(new Error('the card provider script timed out'));
      }, 15000);
      script.onload = () => {
        clearTimeout(timeout);
        if (typeof window.Stripe === 'function') {
          resolve(window.Stripe);
          return;
        }
        loading = null;
        reject(new Error('the card provider script loaded but defined nothing'));
      };
      script.onerror = () => {
        clearTimeout(timeout);
        script.remove();
        loading = null;
        reject(new Error('the card provider script could not be loaded'));
      };
      document.head.append(script);
    });
    return loading;
  }

  function availableWallets(event) {
    const methods = event?.availablePaymentMethods;
    if (!methods) return [];
    const wallets = [];
    if (methods.applePay === true) wallets.push('apple_pay');
    if (methods.googlePay === true) wallets.push('google_pay');
    return wallets;
  }

  /** The appearance as the provider takes it, only from plain values (the checkout validated it; this checks its shape). */
  function plainAppearance(value) {
    if (value === null || typeof value !== 'object') return undefined;
    const out = {};
    if (typeof value.theme === 'string') out.theme = value.theme;
    if (value.variables !== null && typeof value.variables === 'object') {
      out.variables = {};
      for (const [key, entry] of Object.entries(value.variables)) {
        if (typeof entry === 'string') out.variables[key] = entry;
      }
    }
    return out;
  }

  async function confirmWith(state) {
    const confirmParams = { return_url: state.returnUrl };
    const result =
      state.mode === 'setup'
        ? await state.sdk.confirmSetup({
            elements: state.elements,
            redirect: 'if_required',
            confirmParams,
          })
        : await state.sdk.confirmPayment({
            elements: state.elements,
            redirect: 'if_required',
            confirmParams,
          });
    return result?.error
      ? { type: 'outcome', kind: 'declined', message: result.error.message ?? '' }
      : { type: 'outcome', kind: 'accepted' };
  }

  async function mount(message) {
    if (mounting) return;
    const key = message.publishable_key;
    const secret = message.client_secret;
    const mode = message.mode === 'setup' ? 'setup' : 'payment';
    if (
      typeof key !== 'string' ||
      !/^pk_(test|live)_\w+$/.test(key) ||
      typeof secret !== 'string' ||
      secret === ''
    ) {
      reply({ type: 'error', code: 'unavailable' });
      return;
    }
    mounting = true;
    let factory;
    try {
      factory = await loadProvider();
    } catch (cause) {
      mounting = false;
      reply({ type: 'error', code: 'provider_unreachable', message: errorMessage(cause) });
      return;
    }
    try {
      const options = { locale: PROVIDER_LOCALES[message.locale] ?? 'auto' };
      // A seller's direct charge is confirmed on the seller's provider account (the card rail's rule).
      if (typeof message.provider_account === 'string' && message.provider_account !== '') {
        options.stripeAccount = message.provider_account;
      }
      const sdk = factory(key, options);
      const appearance = plainAppearance(message.appearance);
      const elements = sdk.elements({
        clientSecret: secret,
        ...(appearance ? { appearance } : {}),
      });
      // Where a bank sends the payer back: the checkout's own address when the checkout leaves for the bank itself, else
      // this page, inside the frame, which tells the checkout it came back.
      const handsOff = handsOffRedirects && typeof message.return_url === 'string';
      const returnUrl = handsOff ? message.return_url : window.location.href;
      const state = { sdk, elements, mode, returnUrl, handsOff };
      const withWallets = mode === 'payment' && message.wallets === true;
      if (withWallets) {
        divider.textContent = typeof message.divider === 'string' ? message.divider : '';
        const express = elements.create('expressCheckout', EXPRESS_CHECKOUT_OPTIONS);
        express.on?.('ready', (event) => {
          const wallets = availableWallets(event);
          walletsBox.hidden = wallets.length === 0;
          reply({ type: 'wallets', wallets });
        });
        express.on?.('loaderror', () => {
          walletsBox.hidden = true;
          reply({ type: 'wallets', wallets: [] });
        });
        // A wallet's sheet confirms from the sheet, not from the checkout's button.
        express.on?.('confirm', (event) => {
          confirming = true;
          confirmWith(state)
            .then((outcome) => {
              if (outcome.kind === 'declined') event?.paymentFailed?.({ reason: 'fail' });
              reply(outcome);
            })
            .catch((cause) => {
              event?.paymentFailed?.({ reason: 'fail' });
              reply({ type: 'outcome', kind: 'declined', message: errorMessage(cause) });
            })
            .finally(() => {
              confirming = false;
              followChallenge();
            });
        });
        express.mount(walletSlot);
      }
      // With a wallet slot, the payment fields stop offering the same wallets, so a payer never sees Apple Pay twice.
      const payment = elements.create(
        'payment',
        withWallets ? { wallets: { applePay: 'never', googlePay: 'never' } } : {},
      );
      payment.on?.('ready', () => reply({ type: 'ready' }));
      payment.on?.('loaderror', (event) =>
        reply({ type: 'error', code: 'fields_failed', message: event?.error?.message ?? '' }),
      );
      payment.mount(paymentSlot);
      mounted = state;
    } catch (cause) {
      mounting = false;
      reply({ type: 'error', code: 'fields_failed', message: errorMessage(cause) });
    }
  }

  async function confirm() {
    const state = mounted;
    if (!state || confirming) return;
    confirming = true;
    try {
      reply(await confirmWith(state));
    } catch (cause) {
      reply({ type: 'outcome', kind: 'declined', message: errorMessage(cause) });
    } finally {
      confirming = false;
      followChallenge();
    }
  }

  // ---- A bank's page ------------------------------------------------------------------

  // A redirecting method (a bank's page, a 3-D Secure page that is not a lightbox) leaves THIS page; the checkout leaves
  // instead, in its own tab, and comes back to its own address (`return_url`), where it waits for the gateway.
  if (handsOffRedirects) {
    window.navigation.addEventListener('navigate', (event) => {
      if (!confirming || !mounted?.handsOff) return;
      if (event.hashChange || event.downloadRequest !== null || !event.cancelable) return;
      const url = event.destination?.url;
      if (typeof url !== 'string' || !url.startsWith('https://')) return;
      event.preventDefault();
      reply({ type: 'redirect', url });
    });
  }

  /** A browser without the Navigation API comes back here, inside the frame: the checkout is told, and this page is plain again. */
  function readReturn() {
    const params = new URLSearchParams(window.location.search);
    const status = params.get('redirect_status');
    if (status === null) return null;
    for (const name of REDIRECT_PARAMS) params.delete(name);
    const rest = params.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${rest ? `?${rest}` : ''}`);
    return status === 'failed' || status === 'requires_payment_method' ? 'failed' : 'returned';
  }

  // ---- The line -------------------------------------------------------------------------

  window.addEventListener('message', (event) => {
    if (event.origin !== checkoutOrigin || event.source !== window.parent) return;
    // Android's line (and the web's, for a page written for both): the port to reply through.
    if (event.data === '{"bloom":"connect"}' && event.ports?.[0]) {
      const port = event.ports[0];
      reply = (message) => port.postMessage(JSON.stringify(message));
      reply({ type: 'hello' });
      return;
    }
    const message = readMessage(event.data);
    if (!message) return;
    if (message.type === 'mount') void mount(message);
    else if (message.type === 'confirm') void confirm();
    else if (message.type === 'appearance') {
      const appearance = plainAppearance(message.appearance);
      if (appearance) mounted?.elements.update?.({ appearance });
    }
  });

  const returned = readReturn();
  if (returned) reply({ type: 'returned', outcome: returned });
  reply({ type: 'hello' });
  reportHeight();
})();
