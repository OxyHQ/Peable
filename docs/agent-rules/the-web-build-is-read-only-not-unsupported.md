<!-- Moved verbatim from AGENTS.md; the rules below are unchanged and binding. -->

# The web build is read-only, not unsupported

Only SIGNING is native-only, and the reason is narrow: the identity wallet's
seed derives from the identity key, whose holder is on the device (iOS: the
keychain group; Android: Commons over signature-protected IPC — Peable never
holds the key), and a browser has none. `hasIdentityKeystore()`
(`src/wallet/keystore.ts`, a `Platform.OS` proxy) answers that one question for
both `wallet-store.ts`'s `initializeFromIdentity` and the shell's capability
gate, and is the ONLY platform gate in the store — `createNewWallet`, `importWallet`
and `importWatchOnly` carry none, and `storage/kv-store.ts` has a real web
branch. Peable's fork deleted FAIRWallet's create/restore SCREENS (`4287418`),
not the capability.

Everything else a wallet shows needs no private key: balances and history are
public chain data, the receive address derives from a public identity key, and
`GET /v1/social/me/payments` answers by identity rather than by derived
addresses, which is the only payment view a keyless surface can ask for. So the
probe result is `"no-keystore"` and the route is `"read-only"`.

**Say what is absent, not which platform you are on — and gate the SHELL on
capability, never on `initialized`.** `src/wallet/capability.ts` decides
`full` / `read-only` / `pending` / `none`; `app/(tabs)/_layout.tsx` admits
`read-only`, and each tab renders its keyless branch (home activity, profile
receive code, settings without wallet sections). Send needs a key, so
the read-only rail and bar omit it and its screen redirects home. Currency
purchase screens are not part of Peable on any host.

Both wrong designs are easy to rebuild: naming the platform and redirecting
bounced off a `(tabs)` that admitted only an initialized wallet, and rendering
read-only in place on `app/index.tsx` left the browser outside the shell, with
no rail and no Settings.

**Never `<Redirect href="/" />` from inside `(tabs)`.** A route group adds no
URL segment, so `/` there resolves to `(tabs)/index`, the layout renders the
redirect again, and React aborts with error #185. The layout renders `SignInView` in place for `none` on
a keyless host instead. A keystore host is deliberately NOT gated there:
`lockWallet` drops `initialized` while the PIN overlay covers the shell, and a
gate would swap the tabs for sign-in underneath it.

The tab chrome is Bloom — `Rail` in a wide browser window, the floating
`TabBar` everywhere else — from one `expo-router/tabs` navigator on every
platform (harvested from FAIRWallet#9). The bar floats, so a tab screen clears
it with `useTabScreenBottomInset()`; a new tab that skips it hides its last row.

The public `/@username` profile (`app/(tabs)/[username].tsx`, also the 404
catch-all) is a bar-less route INSIDE that navigator, so a signed-in visitor
keeps the rail there. The gate lets it through for a signed-out payer and
renders no bar for them; moving it back to `app/` root drops the shell.

peable.to's HTTP status and `<head>` are the Worker's
(`packages/frontend/worker/seo.ts`): it reads the routes from `app/` with Expo
Router's own manifest builder at bundle time, so a new screen needs no entry, and
answers any other path with a 404 that still boots the app. A dynamic segment at
the ROOT must be given a guard there (`ROOT_SEGMENT_GUARDS`), or it makes every
unknown one-segment URL a 200. A new public page also goes in
`public/llms.txt`, and in `public/sitemap.xml` (with a `<lastmod>`) only when
the Worker serves its content in the HTML.

The signed-out web screen is peable.to's homepage. Its words are
`src/i18n/landing-copy.ts`, said twice from there: by the Worker in the HTML of
`/` before the app mounts (`worker/landing.ts`) and by the mounted app
(`ui/components/SignInView.web.tsx`). Never add a sentence to only one of them:
React replaces the Worker's HTML, so the app would take it off the page. They
restate the README, `llms.txt` and app strings, and a change to them moves that
`<lastmod>`.

The page opens with a top bar (`nav` in the same file) whose every entry points
at something that exists: the Oxy-hosted Peable docs, the `#faq` anchor, Orbit,
and Sign in (the app's alone, since signing in needs JavaScript). `/docs`,
like `/terms` and `/privacy`, is a 301 from the Worker to its oxy.so page
(`OXY_REDIRECTS` in `worker/index.js`). There is no `/pricing`: the repo holds
no pricing table, only Peable's 2% default application fee on a direct card
charge (`PEABLE_APPLICATION_FEE_BPS`, ADR 0015) and a merchant's own
`fee_schedules`, so a pricing page would have to invent numbers; add one only
when a real, complete fee schedule is published. The first screen is shorter
than the window and ends where the FAQ starts to show, under a cue that scrolls
to it, and the sign-in button keeps a fixed maximum width.

`public/robots.txt` is the whole crawler policy of peable.to, content signals
included; `worker/index.test.ts` pins who it refuses. It starts with
`packages/backend/src/lib/robotsPolicy.ts`, which api.peable.to serves at
`/robots.txt`: change the policy in both, and the backend's
`routes/__tests__/robots.test.ts` refuses a difference.

