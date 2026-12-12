# Terms and Privacy Policy change notice

Oxy publishes one Terms & Conditions and one Privacy Policy covering Peable
(Terms section 25, Privacy section 12). People who already had an account get 30
days' notice before they apply to them.

## Who owns what

| Part | Owner |
| --- | --- |
| The notice per account (version, `noticedAt`, `effectiveAt`, `dismissedAt`, `acceptedAt`) | Oxy, one per account for every Oxy app |
| Acceptance by a new account, at sign-up | Oxy |
| The notice email | Oxy (`OxyHQ/oxy`). It reaches Peable merchants through their own Oxy account |
| The banner in Orbit | `packages/orbit/src/termsNotice/` |

Peable has no user table and holds no email address for the people who use
Orbit, so it stores no notice state and sends no notice email. Do not add either:
a second record would disagree with Oxy's and a second email would reach the
same person twice.

## The banner

Orbit shows it under the top bar to a signed-in person:

> We're updating our Terms and Privacy Policy. Changes take effect on
> *date*.

with links to both documents and a Dismiss button, in English or Spanish.

- `GET /users/me/terms-notice` reads the notice. For an account not told yet,
  that first read is what gives the notice and starts its 30 days, so it does not
  depend on the email.
- `POST /users/me/terms-notice/dismiss` with `{ version }` records the dismissal
  on the account, so the banner stays closed in every Oxy app.
- It is not shown once dismissed, once `acceptedAt` is set, or from
  `effectiveAt` on. An account Oxy gives no notice (`notice: null`), or a request
  that fails, shows nothing.

Orbit calls these with `oxyServices.request`, because the Oxy package versions it
is on have no `oxy.termsNotice`. When the Oxy packages are upgraded, replace the
request and the local type with the SDK's (or its `<TermsNoticeBanner />`).

The wallet (`packages/frontend`) shows no banner.

## Not the same thing: Oxy Terms of Service (section 24)

The card-account agreement set is Peable's own record
(`PEABLE_MERCHANT_TERMS_VERSION`, `account_terms_acceptances`,
[ADR 0015](../adr/0015-orbit-funds-flow.md)). It is accepted explicitly before
card payments and is not affected by this notice.
