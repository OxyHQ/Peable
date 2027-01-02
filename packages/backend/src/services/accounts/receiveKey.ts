/**
 * An Oxy account's dedicated receive key (ADR 0002, amended 2027-01-02).
 *
 * An account that signs in by email has no identity key, so no Peable wallet, and Peable can never make one: the
 * private key must live only on its owner's devices. What it CAN do is accept the PUBLIC half of a wallet the
 * owner generated on their own device, and pay to addresses derived from it exactly as it pays to an identity
 * key. So this is the whole of it:
 *
 * - the caller acts for the account (`serviceActingAs`, verified live with Oxy, oxy ADR 0066): only the person's
 *   own app, for the person, can register a wallet for them;
 * - the caller proves it holds the private key (`receiveKeyProofMessage` signed by it): a key someone merely
 *   copied cannot be bound to an account;
 * - an account with an identity key (a DID `#key-1`) is refused: that key IS its wallet, and a second one would
 *   make two answers to "where does this person receive";
 * - write-once: a second registration of the same key is the same answer, of another is refused and names the
 *   registered one, so a second device adopts it. Nothing is ever replaced or deleted.
 *
 * Nothing secret is sent, stored or logged: a public key and a signature.
 */
import { createHash } from 'node:crypto';
import { etc, verify } from '@noble/secp256k1';
import { getDb } from '../../db/postgres';
import { findReceiveKey, insertReceiveKey } from '../../db/social/receiveKey';
import { resolveDidIdentityKey } from '../socialReceive';

/** What the holder signs to prove it holds the key AND that it means THIS account. Versioned. */
export function receiveKeyProofMessage(oxyUserId: string, publicKeyHex: string): string {
  return `peable:receive-key:v1:${oxyUserId}:${publicKeyHex}`;
}

/** A refusal of a registration, with the status it answers. */
export class ReceiveKeyRefusedError extends Error {
  constructor(
    readonly status: 400 | 409,
    readonly code:
      | 'receive_key_invalid'
      | 'receive_key_proof_invalid'
      | 'identity_wallet_exists'
      | 'receive_key_exists'
      | 'receive_key_in_use',
    message: string,
  ) {
    super(message);
    this.name = 'ReceiveKeyRefusedError';
  }
}

const COMPRESSED_KEY = /^0[23][0-9a-f]{64}$/;
const COMPACT_SIGNATURE = /^[0-9a-f]{128}$/;

/** Whether `proofHex` is a signature by `publicKeyHex` over this account's proof message. */
export function receiveKeyProofIsValid(
  oxyUserId: string,
  publicKeyHex: string,
  proofHex: string,
): boolean {
  if (!COMPRESSED_KEY.test(publicKeyHex) || !COMPACT_SIGNATURE.test(proofHex)) return false;
  const digest = createHash('sha256')
    .update(receiveKeyProofMessage(oxyUserId, publicKeyHex), 'utf8')
    .digest();
  try {
    return verify(etc.hexToBytes(proofHex), digest, etc.hexToBytes(publicKeyHex));
  } catch {
    return false;
  }
}

export interface FaircoinWalletStatus {
  readonly status: 'ready' | 'missing';
  readonly source: 'identity' | 'registered' | null;
}

/**
 * Where an account stands: an identity key of its own wins, else its registered receive key, else nothing.
 *
 * @throws {IdentityDocumentUnavailableError} Oxy could not be asked.
 */
export async function faircoinWalletStatusOf(oxyUserId: string): Promise<FaircoinWalletStatus> {
  if ((await resolveDidIdentityKey(oxyUserId)) !== null) {
    return { status: 'ready', source: 'identity' };
  }
  return (await findReceiveKey(getDb(), oxyUserId)) === null
    ? { status: 'missing', source: null }
    : { status: 'ready', source: 'registered' };
}

/**
 * Register the calling account's own wallet public key.
 *
 * @throws {ReceiveKeyRefusedError}
 * @throws {IdentityDocumentUnavailableError} Oxy could not be asked whether the account has an identity key.
 */
export async function registerReceiveKey(input: {
  readonly oxyUserId: string;
  readonly publicKey: string;
  readonly proof: string;
}): Promise<{ publicKey: string; created: boolean }> {
  const publicKey = input.publicKey.toLowerCase();
  const proof = input.proof.toLowerCase();
  if (!COMPRESSED_KEY.test(publicKey)) {
    throw new ReceiveKeyRefusedError(
      400,
      'receive_key_invalid',
      'public_key must be a compressed secp256k1 public key in hex',
    );
  }
  if (!receiveKeyProofIsValid(input.oxyUserId, publicKey, proof)) {
    throw new ReceiveKeyRefusedError(
      400,
      'receive_key_proof_invalid',
      'proof must be a signature by this key over the proof message for this account',
    );
  }
  if ((await resolveDidIdentityKey(input.oxyUserId)) !== null) {
    throw new ReceiveKeyRefusedError(
      409,
      'identity_wallet_exists',
      'this account already has an Oxy identity key, which is its Peable wallet; a second wallet key is not registered',
    );
  }
  const result = await insertReceiveKey(getDb(), input.oxyUserId, publicKey);
  switch (result.outcome) {
    case 'created':
      return { publicKey, created: true };
    case 'same':
      return { publicKey, created: false };
    case 'account_has_other_key':
      throw new ReceiveKeyRefusedError(
        409,
        'receive_key_exists',
        'this account already registered a different wallet key, which is never replaced; read it with GET /v1/faircoin_wallets/receive_key',
      );
    case 'key_in_use':
      throw new ReceiveKeyRefusedError(
        409,
        'receive_key_in_use',
        'this key is already the wallet of another account',
      );
  }
}

/** The registered key of the calling account, or `null`. */
export async function registeredReceiveKeyOf(oxyUserId: string): Promise<string | null> {
  return findReceiveKey(getDb(), oxyUserId);
}
