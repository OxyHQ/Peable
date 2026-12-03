import { type LoadFailure, loadFailureOf } from './apiError';

export type LoadState<T, Failure = { message: string }> =
  | { status: 'loading' }
  | ({ status: 'error' } & Failure)
  | { status: 'ready'; data: T };

export type CheckoutLoadState<T> = LoadState<T, { reason: LoadFailure }>;

export function loadFailure(
  error: unknown,
): Extract<CheckoutLoadState<never>, { status: 'error' }> {
  return { status: 'error', reason: loadFailureOf(error) };
}

export function loadFailureLabel(reason: LoadFailure): 'errRateLimited' | 'loadFailed' {
  return reason === 'rate_limited' ? 'errRateLimited' : 'loadFailed';
}
