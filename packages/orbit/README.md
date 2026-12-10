# Orbit by Peable

The merchant dashboard, served at **orbit.peable.to**: a Bloom app (`.bloom`, compiled to the DOM for the web and to Compose for
Android), migrated from the Expo app that `main` still deploys ([docs/bloom-migration.md](../../docs/bloom-migration.md)).

```bash
bloom check && bloom test     # in this folder: the web and Android checks, then the tests beside each module
bloom dev web --port 4362     # the page, compiled from memory, hot-reloaded
```

- `bloom.json`: the app (id `to.peable.orbit`) and its Bloom dependencies (BloomUI, and oxy's OxyCore and OxyServices by path).
- `app/`: every screen of the original, at its URL (`/`, `/payments/<id>`, `/tax/collection`…); `_layout.bloom` decides between the page colour
  (the session restoring), sign-in and the shell.
- `components/shell`: BloomUI's `AppShell` and Orbit's sidebar (the registry's destinations, the organization and application switcher,
  the person's menu). `components/orbit-page`: the page template, its states (skeletons, the first run, refusals) and the top bar.
  `components/payments`: Home and the payments screens.
- `lib/destinations` (the navigation registry), `lib/orbit-api` (the gateway as the signed-in person), `lib/orbit-format` (money as
  base-unit strings with exact arithmetic, instants), `lib/orbit-session` (the Oxy session), `state/scope-kit` (the organization,
  application and Test/Live choice), `state/shell-kit`.
- `locales/`: the original's catalogs (`src/i18n.ts` and its parts), English and Spanish, key for key.

Every screen of `main`'s Expo app is ported; what is left (some permission gating, the palette on Android) is in the plan.
`package.json` keeps only the workspace's entry in `bun.lock` until the lockfile is cleaned.
