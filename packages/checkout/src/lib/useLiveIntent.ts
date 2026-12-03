import { useCallback, useEffect, useState } from 'react';
import type { PaymentIntent } from '@peable.to/shared-types';
import { getPaymentIntent, subscribe } from './intentClient';
import { useRefetchOnReturn } from './useRefetchOnReturn';

/** Statuses nothing can follow: no read is made for a payment that can no longer change. */
const TERMINAL_STATUSES: ReadonlySet<PaymentIntent['status']> = new Set(['succeeded', 'canceled']);

/**
 * The payment as the GATEWAY currently says it is: the initial snapshot, then
 * every realtime update (`subscribe`), plus one read when the payer comes back to
 * a page whose socket is unavailable or dropped. One implementation for the intent page and the
 * session page, so both recover from a lost socket the same way.
 */
export function useLiveIntent(initialIntent: PaymentIntent): PaymentIntent {
  const [intent, setIntent] = useState(initialIntent);
  /**
   * Set when `subscribe` rejects or the socket drops. Until this existed the
   * failure was swallowed and the payer sat on the initial REST snapshot
   * forever — paying, and watching a page that never acknowledged it.
   */
  const [realtimeUnavailable, setRealtimeUnavailable] = useState(false);

  // A new payment identity resets the locally tracked live state.
  useEffect(() => {
    setIntent(initialIntent);
    setRealtimeUnavailable(false);
  }, [initialIntent]);

  // A payment nothing can follow needs no channel: it is closed with it.
  const ended = TERMINAL_STATUSES.has(intent.status);
  useEffect(() => {
    if (ended) return;
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;

    subscribe(
      initialIntent.id,
      initialIntent.client_secret,
      (updated) => {
        if (!cancelled) setIntent(updated);
      },
      (state) => {
        if (cancelled) return;
        if (state === 'lost') {
          setRealtimeUnavailable(true);
          return;
        }
        // Re-read on the channel's return: socket.io replays nothing, so
        // every update emitted during the outage is gone.
        getPaymentIntent(initialIntent.id, initialIntent.client_secret)
          .then((updated) => {
            if (cancelled) return;
            setIntent(updated);
            setRealtimeUnavailable(false);
          })
          .catch(() => {
            // The payer's next return reads again; this failure changes nothing.
          });
      },
    )
      .then((unsub) => {
        if (cancelled) {
          unsub();
          return;
        }
        unsubscribe = unsub;
      })
      .catch(() => {
        if (!cancelled) setRealtimeUnavailable(true);
      });

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [initialIntent.id, initialIntent.client_secret, ended]);

  // No channel (or a dropped one): the payer coming back reads the payment once. Never an interval.
  const reread = useCallback(async () => {
    setIntent(await getPaymentIntent(initialIntent.id, initialIntent.client_secret));
  }, [initialIntent.id, initialIntent.client_secret]);
  useRefetchOnReturn(realtimeUnavailable && !ended, reread);

  return intent;
}
