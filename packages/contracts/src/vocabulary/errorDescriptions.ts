/**
 * What each error type and code means — the API reference's errors page
 * (`scripts/api-docs/errors.ts`). Apart from `errors.ts` so a browser entry
 * that only tests a code never bundles them.
 */
import type { ErrorCode, ErrorType } from './errors';

/** What each `error.type` means, and the HTTP status it comes with. */
export const ERROR_TYPE_DESCRIPTIONS: Readonly<Record<ErrorType, string>> = {
  api_error:
    'Something went wrong on Peable or its provider (5xx, or 502 for a retryable provider fault). Safe to retry with the same `Idempotency-Key`.',
  authentication_error: 'The credential is missing, expired or invalid (401).',
  card_error:
    'The payment method was declined (402). `decline_code` carries the issuer reason when there is one.',
  idempotency_error:
    'The `Idempotency-Key` was reused with a different request (400), or the first request with it is still running (409).',
  invalid_request_error:
    'The request is malformed, names something that does not exist, or conflicts with the state of an object (400, 404, 409).',
  permission_error: 'The credential is valid but may not do this (403).',
  rate_limit_error: 'Too many requests (429). Back off and retry.',
};

/**
 * What every `error.code` means. A `Record` over {@link ErrorCode}: a code in
 * `ERROR_CODES` without its description, or a description of no code, does not
 * compile.
 */
