import { eq } from 'drizzle-orm';
import { isUniqueViolation, uuidv7 } from '@oxy.so/db';
import { accountReceiveKeys } from '../schema';
import type { DatabaseOrTransaction } from '../postgres';

/** The receive key an account registered, compressed hex, or `null`. */
export async function findReceiveKey(
  db: DatabaseOrTransaction,
  oxyUserId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ publicKey: accountReceiveKeys.publicKey })
    .from(accountReceiveKeys)
    .where(eq(accountReceiveKeys.oxyUserId, oxyUserId))
    .limit(1);
  return row?.publicKey ?? null;
}

export type InsertReceiveKeyResult =
  | { readonly outcome: 'created' | 'same'; readonly publicKey: string }
  /** The account already has ANOTHER key: never replaced. */
  | { readonly outcome: 'account_has_other_key'; readonly publicKey: string }
  /** The key already belongs to ANOTHER account. */
  | { readonly outcome: 'key_in_use' };

/**
 * Register `publicKey` for `oxyUserId`, write-once. Converges on the unique indexes rather than reading first:
 * two devices registering at once both insert, one wins, and the loser reads the winner's key.
 */
export async function insertReceiveKey(
  db: DatabaseOrTransaction,
  oxyUserId: string,
  publicKey: string,
): Promise<InsertReceiveKeyResult> {
  try {
    await db.insert(accountReceiveKeys).values({ id: uuidv7(), oxyUserId, publicKey });
    return { outcome: 'created', publicKey };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }
  const existing = await findReceiveKey(db, oxyUserId);
  if (existing === null) return { outcome: 'key_in_use' };
  return existing === publicKey
    ? { outcome: 'same', publicKey }
    : { outcome: 'account_has_other_key', publicKey: existing };
}
