/**
 * What `/` shows until the app mounts: React's first commit replaces the root
 * element's children.
 *
 * The first screenful copies the signed-out welcome screen in the app's default
 * (dark) theme — the space under the text is where its button lands — so the app
 * arriving reads as the page finishing, not as a flash. What Peable is sits below
 * that fold.
 *
 * Every sentence restates the README, `public/llms.txt` or an app string: change
 * it there first, and give `/` a new `<lastmod>` in `public/sitemap.xml`.
 */

import { LANDING_COPY } from '../src/i18n/landing-copy';

const SECTIONS = `
  <section>
    <h2>What Peable is</h2>
    <p>Peable is a payments platform, a personal payment app, and the tools that connect payments to other websites and applications. Its merchant workspace, APIs, SDKs and checkout share one payment lifecycle, for fiat and FairCoin payments.</p>
  </section>
  <section>
    <h2>The Peable app</h2>
    <p>People use the app to send and receive payments, pay for goods and services, approve checkout requests and view their activity. It is a self-custodial FairCoin wallet with Oxy identity, public profiles, receive codes, contacts and pockets. Signing stays on your device.</p>
    <p>In a browser you can receive and see your payments. To send, open Peable on your phone. Every Peable user has a public profile at peable.to/@username.</p>
  </section>
  <section>
    <h2>For businesses</h2>
    <p>Businesses and platforms accept and manage payments through <a href="https://orbit.peable.to">Orbit by Peable</a>, the merchant workspace for payments, webhook deliveries, merchant settings, tax and contributions, alongside APIs and services. Available payment methods depend on the configured provider and the merchant's capabilities.</p>
  </section>
  <section>
    <h2>For developers</h2>
    <p>The browser SDK supplies an embeddable button, a QR payment window, app handoff and realtime status. Merchant credentials stay on the server, and opening or closing a window is never proof of payment. Read the <a href="https://oxy.so/developers/docs/peable/">Peable documentation</a>, the <a href="https://api.peable.to/openapi.json">OpenAPI description</a> or the <a href="https://github.com/OxyHQ/Peable">source code</a>.</p>
  </section>
  <section>
    <h2>FairCoin is a payment method</h2>
    <p>The FairCoin rail is self-custodial: the gateway holds watch-only public keys and cannot spend your funds. Peable does not buy or sell FairCoin and does not offer cryptocurrency exchange or brokerage.</p>
  </section>`;

// The shell's `body` does not scroll, so `#landing` does.
export const LANDING_BODY = `
<div id="landing">
  <style>
    #landing { flex: 1; min-width: 0; overflow-y: auto; background: #000f1e; color: #e3efff; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
    #landing header { box-sizing: border-box; min-height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 0 32px; text-align: center; }
    #landing h1 { margin: 0 0 12px; font-size: 24px; line-height: 32px; font-weight: 400; }
    #landing header p { margin: 0 0 76px; }
    #landing p { font-size: 16px; line-height: 24px; color: #a9caed; }
    #landing section { max-width: 640px; margin: 0 auto; padding: 0 32px 24px; }
    #landing h2 { margin: 0; font-size: 18px; line-height: 28px; font-weight: 600; }
    #landing a { color: inherit; }
  </style>
  <header>
    <h1>${LANDING_COPY.title}</h1>
    <p>${LANDING_COPY.subtitle}</p>
  </header>${SECTIONS}
</div>`;
