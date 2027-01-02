/**
 * The dedicated receive wallet: derivation pinned by test vectors, and a full spend (real selection, real
 * signing, real serialization) against a stand-in chain, with no network and no money.
 */
import { describe, expect, test } from 'bun:test';
import {
  computeMultisigSigHash,
  deserializeTransaction,
  getNetwork,
  hexToBytes,
  publicKeyToAddress,
  createP2PKHScript,
  hash160,
  publicKeyFromPrivateKey,
  SIGHASH_ALL,
} from '@fairco.in/core';
import type { NetworkType } from '@fairco.in/core';
import { Point, verify } from '@noble/secp256k1';

/** The P2PKH script of an address of THIS wallet (or the recipient's), from its public key's hash. */
const scriptForKeyIndex = (index: number) => {
  const child = receiveSpendingKey(key(), index);
  return createP2PKHScript(hash160(publicKeyFromPrivateKey(child)));
};
const scriptForAddress = (address: string, _config: unknown) => {
  for (const index of [0, 1, 2, 3, 17]) {
    for (const network of ['mainnet', 'testnet'] as const) {
      if (receiveAddress(VECTOR.publicKey, index, network) === address)
        return scriptForKeyIndex(index);
    }
  }
  // The recipient: another wallet's child 1.
  return createP2PKHScript(hash160(publicKeyFromPrivateKey(receiveSpendingKey(STRANGER, 1))));
};
import {
  normalizeRecoveryPhrase,
  RECEIVE_KEY_DERIVATION_PATH,
  receiveAddress,
  receiveKeyFromPhrase,
  receiveSpendingKey,
} from './derive';
import {
  loadReceiveWallet,
  quoteReceiveWalletSend,
  receiveWalletAddresses,
  sendFromReceiveWallet,
  type ReceiveAddressPage,
  type ReceiveWalletChain,
} from './spend';

const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

/**
 * Test vectors. They are pinned so that a change of derivation (and with it every wallet ever registered) is a
 * visible break. Mention's own suite pins the SAME public key from the same phrase: the two must never differ.
 */
const VECTOR = {
  publicKey: '03a11e45a8f08087d3fce4fe01935447abcf8c8f7555765d9bd133f099a7cb8151',
  mainnet: {
    0: 'FTAYJKLu7eeJ4nrbzjWwiNf2BX8qqufNuP',
    1: 'FMzRzJGRXT5oy9Z93pXtBL4SXPB2feuxNP',
    2: 'FBaGKuTpFv4A6DpQatDsu1NMVSt45wxatR',
    17: 'FNANtZcZS6C9yLdBvE8CKozAvF81WbeHkm',
  },
  testnet: {
    0: 'TXJdqaHYR4Yabo3CjKWWG8pd4es96PPGDS',
    1: 'TS8XXZD4prz6W9jjnQXSj6E3QWuKuQWRDC',
    2: 'TFiMsAQTZKxSdE11KUDSSmXxNacMKAxkjf',
    17: 'TSJURpZCjW6SWLonep7ksa9moNrJnUw9ZQ',
  },
} as const;

/** A DER ECDSA signature as 64 compact bytes (r || s), so the verifier under test can read it. */
function derToCompact(der: Uint8Array): Uint8Array {
  const out = new Uint8Array(64);
  let at = 2;
  for (const offset of [0, 32]) {
    if (der[at] !== 0x02) throw new Error('not DER');
    const length = der[at + 1] as number;
    const value = der.slice(at + 2, at + 2 + length);
    const trimmed = value.length > 32 ? value.slice(value.length - 32) : value;
    out.set(trimmed, offset + 32 - trimmed.length);
    at += 2 + length;
  }
  return out;
}

const STRANGER = (() => {
  const k = receiveKeyFromPhrase(
    'legal winner thank year wave sausage worth useful legal winner thank yellow',
  );
  if (!k) throw new Error('no key');
  return k;
})();

const key = () => {
  const k = receiveKeyFromPhrase(PHRASE);
  if (!k) throw new Error('no key');
  return k;
};

describe('derivation', () => {
  test('the branch and the key a phrase makes are fixed', () => {
    expect(RECEIVE_KEY_DERIVATION_PATH).toBe("m/9001'/0'/0'");
    expect(key().publicKey).toBe(VECTOR.publicKey);
    expect(receiveKeyFromPhrase(`  ${PHRASE.toUpperCase()}\n`)?.publicKey).toBe(VECTOR.publicKey);
    expect(normalizeRecoveryPhrase(' A  B\nc ')).toBe('a b c');
  });

  test('the addresses Peable pays are the ones the key derives, on both networks', () => {
    for (const network of ['mainnet', 'testnet'] as const) {
      for (const [index, address] of Object.entries(VECTOR[network])) {
        expect(receiveAddress(VECTOR.publicKey, Number(index), network)).toBe(address);
      }
    }
  });

  test('a phrase that is not valid makes no key', () => {
    expect(receiveKeyFromPhrase('not a real recovery phrase')).toBeNull();
    expect(receiveKeyFromPhrase('')).toBeNull();
  });
});

