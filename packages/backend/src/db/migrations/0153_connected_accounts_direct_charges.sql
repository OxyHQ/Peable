-- oxy:deploy-phase=pre
-- ADR 0015: `connected_accounts.direct_charges_configured`, whether the provider
-- account was opened for direct charges, so the accounts' public
-- `direct_charges_ready` is the same rule the charge applies. Hot table, this
-- DDL alone: a nullable column with no default is metadata-only, no rewrite.
-- NULL is "not read yet", which is every existing row; the account sync reads
-- those first (`findAccountsToSync`), so the backfill is the sweep's first work
-- after the deploy and needs no data migration.
ALTER TABLE "connected_accounts" ADD COLUMN "direct_charges_configured" boolean;
