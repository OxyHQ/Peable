/**
 * See and spend what the dedicated receive wallet was paid (Peable ADR 0002, amended 2027-01-02).
 *
 * Everything that touches a key happens here, on the device: the recovery phrase's receive key derives each child
 * key locally, signs locally, and only the SIGNED transaction goes to the network (the Explorer's relay). Nothing
 * secret is sent to Peable, Oxy or anyone.
 *
 * Which addresses the wallet was paid at comes from the gateway's watch set for the signed-in account
 * (`GET /v1/social/me/receive_addresses`, every address handed out "under every key the account has had"), so a
 * wallet keeps working, and stays importable, after the account later gets an Oxy identity key. The gateway is a
 * hint and never trusted: an address is used only when it is the one THIS key derives for its index, and a key the
 * account never had produces no address at all.
 *
 * Change goes back to the wallet's own index-0 address, which the wallet always watches, so it can never be sent
 * to a stranger; and every input is signed only after its address is re-derived from the key.
 */
import {
  bytesToHex,
  buildTransaction,
  deriveSocialReceiveAddress,
  getNetwork,
  hexToBytes,
  publicKeyFromPrivateKey,
  publicKeyToAddress,
  serializeTransaction,
  signInput,
  validateAddress,
} from '@fairco.in/core';
import type { NetworkType, Transaction } from '@fairco.in/core';
import { selectInputsForSend, type AddressInfo, type UTXO } from '@peable.to/pay';
import { receiveAddress, receiveSpendingKey, type ReceiveKey } from './derive';

/** One page of the gateway's watch set, as much as the wallet reads. */
export interface ReceiveAddressPage {
  readonly addresses: ReadonlyArray<{
    readonly address: string;
    readonly derivation_index: number;
    readonly identity_public_key: string | null;
  }>;
  readonly has_more: boolean;
  readonly sync_cursor: number;
}

/** Everything that leaves the device or asks the network: replaced in tests, the real calls otherwise. */
export interface ReceiveWalletChain {
  listAddresses(network: NetworkType, after: number): Promise<ReceiveAddressPage>;
  fetchAddressInfo(
    addresses: readonly string[],
    network: NetworkType,
  ): Promise<Map<string, AddressInfo>>;
  fetchFeePerByte(network: NetworkType): Promise<number>;
  broadcastTransaction(rawTransactionHex: string, network: NetworkType): Promise<string>;
}

export interface ReceiveWalletCoin extends UTXO {
  /** The child index of the address that holds it. */
  readonly index: number;
}

export interface ReceiveWalletView {
  readonly network: NetworkType;
  /** Every address of this wallet the account was paid at, plus the default (index 0), by index. */
  readonly addresses: ReadonlyArray<{ readonly index: number; readonly address: string }>;
  /** Unspent outputs, confirmed or not. */
  readonly coins: readonly ReceiveWalletCoin[];
  /** What can be sent now: confirmed coins only. */
  readonly spendableSat: bigint;
  /** Paid but not confirmed yet. */
  readonly pendingSat: bigint;
  /** Addresses that were ever paid, for "what I received". */
  readonly paidAddresses: ReadonlyArray<{ index: number; address: string; txCount: number }>;
}

/** The most address pages one load reads: a hard stop against a server that never ends. */
const MAX_PAGES = 50;

/**
 * This wallet's addresses: its default (index 0) and every one the gateway says it handed out under THIS key and
 * that the key really derives.
 */
export async function receiveWalletAddresses(
  key: ReceiveKey,
  network: NetworkType,
  chain: Pick<ReceiveWalletChain, 'listAddresses'>,
): Promise<Array<{ index: number; address: string }>> {
  const byIndex = new Map<number, string>([[0, receiveAddress(key.publicKey, 0, network)]]);
  let after = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer = await chain.listAddresses(network, after);
    for (const item of answer.addresses) {
      if (item.identity_public_key?.toLowerCase() !== key.publicKey) continue;
      // Never trust the list: use the address only when this key derives it for that index.
      if (receiveAddress(key.publicKey, item.derivation_index, network) !== item.address) continue;
      byIndex.set(item.derivation_index, item.address);
    }
    if (!answer.has_more || answer.sync_cursor <= after) break;
    after = answer.sync_cursor;
  }
  return [...byIndex.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, address]) => ({ index, address }));
}

/** Read what the wallet holds and was paid. */
export async function loadReceiveWallet(
  key: ReceiveKey,
  network: NetworkType,
  chain: ReceiveWalletChain,
): Promise<ReceiveWalletView> {
  const addresses = await receiveWalletAddresses(key, network, chain);
  const info = await chain.fetchAddressInfo(
    addresses.map((entry) => entry.address),
    network,
  );
  const coins: ReceiveWalletCoin[] = [];
  const paidAddresses: Array<{ index: number; address: string; txCount: number }> = [];
  for (const { index, address } of addresses) {
    const entry = info.get(address);
    if (!entry) continue;
    if (entry.txCount > 0) paidAddresses.push({ index, address, txCount: entry.txCount });
    for (const utxo of entry.utxos) coins.push({ ...utxo, index });
  }
  const spendableSat = coins.filter((c) => c.confirmed).reduce((sum, c) => sum + c.value, 0n);
  const pendingSat = coins.filter((c) => !c.confirmed).reduce((sum, c) => sum + c.value, 0n);
  return { network, addresses, coins, spendableSat, pendingSat, paidAddresses };
}

