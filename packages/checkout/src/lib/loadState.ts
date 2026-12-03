import { loadFailureOf } from './apiError';

// Shared discriminated-union loading state for the three route loaders
// (Intent/Link/Session) — each fetches a different shape but goes through
// the same loading → error → ready progression.
export type LoadState<T> =
  | { status: 'loading' }
  /** `message` is the gateway's own refusal, or empty; `rateLimited` asks for the page's retry words. */
  | { status: 'error'; message: string; rateLimited?: boolean }
  | { status: 'ready'; data: T };

/** The error state of a failed load: a refusal's own words, or the flag for a rate limit. */
export function loadFailure(error: unknown): Extract<LoadState<never>, { status: 'error' }> {
  const { message, rateLimited } = loadFailureOf(error);
  return { status: 'error', message, ...(rateLimited ? { rateLimited } : {}) };
}
