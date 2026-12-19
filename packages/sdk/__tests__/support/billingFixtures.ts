// Wire fixtures of the native billing engine (ADR 0018), shared by the
// resource tests and the webhook event-family parity test.
import type {
  ActiveEntitlementSummary,
  BillingMeter,
  BillingPortalConfiguration,
  BillingPortalSession,
  CreditGrant,
  CreditNote,
  CreditReservation,
  Invoice,
  InvoiceItem,
  Price,
  Quote,
  Subscription,
  TestClock,
  WebhookEventPayload,
} from '@peable.to/shared-types';

const CREATED = 1789776000;

export const BILLING_PRICE: Price = {
  id: 'price_billing',
  object: 'price',
  livemode: false,
  active: true,
  product: 'prod_billing',
  currency: 'EUR',
  unit_amount: '1000',
  billing_scheme: 'per_unit',
  tiers: null,
  tiers_mode: null,
  transform_quantity: null,
  type: 'recurring',
  recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed', meter: null },
  tax_behavior: 'exclusive',
  lookup_key: null,
  credit_grant: null,
  nickname: null,
  metadata: {},
  created: CREATED,
};

export const SUBSCRIPTION: Subscription = {
  id: 'sub_1',
  object: 'subscription',
  livemode: false,
  customer: 'cus_1',
  status: 'active',
  currency: 'EUR',
  items: {
    object: 'list',
    data: [
      {
        id: 'si_1',
        object: 'subscription_item',
        livemode: false,
        subscription: 'sub_1',
        price: BILLING_PRICE,
        quantity: 1,
        metadata: {},
        created: CREATED,
      },
    ],
    has_more: false,
    url: '/v1/subscription_items?subscription=sub_1',
  },
  collection_method: 'charge_automatically',
  days_until_due: null,
  default_payment_method: null,
  description: null,
  billing_cycle_anchor: CREATED,
  current_period_start: CREATED,
  current_period_end: CREATED + 2_592_000,
  start_date: CREATED,
  trial_start: null,
  trial_end: null,
  trial_settings: { end_behavior: { missing_payment_method: 'create_invoice' } },
  cancel_at_period_end: false,
  cancel_at: null,
  canceled_at: null,
  ended_at: null,
  cancellation_details: { reason: null, comment: null },
  pause_collection: null,
  automatic_tax: { enabled: false },
  discount: null,
  latest_invoice: 'in_1',
  test_clock: null,
  metadata: {},
  created: CREATED,
};

export const INVOICE: Invoice = {
  id: 'in_1',
  object: 'invoice',
  livemode: false,
  number: 'ABCD1234-0001',
  customer: 'cus_1',
  customer_email: 'payer@example.com',
  customer_name: null,
  subscription: 'sub_1',
  status: 'paid',
  billing_reason: 'subscription_create',
  collection_method: 'charge_automatically',
  currency: 'EUR',
  description: null,
  auto_advance: true,
  automatically_finalizes_at: null,
  lines: { object: 'list', data: [], has_more: false, url: '/v1/invoices/in_1/lines' },
  subtotal: '1000',
  subtotal_excluding_tax: '1000',
  total_discount_amounts: [],
  discount: null,
  tax: '0',
  total: '1000',
  total_excluding_tax: '1000',
  starting_balance: '0',
  ending_balance: '0',
  amount_due: '1000',
  amount_paid: '1000',
  amount_remaining: '0',
  pre_payment_credit_notes_amount: '0',
  post_payment_credit_notes_amount: '0',
  attempt_count: 1,
  attempted: true,
  next_payment_attempt: null,
  due_date: null,
  days_until_due: null,
  period_start: CREATED,
  period_end: CREATED + 2_592_000,
  payment_intent: 'pi_1',
  default_payment_method: null,
  automatic_tax: { enabled: false, status: null, tax_calculation: null },
  hosted_invoice_url: 'https://checkout.peable.to/invoice/inv_tok_x',
  invoice_pdf: 'https://api.peable.to/v1/invoices/public/inv_tok_x/pdf',
  last_finalization_error: null,
  status_transitions: {
    finalized_at: CREATED,
    paid_at: CREATED,
    voided_at: null,
    marked_uncollectible_at: null,
  },
  paid_out_of_band: false,
  test_clock: null,
  metadata: {},
  created: CREATED,
  effective_at: CREATED,
};