export interface SendQuote {
  readonly feeSat: bigint;
  readonly changeSat: bigint;
  readonly inputs: number;
}

/** What a send would cost, or `null` when the wallet cannot cover it. Signs and sends nothing. */
export function quoteReceiveWalletSend(
  view: ReceiveWalletView,
  amountSat: bigint,
  feePerByte: number,
): SendQuote | null {
  try {
    const selection = selectInputsForSend({
      candidates: view.coins,
      targetValue: amountSat,
      feePerByte,
      dustThreshold: getNetwork(view.network).minRelayFee,
    });
    return {
      feeSat: selection.fee,
      changeSat: selection.change,
      inputs: selection.selected.length,
    };
  } catch {
    return null;
  }
}

/**
 * Sign every input with the child key of the address that holds it, after re-deriving that address from the key.
 * A coin the key does not own is never signed for.
 */
export function signReceiveWalletInputs(
  transaction: Transaction,
  selected: readonly ReceiveWalletCoin[],
  key: ReceiveKey,
  network: NetworkType,
): void {
  const config = getNetwork(network);
  for (const [i, input] of transaction.inputs.entries()) {
    const coin = selected.find((c) => c.txid === input.txid && c.vout === input.vout);
    if (!coin) throw new Error(`No selected coin for input ${input.txid}:${input.vout}`);
    const child = receiveSpendingKey(key, coin.index);
    try {
      if (publicKeyToAddress(publicKeyFromPrivateKey(child), config) !== coin.address) {
        throw new Error(
          `Refusing to sign: ${coin.address} is not this wallet's address ${coin.index}`,
        );
      }
      transaction.inputs[i] = {
        ...input,
        scriptSig: signInput(transaction, i, coin.scriptPubKey, child),
      };
    } finally {
      child.fill(0);
    }
  }
}

export interface SendRequest {
  readonly key: ReceiveKey;
  readonly view: ReceiveWalletView;
  readonly to: string;
  readonly amountSat: bigint;
}

/**
 * Pay `amountSat` to `to` from this wallet and return the txid the network accepted.
 *
 * Every failure happens before anything is signed or sent where it can: an invalid address, an amount the coins
 * cannot cover. The fee rate is asked of the Explorer, never guessed.
 */
export async function sendFromReceiveWallet(
  request: SendRequest,
  chain: ReceiveWalletChain,
): Promise<{ txid: string; feeSat: bigint }> {
  const { key, view, to, amountSat } = request;
  const { network } = view;
  const config = getNetwork(network);
  if (!validateAddress(to, config)) throw new Error('That is not a valid FairCoin address');
  if (amountSat <= 0n) throw new Error('The amount must be positive');

  const feePerByte = await chain.fetchFeePerByte(network);
  const selection = selectInputsForSend({
    candidates: view.coins,
    targetValue: amountSat,
    feePerByte,
    dustThreshold: config.minRelayFee,
  });
  // Change returns to index 0, which this wallet always watches: it can never be sent to a stranger.
  const changeAddress = deriveSocialReceiveAddress(hexToBytes(key.publicKey), 0, config);
  // Selection hands back coins; the child index of each comes from THIS wallet's own view, never from the selector.
  const byOutpoint = new Map(view.coins.map((coin) => [`${coin.txid}:${coin.vout}`, coin]));
  const selected = selection.selected.map((picked) => {
    const coin = byOutpoint.get(`${picked.txid}:${picked.vout}`);
    if (!coin) throw new Error('Selected a coin this wallet does not hold');
    return coin;
  });
  const transaction = buildTransaction({
    utxos: selected.map((coin) => ({
      txid: coin.txid,
      vout: coin.vout,
      value: coin.value,
      scriptPubKey: coin.scriptPubKey,
    })),
    recipients: [{ address: to, value: amountSat }],
    changeAddress,
    feePerByte: BigInt(feePerByte),
    network: config,
  });
  const paid = selected.reduce((sum, coin) => sum + coin.value, 0n);
  const out = transaction.outputs.reduce((sum, output) => sum + output.value, 0n);
  const feeSat = paid - out;
  if (feeSat !== selection.fee)
    throw new Error('The fee the builder produced is not the one quoted');

  signReceiveWalletInputs(transaction, selected, key, network);
  const txid = await chain.broadcastTransaction(
    bytesToHex(serializeTransaction(transaction)),
    network,
  );
  return { txid, feeSat };
}
