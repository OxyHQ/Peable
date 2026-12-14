# Peable

Payments platform, self-custodial FairCoin payment app and the SDKs for integrating payments. Bun monorepo (`packages/`).

## Commands

| Command | Does |
|---|---|
| `bun run lint` | Read-only style and lint checks. |
| `bun run format` | Writes formatting. |
| `bun run typecheck` | Type checks. |
| `bun run test` | Tests. |
| `bun run check` | What CI runs: lint, typecheck and test together, never modifying files. |

```bash
bun install                  # postinstall builds contracts, shared-types, sdk, pay
bun run dev:backend          # bun --watch src/server.ts
bun run dev:frontend         # wallet, expo start --clear
bun run dev:orbit            # merchant dashboard, expo start --web on :8082
bun run --filter @peable.to/checkout dev   # checkout has no root shortcut
bun run lint:fix             # writes Biome's fixes
bun run build:backend        # also build:frontend, build:orbit, build:shared-types, build:sdk, build:pay
bun run --cwd packages/backend db:generate   # writes migration SQL
```

Backend tests need Postgres: `docker compose -f docker-compose.postgres.yml up -d`, then
`TEST_DATABASE_URL=postgres://peable:peable@localhost:5439/postgres` and
`DATABASE_URL=postgres://peable:peable@localhost:5439/peable` (details in [postgres](docs/agent-rules/postgres-only-store.md)).

## Map

- `packages/`: `backend` (Express + Socket.IO), `frontend` (Expo wallet), `orbit` (Expo merchant dashboard), `checkout` (Vite hosted checkout), `contracts`, `shared-types`, `sdk`, `pay`, `cli`. Table with per-package rules: [packages](docs/agent-rules/packages.md).
- Rules per area live in [`docs/agent-rules/`](docs/agent-rules/); read the matching file before changing that area (index below).
- Decisions: `docs/adr/`. Schema decisions (binding): `packages/backend/src/db/schema/CONVENTIONS.md`.

## Conventions that differ from defaults

