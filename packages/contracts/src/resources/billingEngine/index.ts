// Contracts of this group: one module per resource, re-exported here, and
// their routes concatenated into `billingEngineRoutes`.
import { billingPortalRoutes } from './billingPortal';
import { creditNoteRoutes } from './creditNotes';
import { creditReservationRoutes } from './creditReservations';
import { creditRoutes } from './credits';
import { customerBalanceTransactionRoutes } from './customerBalanceTransactions';
import { invoiceItemRoutes } from './invoiceItems';
import { invoiceRoutes } from './invoices';
import { publicBillingRoutes } from './public';
import { quoteRoutes } from './quotes';
import { subscriptionRoutes } from './subscriptions';
import { withdrawalRoutes } from './withdrawals';

export * from './billingPortal';
export * from './creditNotes';
export * from './creditReservations';
export * from './credits';
export * from './customerBalanceTransactions';
export * from './invoiceItems';
export * from './invoices';
export * from './public';
export * from './quotes';
export * from './subscriptions';
export * from './withdrawals';

/** Orbit's native billing engine (ADR 0018): subscriptions, invoices, credit notes, quotes, the balance ledger, billing credits (ADR 0027 D6) and the customer portal. */
export const billingEngineRoutes = [
  ...subscriptionRoutes,
  ...withdrawalRoutes,
  ...invoiceRoutes,
  ...invoiceItemRoutes,
  ...creditNoteRoutes,
  ...quoteRoutes,
  ...customerBalanceTransactionRoutes,
  ...creditRoutes,
  ...creditReservationRoutes,
  ...billingPortalRoutes,
  ...publicBillingRoutes,
] as const;