export const INVOICE_ITEM: InvoiceItem = {
  id: 'ii_1',
  object: 'invoiceitem',
  livemode: false,
  customer: 'cus_1',
  invoice: null,
  subscription: null,
  subscription_item: null,
  price: null,
  quantity: 1,
  unit_amount: null,
  amount: '700',
  currency: 'EUR',
  description: 'Setup',
  discountable: true,
  period: { start: CREATED, end: CREATED },
  proration: false,
  metadata: {},
  date: CREATED,
};

export const CREDIT_NOTE: CreditNote = {
  id: 'cn_1',
  object: 'credit_note',
  livemode: false,
  number: 'ABCD1234-0001-CN-01',
  invoice: 'in_1',
  customer: 'cus_1',
  status: 'issued',
  type: 'post_payment',
  reason: 'order_change',
  currency: 'EUR',
  lines: { object: 'list', data: [], has_more: false, url: '/v1/credit_notes/cn_1/lines' },
  subtotal: '300',
  tax: '0',
  total: '300',
  refund_amount: '300',
  credit_amount: '0',
  out_of_band_amount: '0',
  refund: 're_1',
  customer_balance_transaction: null,
  memo: null,
  metadata: {},
  voided_at: null,
  created: CREATED,
};

export const TEST_CLOCK: TestClock = {
  id: 'clock_1',
  object: 'test_helpers.test_clock',
  livemode: false,
  name: 'trial',
  frozen_time: CREATED,
  status: 'ready',
  deletes_after: CREATED + 2_592_000,
  created: CREATED,
};

export const METER: BillingMeter = {
  id: 'mtr_1',
  object: 'billing.meter',
  livemode: false,
  display_name: 'API calls',
  event_name: 'api_call',
  default_aggregation: { formula: 'sum' },
  customer_mapping: { type: 'by_id', event_payload_key: 'peable_customer_id' },
  value_settings: { event_payload_key: 'value' },
  status: 'active',
  created: CREATED,
  updated: CREATED,
};

export const CREDIT_GRANT: CreditGrant = {
  id: 'credgr_1',
  object: 'billing.credit_grant',
  livemode: false,
  customer: 'cus_1',
  credit_type: 'crtyp_1',
  amount: '1000',
  category: 'promotional',
  effective_at: CREATED,
  expires_at: null,
  priority: 50,
  name: 'Daily free credits',
  source: {
    type: 'api',
    invoice: null,
    invoice_line_item: null,
    checkout_session: null,
    checkout_session_line_item: null,
  },
  metadata: {},
  voided_at: null,
  amount_voided: '0',
  created: CREATED,
  updated: CREATED,
};

export const CREDIT_RESERVATION: CreditReservation = {
  id: 'crres_1',
  object: 'billing.credit_reservation',
  livemode: false,
  customer: 'cus_1',
  credit_type: 'crtyp_1',
  amount: '120',
  amount_settled: null,
  status: 'held',
  idempotency_key: 'turn_1',
  expires_at: CREATED + 900,
  closed_at: null,
  metadata: {},
  created: CREATED,
  updated: CREATED,
};

export const ENTITLEMENT_SUMMARY: ActiveEntitlementSummary = {
  object: 'entitlements.active_entitlement_summary',
  livemode: false,
  customer: 'cus_1',
  entitlements: {
    object: 'list',
    data: [
      {
        id: 'ent_1',
        object: 'entitlements.active_entitlement',
        livemode: false,
        feature: 'feat_1',
        lookup_key: 'mention_plus',
        value: null,
      },
    ],
    has_more: false,
    url: '/v1/entitlements/active_entitlements?customer=cus_1',
  },
};