// ---- a stand-in chain -------------------------------------------------------------------------------------------

function utxo(address: string, network: NetworkType, value: bigint, n: number, confirmed = true) {
  return {
    txid: n.toString(16).padStart(64, '0'),
    vout: 0,
    address,
    value,
    scriptPubKey: scriptForAddress(address, network),
    blockHeight: confirmed ? 100 : 0,
    confirmed,
  };
}

function chain(
  network: NetworkType,
  held: Record<number, Array<{ value: bigint; confirmed?: boolean }>>,
  foreign: ReceiveAddressPage['addresses'] = [],
) {
  const broadcast: string[] = [];
  let n = 1;
  const nextCoin = () => {
    n += 1;
    return n;
  };
  const infoByAddress = new Map<string, { txCount: number; utxos: ReturnType<typeof utxo>[] }>();
  const listed: ReceiveAddressPage['addresses'][number][] = [...foreign];
  for (const [index, coins] of Object.entries(held)) {
    const address = receiveAddress(VECTOR.publicKey, Number(index), network);
    infoByAddress.set(address, {
      txCount: coins.length,
      utxos: coins.map((c) => utxo(address, network, c.value, nextCoin(), c.confirmed ?? true)),
    });
    if (Number(index) > 0) {
      listed.push({
        address,
        derivation_index: Number(index),
        identity_public_key: VECTOR.publicKey,
      });
    }
  }
  const api: ReceiveWalletChain = {
    listAddresses: async () => ({ addresses: listed, has_more: false, sync_cursor: 0 }),
    fetchAddressInfo: async (addresses) =>
      new Map(addresses.map((a) => [a, infoByAddress.get(a) ?? { txCount: 0, utxos: [] }])),
    fetchFeePerByte: async () => 10,
    broadcastTransaction: async (hex) => {
      broadcast.push(hex);
      return 'ab'.repeat(32);
    },
  };
  return { api, broadcast };
}

describe('seeing what was received', () => {
  test('lists the default address and the ones the gateway handed out under THIS key, verified locally', async () => {
    const forged = receiveAddress(VECTOR.publicKey, 3, 'mainnet');
    const { api } = chain('mainnet', { 1: [{ value: 5n }] }, [
      // Another key's address, a made-up one, and one that lies about its index: none is this wallet's.
      { address: 'F' + 'x'.repeat(33), derivation_index: 9, identity_public_key: VECTOR.publicKey },
      { address: forged, derivation_index: 4, identity_public_key: VECTOR.publicKey },
      { address: forged, derivation_index: 3, identity_public_key: `02${'aa'.repeat(32)}` },
    ]);
    const addresses = await receiveWalletAddresses(key(), 'mainnet', api);
    expect(addresses).toEqual([
      { index: 0, address: VECTOR.mainnet[0] },
      { index: 1, address: VECTOR.mainnet[1] },
    ]);
  });

  test('shows spendable and pending coins and which addresses were paid, after the account later got an identity key', async () => {
    const { api } = chain('mainnet', {
      0: [{ value: 100_000_000n }],
      1: [{ value: 250_000_000n }, { value: 50_000_000n, confirmed: false }],
    });
    const view = await loadReceiveWallet(key(), 'mainnet', api);
    expect(view.spendableSat).toBe(350_000_000n);
    expect(view.pendingSat).toBe(50_000_000n);
    expect(view.paidAddresses.map((p) => p.index)).toEqual([0, 1]);
    expect(view.coins.map((c) => c.index).sort()).toEqual([0, 1, 1]);
  });
});