export const ERROR_CODE_DESCRIPTIONS: Readonly<Record<ErrorCode, string>> = {
  account_invalid: 'The `Peable-Account` header names no connected account of this platform.',
  account_missing: 'The merchant has no account object yet.',
  amount_not_representable: 'The amount does not fit the currency or the rail.',
  domain_taken: 'The domain is already registered by another merchant.',
  file_too_large: 'The uploaded file is larger than its purpose allows.',
  file_unavailable: 'The file exists but its contents cannot be served right now.',
  idempotency_error:
    'The `Idempotency-Key` was used with a different request, or its first request is still running.',
  idempotency_key_invalid: 'The `Idempotency-Key` header is not a valid key.',
  insufficient_scope:
    'The credential is valid but was not granted the Oxy scope this route requires (`payments:read`, `payments:write`, …); `message` names it.',
  keyless_recipient: 'The recipient has no receive key, so no address can be derived for them.',
  link_not_found: 'The link does not exist or is no longer active.',
  live_payments_gated: 'Live payments are not enabled for this application yet.',
  parameter_invalid: 'A parameter is invalid; `param` names it.',
  parameter_missing: 'A required parameter is missing; `param` names it.',
  parameter_unknown:
    'The request carries a parameter this route does not accept; `param` names it.',
  payment_intent_unexpected_state:
    'The PaymentIntent is in a status that does not allow this operation.',
  payment_method_locked:
    'The payment method cannot be turned off or removed: FairCoin is always offered to every payer; `param` names the field.',
  payout_not_allowed: 'Payouts cannot be created for this account.',
  rate_limited: 'Too many requests; back off and retry.',
  refund_not_cancelable: 'The refund has already left a cancelable state.',
  resource_conflict: 'The object changed under this request; read it again and retry.',
  resource_missing: 'The object does not exist, or this credential cannot read it.',
  setup_intent_unexpected_state:
    'The SetupIntent is in a status that does not allow this operation.',
  tax_not_enabled: 'Peable Tax is not enabled for this merchant.',
  test_mode_only: 'This operation exists in test mode only.',
  too_many_streams: 'Too many live streams are open for this merchant.',
  url_invalid: 'The URL is not an allowed https URL.',
  webhook_endpoint_disabled: 'The webhook endpoint is disabled.',
  webhook_endpoint_limit_reached:
    'The merchant already has the maximum number of webhook endpoints.',
  account_not_ready:
    'The connected account cannot take this payment yet: its onboarding or a capability is incomplete.',
  approval_incomplete:
    'The tax settings cannot be approved yet: a legal name and head office are required, or they changed during the approval.',
  approval_requires_provider:
    'Registered sales need a tax provider, and this application has none: the approval would leave covered sales unpriceable.',
  checkout_session_expired: 'The Checkout Session has expired.',
  checkout_session_not_open: 'The Checkout Session is no longer open (complete or expired).',
  customer_location_conflicting:
    "The customer's location evidence disagrees, so the sale cannot be placed in one jurisdiction.",
  customer_location_expired: "The customer's location evidence is too old to price a sale with.",
  customer_location_insufficient:
    "There is not enough evidence of the customer's location to decide whether the sale is taxed.",
  customer_location_invalid: "The tax provider could not use the customer's location.",
  dispute_already_submitted:
    'Evidence for this dispute has already been submitted; it is one shot.',
  dispute_not_answerable: 'The dispute is in a status that no longer accepts evidence.',
  in_progress: 'The same operation is still running; retry with the same key.',
  invalid_registration: 'The tax registration is not valid.',
  invalid_registration_declaration: 'The tax registration declaration is not valid.',
  invalid_tax_code: 'The tax code does not exist.',
  invalid_tax_document: 'The tax document is not valid for its declared purpose.',
  invalid_tax_request: 'The tax request is not valid.',
  lookup_key_taken: 'Another price already uses this `lookup_key`.',
  mode_unavailable: 'This Checkout mode is not available to this merchant.',
  not_found: 'The object does not exist, or this credential cannot read it.',
  payment_link_inactive: 'The Payment Link is deactivated.',
  price_is_default: "The price is its product's `default_price` and cannot be archived.",
  product_has_prices: 'The product still has prices; archive it instead.',
  product_in_use: 'The product is referenced by a subscription or a link.',
  promotion_code_invalid: 'The promotion code does not exist, is inactive or does not apply.',
  promotion_code_taken: 'Another active promotion code already uses this `code`.',
  rail_unavailable: 'The payment rail this request needs is not available.',
  registration_immutable:
    'An approved or ended tax registration cannot be deleted or changed this way; end it instead.',
  resource_already_exists: 'An object with this identity already exists.',
  review_item_not_open: 'The review item is already resolved or dismissed.',
  rule_set_version_unavailable: 'The tax rule set version is not available.',
  subscription_line_invalid: 'A subscription line item is not valid for Checkout.',
  tax_behavior_locked: "The price's `tax_behavior` cannot change once set.",
  // App scopes (ADR 0027 D2): a first-party app works inside its own scope on the Oxy merchant.
  app_scope_forbidden:
    "A first-party app works only inside its own app scope on the Oxy merchant: its products, prices, credit types and checkouts, read-only customers, and its subscriptions, invoices and entitlements. Everything else on the merchant (connected accounts, payouts, tax and billing settings, webhook endpoints, the catalog review) is Orbit's.",
  // Catalog review (ADR 0027 D11): a second person approves price changes.
  catalog_review_required:
    'The merchant requires a second person to approve this catalog change in Orbit; an API credential cannot make it.',
  catalog_change_stale:
    'The catalog moved since this change was proposed, or it timed out; it expired.',
  catalog_change_self_approval: 'A catalog change is approved by someone other than its proposer.',
  tax_calculation_unavailable: 'Tax could not be calculated; a covered sale fails closed.',
  tax_provider_registration_mismatch:
    "The provider's registrations disagree with the ones Peable has approved.",
  tax_settings_not_active: 'Tax settings are not active for this merchant.',
  tax_registration_required:
    "The merchant does not sell to consumers in the buyer's location until it is registered for tax there (its `unregistered_consumer_sales.refuse_in`); `param` names the field that placed the buyer. Nothing was charged.",
  rail_mismatch: 'The operation does not apply to the rail this payment uses.',
  checkout_session_changed:
    'The Checkout Session changed while this request ran (a price, a discount, its tax); read it again and retry.',
  checkout_session_locked: 'The Checkout Session is being confirmed and cannot change.',
  tax_calculation_failed: 'The tax for this Checkout Session could not be calculated.',
  payment_cancellation_failed:
    'The payment could not be cancelled at the provider; the Checkout Session stays as it was.',
  invoice_not_editable: 'The invoice is finalized and can no longer be edited.',
  invoice_finalization_conflict:
    'The invoice finalization inputs changed; retrieve and review the current revision before finalizing.',
  invoice_unexpected_state: 'The invoice is in a status that does not allow this operation.',
  invoice_no_customer_line_items: 'The invoice has no line items to finalize.',
  quote_not_editable: 'Only a draft quote can be edited.',
  quote_unexpected_state: "The quote's status does not allow this.",
  quote_expired: 'The quote expired.',
  review_not_open: 'Review closed.',
  rule_limit_reached: 'Too many risk rules.',
  invoice_payment_intent_requires_action:
    "The invoice's payment needs the customer to act (a card challenge).",
  subscription_unexpected_state:
    'The subscription is in a status that does not allow this operation.',
  report_schedule_unexpected_state: 'A canceled report schedule never changes.',
  identity_unavailable: 'Identity verification is off in this mode.',
  verification_session_unexpected_state: "The session's status does not allow this.",
  terminal_unavailable: 'Terminal is off in this mode.',
  terminal_reader_busy: 'The reader is busy.',
  terminal_reader_offline: 'The reader is offline.',
  terminal_location_in_use: 'Readers are still at this location.',
  customer_currency_mismatch: "The currency differs from the customer's billing currency.",
  customer_test_clock_mismatch: 'The objects live on different test clocks.',
  coupon_invalid: 'The coupon does not exist or is no longer valid.',
  coupon_currency_mismatch: "The coupon's currency differs from the purchase's.",
  coupon_not_applicable: 'The coupon does not apply to these products.',
  promotion_code_inactive: 'The promotion code is inactive.',
  promotion_code_customer_mismatch: 'The promotion code is restricted to another customer.',
  promotion_code_expired: 'The promotion code has expired.',
  promotion_code_max_redemptions:
    'The promotion code has been redeemed its maximum number of times.',
  promotion_code_minimum_amount: 'The purchase is below the promotion code minimum amount.',
  payment_method_missing: 'No payment method is available to charge.',
  faircoin_cannot_debit:
    'A FairCoin invoice cannot be charged automatically: the payer signs every payment.',
  faircoin_price_unavailable:
    'No fresh FairCoin price exists right now, so this order cannot be quoted in FAIR. The other payment methods still work; try FairCoin again shortly.',
  faircoin_wallet_missing:
    "The Peable wallet that receives this payment (the merchant owner's, or the seller's) isn't set up yet, so it cannot be paid in FairCoin. The other payment methods still work.",
  faircoin_network_closed:
    'FairCoin payments on this network are not open on this deployment yet. The other payment methods still work.',
  faircoin_capacity_reached:
    'Too many FairCoin addresses of this recipient were handed out in the last day without being paid, so no new one is handed out right now. Nothing was reserved. The other payment methods still work; try FairCoin again later.',
  faircoin_amount_too_small:
    "One seller's share of this order is below the smallest amount the FairCoin network relays, so it cannot be paid in FairCoin. The other payment methods still work.",
  receive_key_invalid: 'The wallet key is not a compressed secp256k1 public key in hex.',
  receive_key_proof_invalid:
    'The proof is not a signature by this key over the proof message for the account the request acts for, so the key is not bound to it.',
  identity_wallet_exists:
    'This Oxy account already has an identity key, which is its Peable wallet; a second wallet key is not registered.',
  receive_key_exists:
    'This account already registered a different wallet key, which is never replaced. Read it with GET /v1/faircoin_wallets/receive_key.',
  receive_key_in_use: 'This key is already the wallet of another account.',
  credit_note_exceeds_invoice:
    "The credit note's amount exceeds what the invoice can still credit.",
  test_clock_unexpected_state: 'The test clock is advancing; wait until it is ready.',
  meter_event_customer_missing: 'The meter event names no customer of this merchant.',
  feature_lookup_key_taken: 'Another feature already uses this `lookup_key`.',
  credit_type_lookup_key_taken: 'Another credit type already uses this `lookup_key`.',
  credit_grant_unexpected_state:
    'The credit grant is voided or has lapsed, so this change does not apply to it.',
  insufficient_credits:
    "The customer's available credits of this type are fewer than the reservation asks for. Nothing was held.",
  credit_reservation_unexpected_state:
    'The credit reservation is no longer held (settled, released or expired), so this action does not apply to it.',
  credit_reservation_key_reused:
    'This `idempotency_key` already names a reservation for another customer, credit type or amount.',
  portal_feature_disabled: 'The customer portal configuration does not allow this action.',
  portal_session_expired: 'The customer portal session has expired.',
  card_declined: 'The card was declined.',
  promotion_code_first_time_only: "The promotion code is for a customer's first purchase only.",
  network_mismatch: 'The FairCoin network differs from the one this object uses.',
  // Connect onboarding (ADR 0012 D3): the seller-facing refusals.
  link_expired:
    'The onboarding link has expired or was already used; `refresh_url` is where the seller gets a fresh one.',
  wrong_seller:
    'The onboarding link names a different Oxy account; sign in as the seller it was minted for.',
  already_registered: 'The seller already confirmed FairCoin payments into their Peable wallet.',
  no_faircoin_half: 'The connected account has no FairCoin half to register a key for.',
  // The dashboard routes (`/v1/dashboard/*`, Orbit): the signed-in person, not a credential.
  merchant_missing:
    'The application has no merchant in this environment yet; register one (Orbit shows "Set up payments").',
  application_membership_required:
    'The signed-in Oxy account is not a member of the account that owns this application.',
  account_membership_required:
    "The signed-in Oxy account is not a member of the Oxy account the path names (a contribution route's organization).",
  permission_required:
    'The member lacks the Oxy permission this action needs; `param` names it (`app:update`, `webhooks:update`, `billing:read`, `billing:manage`). An owner grants it in Oxy Console.',
  membership_unavailable:
    'Oxy could not be asked what the signed-in person may do on this application or account; retry.',
  session_invalid: 'Oxy no longer accepts the signed-in session; sign in again.',
  withdrawal_window_closed:
    'The 14-day right of withdrawal has lapsed: it runs from the first paid invoice of a subscription, or from the payment of a one-time purchase (ADR 0027 D9).',
  withdrawal_waived:
    'The payer asked for immediate performance and acknowledged losing the right of withdrawal, so a delivered one-time purchase cannot be withdrawn from (ADR 0027 D9).',
  withdrawal_refund_unavailable:
    'The payment cannot be refunded through Peable: it was made in FairCoin, which the merchant refunds from its own wallet, or outside Peable. Cancel the subscription and issue a credit note instead.',
};
