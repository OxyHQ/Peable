import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, text, unique } from 'drizzle-orm/pg-core';
import { createdAt, generatedId, inList, timestamptz } from '@oxy.so/db';
import { connectedAccounts } from './connectedAccounts';
import { merchants } from './merchants';
import { TERMS_ACCEPTANCE_SOURCES } from './valueSets';

/**
 * Evidence that an account holder accepted the Oxy Terms of Service (section 24), the
 * Oxy Privacy Policy and Stripe's Connected Account Agreement before Peable
 * opened their card account (ADR 0015 §1). One row per account and agreement
 * version, never updated or deleted: a newer version is a new row.
 *
 * - `provider_account_id` is copied, not joined: the record names the provider
 *   account the acceptance was given for, as it was when it was given.
 * - `ip_hash` is the keyed hash of the person's IP address (`IP_HASH_SALT`, as
 *   tax evidence does), or `null` when no address or no salt was available.
 *   The address itself is never stored.
 * - `accepted_by_oxy_user_id` is the Orbit user who ticked the box on the
 *   dashboard; `null` when a platform relayed a seller's acceptance through the
 *   API (the platform's own records name its user).
 */
export const accountTermsAcceptances = pgTable(
  'account_terms_acceptances',
  {
    id: generatedId(),
    merchantId: text().notNull(),
    connectedAccountId: text().notNull(),
    providerAccountId: text().notNull(),
    termsVersion: text().notNull(),
    acceptedAt: timestamptz().notNull(),
    ipHash: text(),
    userAgent: text(),
    acceptedByOxyUserId: text(),
    source: text().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    unique('account_terms_acceptances_account_version_key').on(
      table.connectedAccountId,
      table.termsVersion,
    ),
    index('account_terms_acceptances_merchant_id_idx').on(table.merchantId),
    foreignKey({
      name: 'account_terms_acceptances_merchant_id_fkey',
      columns: [table.merchantId],
      foreignColumns: [merchants.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'account_terms_acceptances_account_fkey',
      columns: [table.connectedAccountId, table.merchantId],
      foreignColumns: [connectedAccounts.id, connectedAccounts.merchantId],
    }).onDelete('restrict'),
    check(
      'account_terms_acceptances_source_check',
      sql.raw(`source in (${inList(TERMS_ACCEPTANCE_SOURCES)})`),
    ),
    check(
      'account_terms_acceptances_user_agent_length_check',
      sql`${table.userAgent} is null or char_length(${table.userAgent}) <= 512`,
    ),
  ],
);
