/**
 * The dedicated receive wallet's key and addresses (Peable ADR 0002, amended 2027-01-02).
 *
 * An Oxy account with no identity key can register a wallet key its owner's device made (Mention's creator tips).
 * The wallet is a standard BIP39 phrase; its receive key is the private key at {@link RECEIVE_KEY_DERIVATION_PATH}
 * of that phrase's seed, a branch no ordinary BIP44 wallet uses. Peable pays to addresses derived from the PUBLIC
 * key (`deriveSocialReceiveAddress`), so the holder spends with `deriveSocialReceiveSpendingKey` on the same key:
 * exactly the identity wallet's scheme with a key that comes from a phrase instead of from Commons.
 *
 * Pure: no I/O. The phrase, seed and private key are handled only here and in `spend.ts`, on the device, and are
 * never sent anywhere.
 */
import {
  bytesToHex,
  deriveKeyFromSeed,
  deriveSocialReceiveAddress,
  deriveSocialReceiveSpendingKey,
  getNetwork,
  hexToBytes,
  mnemonicToSeed,
  publicKeyFromPrivateKey,
  validateMnemonic,
} from '@fairco.in/core';
import type { NetworkType } from '@fairco.in/core';

/** Where the receive key sits in the phrase's seed. MUST equal Mention's `TIP_WALLET_DERIVATION_PATH`. */
export const RECEIVE_KEY_DERIVATION_PATH = "m/9001'/0'/0'";

export interface ReceiveKey {
  /** Compressed secp256k1 public key, lowercase hex: what Peable registered. */
  readonly publicKey: string;
  /** Never leaves the device. */
  readonly privateKey: Uint8Array;
}

/** The phrase in its canonical form: lowercase words, single spaces. */
export function normalizeRecoveryPhrase(phrase: string): string {
  return phrase.trim().toLowerCase().split(/\s+/).join(' ');
}

/** The receive key a recovery phrase makes, or `null` when it is not a valid phrase. Deterministic. */
export function receiveKeyFromPhrase(phrase: string): ReceiveKey | null {
  const normalized = normalizeRecoveryPhrase(phrase);
  if (!validateMnemonic(normalized)) return null;
  const node = deriveKeyFromSeed(mnemonicToSeed(normalized), getNetwork('mainnet')).derive(
    RECEIVE_KEY_DERIVATION_PATH,
  );
  const privateKey = node.privateKey;
  if (!privateKey) return null;
  return { privateKey, publicKey: bytesToHex(publicKeyFromPrivateKey(privateKey)) };
}

/** The address a payer is sent to for child `index` of `publicKey`, exactly as Peable derives it. */
export function receiveAddress(publicKey: string, index: number, network: NetworkType): string {
  return deriveSocialReceiveAddress(hexToBytes(publicKey), index, getNetwork(network));
}

/** The private key that spends child `index`. The caller wipes it after signing. */
export function receiveSpendingKey(key: ReceiveKey, index: number): Uint8Array {
  return deriveSocialReceiveSpendingKey(key.privateKey, index);
}
