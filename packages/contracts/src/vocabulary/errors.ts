// The error vocabulary (ADR 0014 D1). Zod-free: the documentation site renders
// its errors page from these codes and `errorDescriptions.ts`, and the backend's `sendError` takes an
// `ErrorCode`, so a code the gateway can answer with and the page does not list
// is a compile error rather than a dead `doc_url`.

/** `error.type`: the broad class a caller branches on first. */
export const ERROR_TYPES = [
  'api_error',
  'authentication_error',
  'card_error',
  'idempotency_error',
  'invalid_request_error',
  'permission_error',
  'rate_limit_error',
] as const;
export type ErrorType = (typeof ERROR_TYPES)[number];

/**
 * Where every code is documented: the error-code page of Peable's docs on the
 * Oxy developer site, generated from this file (`bun run generate:api-docs`,
 * `packages/sdk/docs/errors.mdx`). The trailing slash is the page's canonical
 * form; each code is its own fragment.
 */
export const ERROR_DOCS_BASE_URL = 'https://oxy.so/developers/docs/peable/errors/';

/** The `doc_url` of a code. */
export function errorDocUrl(code: string): string {
  return `${ERROR_DOCS_BASE_URL}#${code}`;
}

/**
 * Every `error.code` the gateway answers with, sorted. Their meanings live in
 * `errorDescriptions.ts` (`ERROR_CODE_DESCRIPTIONS`, a `Record<ErrorCode, …>`,
 * so a code cannot be added without its description): kept apart so the
 * browser entries that only TEST a code (`@peable.to/sdk/checkout`,
 * `/checkout/ui`) never bundle every description (`scripts/browser-entries.test.ts`).
 */
export const ERROR_CODES = [
  'account_invalid',
  'account_membership_required',
  'account_missing',
  'account_not_ready',
  'already_registered',
  'amount_not_representable',
  'app_scope_forbidden',
  'application_membership_required',
  'approval_incomplete',
  'approval_requires_provider',
  'card_declined',
  'catalog_change_self_approval',
  'catalog_change_stale',
  'catalog_review_required',
  'checkout_session_changed',
  'checkout_session_expired',
  'checkout_session_locked',
  'checkout_session_not_open',
  'coupon_currency_mismatch',
  'coupon_invalid',
  'coupon_not_applicable',
  'credit_grant_unexpected_state',
  'credit_note_exceeds_invoice',
  'credit_reservation_key_reused',
  'credit_reservation_unexpected_state',
  'credit_type_lookup_key_taken',
  'customer_currency_mismatch',
  'customer_location_conflicting',
  'customer_location_expired',
  'customer_location_insufficient',
  'customer_location_invalid',
  'customer_test_clock_mismatch',
  'dispute_already_submitted',
  'dispute_not_answerable',
  'domain_taken',
  'faircoin_amount_too_small',
  'faircoin_cannot_debit',
  'faircoin_capacity_reached',
  'faircoin_network_closed',
  'faircoin_price_unavailable',
  'faircoin_wallet_missing',
  'feature_lookup_key_taken',
  'file_too_large',
  'file_unavailable',
  'idempotency_error',
  'idempotency_key_invalid',
  'identity_unavailable',
  'identity_wallet_exists',
  'in_progress',
  'insufficient_credits',
  'insufficient_scope',
  'invalid_registration',
  'invalid_registration_declaration',
  'invalid_tax_code',
  'invalid_tax_document',
  'invalid_tax_request',
  'invoice_finalization_conflict',
  'invoice_no_customer_line_items',
  'invoice_not_editable',
  'invoice_payment_intent_requires_action',
  'invoice_unexpected_state',
  'keyless_recipient',
  'link_expired',
  'link_not_found',
  'live_payments_gated',
  'lookup_key_taken',
  'membership_unavailable',
  'merchant_missing',
  'meter_event_customer_missing',
  'mode_unavailable',
  'network_mismatch',
  'no_faircoin_half',
  'not_found',
  'parameter_invalid',
  'parameter_missing',
  'parameter_unknown',
  'payment_cancellation_failed',
  'payment_intent_unexpected_state',
  'payment_link_inactive',
  'payment_method_locked',
  'payment_method_missing',
  'payout_not_allowed',
  'permission_required',
  'portal_feature_disabled',
  'portal_session_expired',
  'price_is_default',
  'product_has_prices',
  'product_in_use',
  'promotion_code_customer_mismatch',
  'promotion_code_expired',
  'promotion_code_first_time_only',
  'promotion_code_inactive',
  'promotion_code_invalid',
  'promotion_code_max_redemptions',
  'promotion_code_minimum_amount',
  'promotion_code_taken',
  'quote_expired',
  'quote_not_editable',
  'quote_unexpected_state',
  'rail_mismatch',
  'rail_unavailable',
  'rate_limited',
  'receive_key_exists',
  'receive_key_in_use',
  'receive_key_invalid',
  'receive_key_proof_invalid',
  'refund_not_cancelable',
  'registration_immutable',
  'report_schedule_unexpected_state',
  'resource_already_exists',
  'resource_conflict',
  'resource_missing',
  'review_item_not_open',
  'review_not_open',
  'rule_limit_reached',
  'rule_set_version_unavailable',
  'session_invalid',
  'setup_intent_unexpected_state',
  'subscription_line_invalid',
  'subscription_unexpected_state',
  'tax_behavior_locked',
  'tax_calculation_failed',
  'tax_calculation_unavailable',
  'tax_not_enabled',
  'tax_provider_registration_mismatch',
  'tax_registration_required',
  'tax_settings_not_active',
  'terminal_location_in_use',
  'terminal_reader_busy',
  'terminal_reader_offline',
  'terminal_unavailable',
  'test_clock_unexpected_state',
  'test_mode_only',
  'too_many_streams',
  'url_invalid',
  'verification_session_unexpected_state',
  'webhook_endpoint_disabled',
  'webhook_endpoint_limit_reached',
  'withdrawal_refund_unavailable',
  'withdrawal_waived',
  'withdrawal_window_closed',
  'wrong_seller',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

const ERROR_CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);

/** Whether a string is a documented error code. */
export function isErrorCode(value: string): value is ErrorCode {
  return ERROR_CODE_SET.has(value);
}