export const PORTAL_CONFIGURATION: BillingPortalConfiguration = {
  id: 'bpc_1',
  object: 'billing_portal.configuration',
  livemode: false,
  active: true,
  is_default: true,
  business_profile: { headline: null, privacy_policy_url: null, terms_of_service_url: null },
  default_return_url: null,
  features: {
    customer_update: { enabled: true, allowed_updates: ['email'] },
    invoice_history: { enabled: true },
    payment_method_update: { enabled: true },
    subscription_cancel: { enabled: true, mode: 'at_period_end', proration_behavior: 'none' },
    subscription_update: {
      enabled: false,
      default_allowed_updates: ['price'],
      proration_behavior: 'create_prorations',
      products: [],
    },
  },
  metadata: {},
  created: CREATED,
  updated: CREATED,
};

export const PORTAL_SESSION: BillingPortalSession = {
  id: 'bps_1',
  object: 'billing_portal.session',
  livemode: false,
  customer: 'cus_1',
  configuration: 'bpc_1',
  return_url: null,
  url: '',
  expires_at: CREATED + 3600,
  created: CREATED,
};

/** One payload per billing event type — the parity test's half for ADR 0018. */
export const QUOTE: Quote = {
  id: 'qt_test',
  object: 'quote',
  livemode: false,
  number: 'QT-ACME-0001',
  status: 'open',
  customer: 'cus_billing',
  currency: 'EUR',
  collection_method: 'charge_automatically',
  invoice_settings: { days_until_due: null },
  subscription_data: { description: null, trial_period_days: null, metadata: {} },
  discount: null,
  automatic_tax: { enabled: false, status: null, tax_calculation: null },
  amount_subtotal: '1000',
  amount_total: '1000',
  total_details: { amount_discount: '0', amount_shipping: '0', amount_tax: '0' },
  expires_at: CREATED + 30 * 86_400,
  header: null,
  description: null,
  footer: null,
  invoice: null,
  subscription: null,
  status_transitions: { finalized_at: CREATED, accepted_at: null, canceled_at: null },
  test_clock: null,
  metadata: {},
  created: CREATED,
};

/** The billing engine's event types, named so the payload map below has an explicit type. */
type BillingEventType =
  | 'customer.subscription.created'
  | 'customer.subscription.updated'
  | 'customer.subscription.deleted'
  | 'customer.subscription.trial_will_end'
  | 'customer.subscription.paused'
  | 'customer.subscription.resumed'
  | 'invoice.created'
  | 'invoice.updated'
  | 'invoice.deleted'
  | 'invoice.finalized'
  | 'invoice.paid'
  | 'invoice.payment_failed'
  | 'invoice.payment_action_required'
  | 'invoice.voided'
  | 'invoice.marked_uncollectible'
  | 'invoice.upcoming'
  | 'invoice.sent'
  | 'invoiceitem.created'
  | 'invoiceitem.deleted'
  | 'credit_note.created'
  | 'credit_note.updated'
  | 'credit_note.voided'
  | 'test_helpers.test_clock.created'
  | 'test_helpers.test_clock.advancing'
  | 'test_helpers.test_clock.ready'
  | 'test_helpers.test_clock.deleted'
  | 'billing.meter.created'
  | 'billing.meter.updated'
  | 'billing.meter.deactivated'
  | 'billing.meter.reactivated'
  | 'billing.credit_grant.created'
  | 'billing.credit_grant.updated'
  | 'billing.credit_reservation.created'
  | 'billing.credit_reservation.updated'
  | 'billing.credit_reservation.settled'
  | 'billing.credit_reservation.released'
  | 'billing.credit_reservation.expired'
  | 'entitlements.active_entitlement_summary.updated'
  | 'billing_portal.configuration.created'
  | 'billing_portal.configuration.updated'
  | 'billing_portal.session.created'
  | 'quote.created'
  | 'quote.finalized'
  | 'quote.accepted'
  | 'quote.canceled';

