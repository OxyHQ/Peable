import { useEffect, useRef } from 'react';

/** The fewest milliseconds between two reads the payer's coming back can cause. */
export const RETURN_REFETCH_MIN_GAP_MS = 5_000;

/**
 * Read again when the payer comes back to the tab — the one fallback besides
 * the realtime push, for a payer who left to a bank's page or their wallet and
 * a channel that could not tell them. At most once in a few seconds and never
 * while a read is running; it asks on no clock.
 */
export function useRefetchOnReturn(enabled: boolean, refetch: () => Promise<unknown>): void {
  const latest = useRef(refetch);
  latest.current = refetch;
  useEffect(() => {
    if (!enabled) return;
    let last = 0;
    let reading = false;
    const listener = () => {
      if (document.visibilityState !== 'visible' || reading) return;
      const at = Date.now();
      if (at - last < RETURN_REFETCH_MIN_GAP_MS) return;
      last = at;
      reading = true;
      void latest
        .current()
        .catch(() => undefined)
        .finally(() => {
          reading = false;
        });
    };
    document.addEventListener('visibilitychange', listener);
    return () => document.removeEventListener('visibilitychange', listener);
  }, [enabled]);
}
