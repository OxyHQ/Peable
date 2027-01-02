<!-- Moved verbatim from AGENTS.md; the rules below are unchanged and binding. -->

# Non-custody is enforced in code, not by policy

**FairCoin is received into a Peable wallet, never into a key someone pasted
(ADR 0021 D5).** A merchant's FairCoin goes to the Peable wallet of the Oxy
account that OWNS its application — a person or an organization
(`merchants.owner_account_id`, mirrored from the verified credential's
`ownerAccountId` and the dashboard's application read by
`syncMerchantAuthority`) — and an on-behalf payment to the wallet of the
seller's own account (`connected_accounts.faircoin_oxy_user_id`).
`services/faircoin/recipient.ts` is the ONE place that decides who receives,
on which network (the merchant's environment's) and how the address is
reserved (`planFaircoinAddress`, then `addressPool.ts`'s
`reservePlannedAddresses` in the payment's transaction: the account's DID
`#key-1` PUBLIC key, `deriveSocialReceiveAddress`, a fresh index of the
one-statement cursor).
The payment stores the account it pays (`faircoin_recipient_account_id`).
No column holds a private or extended key — only the PUBLIC identity key
each address derives from — and there is no xpub registration: the private key
lives on the holder's devices only. Mainnet identity addresses are ADR 0002's deployment gate
(`config.socialPayNetwork`, a constant, `mainnet`).

**A marketplace seller still CONFIRMS, in their own Oxy session.** `POST
/v1/connect/onboarding/:token/faircoin` (Oxy USER auth, the user the account
names) is the one writer of `faircoin_registered_at` (`confirmFaircoinHalf`)
and takes no body; it is refused 409 `faircoin_wallet_missing` while that
account has no identity key. Never add a service-authed path that confirms a
marketplace seller or names another receiving account: who receives the money
is the seller's consent, and a platform-supplied recipient is indistinguishable
from the platform's own.

**The one exception is a first-party app's own people (owner's decision,
2027-01-02, Mention tips).** A seller opened by an app scope on the Oxy merchant
(`connected_accounts.app`, set from the verified scope, ADR 0027 D2a) is
`active` without a confirmation (`faircoin_registered_at` stays null;
`faircoin_status_of` is the one reader). It stays safe for the same reason the
rule exists: the app can name only an Oxy ACCOUNT, never a key or an address;
the address derives from that account's own PUBLIC identity key, so the coins
can only ever reach that same person's wallet, and no app can name a key that
is not theirs. The app's own preference for the person (Mention's "Accept tips")
decides whether it takes a payment for them at all. Peable can never create the
wallet (the private key lives on the person's devices), so a session for a
seller whose account has published no identity key is refused 409
`faircoin_wallet_missing` (`assertRecipientWallet`); it is never given an order
nobody can pay, and nobody's FAIR is ever held until a wallet exists. Every
other seller, and the merchant's own credential, confirm as before.

**A recipient without a wallet is never refused an order and never silently
card-only.** FairCoin stays offered with `unavailable_reason:
'faircoin_wallet_missing'` (or `faircoin_network_closed`), confirming FairCoin
is a 409 with that code, and Orbit shows the owners a setup task (open Peable
as the owning account, or acting as the organization, and create its wallet).

**An account with no identity key may register a dedicated receive key (2027-01-02).** Peable can
never create a wallet, but the holder's own first-party app may generate one on the holder's device
and register its PUBLIC key for the Oxy account the request acts for (`services/accounts/receiveKey.ts`,
ADR 0002 amended): proven by a signature, write-once, unique, refused while the account has an
identity key, and resolved by `resolveIdentityPublicKey` only after the DID. Never accept, derive,
store or log a private key, seed or phrase for it, never replace a registered key, and never register
one for an account the request does not act for.