describe('spending, signed only on the device', () => {
  const RECIPIENT = receiveAddress(STRANGER.publicKey, 1, 'testnet');

  test('builds, signs every input with its own child key, keeps change in the wallet and broadcasts once', async () => {
    const { api, broadcast } = chain('testnet', {
      1: [{ value: 200_000_000n }],
      2: [{ value: 300_000_000n }],
    });
    const view = await loadReceiveWallet(key(), 'testnet', api);
    const { txid, feeSat } = await sendFromReceiveWallet(
      { key: key(), view, to: RECIPIENT, amountSat: 450_000_000n },
      api,
    );
    expect(txid).toBe('ab'.repeat(32));
    expect(broadcast).toHaveLength(1);

    const tx = deserializeTransaction(hexToBytes(broadcast[0] as string));
    expect(tx.inputs).toHaveLength(2);
    const config = getNetwork('testnet');
    // Pays the recipient exactly, returns the rest (less the fee) to the wallet's own default address.
    expect(tx.outputs[0]?.value).toBe(450_000_000n);
    expect(tx.outputs[0]?.scriptPubKey).toEqual(scriptForAddress(RECIPIENT, config));
    void config;
    expect(tx.outputs[1]?.scriptPubKey).toEqual(scriptForAddress(VECTOR.testnet[0], config));
    expect(tx.outputs[1]?.value).toBe(500_000_000n - 450_000_000n - feeSat);

    // Each input carries a valid signature by the child key of the address it spends.
    for (const [i, input] of tx.inputs.entries()) {
      const coin = view.coins.find((c) => c.txid === input.txid && c.vout === input.vout);
      if (!coin) throw new Error('unknown input');
      const script = input.scriptSig;
      const sigLength = script[0] as number;
      // scriptSig = <len><DER + sighash-type byte><len><pubkey>
      const der = script.slice(1, sigLength);
      const pub = script.slice(sigLength + 2);
      expect(publicKeyToAddress(pub, config)).toBe(coin.address);
      // The digest is taken over the transaction with every input's script emptied, the signed one's replaced by
      // the script it spends (what the network checks).
      const blanked = {
        ...tx,
        inputs: tx.inputs.map((x) => ({ ...x, scriptSig: new Uint8Array(0) })),
      };
      const sighash = computeMultisigSigHash(blanked, i, coin.scriptPubKey, SIGHASH_ALL);
      expect(script[sigLength]).toBe(SIGHASH_ALL);
      expect(verify(derToCompact(der), sighash, pub, { lowS: false })).toBe(true);
      expect(Point.fromHex(Buffer.from(pub).toString('hex')).toHex(true)).toBe(
        Buffer.from(pub).toString('hex'),
      );
    }
  });

  test('refuses what it cannot cover, an invalid address and a zero amount, before anything is signed or sent', async () => {
    const { api, broadcast } = chain('testnet', { 1: [{ value: 200_000_000n }] });
    const view = await loadReceiveWallet(key(), 'testnet', api);
    await expect(
      sendFromReceiveWallet({ key: key(), view, to: RECIPIENT, amountSat: 900_000_000n }, api),
    ).rejects.toThrow();
    await expect(
      sendFromReceiveWallet({ key: key(), view, to: 'not-an-address', amountSat: 1n }, api),
    ).rejects.toThrow('valid FairCoin address');
    await expect(
      sendFromReceiveWallet({ key: key(), view, to: RECIPIENT, amountSat: 0n }, api),
    ).rejects.toThrow();
    expect(broadcast).toHaveLength(0);
  });

  test('never signs for a coin the phrase does not own, even one the list claims', async () => {
    const { api, broadcast } = chain('testnet', { 1: [{ value: 200_000_000n }] });
    const view = await loadReceiveWallet(key(), 'testnet', api);
    const stranger = STRANGER;
    // A different phrase has different child keys: every address it would sign for is refused.
    await expect(
      sendFromReceiveWallet({ key: stranger, view, to: RECIPIENT, amountSat: 100_000_000n }, api),
    ).rejects.toThrow('Refusing to sign');
    expect(broadcast).toHaveLength(0);
  });

  test('quotes a send without signing, and says null when the coins cannot cover it', async () => {
    const { api } = chain('testnet', { 1: [{ value: 200_000_000n }] });
    const view = await loadReceiveWallet(key(), 'testnet', api);
    const quote = quoteReceiveWalletSend(view, 100_000_000n, 10);
    expect(quote?.inputs).toBe(1);
    expect(quote?.feeSat).toBeGreaterThan(0n);
    expect(quoteReceiveWalletSend(view, 900_000_000n, 10)).toBeNull();
  });
});

describe('typed amounts', () => {
  test('are built from digits, exactly, and refuse anything else', async () => {
    const { parseFairBaseUnits } = await import('./amount');
    expect(parseFairBaseUnits('2.5')).toBe(250_000_000n);
    expect(parseFairBaseUnits('0,25')).toBe(25_000_000n);
    expect(parseFairBaseUnits('0.1')).toBe(10_000_000n);
    expect(parseFairBaseUnits('12')).toBe(1_200_000_000n);
    for (const bad of ['', '-1', '1e3', '1.123456789', 'abc', '1.2.3']) {
      expect(parseFairBaseUnits(bad)).toBeNull();
    }
  });
});
