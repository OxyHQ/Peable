import { PEABLE_APPLICATION_FEE_BPS } from '@peable.to/contracts/vocabulary/connect';

/**
 * Peable's default application fee on a direct card charge of `amount`
 * (ADR 0015 §3): {@link PEABLE_APPLICATION_FEE_BPS}, rounded half up in base
 * units; `null` when it rounds to zero, because no fee is sent then.
 *
 * Its own module: the charge routing decides with it and the serializer names
 * the rate with it, and only one of them reaches the database.
 */
export function defaultApplicationFee(amount: string | bigint): string | null {
  const fee = (BigInt(amount) * BigInt(PEABLE_APPLICATION_FEE_BPS) + 5000n) / 10000n;
  return fee === 0n ? null : fee.toString();
}
