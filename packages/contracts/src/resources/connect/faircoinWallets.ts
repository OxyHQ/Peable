import { z } from 'zod';
import { defineObject } from '../../common/objects';
import { defineRoute } from '../../route';

/**
 * FairCoin wallets of Oxy accounts (ADR 0002, amended 2027-01-02).
 *
 * A Peable wallet is an Oxy account's own identity key, generated on the person's devices. An account that signs
 * in by email has none, and Peable can never create one: a private key never leaves its holder. So a first-party
 * app may help such a person make a DEDICATED wallet key on their own device and register only its PUBLIC half
 * here, for the account it acts for. Peable then pays to addresses derived from it, exactly as from an identity
 * key, and never holds, derives or sees a private key.
 */

const oxyUserId = z.string().min(1).describe('The Oxy account.');

/** `faircoin_wallet`: where an Oxy account can be paid in FairCoin. */
export const faircoinWalletSchema = defineObject(
  'faircoin_wallet',
  'FaircoinWallet',
  z
    .object({
      object: z.literal('faircoin_wallet'),
      oxy_user_id: oxyUserId,
      status: z
        .enum(['ready', 'missing'])
        .describe(
          '`ready`: the account has a Peable wallet and can be paid. `missing`: it has none yet, and only its owner can make one.',
        ),
      source: z
        .enum(['identity', 'registered'])
        .nullable()
        .describe(
          "`identity`: the account's own Oxy identity key. `registered`: a dedicated key its owner registered. `null` while `missing`.",
        ),
    })
    .strict(),
  {
    examples: [
      { object: 'faircoin_wallet', oxy_user_id: 'usr_123', status: 'ready', source: 'identity' },
    ],
  },
);
export type FaircoinWallet = z.output<typeof faircoinWalletSchema>;

/** The acting account's own registered key. */
export const faircoinReceiveKeySchema = defineObject(
  'faircoin_receive_key',
  'FaircoinReceiveKey',
  z
    .object({
      object: z.literal('faircoin_receive_key'),
      oxy_user_id: oxyUserId,
      public_key: z
        .string()
        .describe('The registered compressed secp256k1 public key, lowercase hex.'),
    })
    .strict(),
);
export type FaircoinReceiveKey = z.output<typeof faircoinReceiveKeySchema>;

export const registerFaircoinReceiveKeyParams = z
  .object({
    public_key: z
      .string()
      .regex(/^0[23][0-9a-f]{64}$/i)
      .describe(
        'The compressed secp256k1 public key of a wallet generated on the holder’s own device.',
      ),
    proof: z
      .string()
      .regex(/^[0-9a-f]{128}$/i)
      .describe(
        'Compact ECDSA signature by that key over sha256 of `peable:receive-key:v1:<oxy_user_id>:<public_key>`: proof the registrant holds the private key, bound to this account.',
      ),
  })
  .strict();
export type RegisterFaircoinReceiveKeyParams = z.input<typeof registerFaircoinReceiveKeyParams>;

export const faircoinWalletRoutes = [
  defineRoute({
    operationId: 'retrieveFaircoinWallet',
    method: 'get',
    path: '/v1/faircoin_wallets/{oxyUserId}',
    tag: 'FairCoin wallets',
    summary: 'Whether an Oxy account can be paid in FairCoin',
    description:
      "Reads the account's Peable wallet as a payment would: its Oxy identity key, else a dedicated key its owner registered. Only its public state; no key is returned.",
    auth: 'service',
    scope: 'payments:read',
    params: { oxyUserId: 'The Oxy account.' },
    response: faircoinWalletSchema,
    sdk: 'faircoinWallets.retrieve',
  }),
  defineRoute({
    operationId: 'registerFaircoinReceiveKey',
    method: 'post',
    path: '/v1/faircoin_wallets/receive_key',
    tag: 'FairCoin wallets',
    summary: "Register the acting account's own wallet key",
    description:
      'For the Oxy account the request acts for (and no other), registers the PUBLIC key of a wallet its owner generated on their own device, proven by a signature. Write-once: the same key again answers 200, another is 409 `receive_key_exists` and names the registered one; an account with an Oxy identity key is 409 `identity_wallet_exists`.',
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    body: registerFaircoinReceiveKeyParams,
    response: faircoinReceiveKeySchema,
    status: 201,
    sdk: 'faircoinWallets.registerReceiveKey',
  }),
  defineRoute({
    operationId: 'retrieveFaircoinReceiveKey',
    method: 'get',
    path: '/v1/faircoin_wallets/receive_key',
    tag: 'FairCoin wallets',
    summary: "Read the acting account's registered wallet key",
    description: 'The public key the account the request acts for registered, or 404.',
    auth: 'service',
    scope: 'payments:read',
    response: faircoinReceiveKeySchema,
    sdk: 'faircoinWallets.retrieveReceiveKey',
  }),
] as const;