export const BILLING_EVENT_PAYLOADS: Pick<WebhookEventPayload, BillingEventType> = {
  'customer.subscription.created': SUBSCRIPTION,
  'customer.subscription.updated': SUBSCRIPTION,
  'customer.subscription.deleted': { ...SUBSCRIPTION, status: 'canceled' as const },
  'customer.subscription.trial_will_end': { ...SUBSCRIPTION, status: 'trialing' as const },
  'customer.subscription.paused': { ...SUBSCRIPTION, status: 'paused' as const },
  'customer.subscription.resumed': SUBSCRIPTION,
  'invoice.created': { ...INVOICE, status: 'draft' as const, number: null },
  'invoice.updated': INVOICE,
  'invoice.deleted': { ...INVOICE, status: 'draft' as const, number: null },
  'invoice.finalized': { ...INVOICE, status: 'open' as const },
  'invoice.paid': INVOICE,
  'invoice.payment_failed': { ...INVOICE, status: 'open' as const },
  'invoice.payment_action_required': { ...INVOICE, status: 'open' as const },
  'invoice.voided': { ...INVOICE, status: 'void' as const },
  'invoice.marked_uncollectible': { ...INVOICE, status: 'uncollectible' as const },
  'invoice.upcoming': {
    ...INVOICE,
    id: '',
    status: 'draft' as const,
    billing_reason: 'upcoming' as const,
  },
  'invoice.sent': { ...INVOICE, status: 'open' as const },
  'invoiceitem.created': INVOICE_ITEM,
  'invoiceitem.deleted': INVOICE_ITEM,
  'credit_note.created': CREDIT_NOTE,
  'credit_note.updated': CREDIT_NOTE,
  'credit_note.voided': { ...CREDIT_NOTE, status: 'void' as const, voided_at: CREATED },
  'test_helpers.test_clock.created': TEST_CLOCK,
  'test_helpers.test_clock.advancing': { ...TEST_CLOCK, status: 'advancing' as const },
  'test_helpers.test_clock.ready': TEST_CLOCK,
  'test_helpers.test_clock.deleted': TEST_CLOCK,
  'billing.meter.created': METER,
  'billing.meter.updated': METER,
  'billing.meter.deactivated': { ...METER, status: 'inactive' as const },
  'billing.meter.reactivated': METER,
  'billing.credit_grant.created': CREDIT_GRANT,
  'billing.credit_grant.updated': { ...CREDIT_GRANT, voided_at: CREATED },
  'billing.credit_reservation.created': CREDIT_RESERVATION,
  'billing.credit_reservation.updated': { ...CREDIT_RESERVATION, expires_at: CREATED + 1800 },
  'billing.credit_reservation.settled': {
    ...CREDIT_RESERVATION,
    status: 'settled' as const,
    amount_settled: '87',
    closed_at: CREATED,
  },
  'billing.credit_reservation.released': {
    ...CREDIT_RESERVATION,
    status: 'released' as const,
    closed_at: CREATED,
  },
  'billing.credit_reservation.expired': {
    ...CREDIT_RESERVATION,
    status: 'expired' as const,
    closed_at: CREATED + 900,
  },
  'entitlements.active_entitlement_summary.updated': ENTITLEMENT_SUMMARY,
  'billing_portal.configuration.created': PORTAL_CONFIGURATION,
  'billing_portal.configuration.updated': PORTAL_CONFIGURATION,
  'billing_portal.session.created': PORTAL_SESSION,
  'quote.created': { ...QUOTE, status: 'draft' as const, number: null },
  'quote.finalized': QUOTE,
  'quote.accepted': {
    ...QUOTE,
    status: 'accepted' as const,
    invoice: 'in_billing',
    status_transitions: { ...QUOTE.status_transitions, accepted_at: CREATED },
  },
  'quote.canceled': {
    ...QUOTE,
    status: 'canceled' as const,
    status_transitions: { ...QUOTE.status_transitions, canceled_at: CREATED },
  },
};
