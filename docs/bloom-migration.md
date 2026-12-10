# Peable on Bloom

Peable's frontends move to pure Bloom (`.bloom`, compiled to the DOM, Compose and SwiftUI; [OxyHQ/Bloom](https://github.com/OxyHQ/Bloom),
branch `bloom`) on this repository's `bloom` branch. `main` keeps deploying production (the Vite checkout, the Expo Orbit,
the Expo wallet); `bloom` is merged into `main` when everything works on Bloom. Gemies (`packages/native`) and Mention
(`packages/frontend`) are the reference migrations: the Expo-like layout (`bloom.json`, `app/` file routes, `components/`,
`lib/`, `state/`, `assets/`, `locales/`, `public/`).

## Rules the migration keeps

- **Port from the original code, never from screenshots.** On `bloom` the ported TS/React leaves in the same commit as the
  Bloom version lands (a clean cut, as Gemies did with `packages/app`); `main` keeps the original to port from and to
  compare against. A package whose `package.json` still holds `bun.lock` keeps that file, without scripts, until the
  lockfile is cleaned (that needs `bun install`, which the owner approves).
- **The wire does not change.** `snake_case`, base-unit amounts as strings, instants in Unix seconds. In Bloom an amount
  is a `String` of base units and is formatted with exact string arithmetic (`PeableMoney`); it never becomes a `Double`.
- **Payer routes stay anonymous** (checkout): no Oxy sign-in on them. Orbit signs in with Oxy (OxyCore and OxyServices
  from `OxyHQ/oxy`, branch `bloom`), as Gemies and Mention do.
- **Bloom owns UI patterns.** A piece more than one app needs goes to Bloom once (BloomUI or the standard library), not
  into Peable.
- Pure flow layout, layout right from the first paint, the theme cascading from the root, skeletons and never spinners.
- No real money in development or tests: fixtures and intercepted requests only. No key, seed or signature is made by any
  Bloom code in this repository.

## Packages

| Package | Today (`main`) | On `bloom` |
|---|---|---|
| `backend`, `contracts`, `shared-types`, `cli` | TS | unchanged |
| `sdk` | TS server SDK (`@peable.to/sdk`), the payer browser client (`/checkout`), display rates (`/display`) and an RN/web checkout sheet (`/checkout/ui`) | unchanged: it is published to npm and Mention's and oxy's servers and Mention's Expo app consume it. Its payer client and the parts of its UI a Bloom app needs are ported into `pay/bloom` |
| `pay` | TS FairCoin payment client (`@peable.to/pay`) and its RN sheet (`/ui`) | the TS stays (it signs, and Expo hosts consume it); its UI's pure logic and hand-off move to `pay/bloom` |
| `pay/bloom` (new) | | **PeablePay**, a Bloom library any Bloom app imports: the payer wire types, the checkout client, money, the FairCoin hand-off |
| `checkout` | Vite + React hosted checkout (`checkout.peable.to`) | **PeableCheckout**, a Bloom web app with the same URLs |
| `orbit` | Expo merchant dashboard (`orbit.peable.to`) | **Orbit**, a Bloom app (web and Android) with Oxy sign-in |
| `frontend` | Expo wallet, FAIRWallet's history | the generic wallet becomes a Bloom package in FAIRWallet that Peable's wallet imports (below); not started |

### Why the TS SDK stays TS