- Contracts are the source of truth: add or change a public route in `packages/contracts` first, then regenerate (`bun run generate:openapi`, `generate:api-docs`, `generate:sdk-resources`). CI diffs them. [Rules](docs/agent-rules/contracts-are-the-source-of-truth.md)
- The wire is `snake_case`, amounts are base-unit strings handled as `bigint`, instants are Unix seconds. A float amount is a bug. [The wire](docs/agent-rules/the-wire.md)
- Every row has two ids: the public `pi_...` is `public_id`, `id` is the internal key. Use `findIntentByPublicId` for wire ids. Mixing them fails silently. [Postgres](docs/agent-rules/postgres-only-store.md)
- Every generated migration carries one `-- oxy:deploy-phase=pre|post` marker; apply only with `bun run db:migrate`. Locks stay short (`db:check-locks`).
- Payer-facing routes stay anonymous: do not add an Oxy auth requirement to them. [Auth](docs/agent-rules/auth.md)
- First-party never asks people for permissions: this service acts for a person with `actingFor` on what oxy's first-party registry declares (oxy ADR 0066); permissions, scopes and consent are only for third parties.
- In tests use `must(x)`, not `x!`; Biome warnings fail CI (`bun run lint` runs `--error-on-warnings`). Lint and format rules: [lint-and-format](https://github.com/OxyHQ/oxy/blob/main/docs/engineering/lint-and-format.md).
- `packages/frontend` is FAIRWallet's history: generic wallet fixes go upstream and are taken with `scripts/fairwallet-pick.sh <sha>`, never a bare cherry-pick. [Upstream](docs/agent-rules/frontend-is-fairwallet.md)
- The shared checkouts (`~/Developer/OxyHQ/{Bloom,Mention,oxy,Allo}` on `main`; Gemies, Peable and FAIRWallet on `bloom`) are read-only mirrors of origin: nobody edits, commits, stashes or syncs there; all work happens in a worktree. One LaunchAgent, Bloom's `scripts/update-mirrors.sh` (installed once with `bash ~/Developer/OxyHQ/Bloom/scripts/install-mirror-updater.sh`), fetches and fast-forwards them every minute; a mirror with local changes, on another branch or not fast-forwardable is left untouched and named in `~/Developer/OxyHQ/MIRRORS-STUCK.txt` (move that work to a worktree).
- No archives: never save a branch or a worktree as a bundle, patch or copy. An unmerged branch is either still useful (it gets a pull request) or superseded or abandoned (it is deleted).

## Boundaries

Never:
- Add buying, selling or exchanging FairCoin, Buy FAIR screens or bridge purchase code (legal product boundary). [Product boundary](docs/agent-rules/product-boundary.md)
- Hold keys or custody funds in the backend; non-custody is enforced in code. [Non-custody](docs/agent-rules/non-custody-is-enforced-in-code-not-by-policy.md)
- Add a FairCoin RPC client; chain access is the Explorer HTTP API. [Chain access](docs/agent-rules/chain-access-explorer-http-not-rpc.md)
- Publish to npm from a laptop; merging a version bump publishes it. [npm releases](https://github.com/OxyHQ/oxy/blob/main/docs/npm-releases.md)
- Configure Peable with another app's processor key; credentials come from `/oxy/peable/*` in AWS SSM.

Ask first:
- Changes to `contracts`, `shared-types`, `sdk`, `pay` or `cli`: they are external API changes.
- Changes to `db/social/receiveCursor.ts` (highest-risk code). [Reservation](docs/agent-rules/the-reservation-is-the-highest-risk-thing-in-this.md)
- Changes under `.github/workflows/` or the production image inputs: the owner reviews them (CODEOWNERS).

## Testing

- Run the package's `typecheck` and `test` for any change, plus `bun run lint`; `bun run check` is the whole CI gate (it adds the generated-file checks, `validate:lockfile`, the migration checks and the deploy-gate fixtures).
- Seed backend tests with the `seedX()` helpers, not raw inserts, so repository invariants run.
- Done means CI green on the PR, and any rule you changed is updated in `docs/agent-rules/`.

## PR and commits

- PRs target `main`; merging deploys (see [deploy](docs/agent-rules/deploy.md)). Org-wide git and PR conventions: <https://github.com/OxyHQ/engineering/blob/main/AGENTS.md>.
- Run `bun run validate:lockfile` before pushing a dependency change; CI gates it.

## Secrets

Backend credentials live in AWS SSM SecureString under `/oxy/peable/*`; deploys never sync them from GitHub. Never print or commit `DATABASE_URL` or provider keys.

A secret lives only in the environment, SSM or GitHub secrets: never in a file, script, doc, test or example (a test that needs a key-shaped value builds it at runtime). `scripts/check-secret-scan.mjs` refuses one on push and in CI, and GitHub push protection on the server; never bypass either. If one leaks, rotate it first, then clean up.

## Rule index (docs/agent-rules/)

Billing and money: [billing engine](docs/agent-rules/the-billing-engine.md), [catalog](docs/agent-rules/the-catalog.md), [PaymentIntent](docs/agent-rules/the-paymentintent-is-stripe-s.md), [card rail](docs/agent-rules/the-card-rail-s-own-invariants.md), [Orbit money](docs/agent-rules/orbit-money-the-merchant-s-account-fees-ledger-pay.md), [checkout and emails](docs/agent-rules/checkout-sessions-payment-links-branding-and-email.md).
Backend: [surface and routes](docs/agent-rules/backend-surface.md), [events and webhooks](docs/agent-rules/events-and-webhook-endpoints.md), [search and reports](docs/agent-rules/search-and-report-runs.md), [Oxy Files](docs/agent-rules/oxy-files.md), [commands and build](docs/agent-rules/commands-and-build.md).
Wallet and access: [signed-in permissions](docs/agent-rules/what-a-signed-in-person-may-do-one-module-one-map.md), [web is read-only](docs/agent-rules/the-web-build-is-read-only-not-unsupported.md), [organization wallet](docs/agent-rules/acting-as-an-organization-opens-the-organization-s.md).

Owner: OxyHQ (CODEOWNERS). Last reviewed: 2026-11-11.