`@peable.to/sdk` is mostly a server client (Node: secret keys, idempotency, retries, webhooks); it never draws and has no
place in a Bloom app. Bloom apps call the gateway themselves, through PeablePay's client over Bloom's `HTTPClient`. Only
the payer-side pieces (the anonymous checkout client, the money formatting, the FairCoin hand-off and later the checkout
sheet) are ported, into `pay/bloom`. The TS UI entries (`@peable.to/sdk/checkout/ui`, `@peable.to/pay/ui`) stay published
until their consumers (Mention's Expo app) are on Bloom; removing an export is an external API change the owner decides.

## checkout → PeableCheckout

Routes (`packages/checkout/src/App.tsx`), each kept at its URL; the secrets stay in the fragment (`#cs=`, `#client_secret=`):

| Route | Original | Bloom |
|---|---|---|
| `/c/:sessionId#cs=` | `SessionRoute` → `CheckoutPage` (order summary, details form, method choice, `CheckoutView`) | `app/c/[sessionId].bloom` |
| `/l/:linkId` | `LinkRoute` (payment link: quantities, contribution amount, starts a session) | `app/l/[linkId].bloom` |
| `/i/:intentId#client_secret=` | `IntentRoute` → `CheckoutView` | `app/i/[intentId].bloom` |
| `/embed/:sessionId` | `EmbedRoute` (the SDK's embedded checkout, postMessage protocol) | `app/embed/[sessionId].bloom` |
| `/invoice/:token` | `InvoiceRoute` (hosted invoice) | `app/invoice/[token].bloom` |
| `/portal/:token` | `PortalRoute` (customer portal: subscriptions, payment method) | `app/portal/[token].bloom` |
| `*` | `NotFoundRoute` | `app/+not-found.bloom` |

Pieces: `BrandHeader`, `OrderSummary`, `DetailsForm`, `PaymentMethodChoice`, `CheckoutView`, `PayWithPeable` (QR on desktop,
the `peable://` link on a phone), `StatusPanel`, `DisplayCurrency`, `CardPayment`, `SetupPayment`, `PortalPaymentMethod`,
the 15 locales (`src/i18n/locales/*.ts` → `locales/*.json`).

**State.** Every route above is ported (`packages/checkout`: `app/`, `components/checkout-shell`, `order-lines`,
`details-fields`, `payment-panel`, `checkout-flow`, `lib/*`), the Vite/React app is gone and `package.json` only holds
`bun.lock`. The money, the payer client, the realtime and the hand-off are PeablePay's. The secrets are read from the
fragment with Bloom's `Browser.fragment`; a page this app opens itself (a link's new session, an invoice's payment) is
pushed with the secret in its fragment, which Bloom's router keeps through a reload, and is handed it in memory for its first
draw. The embedded frame speaks the SDK's embed protocol through Bloom's `EmbeddingPage` (`ready`, `error`, `resize`,
`complete`, `expired`, the host's `appearance` colour), a completed session leaves for the merchant's `success_url` in the
same tab (`Browser.open(_:target: .sameTab)`), a link's open session and contribution key live in the tab
(`SessionStore`), and the merchant's colour is the theme's seed (`.seed(brandSeed(…))`, over Peable's preset). The method choice is Bloom's `RadioGroup` of cards, as the original's
fieldset of radios; the form keeps its own label, error line and select (`checkout-shell/FormParts`), which reproduce the
original's form CSS.

**The card rail.** The provider's fields, wallets and confirmation (`CardPayment`, `SetupPayment`, `PortalPaymentMethod` and the
SDK's `mountCardElements` on `main`) live in Peable's card fields page, `public/card-fields/` (`index.html`, `fields.js`,
`fields.css`, its CSP in `public/_headers`): the one page of the checkout that runs a third party's script, the provider's,
pinned to the same URL as the SDK's loader. `components/card-fields` frames it with Bloom's `WebContent` as the app's own page
(`appPage: true`: same origin, so the provider's wallets, which need the top page's origin, run in it) and speaks a JSON line
with it, origin-checked both ways (the page hears only its parent at its own origin):

- checkout → page: `mount` (the publishable key, the provider's client secret and, for a seller's direct charge, the provider
  account from `client_action`; `payment` or `setup`; the payer's language; the merchant's appearance, `providerAppearance` of
  the branding and the embedding page's restyle; whether wallets are offered; the divider's words; the return address),
  `confirm`, `appearance`.
- page → checkout: `hello` (mount me), `ready`, `resize` (the frame is as tall as its content, and 640 while the provider shows
  a 3-D Secure lightbox), `wallets`, `outcome` (`accepted` is not a payment: the gateway's status, over the socket, decides),
  `redirect` (a bank's page: the checkout leaves for it in its own tab, `Browser.open(.sameTab)`, through the Navigation API
  where the browser has it; elsewhere the bank returns into the frame and the page says `returned`), `error`.

A return from a bank lands on the checkout's own address marked `card_return=1` in the fragment; the page waits for the gateway
(no fresh form, which would invite a second attempt) and removes the provider's query and the mark from the address. A
declined attempt keeps the form on the same payment; setup mode follows the session every 3 s once the provider accepted (no
socket covers a SetupIntent, as on `main`); the portal saves the card and lets the gateway make it the default. The PAN never
reaches Peable's code: every field is the provider's iframe. Verified on the Pixel against a local mock gateway and a fake
provider injected over CDP (fields, decline, challenge room, success through the socket push, the bank hand-off, desktop
columns); never against the real provider, which needs a test-mode key and a test gateway (`docs/local-stripe-test.md`).
Production serves the page from the checkout's Worker at `/card-fields/`; Apple Pay needs `checkout.peable.to` registered as
a payment method domain (it is the top page and the frame's origin).

`DisplayCurrency` (a FAIR payment's and a FAIR contribution's display choice: USD, EUR, FAIR) is PeablePay's `DisplayRates`
(the Explorer's `wfair-base` price, EUR through the ECB's reference, exact `BigInt` conversion rounded once, no stale rate,
read again each minute while shown) and `components/display-currency`, the choice kept on the device as on `main`.

## PeablePay (`packages/pay/bloom`)

`lib/peable-wire` (the payer wire as Codable structs, amounts as base-unit Strings), `lib/peable-money` (exact string
formatting: `formatFair`, `formatAmount`, `formatBillingAmount`, `formatDate`), `lib/checkout-client` (the anonymous
client of `@peable.to/sdk/checkout`, its refusals as `PeableError`),
`lib/fair-amount` (`@peable.to/pay/ui`'s typed amount) and `components/pay-handoff` (the `peable://pay` link and its QR). The
gateway's realtime is Bloom's `SocketIOClient`, which began here.
The signing half of `@peable.to/pay` stays TS: no key, seed or signature is made in Bloom.

## orbit → Orbit

The shell (`src/shell`: the sidebar of `destinations.ts`, the search, the merchant scope) and 60 screens under
`app/(orbit)/`: home, balances, payouts, payments, customers, products, disputes, radar, reviews, links, terminal,
subscriptions, invoices, quotes, billing, connect, reports, tax (8 pages), contributions, account, identity, branding,
developers (events, logs), settings (business, team). The API is `src/api/dashboard.ts` (1,400 lines over
`transport.ts`, Oxy's bearer). Bloom bases: BloomUI's `AppShell` and `Sidebar` (the docked sidebar and the drawer),
`SettingsDialog` for settings, `DataTable`/`List` for the lists, `GroupedSection` for the detail pages, the Oxy session of
OxyCore and the sign-in dialog of OxyServices.

Order: the shell and sign-in, then home, payments (list and detail), balances and payouts, then the rest by use.

**Status on `bloom`.** `packages/orbit` is the Bloom app (`bloom.json`, id `to.peable.orbit`) and every screen of the original
is ported from its code (the Expo sources are on `main`):

- The root, the shell (BloomUI's `AppShell` and `Sidebar` with the registry of `lib/destinations`, the organization and
  application switcher, the person's menu, the top bar with the Test mode switch and the test strip), the scope
  (`state/scope-kit`: organizations, applications, Test or Live, the merchant probe, and the person's permissions on the
  application, `callerMembership`, judged by `canPerform`), the page template and its states (`components/orbit-page`).
- The object search (`/`), the command palette (⌘K, Bloom's `Command`), the shortcuts and their help, the notifications bell,
  Oxy's terms notice (`components/object-search`, `lib/search-kit`, the shell).
- Home with the FairCoin wallet setup card; payments (list, a payment with its card risk section); balances, payouts and a
  payout; customers, subscriptions, invoices and billing settings; products, payment links (list, a link, new); disputes, risk
  rules (list, a rule, new) and reviews; terminal (readers, locations, a reader, collecting on it); quotes (list, a quote, new,
  edit) and Connect (sellers, a seller, settlements); reports; tax (the eight pages); developers (webhooks, events, request
  logs), settings (business, team), account, contributions; identity (list, a verification) and branding.
- Shared pieces once each: `Choice` (Bloom's `Picker`), `FormField`, `ToggleField`, `PermissionNotice`, `FileUploadField` (over
  `lib/orbit-api/Files`), `StatusBadge`, `FieldView`, `FormSkeleton`; the API is `lib/orbit-api` (`DashboardApi` and one
  extension per area), each area's pure logic a `lib/<area>-kit` with the original's tests (286 tests).

Left: permission gating is still a `TODO` in identity, branding, quotes, payouts, Connect and reports (the gateway refuses, the
screen shows its refusal); Android draws neither `Command` nor `Kbd`, so the palette and the key caps are web only
(`.web.bloom`/`.native.bloom`); a quote's PDF has no binary download in Bloom; a badge too long for its column (`Awaiting payment
method`) is clipped; widths off Bloom's space scale are rounded to it. Checked: `bloom check` (web and Android) and `bloom test`
green, every route drawn on the Pixel over the preview fixtures (no overflow, no stuck skeleton); never against a signed-in test
account, which only the owner can open.

Bloom gaps met: Android's Compose backend draws `Table`, `Breadcrumb` and `Picker` (and the web `BreadcrumbItem.hoverMenu`), so
Orbit uses them on both platforms; a `none` passed for a defaulted parameter reads as the default in Bloom's JavaScript, and a
test compares an omitted optional and an explicit `none` as different; `#if os(…)` is refused in an app's check (B0112); a view
built inside a plain function's closure (a `SidebarNavItem`'s `icon`) imports `Icon` twice on the DOM unless the glyph is its own
view.

DEBUG builds only: `localStorage['orbit.preview']` names a fixture server that answers Oxy's and the gateway's reads, so the
signed-in screens can be looked at without an account; a release build has no such path.

## What Bloom does not have yet

| Need | Where | Plan |
|---|---|---|
| The card provider's fields (its Elements iframes: card, wallets, `confirmPayment`, `confirmSetup`) | checkout's card rail, the portal's payment method, the SDK sheet | done: Peable's card fields page in Bloom's `WebContent` (`appPage`, which Bloom gained for it, with the frame filling its height and the dev server serving a `public/` script as JavaScript); the SDK sheet's card is next |
| A socket.io client (the gateway's realtime) | checkout's live payment status | done: Bloom's `SocketIOClient` (moved from PeablePay) |
| The page's URL fragment (`#cs=`) | the checkout's secrets | done in Bloom (`Browser.fragment`; the router keeps the fragment on load, on `push(href:)` and through a reload) |
| `postMessage` to the page around a frame | the embed protocol | done: Bloom's `EmbeddingPage` |
| Same-tab navigation to an outside address | `success_url` | done: `Browser.open(_:target: .sameTab)` |
| A tab-scoped store | a link's open session, a contribution's key | done: `SessionStore` |
| A theme from a merchant's hex colour | the checkout's branding | done: `.seed(seedColor(hex))` over a preset |
| Exact integers for conversions | `DisplayCurrency` | done: PeablePay's `DisplayRates` on Bloom's `BigInt` |
| A checkout sheet (the old `@oxy.so/bloom/checkout-sheet`) | the SDK's `PeableCheckoutSheet`, Mention's Plus and Boost | BloomUI `CheckoutSheet`, generic (items, totals, method rows, a pay button), with Peable's methods as content |
| An amount field (decimal text that becomes base units) | the pay sheet, links' contribution amount, Orbit's forms | PeablePay's `FairAmount` parsing first; a generic `AmountField` in Bloom once a second app needs it |
| QR | the hand-off | Bloom has it (`QRCode`, `QRCodeView`) |

## The wallet (FAIRWallet and Peable's `frontend`)

`packages/frontend` is FAIRWallet's history with Peable's parts on top, kept in step by `scripts/fairwallet-pick.sh`
(upstream `FairCoinOfficial/FAIRWallet`, checked out beside Peable at `../FAIRWallet`). Today the two share 169 files of
`app/` and `src/` (98 of them identical); Peable adds 84 (`src/wallet` 37, `src/pay` 11, its storage, services and
components, the `pay` and `connect` routes) and drops FAIRWallet's buy screens (the product boundary). The owner decided
that both move to Bloom and keep sharing code, as a dependency instead of picks:

- **FAIRWallet** (branch `bloom`) is two packages: `kit/` (**FAIRWalletKit**, a Bloom library: the wallet's model and
  state, accounts and pockets, balances and history, contacts, send and receive, coin selection, the PIN lock, the
  Explorer HTTP chain source, the strings) and its app at the root (`bloom.json`, `app/`) built on the kit, with what is
  FAIRWallet's alone: buying FAIR, the map, masternodes, the SPV peers.
- **Peable's wallet** (`packages/frontend` on `bloom`) is a Bloom app that depends on the kit by path
  (`"FAIRWalletKit": { "path": "../../../FAIRWallet/kit" }`) and adds only Peable's parts: the Oxy identity, paying
  people (`src/pay`), the organization wallet, the checkout hand-off (PeablePay). Nothing of buying reaches it: the buy
  screens are FAIRWallet's app, never the kit (a kit module that names buying fails Peable's product boundary).
- **The chain source is the kit's protocol.** Peable reads the chain only over the Explorer HTTP API (its rule), and the
  kit's default source is that one; FAIRWallet's SPV peers implement the same protocol in its app (they need a TCP socket
  module Bloom does not have yet).
- A generic wallet fix lands in FAIRWallet's kit and reaches Peable by moving the path dependency's commit (CI checks
  out FAIRWallet's `bloom` beside Peable, as it does Bloom and oxy). `scripts/fairwallet-pick.sh` and
  `docs/agent-rules/frontend-is-fairwallet.md` go once Peable's wallet builds on the kit.
- **Keys, seeds and signing** need a Bloom crypto module reviewed on its own (secp256k1, BIP32/39, the Keystore on
  Android, WebCrypto on the web); nothing of it is written before that review. It is the wallet's first blocker, before
  any screen that sends.

Order: after checkout, Orbit and PeablePay. First the read-only kit (balances, history, receive, contacts) on the Explorer
source, then FAIRWallet's app on it, then Peable's wallet, then send once the crypto module is reviewed.

## CI

`.github/workflows/bloom.yml` (on pushes and pull requests to `bloom`): builds the compiler from OxyHQ/Bloom's `bloom`
(cached by commit, as Gemies' `deploy-web-beta.yml` does), checks out OxyHQ/oxy's `bloom` beside it, and runs
`bloom check` and `bloom test` in `pay/bloom`, `checkout` and `orbit`. No beta deploy exists for these apps, so none
runs; the Pages deploys stay on `main`.
